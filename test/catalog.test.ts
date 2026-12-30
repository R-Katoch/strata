import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertReadOnly, LIMITS, columnOwners, looksProduction, parseDsn, readSqlite, flattenMapping,
  keepPriorTables, type Catalog,
} from "../src/catalog.js";

/**
 * The catalog reader connects to live databases, so these are the tests that matter most.
 *
 * The statements it sends are compile-time constants, so the guard below can never fire in
 * today's code — which is exactly the point. It is what stops a future edit, a
 * config-supplied query, or a mistake in an adapter from turning a read-only tool into one
 * that can write. A guarantee that depends on nobody making a mistake is not a guarantee.
 */

const PG = `SELECT table_schema AS s, table_name AS t, column_name AS c
            FROM information_schema.columns
            WHERE table_schema NOT IN ('pg_catalog','information_schema')`;
const CH = `SELECT database AS s, table AS t, name AS c FROM system.columns
            WHERE database NOT IN ('system','INFORMATION_SCHEMA')`;

test("the real catalog queries are accepted", () => {
  // A guard that rejects legitimate work gets switched off for being annoying. `system.columns`
  // is a catalog table and `'system'` is a value; a blunt word match rejected both.
  assert.doesNotThrow(() => assertReadOnly(PG));
  assert.doesNotThrow(() => assertReadOnly(CH));
});

test("anything that is not a SELECT is refused", () => {
  for (const q of [
    "UPDATE riders SET name = 'x'",
    "DELETE FROM information_schema.columns",
    "DROP TABLE information_schema.columns",
    "TRUNCATE information_schema.columns",
    "CREATE TABLE t AS SELECT * FROM information_schema.columns",
    "GRANT ALL ON information_schema.columns TO public",
  ]) {
    assert.throws(() => assertReadOnly(q), /refusing/, `allowed: ${q}`);
  }
});

test("a second statement cannot be smuggled in", () => {
  assert.throws(
    () => assertReadOnly(`${PG}; DROP TABLE riders`),
    /chained/,
    "a chained statement was allowed",
  );
});

test("SELECT … INTO is refused, because it writes", () => {
  assert.throws(
    () => assertReadOnly("SELECT c INTO backup FROM information_schema.columns"),
    /INTO/,
  );
});

test("a SELECT against a business table is refused", () => {
  // A schema read has no business reading rows, even read-only ones.
  assert.throws(
    () => assertReadOnly("SELECT * FROM riders"),
    /catalog table/,
  );
  assert.throws(
    () => assertReadOnly("SELECT phone, email FROM customers LIMIT 10"),
    /catalog table/,
  );
});

test("a write verb hidden in a string literal does not trip the guard", () => {
  // Otherwise a legitimate filter value makes the tool unusable, which is how checks get removed.
  assert.doesNotThrow(() =>
    assertReadOnly(`SELECT c FROM information_schema.columns WHERE table_name = 'update_log'`));
});

test("the limits are small enough to be harmless", () => {
  // A schema read is a background convenience and must never be worth an incident. These are
  // asserted so a later "just bump it" cannot drift them into minutes unnoticed.
  assert.ok(LIMITS.statementMs <= 30_000, "statement timeout is too generous");
  assert.ok(LIMITS.connectMs <= 15_000, "connect timeout is too generous");
  assert.ok(LIMITS.totalMs <= 120_000, "per-datastore ceiling is too generous");
  assert.ok(LIMITS.betweenMs >= 100, "no pause between datastores");
  assert.ok(LIMITS.mongoSampleMax <= 200, "mongo would read too many documents");
});

test("columnOwners maps a column to every table that has it", () => {
  const owners = columnOwners({
    version: 1, readAt: "now",
    stores: {
      pg: {
        engine: "postgres", env: "dev", tables: [
          { schema: "public", table: "riders", columns: ["id", "rider_id"] },
          { schema: "public", table: "trips", columns: ["id"] },
        ],
      },
    },
  });
  assert.deepEqual([...(owners.get("rider_id") ?? [])], ["riders"]);
  assert.equal((owners.get("id") ?? new Set()).size, 2, "a shared column must stay ambiguous");
});

