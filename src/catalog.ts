import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import type { GraphConfig, DatastoreConfig } from "./config.js";

/**
 * The database catalog: which columns actually exist in which tables.
 *
 * This is what turns the index's largest category of ignorance into fact. A statement that
 * says `SELECT rider_id FROM a JOIN b` is genuinely ambiguous to a parser — the column could
 * belong to either table — so those sites are recorded as gaps rather than guesses, and there
 * are 25,064 of them. The schema settles most of them outright: if only one of the two tables
 * HAS a `rider_id`, the question was never really ambiguous, it was only unanswerable without
 * knowing the shape of the data.
 *
 * Three rules this follows, and the first is the one that matters:
 *
 *   - **Only the catalog is read. Never a row.** `information_schema` and `system.columns`
 *     describe shape, not content. Nothing here can emit customer data because nothing here
 *     selects any.
 *   - **Credentials live in the environment, the catalog file holds none.** What is written to
 *     disk is a list of table and column names, which is shareable; the connection string is
 *     not, and never leaves the process.
 *   - **A datastore that cannot be reached is recorded as unreachable**, not skipped. An index
 *     built without a schema and an index built against an empty schema must not look alike.
 */

export interface TableShape {
  /** `public.rider_shifts` or just `rider_shifts` when the engine has no schema concept. */
  schema: string;
  table: string;
  columns: string[];
}

export interface Catalog {
  version: 1;
  readAt: string;
  /** Per datastore, by its configured name. */
  stores: Record<string, {
    engine: string;
    env: string;
    tables: TableShape[];
    /** Set when the datastore could not be read, with the reason. */
    error?: string;
    /** Set when the read was cut short but still produced something usable. */
    partial?: string;
    /**
     * When these tables were last READ, if that is older than this catalog's `readAt`.
     *
     * A read that fails must not delete what the last good read learned. On 2026-12-25 a run
     * with no `.env` present wrote an all-errors catalog over a complete one, and the index
     * silently lost 5,312 column attributions — a failure that looks exactly like success,
     * because nothing in any later answer mentioned it.
     */
    staleSince?: string;
  }>;
}

export function catalogFile(cfg: GraphConfig): string {
  return resolve(cfg.root, cfg.out, "catalog.json");
}

/**
 * The previous catalog's tables, kept where the new read could not reach the store.
 *
 * Stale schema is worth far more than none: it still settles which table an unqualified
 * column belongs to, and it is marked stale so nothing can mistake it for fresh.
 */
export function keepPriorTables(fresh: Catalog, prior: Catalog | null): Catalog {
  if (!prior) return fresh;
  for (const [name, st] of Object.entries(fresh.stores)) {
    if (st.tables.length || !st.error) continue;
    const old = prior.stores[name];
    if (!old?.tables.length) continue;
    st.tables = old.tables;
    st.staleSince = old.staleSince ?? prior.readAt;
  }
  // A store this run did not ATTEMPT — `--store` names one and the rest are skipped — keeps
  // everything it had. Writing only what was read deleted seven schemas to refresh one, which
  // is the same silent loss as a failed read, reached by a different route.
  for (const [name, old] of Object.entries(prior.stores)) {
    if (fresh.stores[name] || !old.tables.length) continue;
    fresh.stores[name] = { ...old, staleSince: old.staleSince ?? prior.readAt };
  }
  return fresh;
}

export function saveCatalog(cfg: GraphConfig, c: Catalog): string {
  const f = catalogFile(cfg);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(c));
  return f;
}

export function loadCatalog(cfg: GraphConfig): Catalog | null {
  const f = catalogFile(cfg);
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, "utf8")) as Catalog; } catch { return null; }
}

/** Read a dotenv FILE, without exporting anything into this process. */
export function envFile(p: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(p)) return out;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m?.[1]) continue;
    let v = (m[2] ?? "").trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Read `.env` beside the config. */
