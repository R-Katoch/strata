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
  }>;
}

export function catalogFile(cfg: GraphConfig): string {
  return resolve(cfg.root, cfg.out, "catalog.json");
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
export function envFor(configPath: string): Record<string, string> {
  return envFile(join(dirname(resolve(configPath)), ".env"));
}

/** Catalog query per engine. Read-only by construction — these are the only statements sent. */
const CATALOG_SQL: Record<string, string> = {
  postgres: `SELECT table_schema AS s, table_name AS t, column_name AS c
             FROM information_schema.columns
             WHERE table_schema NOT IN ('pg_catalog','information_schema')`,
  mysql: `SELECT table_schema AS s, table_name AS t, column_name AS c
          FROM information_schema.columns
          WHERE table_schema NOT IN ('mysql','sys','performance_schema','information_schema')`,
  clickhouse: `SELECT database AS s, table AS t, name AS c FROM system.columns
               WHERE database NOT IN ('system','INFORMATION_SCHEMA','information_schema')`,
};

async function readPostgres(url: string, sql: string): Promise<TableShape[]> {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: url, statement_timeout: 60_000 });
  await client.connect();
  try {
    const r = await client.query<{ s: string; t: string; c: string }>(sql);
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
  const u = new URL(url.replace(/^clickhouse:/, "http:"));
  // Credentials supplied separately win over anything embedded in the URL — a bare endpoint
  // plus explicit user/password is the common deployment shape.
  const user = cred?.user || decodeURIComponent(u.username || "default");
  const pass = cred?.pass || decodeURIComponent(u.password || "");
  const db = u.pathname.replace(/^\//, "");
  u.username = ""; u.password = "";
  u.search = `?default_format=JSONEachRow${db ? `&database=${encodeURIComponent(db)}` : ""}`;

  const r = await fetch(u.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      ...(user ? { "X-ClickHouse-User": user } : {}),
      ...(pass ? { "X-ClickHouse-Key": pass } : {}),
    },
    body: sql,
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
async function readMongo(url: string, sample: number): Promise<TableShape[]> {
  const { MongoClient } = await import("mongodb" as string) as {
    MongoClient: new (u: string, o?: unknown) => {
      connect(): Promise<void>; close(): Promise<void>;
      db(): { collections(): Promise<Array<{ collectionName: string; find(q: unknown, o: unknown): { toArray(): Promise<Array<Record<string, unknown>>> } }>> };
    };
  };
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  try {
    const out: TableShape[] = [];
    for (const coll of await client.db().collections()) {
      const docs = await coll.find({}, { limit: sample, projection: {} }).toArray();
      const fields = new Set<string>();
      for (const d of docs) for (const k of Object.keys(d)) fields.add(k);
      out.push({ schema: "", table: coll.collectionName, columns: [...fields].sort() });
    }
    return out;
  } finally { await client.close(); }
}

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
  onProgress?: (line: string) => void;
}

export async function readCatalog(cfg: GraphConfig, opts: CatalogOptions): Promise<Catalog> {
  const say = opts.onProgress ?? (() => {});
  const cat: Catalog = { version: 1, readAt: new Date().toISOString(), stores: {} };

  for (const ds of cfg.datastores) {
    if (opts.only?.length && !opts.only.includes(ds.name)) continue;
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
      const tables = await readOne(ds, url, opts.env);
      cat.stores[ds.name] = { engine: ds.engine, env: ds.env, tables };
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

async function readOne(
  ds: DatastoreConfig, url: string, env: Record<string, string>,
): Promise<TableShape[]> {
  const engine = ds.engine.toLowerCase();
  const cred = ds.userEnv || ds.passwordEnv
    ? { user: (ds.userEnv && env[ds.userEnv]) || "", pass: (ds.passwordEnv && env[ds.passwordEnv]) || "" }
    : undefined;

  if (engine === "mongodb" || engine === "mongo") return readMongo(url, ds.sample ?? 50);
  const sql = CATALOG_SQL[engine];
  if (!sql) throw new Error(`no catalog adapter for engine "${ds.engine}"`);
  if (engine === "clickhouse") return readClickHouse(url, sql, cred);
  // Postgres and MySQL take credentials in the connection string; splice them in when they
  // were configured separately rather than requiring the URL be rewritten.
  if (cred?.user) {
    const u = new URL(url);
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