test("the production gate matches how environments are really named", () => {
  // It was an exact match on three words, so a real production datastore labelled prod-eu or
  // production-replica was read with no gate and no warning.
  for (const env of ["prod", "production", "PROD", "prod-eu", "production-replica", "prd",
                     "Live-01", "live", "eu-prod", "prod_1"]) {
    assert.equal(looksProduction(env), true, `${env} was not treated as production`);
  }
  // Eager, but not indiscriminate — these are not production and must not need a flag.
  for (const env of ["dev", "development", "staging", "stg", "test", "preprod", "sandbox"]) {
    assert.equal(looksProduction(env), false, `${env} was wrongly treated as production`);
  }
});

test("a connection URL whose password ends the host early is refused, not guessed", () => {
  // `new URL()` cuts the authority at the first `/`. With an un-encoded `/` in the password
  // the host moves into the path and the adapter connects somewhere else without erroring —
  // the worst shape of failure, because the wrong answer arrives looking right.
  assert.throws(() => parseDsn("postgres://svc:pa/ss@db.internal:5432/orders"),
    /ended the host early/);
  // A `@` or `:` in a password is not the same problem: the parser takes the last `@`.
  const ok = parseDsn("postgres://svc:p@ss@db.internal:5432/orders");
  assert.equal(ok.hostname, "db.internal");
  assert.equal(decodeURIComponent(ok.password), "p@ss");
  // A `@` in a query string is not a password problem and must not be refused.
  assert.equal(parseDsn("postgres://svc:p@db.internal/orders?app=sync@v2").hostname, "db.internal");
});

test("SQLite is read from the file, and the connection cannot write", async () => {
  // A SQLite file IS the database. There is no transaction to roll back, so read-only is
  // enforced on the handle rather than trusted to this file's good behaviour.
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "strata-sqlite-"));
  const file = join(dir, "estate.db");
  try {
    const seed = new DatabaseSync(file);
    seed.exec("CREATE TABLE orders (id INTEGER, sku TEXT)");
    seed.exec("CREATE VIEW low_stock AS SELECT sku FROM orders");
    seed.close();

    const shapes = await readSqlite(`sqlite://${file}`);
    assert.deepEqual(shapes.map((s) => s.table).sort(), ["low_stock", "orders"],
      "a view is a shape people query, so it belongs in the catalog");
    assert.deepEqual(shapes[0]?.columns, ["id", "sku"]);

    const ro = new DatabaseSync(file, { readOnly: true });
    assert.throws(() => ro.exec("INSERT INTO orders VALUES (1, 'x')"), /readonly|read-only/i);
    ro.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an Elasticsearch mapping becomes the dotted field paths a query would use", () => {
  // `user.address.city` is the string somebody will search the code for. Three separate
  // names called `user`, `address` and `city` would match the wrong things everywhere.
  const fields = flattenMapping({
    order_id: { type: "keyword" },
    user: {
      properties: {
        id: { type: "keyword" },
        address: { properties: { city: { type: "text" }, pin: { type: "keyword" } } },
      },
    },
  });
  assert.deepEqual(fields.sort(), [
    "order_id", "user", "user.address", "user.address.city", "user.address.pin", "user.id",
  ]);
});

test("a mapping deep enough to be a cycle stops rather than running away", () => {
  const deep: Record<string, unknown> = {};
  let cur = deep;
  for (let i = 0; i < 40; i++) {
    const next: Record<string, unknown> = {};
    cur["a"] = { properties: next };
    cur = next;
  }
  const fields = flattenMapping(deep);
  assert.ok(fields.length <= 8, `${fields.length} fields from a 40-deep mapping`);
});