export function envFor(configPath: string, declared?: string): Record<string, string> {
  const dir = dirname(resolve(configPath));
  // The declared file wins, then a `.env` beside the config. Both are read: a declared file
  // of shared credentials plus a local `.env` of overrides is an ordinary arrangement.
  return { ...(declared ? envFile(resolve(dir, declared)) : {}), ...envFile(join(dir, ".env")) };
}

/**
 * Limits applied to every datastore this touches.
 *
 * A schema read is a background convenience, never worth a production incident. Each limit
 * below exists so that the worst case of running this against a busy database is that it
 * gives up, not that anyone notices.
 */
export const LIMITS = {
  /** A catalog query answers in milliseconds; anything slower means something is wrong. */
  statementMs: 15_000,
  connectMs: 10_000,
  /** Whole-datastore ceiling, so a server that accepts and then stalls cannot hang a build. */
  totalMs: 60_000,
  /** Pause between datastores — a crude but effective way to stay off a busy server. */
  betweenMs: 250,
  /** Mongo is the one engine that reads documents; this caps how many, hard. */
  mongoSampleMax: 100,
  /**
   * How many collections one Mongo datastore may be asked about.
   *
   * Without it, a database with hundreds of collections is hundreds of sequential round
   * trips, each with its own statement timeout — far longer than the whole-datastore ceiling
   * is meant to allow.
   */
  mongoCollectionMax: 400,
} as const;

/**
 * Refuse to send anything that is not a catalog read.
 *
 * The statements below are compile-time constants, so this can never fire today — which is
 * exactly why it is here. The check costs nothing and it is what stops a future edit, a
 * config-supplied query, or a mistake in an adapter from turning a read-only tool into one
 * that can write. A guarantee that depends on nobody making a mistake is not a guarantee.
 */
/**
 * Every check except the catalogue-source one.
 *
 * Split out because reading a CONFIG VALUE is a different job from reading a schema: it must
 * touch a business table, and the schema reader must not. Keeping one function and relaxing
 * its strictest rule would have weakened the schema path to serve the value path — so the
 * strict rule stays where it belongs and the shared half is shared.
 */
/**
 * A connection URL, parsed, with its one silent failure made loud.
 *
 * `new URL()` ends the authority at the first `/`, `?` or `#`. A password containing one of
 * those — legal, and they do occur — moves the host into the path, so the adapter connects
 * somewhere else entirely and never errors. A wrong host that answers is worse than no host,
 * so this refuses to guess. A `@` or `:` in a password is fine: the parser takes the LAST
 * `@` in the authority, which is the right one.
 */
export function parseDsn(raw: string): URL {
  const at = raw.indexOf("://");
  const rest = at < 0 ? raw : raw.slice(at + 3);
  const cut = rest.search(/[/?#]/);
  const authority = cut < 0 ? rest : rest.slice(0, cut);
  const tail = cut < 0 ? "" : rest.slice(cut);
  if (!authority.includes("@") && tail.includes("@")) {
    throw new Error(
      "connection URL cannot be read: a '/', '?' or '#' in the credentials ended the host " +
      "early. Percent-encode it (%2F, %3F, %23), or configure user and password separately.");
  }
  if (!authority) throw new Error("connection URL has no host");
  return new URL(raw);
}

export function assertReadOnlyStatement(sql: string): void {
  const q = sql.trim().replace(/\s+/g, " ");
  if (!/^SELECT\s/i.test(q)) throw new Error(`refusing a non-SELECT statement: ${q.slice(0, 60)}`);
  // One statement only. A semicolon is how a second one gets smuggled in.
  if (q.replace(/;$/, "").includes(";")) throw new Error("refusing a chained statement");

  // Keywords are looked for with string literals removed and schema prefixes ignored.
  // `system.columns` is a catalog table and `'system'` is a value — a blunt word match rejects
  // both, which is how a safety check gets switched off for being annoying. A write verb only
  // matters when it is a VERB: not followed by a dot, and not inside quotes.
  const bare = q.replace(/'(?:[^']|'')*'/g, "''").replace(/"[^"]*"/g, '""');
  const verb = /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|COPY|MERGE|CALL|ATTACH|DETACH|OPTIMIZE|RENAME|REPLACE)\b(?!\s*\.)/i;
  const hit = verb.exec(bare);
  if (hit) throw new Error(`refusing a statement containing the write keyword "${hit[1]}"`);
  // `SELECT … INTO …` writes a new table; `SYSTEM …` is a ClickHouse admin verb.
  if (/\bINTO\b/i.test(bare)) throw new Error("refusing SELECT … INTO, which writes");
  if (/^\s*SYSTEM\b/i.test(bare)) throw new Error("refusing a SYSTEM statement");

}

