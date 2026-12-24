import { assertReadOnlyStatement, LIMITS, looksProduction, parseDsn } from "./catalog.js";
import type { Catalog } from "./catalog.js";
import type { GraphConfig } from "./config.js";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import type { SymbolGraph } from "./graph.js";

/**
 * Where the code calls whatever a CONFIG ROW tells it to.
 *
 * Everything else in strata traces code to code and code to data. This traces the other
 * direction — data to code — and it is the one link the rest cannot make, because the target
 * is not written anywhere in the source.
 *
 *     alerts/apps/wrench/src/action-executor/api-executor.ts:53
 *       await axios.request({ baseURL: …, url: options.url, method: options.method })
 *
 * Read on its own, that is "a URL built at runtime": true, and useless. The URL is a value in
 * a row. Reading the DISTINCT values of that column turns every row into a real edge, so
 * "which alert config calls /internal/logout, and what does that endpoint write" becomes a
 * question with an answer.
 *
 * READ-ONLY, BOUNDED, AND DEV BY DEFAULT. It is the same connection path the schema reader
 * uses: a read-only transaction, a statement timeout, a row cap, and a refusal to touch a
 * production datastore without being told to. It reads ONE column at a time and keeps only
 * values that look like routes — it is not a data export.
 */

/** Column names that hold a route often enough to be worth asking about. */
const ROUTE_COLUMN = /^(url|uri|path|endpoint|route|callback|callback_url|webhook|webhook_url|api|api_url|action|action_url|target|destination)$/i;

/** How many distinct values to read from one column. A config table is small; this is not an export. */
const MAX_VALUES = 200;
/** How many columns to ask about in one run, so a wide schema cannot turn into a long job. */
const MAX_COLUMNS = 60;

/** Where the dispatch edges are kept, beside the index they belong to. */
export function dispatchFile(cfg: GraphConfig): string {
  return resolve(cfg.root, cfg.out, "dispatch.json");
}

/** The dispatch edges read earlier, or none. Absent is normal — it is an optional layer. */
export function loadDispatch(cfg: GraphConfig): DispatchEdge[] {
  try {
    const raw = readFileSync(dispatchFile(cfg), "utf8");
    return (JSON.parse(raw) as DispatchResult).edges ?? [];
  } catch { return []; }
}

export interface DispatchEdge {
  store: string;
  table: string;
  column: string;
  /** The value found in the data — a route, or a URL whose path is one. */
  value: string;
  /** The endpoint it names, when the index serves exactly one. */
  methods?: string[];
  path?: string;
  repo?: string;
}

export interface DispatchResult {
  version: 1;
  readAt: string;
  edges: DispatchEdge[];
  /** Columns asked about and what came back, so an empty answer can be told from an unasked one. */
  looked: Array<{ store: string; table: string; column: string; values: number; matched: number; error?: string }>;
  skipped: string[];
}

/**
 * A SQL identifier, quoted and verified.
 *
 * These come from the catalog — which strata read from the database itself — not from a
 * person, so this is a guard rather than a sanitiser. It is here because interpolating an
 * identifier into SQL is exactly the shape that becomes an injection the day the input
 * changes, and a guard that exists before that day is the only kind that helps.
 */
function ident(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) {
    throw new Error(`refusing an identifier that is not a plain name: ${name.slice(0, 40)}`);
  }
  return `"${name}"`;
}

