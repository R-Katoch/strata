import { assertReadOnlyStatement, LIMITS, looksProduction } from "./catalog.js";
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
  if (v.startsWith("/")) return v.split("?")[0] ?? null;
  const m = /^https?:\/\/[^/\s]+(\/[^\s?]*)/.exec(v);
  return m?.[1] ?? null;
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
  if (!hits.length || repos.size !== 1) return null;
  // The data holds a URL, not a verb. Claiming one method when several serve the path would
  // be inventing the half the row does not contain.
  const paths = new Set(hits.map((h) => h.path));
  return {
    repo: hits[0]!.repo,
    path: paths.size === 1 ? hits[0]!.path : [...paths].sort()[0]!,
    methods: [...new Set(hits.map((h) => h.method))].sort(),
  };
}

export interface DispatchOptions {
  env: Record<string, string>;
  allowProd?: boolean;
  only?: string[];
  onProgress?: (line: string) => void;
}

export async function readDispatch(
  cfg: GraphConfig, catalog: Catalog, g: SymbolGraph, opts: DispatchOptions,
): Promise<DispatchResult> {
  const say = opts.onProgress ?? (() => {});
  const out: DispatchResult = { version: 1, readAt: new Date().toISOString(), edges: [], looked: [], skipped: [] };
  const endpoints = g.endpoints.map((e) => ({ repo: e.repo, method: e.method, path: e.path }));

  // Candidate columns, from the schema strata already read. Nothing is connected to until
  // there is a reason to.
  const targets: Array<{ store: string; schema: string; table: string; column: string }> = [];
  for (const [store, shape] of Object.entries(catalog.stores)) {
    if (opts.only?.length && !opts.only.includes(store)) continue;
    const ds = cfg.datastores.find((d) => d.name === store);
    if (!ds) continue;
    if (looksProduction(ds.env) && !opts.allowProd) {
      out.skipped.push(`${store}: production — pass --allow-prod to read values from it`);
      continue;
    }
    if (ds.engine.toLowerCase() !== "postgres" && ds.engine.toLowerCase() !== "postgresql") {
      out.skipped.push(`${store}: ${ds.engine} — values are read from Postgres only so far`);
      continue;
    }
    for (const t of shape.tables) {
      for (const c of t.columns) {
        if (!ROUTE_COLUMN.test(c)) continue;
        targets.push({ store, schema: t.schema, table: t.table, column: c });
      }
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

  for (const [store, cols] of byStore) {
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
        const sql = `SELECT DISTINCT ${ident(c.column)} AS v FROM ${ident(c.schema)}.${ident(c.table)} ` +
          `WHERE ${ident(c.column)} IS NOT NULL LIMIT ${MAX_VALUES}`;
        // Read-only and a single statement, but allowed to read a business table — which is
        // the whole point here, and exactly what the schema reader's guard forbids.
        assertReadOnlyStatement(sql);
        if (!/\bLIMIT\s+\d+\s*$/i.test(sql)) throw new Error("refusing an unbounded value read");
        try {
          const r = await client.query<{ v: unknown }>(sql);
          let matched = 0;
          for (const row of r.rows) {
            const value = typeof row.v === "string" ? row.v : String(row.v ?? "");
            const route = routeOf(value);
            if (!route) continue;
            const hit = matchRoute(route, endpoints);
            if (!hit) continue;
            matched++;
            out.edges.push({
              store, table: `${c.schema}.${c.table}`, column: c.column, value,
              methods: hit.methods, path: hit.path, repo: hit.repo,
            });
          }
          out.looked.push({ store, table: `${c.schema}.${c.table}`, column: c.column, values: r.rows.length, matched });
          if (matched) say(`  ${c.schema}.${c.table}.${c.column}: ${matched} of ${r.rows.length} value(s) name a route this index serves`);
        } catch (err) {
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