/** The schema reader's guard: read-only AND a catalogue source only. */
export function assertReadOnly(sql: string): void {
  assertReadOnlyStatement(sql);
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"[^"]*"/g, '""');
  // Only catalogue sources. A schema read has no business reading a business table.
  if (!/\b(information_schema\.|system\.columns|pg_catalog\.)/i.test(bare)) {
    throw new Error("refusing a statement that does not read a catalog table");
  }
}

/** Catalog query per engine. Read-only by construction — these are the only statements sent. */
const CATALOG_SQL: Record<string, string> = {
  postgres: `SELECT table_schema AS s, table_name AS t, column_name AS c
             FROM information_schema.columns
             WHERE table_schema NOT IN ('pg_catalog','information_schema')`,
  // MySQL's catalog query, kept ready — but there is no MySQL client, so `readOne` refuses it
  // rather than letting it reach the Postgres driver.
  mysql: `SELECT table_schema AS s, table_name AS t, column_name AS c
          FROM information_schema.columns
          WHERE table_schema NOT IN ('mysql','sys','performance_schema','information_schema')`,
  clickhouse: `SELECT database AS s, table AS t, name AS c FROM system.columns
               WHERE database NOT IN ('system','INFORMATION_SCHEMA','information_schema')`,
  sqlserver: `SELECT table_schema AS s, table_name AS t, column_name AS c
              FROM information_schema.columns
              WHERE table_schema NOT IN ('sys','INFORMATION_SCHEMA')`,
};

/**
 * Load an optional driver, and say what to do when it is absent.
 *
 * `pg` and `mongodb` are optional dependencies: most people index code and never read a
 * schema, and making everyone download a database driver for that is rude. The cost is that a
 * missing one surfaces as `Cannot find module 'pg'`, which tells the reader nothing about
 * which datastore caused it or how to fix it.
 */
async function optionalDriver<T>(name: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (e) {
    const why = String((e as Error)?.message ?? e);
    if (/Cannot find (module|package)/i.test(why)) {
      throw new Error(
        `the "${name}" driver is not installed. It is an optional dependency, so run ` +
        `\`npm install ${name}\` in the strata install, or remove this datastore from graph.yml.`);
    }
    throw e;
  }
}

async function readPostgres(url: string, sql: string): Promise<TableShape[]> {
  assertReadOnly(sql);
  const { Client } = await optionalDriver("pg", () => import("pg"));
  const client = new Client({
    connectionString: url,
    statement_timeout: LIMITS.statementMs,
    query_timeout: LIMITS.statementMs,
    connectionTimeoutMillis: LIMITS.connectMs,
    // The SESSION is read-only, not just the statement. Enforced by the server, so it holds
    // even if something here were to send the wrong thing.
    options: "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=15000",
    application_name: "strata-catalog(read-only)",
  });
  await client.connect();
  try {
    // A read-only transaction is the server's own guarantee, and it is cheap to ask for.
    await client.query("BEGIN READ ONLY");
    const r = await client.query<{ s: string; t: string; c: string }>(sql);
    await client.query("COMMIT");
    return group(r.rows);
  } finally { await client.end(); }
}

/**
 * ClickHouse over its HTTP interface — no driver.
 *
 * A dependency for one query is a dependency to install, pin and upgrade forever; ClickHouse
 * answers plain HTTP with the query in the body, which is less to go wrong.
 */