/** The route inside a value: `/v1/x`, or the path of an absolute URL. */
export function routeOf(value: string): string | null {
  const v = value.trim();
  if (!v || v.length > 300) return null;
  const cut = (p: string): string => (p.split("?")[0] ?? p).split("#")[0] ?? p;
  // `//host/path` is protocol-relative — a URL, not a path on this estate. Reading it as one
  // fed the HOST into the segment comparison as if it were part of the route.
  if (v.startsWith("//")) {
    const m2 = /^\/\/[^/\s]+(\/[^\s?#]*)/.exec(v);
    return m2?.[1] ? cut(m2[1]) : null;
  }
  if (v.startsWith("/")) return cut(v);
  const m = /^https?:\/\/[^/\s]+(\/[^\s?#]*)/i.exec(v);
  return m?.[1] ? cut(m[1]) : null;
}

/**
 * Match a route found in data against the routes the index knows.
 *
 * Config values carry real ids where a route has a parameter — `/v1/riders/8821/logout`
 * against `/v1/riders/{param}/logout` — so the comparison is segment by segment, with a
 * parameter matching anything. Returns the endpoint only when exactly one matches: several
 * services serving the same path is the ambiguity this tool refuses everywhere else.
 */
export function matchRoute(
  path: string, endpoints: Array<{ repo: string; method: string; path: string }>,
): { repo: string; path: string; methods: string[] } | null {
  const want = path.replace(/\/+$/, "").split("/").filter(Boolean);
  if (!want.length) return null;

  const hits = endpoints.filter((e) => {
    const have = e.path.replace(/\/+$/, "").split("/").filter(Boolean);
    if (have.length !== want.length) return false;
    // At least one LITERAL segment has to line up. `/{param}` matches every one-segment URL
    // on the internet — it matched `webhook.site/c661fe42…` and claimed pidge_backend served
    // it. A route made entirely of parameters is not evidence of anything.
    let literals = 0;
    for (let i = 0; i < have.length; i++) {
      const seg = have[i]!;
      if (/^[{:]/.test(seg)) continue;
      if (seg !== want[i]) return false;
      literals++;
    }
    return literals > 0;
  });

  const repos = new Set(hits.map((h) => h.repo));
  const paths = new Set(hits.map((h) => h.path));
  // Two different ROUTES can both satisfy the comparison inside one repository — a literal
  // sibling and a parameterised one at the same depth, which is an ordinary REST shape:
  //   /v1/branches/{id}/employees/active   and   /v1/branches/{id}/employees/{employeeId}
  // Picking the alphabetically-first was a guess, and a guess here fabricates a dependency.
  // Refused for the same reason two repositories serving one path are refused.
  if (!hits.length || repos.size !== 1 || paths.size !== 1) return null;
  // The data holds a URL, not a verb. Claiming one method when several serve the path would
  // be inventing the half the row does not contain.
  return {
    repo: hits[0]!.repo,
    path: hits[0]!.path,
    methods: [...new Set(hits.map((h) => h.method))].sort(),
  };
}

/**
 * Field paths in a document that look like they hold a route.
 *
 * Exported because it is the heart of the Mongo side and the only part that can be tested
 * without a database. A configuration that dispatches almost always holds a LIST of actions
 * — `actions: [{ type: "api", options: { url } }]` — so arrays of objects are descended into,
 * which Mongo addresses by the field name itself, leaving the path unchanged.
 */
export function routeFields(doc: Record<string, unknown>, into = new Set<string>()): Set<string> {
  const walk = (o: Record<string, unknown>, prefix: string, depth: number): void => {
    if (depth > 3) return;
    for (const [k, v] of Object.entries(o)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (ROUTE_COLUMN.test(k) && typeof v === "string") { into.add(path); continue; }
      if (Array.isArray(v)) {
        for (const el of v.slice(0, 4)) {
          if (el && typeof el === "object" && !Array.isArray(el)) {
            walk(el as Record<string, unknown>, path, depth + 1);
          }
        }
        continue;
      }
      if (v && typeof v === "object") walk(v as Record<string, unknown>, path, depth + 1);
    }
  };
  walk(doc, "", 0);
  return into;
}

export interface DispatchOptions {
  env: Record<string, string>;
  allowProd?: boolean;
  only?: string[];
  onProgress?: (line: string) => void;
}


/**
 * Distinct values of one field, from Mongo.
 *
 * `distinct` rather than a scan: it is the operation the server is built for, it returns one
 * value per shape rather than one per document, and it cannot turn into an export. Bounded by
 * the same statement timeout as everything else, and a collection that cannot answer in time
 * is skipped rather than allowed to hold the read open.
 */
async function readMongoValues(
  store: string,
  cols: Array<{ schema: string; table: string; column: string }>,
  cfg: GraphConfig,
  opts: DispatchOptions,
  out: DispatchResult,
  record: (store: string, table: string, column: string, values: string[]) => number,
  say: (line: string) => void,
): Promise<void> {
  const ds = cfg.datastores.find((d) => d.name === store);
  const url = ds?.urlEnv ? opts.env[ds.urlEnv] : undefined;
  if (!url) { out.skipped.push(`${store}: no connection variable set`); return; }

  let MongoClient: new (u: string, o?: unknown) => {
    connect(): Promise<void>; close(): Promise<void>;
    db(): {
      collections(): Promise<Array<{ collectionName: string }>>;
      collection(n: string): {
        distinct(f: string, q: unknown, o: unknown): Promise<unknown[]>;
        find(q: unknown, o: unknown): { toArray(): Promise<Array<Record<string, unknown>>> };
      };
    };
  };
  try {
    ({ MongoClient } = await import("mongodb" as string) as never);
  } catch {
    out.skipped.push(`${store}: the mongodb driver is not installed`);
    return;
  }

  const client = new MongoClient(url, {
    serverSelectionTimeoutMS: LIMITS.connectMs,
    connectTimeoutMS: LIMITS.connectMs,
    readPreference: "secondaryPreferred",
    maxPoolSize: 1,
    appName: "strata-dispatch(read-only)",
  });
  try {
    await client.connect();
    const db = client.db();

    /**
     * Route-shaped fields, including NESTED ones.
     *
     * The schema reader records a document's top-level keys, and a configuration that names
     * an endpoint almost never keeps it there — it is `action.url` or `options.url`, one or
     * two levels down. Asking only about top-level fields found nothing in any real config
     * collection. A handful of documents per collection is enough to learn the shape.
     */
    const fields = new Map<string, Set<string>>();
    for (const c of cols) (fields.get(c.table) ?? fields.set(c.table, new Set()).get(c.table)!).add(c.column);
    try {
      for (const coll of await db.collections()) {
        const name = coll.collectionName;
        const docs = await db.collection(name)
          .find({}, { limit: 5, maxTimeMS: LIMITS.statementMs, sort: { $natural: -1 } })
          .toArray();
        const found = fields.get(name) ?? fields.set(name, new Set()).get(name)!;
        for (const d of docs) routeFields(d, found);
        if (!found.size) fields.delete(name);
      }
    } catch (err) {
      out.skipped.push(`${store}: could not sample document shapes — ${(err as Error).message.slice(0, 80)}`);
    }

    const asked: Array<{ schema: string; table: string; column: string }> = [];
    for (const [table, set] of fields) {
      for (const column of set) asked.push({ schema: "", table, column });
    }
    const until2 = Date.now() + LIMITS.totalMs;
    for (const c of asked) {
      if (Date.now() > until2) {
        out.skipped.push(`${store}: stopped at the ${LIMITS.totalMs / 1000}s ceiling`);
        break;
      }
      try {
        const values = await db.collection(c.table)
          .distinct(c.column, {}, { maxTimeMS: LIMITS.statementMs });
        const strings = values
          .filter((v): v is string => typeof v === "string")
          .slice(0, MAX_VALUES);
        record(store, c.table, c.column, strings);
      } catch (err) {
        out.looked.push({
          store, table: c.table, column: c.column, values: 0, matched: 0,
          error: (err as Error).message.slice(0, 120),
        });
      }
      await new Promise((r) => setTimeout(r, LIMITS.betweenMs));
    }
  } catch (err) {
    out.skipped.push(`${store}: ${(err as Error).message.slice(0, 120)}`);
  } finally {
    try { await client.close(); } catch { /* already closed */ }
  }
  say(`  ${store}: ${out.looked.filter((l) => l.store === store).length} field(s) asked`);
}


/** One TabSeparated field, with ClickHouse's escapes turned back into the characters. */
function untsv(field: string): string {
  return field.replace(/\\(.)/g, (_m, c: string) =>
    c === "t" ? "\t" : c === "n" ? "\n" : c === "r" ? "\r" : c === "0" ? "\0" : c);
}

/**
 * Distinct values from ClickHouse, over its HTTP interface.
 *
 * No driver, for the same reason the schema reader has none: a dependency for one query is a
 * dependency to pin and upgrade forever. The statement carries its own LIMIT and the request
 * carries `readonly=1`, so the server refuses anything that writes even if this file is wrong.
 */
async function readClickHouseValues(
  store: string,
  cols: Array<{ schema: string; table: string; column: string }>,
  cfg: GraphConfig,
  opts: DispatchOptions,
  out: DispatchResult,
  record: (store: string, table: string, column: string, values: string[]) => number,
): Promise<void> {
  const ds = cfg.datastores.find((d) => d.name === store);
  const raw = ds?.urlEnv ? opts.env[ds.urlEnv] : undefined;
  if (!raw) { out.skipped.push(`${store}: no connection variable set`); return; }

  const u = parseDsn(raw.replace(/^clickhouse:/, "http:"));
  const user = decodeURIComponent(u.username || "default");
  const pass = decodeURIComponent(u.password || "");
  u.username = ""; u.password = "";
  const until = Date.now() + LIMITS.totalMs;

  for (const c of cols) {
    if (Date.now() > until) {
      out.skipped.push(`${store}: stopped at the ${LIMITS.totalMs / 1000}s ceiling`);
      break;
    }
    const table = c.schema ? `${ident(c.schema)}.${ident(c.table)}` : ident(c.table);
    const sql = `SELECT DISTINCT ${ident(c.column)} AS v FROM ${table} ` +
      `WHERE ${ident(c.column)} IS NOT NULL LIMIT ${MAX_VALUES}`;
    assertReadOnlyStatement(sql);
    try {
      const res = await fetch(u.toString(), {
        method: "POST",
        headers: {
          "X-ClickHouse-User": user,
          ...(pass ? { "X-ClickHouse-Key": pass } : {}),
          "Content-Type": "text/plain",
        },
        // `readonly=1` is the server's own guarantee, not this file's.
        body: `${sql} SETTINGS readonly = 1 FORMAT TabSeparated`,
        signal: AbortSignal.timeout(LIMITS.statementMs),
      });
      if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 80)}`);
      // TabSeparated escapes the separators rather than quoting the field, so a value
      // holding a tab or a newline comes back as the two characters `\t` / `\n`. Reading it
      // raw reported a value that is not the one in the column.
      const values = (await res.text()).split("\n").filter((l) => l !== "").map(untsv);
      record(store, c.schema ? `${c.schema}.${c.table}` : c.table, c.column, values.slice(0, MAX_VALUES));
    } catch (err) {
      out.looked.push({
        store, table: `${c.schema}.${c.table}`, column: c.column, values: 0, matched: 0,
        error: (err as Error).message.slice(0, 120),
      });
    }
    await new Promise((r) => setTimeout(r, LIMITS.betweenMs));
  }
}

export async function readDispatch(
  cfg: GraphConfig, catalog: Catalog, g: SymbolGraph, opts: DispatchOptions,
): Promise<DispatchResult> {
  const say = opts.onProgress ?? (() => {});
  const out: DispatchResult = { version: 1, readAt: new Date().toISOString(), edges: [], looked: [], skipped: [] };
  const endpoints = g.endpoints.map((e) => ({ repo: e.repo, method: e.method, path: e.path }));

  // Candidate columns, from the schema strata already read. Nothing is connected to until
  // there is a reason to.
  const targets: Array<{ store: string; schema: string; table: string; column: string; engine: string }> = [];
  const mongoStores = new Set<string>();
  for (const [store, shape] of Object.entries(catalog.stores)) {
    if (opts.only?.length && !opts.only.includes(store)) continue;
    const ds = cfg.datastores.find((d) => d.name === store);
    if (!ds) continue;
    if (looksProduction(ds.env) && !opts.allowProd) {
      out.skipped.push(`${store}: production — pass --allow-prod to read values from it`);
      continue;
    }
    const engine = ds.engine.toLowerCase();
    const known = ["postgres", "postgresql", "mysql", "mariadb", "mongodb", "mongo", "clickhouse"];
    if (!known.includes(engine)) {
      out.skipped.push(`${store}: ${ds.engine} — no value reader for this engine yet`);
      continue;
    }
    for (const t of shape.tables) {
      for (const c of t.columns) {
        if (!ROUTE_COLUMN.test(c)) continue;
        targets.push({ store, schema: t.schema, table: t.table, column: c, engine });
      }
    }
    // Mongo is asked about even when the schema reader found no candidate.
    //
    // A document's route field is almost never top-level — it is `action.url`, one or two
    // levels down — and the schema reader records top-level keys only. Requiring a candidate
    // before connecting meant the nested discovery, which is the only thing that would FIND
    // one, could never run. The collection shapes are read from the documents themselves.
    if (engine === "mongodb" || engine === "mongo") {
      mongoStores.add(store);
    }
  }

  if (targets.length > MAX_COLUMNS) {
    out.skipped.push(`${targets.length} candidate column(s); reading the first ${MAX_COLUMNS}`);
    targets.length = MAX_COLUMNS;
  }

  const { Client } = await import("pg" as string) as {
    Client: new (o: unknown) => {
      connect(): Promise<void>; end(): Promise<void>;
      query<T>(q: string): Promise<{ rows: T[] }>;
    };
  };

  const byStore = new Map<string, typeof targets>();
  for (const t of targets) (byStore.get(t.store) ?? byStore.set(t.store, []).get(t.store)!).push(t);
  for (const store of mongoStores) if (!byStore.has(store)) byStore.set(store, []);

  const record = (
    store: string, table: string, column: string, values: string[],
  ): number => {
    let matched = 0;
    for (const value of values) {
      const route = routeOf(value);
      if (!route) continue;
      const hit = matchRoute(route, endpoints);
      if (!hit) continue;
      matched++;
      out.edges.push({
        store, table, column, value,
        methods: hit.methods, path: hit.path, repo: hit.repo,
      });
    }
    out.looked.push({ store, table, column, values: values.length, matched });
    if (matched) {
      say(`  ${table}.${column}: ${matched} of ${values.length} value(s) name a route this index serves`);
    }
    return matched;
  };

  for (const [store, cols] of byStore) {
    const dsEngine = (cfg.datastores.find((d) => d.name === store)?.engine ?? "").toLowerCase();
    /**
     * A ceiling on the whole datastore, as the schema reader has.
     *
     * Sixty columns each allowed to reach a fifteen-second statement timeout is fifteen
     * minutes against one server before this gives up — bounded, but not the discipline the
     * sibling module states and keeps.
     */
    const until = Date.now() + LIMITS.totalMs;
    if (mongoStores.has(store)) {
      await readMongoValues(store, cols, cfg, opts, out, record, say);
      continue;
    }
    if (dsEngine === "clickhouse") {
      await readClickHouseValues(store, cols, cfg, opts, out, record);
      continue;
    }
    const ds = cfg.datastores.find((d) => d.name === store);
    if (!ds?.urlEnv) { out.skipped.push(`${store}: no connection variable configured`); continue; }
    const url = opts.env[ds.urlEnv];
    if (!url) { out.skipped.push(`${store}: ${ds.urlEnv} is not set`); continue; }

    const client = new Client({
      connectionString: url,
      statement_timeout: LIMITS.statementMs,
      query_timeout: LIMITS.statementMs,
      connectionTimeoutMillis: LIMITS.connectMs,
      options: "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=15000",
      application_name: "strata-dispatch(read-only)",
    });
    try {
      await client.connect();
      await client.query("BEGIN READ ONLY");
      for (const c of cols) {
        if (Date.now() > until) {
          out.skipped.push(`${store}: stopped at the ${LIMITS.totalMs / 1000}s ceiling with ` +
            `${cols.length - out.looked.filter((l) => l.store === store).length} column(s) unread`);
          break;
        }
        const sql = `SELECT DISTINCT ${ident(c.column)} AS v FROM ${ident(c.schema)}.${ident(c.table)} ` +
          `WHERE ${ident(c.column)} IS NOT NULL LIMIT ${MAX_VALUES}`;
        // Read-only and a single statement, but allowed to read a business table — which is
        // the whole point here, and exactly what the schema reader's guard forbids.
        assertReadOnlyStatement(sql);
        if (!/\bLIMIT\s+\d+\s*$/i.test(sql)) throw new Error("refusing an unbounded value read");
        try {
          // A savepoint per column. Postgres aborts the whole transaction on any error, so
          // ONE unreadable column - a foreign table whose server is down, a permission - made
          // every column after it fail with "current transaction is aborted". Half the
          // answers went missing and the reason named the wrong column.
          await client.query("SAVEPOINT one_column");
          const r = await client.query<{ v: unknown }>(sql);
          await client.query("RELEASE SAVEPOINT one_column");
          record(store, `${c.schema}.${c.table}`, c.column,
            r.rows.map((row) => (typeof row.v === "string" ? row.v : String(row.v ?? ""))));
        } catch (err) {
          try { await client.query("ROLLBACK TO SAVEPOINT one_column"); } catch { /* gone */ }
          out.looked.push({
            store, table: `${c.schema}.${c.table}`, column: c.column, values: 0, matched: 0,
            error: (err as Error).message.slice(0, 120),
          });
        }
        await new Promise((r) => setTimeout(r, LIMITS.betweenMs));
      }
      await client.query("COMMIT");
    } catch (err) {
      out.skipped.push(`${store}: ${(err as Error).message.slice(0, 120)}`);
    } finally {
      try { await client.end(); } catch { /* already closed */ }
    }
  }
  return out;
}