test("a failed read keeps the schema the last good read learned, marked stale", () => {
  // A run with no .env wrote an all-errors catalog over a complete one, and the index
  // silently lost 5,312 column attributions. Stale schema is worth far more than none; it is
  // deleting it quietly that makes a wrong answer.
  const prior: Catalog = {
    version: 1, readAt: "2026-12-21T20:53:00.000Z",
    stores: {
      pg: { engine: "postgres", env: "dev", tables: [{ schema: "public", table: "orders", columns: ["id"] }] },
      ch: { engine: "clickhouse", env: "dev", tables: [{ schema: "dwh", table: "trips", columns: ["id"] }] },
    },
  };
  const fresh: Catalog = {
    version: 1, readAt: "2026-12-25T04:38:00.000Z",
    stores: {
      pg: { engine: "postgres", env: "dev", tables: [], error: "PG_DEV_URL is not set in .env" },
      ch: { engine: "clickhouse", env: "dev", tables: [{ schema: "dwh", table: "trips", columns: ["id", "km"] }] },
    },
  };
  const merged = keepPriorTables(fresh, prior);
  assert.deepEqual(merged.stores["pg"]?.tables.map((t) => t.table), ["orders"]);
  assert.equal(merged.stores["pg"]?.staleSince, "2026-12-21T20:53:00.000Z");
  assert.equal(merged.stores["pg"]?.error, "PG_DEV_URL is not set in .env",
    "the failure is still reported — the tables are old, not fresh");
  // A store that DID read keeps its new tables and is not marked stale.
  assert.deepEqual(merged.stores["ch"]?.tables[0]?.columns, ["id", "km"]);
  assert.equal(merged.stores["ch"]?.staleSince, undefined);
});

test("a store this run did not even attempt keeps everything it had", () => {
  // `strata catalog --store one` reads one and writes the file. Writing only what was read
  // deleted seven schemas to refresh one — the same silent loss as a failed read, reached by
  // a different route.
  const prior: Catalog = {
    version: 1, readAt: "2026-12-21T20:53:00.000Z",
    stores: {
      pg: { engine: "postgres", env: "dev", tables: [{ schema: "public", table: "orders", columns: ["id"] }] },
      ch: { engine: "clickhouse", env: "dev", tables: [{ schema: "dwh", table: "trips", columns: ["id"] }] },
    },
  };
  const oneStore: Catalog = {
    version: 1, readAt: "2026-12-25T10:00:00.000Z",
    stores: { ch: { engine: "clickhouse", env: "dev", tables: [{ schema: "dwh", table: "trips", columns: ["id", "km"] }] } },
  };
  const merged = keepPriorTables(oneStore, prior);
  assert.deepEqual(Object.keys(merged.stores).sort(), ["ch", "pg"]);
  assert.deepEqual(merged.stores["pg"]?.tables.map((t) => t.table), ["orders"]);
  assert.equal(merged.stores["pg"]?.staleSince, "2026-12-21T20:53:00.000Z");
  assert.equal(merged.stores["pg"]?.error, undefined,
    "it was not read, which is not a failure to read it");
});

test("a DSN whose scheme names the engine is read even when the config says unknown", async () => {
  // `strata init` writes engine: unknown when the code never says — but a filled-in
  // sqlite:/postgres:// URL answers the question itself, and refusing it sent the person
  // back to edit a config the URL had already settled.
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const { readCatalog } = await import("../src/catalog.js");
  const { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "strata-dsn-"));
  try {
    const db = new DatabaseSync(join(dir, "x.db"));
    db.exec("CREATE TABLE stock (sku TEXT, on_hand INTEGER)");
    db.close();
    writeFileSync(join(dir, ".env"), `DATABASE_URL=sqlite:${join(dir, "x.db")}\n`);
    const cfg = {
      organisation: "t", root: dir, refs: ["master"], repos: [],
      datastores: [{ name: "database", engine: "unknown", env: "dev", urlEnv: "DATABASE_URL" }],
      patterns: { internalPackages: [], exclude: [] }, out: ".strata",
      envFile: join(dir, ".env"),
    } as never;
    const got = await readCatalog(cfg, { env: { DATABASE_URL: `sqlite:${join(dir, "x.db")}` } });
    const store = got.stores["database"]!;
    assert.deepEqual(store.tables.map((t) => t.table), ["stock"]);
    assert.deepEqual(store.tables[0]?.columns, ["sku", "on_hand"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