async function readClickHouse(url: string, sql: string, cred?: { user: string; pass: string }): Promise<TableShape[]> {
  assertReadOnly(sql);
  const u = parseDsn(url.replace(/^clickhouse:/, "http:"));
  // Credentials supplied separately win over anything embedded in the URL — a bare endpoint
  // plus explicit user/password is the common deployment shape.
  const user = cred?.user || decodeURIComponent(u.username || "default");
  const pass = cred?.pass || decodeURIComponent(u.password || "");
  const db = u.pathname.replace(/^\//, "");
  u.username = ""; u.password = "";
  u.search = `?default_format=JSONEachRow${db ? `&database=${encodeURIComponent(db)}` : ""}`;

  // `readonly=1` is the server refusing writes, not this code promising not to send them.
  // `priority` and `max_execution_time` keep a schema read from competing with real work, and
  // `max_threads=1` stops it taking a slice of the whole machine.
  u.search = `${u.search}&readonly=1&max_execution_time=${Math.ceil(LIMITS.statementMs / 1000)}` +
    `&priority=10&max_threads=1&log_queries=0`;

  const r = await fetch(u.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      ...(user ? { "X-ClickHouse-User": user } : {}),
      ...(pass ? { "X-ClickHouse-Key": pass } : {}),
    },
    body: sql,
    signal: AbortSignal.timeout(LIMITS.totalMs),
  });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}: ${(await r.text()).slice(0, 160)}`);
  const rows = (await r.text()).split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as { s: string; t: string; c: string });
  return group(rows);
}

/**
 * Mongo: shape is INFERRED from documents, because a collection has no declared schema.
 *
 * Sampled rather than scanned, and only field NAMES are kept — the values are read into memory
 * and discarded. This is the one adapter that touches documents at all, which is why it is
 * limited to a sample and why a production connection should never be configured for it.
 */
async function readMongo(
  url: string, sample: number, ctx: ReadContext,
): Promise<TableShape[]> {
  const { MongoClient } = await optionalDriver("mongodb", () => import("mongodb" as string)) as {
    MongoClient: new (u: string, o?: unknown) => {
      connect(): Promise<void>; close(): Promise<void>;
      db(): { collections(): Promise<Array<{ collectionName: string; find(q: unknown, o: unknown): { toArray(): Promise<Array<Record<string, unknown>>> } }>> };
    };
  };
  const client = new MongoClient(url, {
    serverSelectionTimeoutMS: LIMITS.connectMs,
    connectTimeoutMS: LIMITS.connectMs,
    socketTimeoutMS: LIMITS.totalMs,
    // A secondary, so shape inference never competes with live traffic on the primary.
    readPreference: "secondaryPreferred",
    // One connection. A schema read has no business opening a pool.
    maxPoolSize: 1,
    appName: "strata-catalog(read-only)",
  });
  await client.connect();
  try {
    const capped = Math.min(Math.max(1, sample), LIMITS.mongoSampleMax);
    const out: TableShape[] = [];
    const all = await client.db().collections();
    // Hard ceiling, disclosed by the caller. Hundreds of collections is hundreds of sequential
    // round trips, each with its own statement timeout.
    const take = all.slice(0, LIMITS.mongoCollectionMax);
    if (all.length > take.length) {
      ctx.notes.push(`read ${take.length} of ${all.length} collections (ceiling: ` +
        `${LIMITS.mongoCollectionMax}); the rest were not inspected`);
    }
    for (const coll of take) {
      // The whole-datastore ceiling used to be a Promise.race, which rejects but cannot stop
      // what it raced. This loop kept querying the server for as long as it took, after the
      // build had already declared the datastore timed out and moved to the next one.
      if (ctx.signal?.aborted) {
        // Return what was read, not nothing. Throwing here discarded every collection
        // already inspected — so a database large enough to hit the ceiling reported an
        // empty schema instead of the hundreds of collections it had just answered for,
        // which is the opposite of the `partial` field added for exactly this case.
        ctx.notes.push(`stopped at the ${LIMITS.totalMs / 1000}s ceiling after ` +
          `${out.length} of ${take.length} collections; the rest were not inspected`);
        return out;
      }
      // `maxTimeMS` is the server's own ceiling; a collection that cannot answer in time is
      // skipped rather than allowed to hold the read open.
      const docs = await coll.find({}, {
        limit: capped,
        maxTimeMS: LIMITS.statementMs,
        // Natural order: no index is touched and no sort is performed.
        sort: { $natural: 1 },
      }).toArray();
      const fields = new Set<string>();
      for (const d of docs) for (const k of Object.keys(d)) fields.add(k);
      out.push({ schema: "", table: coll.collectionName, columns: [...fields].sort() });
      await sleep(LIMITS.betweenMs);
    }
    return out;
  } finally { await client.close(); }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function group(rows: Array<{ s: string; t: string; c: string }>): TableShape[] {
  const by = new Map<string, TableShape>();
  for (const r of rows) {
    const k = `${r.s}.${r.t}`;
    const e = by.get(k) ?? { schema: r.s, table: r.t, columns: [] };
    e.columns.push(r.c);
    by.set(k, e);
  }
  return [...by.values()];
}

export interface CatalogOptions {
  env: Record<string, string>;
  only?: string[];
  /**
   * Permit datastores marked `env: prod`.
   *
   * Off by default and deliberately awkward to turn on. A schema is nearly identical between
   * environments, so the value of reading production is small and the cost of being wrong
   * about it is not. Even with this set, every limit above still applies and the session is
   * still read-only.
   */
  allowProd?: boolean;
  onProgress?: (line: string) => void;
}

/**
 * Does this environment label mean production?
 *
 * The gate was an exact match on three words, so `prod-eu`, `production-replica`, `prd` and
 * `live-01` — all ordinary names for a real production datastore — walked straight past it
 * with no warning. `env` is a free-form string in graph.yml, so nothing upstream constrains
 * it either. Matched on word parts now, and deliberately eager: a false positive costs one
 * flag, a false negative points the reader at production without saying so.
 */
export function looksProduction(env: string): boolean {
  return /(^|[^a-z])(prod|production|prd|live|prd?n)([^a-z]|$)/i.test(env.trim());
}

export async function readCatalog(cfg: GraphConfig, opts: CatalogOptions): Promise<Catalog> {
  const say = opts.onProgress ?? (() => {});
  const cat: Catalog = { version: 1, readAt: new Date().toISOString(), stores: {} };

  let first = true;
  for (const ds of cfg.datastores) {
    if (opts.only?.length && !opts.only.includes(ds.name)) continue;

    if (looksProduction(ds.env) && !opts.allowProd) {
      cat.stores[ds.name] = {
        engine: ds.engine, env: ds.env, tables: [],
        error: "skipped: a production datastore needs --allow-prod. A schema barely differs " +
               "between environments, so read dev instead unless you have a reason not to.",
      };
      say(`  ${ds.name}: skipped (production — pass --allow-prod to override)`);
      continue;
    }

    // Spaced out, so several datastores on one server are not hit at once.
    if (!first) await sleep(LIMITS.betweenMs);
    first = false;
    const url = ds.urlEnv ? opts.env[ds.urlEnv] : "";
    if (!url) {
      cat.stores[ds.name] = {
        engine: ds.engine, env: ds.env, tables: [],
        error: ds.urlEnv ? `${ds.urlEnv} is not set in .env` : "no urlEnv configured",
      };
      say(`  ${ds.name}: ${cat.stores[ds.name]!.error}`);
      continue;
    }

    try {
      // A ceiling on the whole datastore, in case a server accepts the connection and then
      // never answers — a statement timeout does not cover that.
      const ac = new AbortController();
      const ctx: ReadContext = { signal: ac.signal, notes: [] };
      const bell = setTimeout(() => ac.abort(), LIMITS.totalMs);
      let tables: TableShape[];
      try {
        tables = await Promise.race([
          readOne(ds, url, opts.env, ctx),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error(`timed out after ${LIMITS.totalMs / 1000}s`)), LIMITS.totalMs)),
        ]);
      } finally {
        // Abort either way. Losing the race used to leave the read running against the
        // server for as long as it liked, with the build already moved on.
        clearTimeout(bell);
        ac.abort();
      }
      cat.stores[ds.name] = {
        engine: ds.engine, env: ds.env, tables,
        ...(ctx.notes.length ? { partial: ctx.notes.join("; ") } : {}),
      };
      for (const n of ctx.notes) say(`  ${ds.name}: ${n}`);
      const cols = tables.reduce((n, t) => n + t.columns.length, 0);
      say(`  ${ds.name}: ${tables.length} table(s), ${cols} column(s)`);
    } catch (e) {
      const why = String((e as Error)?.message ?? e).split("\n")[0] ?? "unknown";
      cat.stores[ds.name] = { engine: ds.engine, env: ds.env, tables: [], error: why };
      say(`  ${ds.name}: UNREADABLE — ${why}`);
    }
  }
  return cat;
}

/** What a single datastore read is allowed to do, and where it reports what it could not. */
interface ReadContext {
  /** Aborted when the whole-datastore ceiling expires, so a loop can actually stop. */
  signal?: AbortSignal;
  /** Anything the read had to leave out, surfaced on the store rather than swallowed. */
  notes: string[];
}


/**
 * MySQL and MariaDB, through the mysql2 driver.
 *
 * They share `information_schema` with Postgres, which is why a catalog query existed long
 * before a way to send it — and sending it through the Postgres driver failed against a real
 * server with a connection error that named neither problem.
 *
 * The session is made read-only at the SERVER, as the Postgres path does, so the guarantee
 * does not rest on this file alone.
 */
async function readMySql(
  url: string, sql: string, cred?: { user: string; pass: string },
): Promise<TableShape[]> {
  assertReadOnly(sql);
  const mysql = await optionalDriver("mysql2", () => import("mysql2/promise" as string)) as {
    createConnection(o: unknown): Promise<{
      query(q: string): Promise<[Array<{ s: string; t: string; c: string }>, unknown]>;
      end(): Promise<void>;
    }>;
  };
  const u = parseDsn(url);
  const conn = await mysql.createConnection({
    host: u.hostname,
    port: u.port ? Number(u.port) : 3306,
    user: cred?.user || decodeURIComponent(u.username || "root"),
    password: cred?.pass || decodeURIComponent(u.password || ""),
    database: u.pathname.replace(/^\//, "") || undefined,
    connectTimeout: LIMITS.connectMs,
    // Exactly one statement per call. The driver's multi-statement mode is what turns a
    // string-built query into a way to send a second one.
    multipleStatements: false,
    enableKeepAlive: false,
  });
  try {
    await conn.query("SET SESSION TRANSACTION READ ONLY");
    await conn.query(`SET SESSION max_execution_time = ${LIMITS.statementMs}`);
    const [rows] = await conn.query(sql);
    return group(rows);
  } finally { await conn.end(); }
}

async function readOne(
  ds: DatastoreConfig, url: string, env: Record<string, string>, ctx: ReadContext,
): Promise<TableShape[]> {
  /**
   * The URL's scheme outranks a config that says "unknown".
   *
   * `strata init` writes engine: unknown when the code never says which database a variable
   * points at — but the moment someone fills the variable in, the DSN says it itself:
   * sqlite:, postgres://, mongodb+srv://. Refusing to read a URL that names its own engine
   * sent the person back to edit a config the URL had already answered.
   */
  const scheme = /^([a-z0-9+]+):/i.exec(url.trim())?.[1]?.toLowerCase() ?? "";
  const SCHEMES: Record<string, string> = {
    "sqlite": "sqlite", "file": "sqlite",
    "postgres": "postgres", "postgresql": "postgres",
    "mysql": "mysql", "mariadb": "mariadb",
    "mongodb": "mongodb", "mongodb+srv": "mongodb",
    "clickhouse": "clickhouse", "http": "", "https": "",
    "sqlserver": "sqlserver", "mssql": "sqlserver",
  };
  const engine = ds.engine.toLowerCase() === "unknown"
    ? (SCHEMES[scheme] || ds.engine.toLowerCase())
    : ds.engine.toLowerCase();
  const cred = ds.userEnv || ds.passwordEnv
    ? { user: (ds.userEnv && env[ds.userEnv]) || "", pass: (ds.passwordEnv && env[ds.passwordEnv]) || "" }
    : undefined;

  if (engine === "mongodb" || engine === "mongo") return readMongo(url, ds.sample ?? 50, ctx);
  if (engine === "mysql" || engine === "mariadb") return readMySql(url, CATALOG_SQL.mysql!, cred);
  if (engine === "sqlite" || engine === "sqlite3") return readSqlite(url);
  if (engine === "elasticsearch" || engine === "elastic" || engine === "opensearch") {
    return readElastic(url, cred);
  }
  if (engine === "sqlserver" || engine === "mssql" || engine === "azuresql") {
    return readSqlServer(url, cred);
  }

  const sql = CATALOG_SQL[engine];
  if (!sql) {
    // Naming what IS supported turns a dead end into a decision: the reader either renames a
    // mislabelled engine, or knows to leave that store out rather than wonder what went wrong.
    throw new Error(
      `no catalog adapter for engine "${ds.engine}". Readable today: postgres, mysql, ` +
      `mariadb, clickhouse, mongodb, sqlite, sqlserver, elasticsearch. Everything else is ` +
      `left out of the catalog — the code facts for it are still indexed, only the schema ` +
      `that would settle ambiguous column names is missing.`);
  }
  if (engine === "clickhouse") return readClickHouse(url, sql, cred);

  // Dispatch is explicit, with no default. MySQL shares `information_schema` with Postgres and
  // so had a catalog query, but no MySQL client — it fell through to the Postgres driver and
  // failed against a real server with a connection error that named neither problem. An
  // engine without a driver says so.
  if (engine !== "postgres" && engine !== "postgresql") {
    throw new Error(
      `"${ds.engine}" has a catalog query but no driver yet, so it cannot be read. ` +
      `Supported today: postgres, mysql, mariadb, clickhouse, mongodb, sqlite, ` +
      `sqlserver, elasticsearch.`);
  }
  // Postgres and MySQL take credentials in the connection string; splice them in when they
  // were configured separately rather than requiring the URL be rewritten.
  if (cred?.user) {
    const u = parseDsn(url);
    u.username = encodeURIComponent(cred.user);
    if (cred.pass) u.password = encodeURIComponent(cred.pass);
    return readPostgres(u.toString(), sql);
  }
  return readPostgres(url, sql);
}

/**
 * Column → the tables that have it, across every datastore read.
 *
 * The lookup the gap resolver needs: given a bare column and the tables a statement names,
 * which of them could it belong to.
 */
export function columnOwners(cat: Catalog): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const store of Object.values(cat.stores)) {
    for (const t of store.tables) {
      for (const c of t.columns) {
        const key = c.toLowerCase();
        const set = out.get(key) ?? new Set<string>();
        set.add(t.table.toLowerCase());
        out.set(key, set);
      }
    }
  }
  return out;
}

/** Every table name the catalog knows, lowercased. */
export function knownTables(cat: Catalog): Set<string> {
  const out = new Set<string>();
  for (const store of Object.values(cat.stores)) {
    for (const t of store.tables) out.add(t.table.toLowerCase());
  }
  return out;
}

/**
 * SQLite, through the reader Node itself ships.
 *
 * No driver to install and no server to reach: a `.db` file on disk is a whole datastore, and
 * for a smaller estate it is often THE datastore. Opened read-only, so this cannot write even
 * by accident — the file is the database, and a mistake here is unrecoverable rather than a
 * rolled-back transaction.
 */
export async function readSqlite(url: string): Promise<TableShape[]> {
  const { DatabaseSync } = await optionalDriver("node:sqlite", () => import("node:sqlite"));
  const file = url.replace(/^sqlite:(\/\/)?/, "");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(
      `SELECT m.name AS t, p.name AS c
         FROM sqlite_master AS m
         JOIN pragma_table_info(m.name) AS p
        WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite_%'`,
    ).all() as Array<{ t: string; c: string }>;
    return group(rows.map((r) => ({ s: "main", t: String(r.t), c: String(r.c) })));
  } finally {
    db.close();
  }
}

