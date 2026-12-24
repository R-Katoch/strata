import { test } from "node:test";
import assert from "node:assert/strict";
import { assertReadOnly, LIMITS, columnOwners , looksProduction } from "../src/catalog.js";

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