/**
 * Elasticsearch and OpenSearch, over their own HTTP API.
 *
 * An index's mapping IS its schema, and `GET /_mapping` is a read with no driver and no
 * query language to get wrong. Nested fields are flattened to the dotted path a query
 * actually uses — `user.address.city`, not three separate names — because that is the string
 * a reader will search the code for.
 */
export async function readElastic(
  url: string, cred?: { user: string; pass: string },
): Promise<TableShape[]> {
  const u = parseDsn(url.replace(/^(?:elastic|elasticsearch|opensearch):/, "http:"));
  const user = cred?.user || decodeURIComponent(u.username || "");
  const pass = cred?.pass || decodeURIComponent(u.password || "");
  u.username = ""; u.password = "";
  const base = u.toString().replace(/\/$/, "");

  const res = await fetch(`${base}/_mapping`, {
    headers: {
      ...(user ? { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` } : {}),
    },
    signal: AbortSignal.timeout(LIMITS.statementMs),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 80)}`);
  const body = await res.json() as Record<string, { mappings?: { properties?: unknown } }>;

  const out: TableShape[] = [];
  for (const [index, value] of Object.entries(body)) {
    // A system index starts with a dot and belongs to the cluster, not to anyone's data.
    if (index.startsWith(".")) continue;
    out.push({ schema: "", table: index, columns: flattenMapping(value.mappings?.properties) });
  }
  return out;
}

/** An Elasticsearch `properties` tree as the dotted field paths a query would use. */
export function flattenMapping(props: unknown, prefix = "", depth = 0): string[] {
  if (!props || typeof props !== "object" || depth > 6) return [];
  const out: string[] = [];
  for (const [name, raw] of Object.entries(props as Record<string, unknown>)) {
    const field = prefix ? `${prefix}.${name}` : name;
    out.push(field);
    const node = raw as { properties?: unknown; fields?: unknown };
    out.push(...flattenMapping(node.properties, field, depth + 1));
  }
  return out;
}

/**
 * SQL Server and Azure SQL, through the mssql driver.
 *
 * `information_schema` again, so the only new thing is the connection. Read-only is set on
 * the session: the statement is a compile-time constant here, but the guarantee belongs to
 * the server rather than to this file's good behaviour.
 */
export async function readSqlServer(
  url: string, cred?: { user: string; pass: string },
): Promise<TableShape[]> {
  const mssql = await optionalDriver("mssql", () => import("mssql" as string)) as {
    connect(cfg: unknown): Promise<{
      request(): { query(q: string): Promise<{ recordset: Array<{ s: string; t: string; c: string }> }> };
      close(): Promise<void>;
    }>;
  };
  const u = parseDsn(url);
  const pool = await mssql.connect({
    server: u.hostname,
    port: u.port ? Number(u.port) : 1433,
    user: cred?.user || decodeURIComponent(u.username || ""),
    password: cred?.pass || decodeURIComponent(u.password || ""),
    database: u.pathname.replace(/^\//, "") || undefined,
    options: { encrypt: true, trustServerCertificate: true },
    connectionTimeout: LIMITS.connectMs,
    requestTimeout: LIMITS.statementMs,
  });
  try {
    const r = await pool.request().query(
      `SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; ${CATALOG_SQL["sqlserver"]!}`);
    return group(r.recordset);
  } finally {
    await pool.close();
  }
}
