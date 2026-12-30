import { extname } from "node:path";
import { listTree, readBlobs, resolveRefs } from "./git.js";
import { PARSEABLE_EXTENSIONS } from "./languages.js";

/**
 * What accesses does this organisation's code actually need?
 *
 * Nobody can write a complete `.env` from memory, and a tool that ships a guessed template is
 * worse than none: the reader fills in the three names they recognise and assumes the rest do
 * not apply. So the template is DISCOVERED — every environment variable the code reads, with
 * the file and line that reads it, so each line in `.env` can be traced to the code that wants
 * it.
 *
 * Deployment manifests are scanned alongside source, and they are the richer source. Code says
 * `process.env.DB_URL`; the manifests say which secret actually backs it, in every environment,
 * including for services whose source nobody has cloned.
 *
 * Values are never read, only NAMES. Nothing here can emit a credential, because nothing here
 * has one.
 */

export interface DiscoveredVar {
  name: string;
  /** Best guess at the datastore behind it, when the name implies one. */
  engine?: string;
  /** "datastore" vars are what the catalog step needs; the rest are recorded, not required. */
  kind: "datastore" | "other";
  /** Where it was seen — `repo/path:line`, capped for readability. */
  sites: string[];
  count: number;
}

// Code extensions come from the language table; a few extras are read ONLY for environment
// variable names, which needs no parser — a Go or Ruby service still declares its database URL
// somewhere, and refusing to look because there is no extractor would hide a real access.
const CODE = new Set([...PARSEABLE_EXTENSIONS, ".go", ".rb", ".java", ".kt", ".cs", ".php"]);
const MANIFEST = new Set([".yaml", ".yml", ".tpl", ".env", ".example", ".tf"]);

/** How the common runtimes spell "read an environment variable". */
const READERS: RegExp[] = [
  /process\.env\.([A-Z][A-Z0-9_]{2,})/g,
  /process\.env\[\s*['"`]([A-Z][A-Z0-9_]{2,})['"`]\s*\]/g,
  // Nest/Spring style: configService.get<string>('DB_URL')
  /\.get(?:OrThrow)?\s*(?:<[^>]*>)?\s*\(\s*['"`]([A-Z][A-Z0-9_]{2,})['"`]/g,
  /os\.environ(?:\.get)?\s*[[(]\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
  /os\.getenv\s*\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
  /System\.getenv\s*\(\s*"([A-Z][A-Z0-9_]{2,})"/g,
  /ENV\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/g,
];

/** How deployment manifests name one. */
const MANIFEST_READERS: RegExp[] = [
  // `- name: DB_URL` in a container env list, and `key: DB_URL` in a secretKeyRef.
  /^\s*-?\s*name:\s*["']?([A-Z][A-Z0-9_]{2,})["']?\s*$/gm,
  /^\s*key:\s*["']?([A-Z][A-Z0-9_]{2,})["']?\s*$/gm,
  // Plain `.env` / `.env.example` lines, value ignored.
  /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=/gm,
  // Helm templating: {{ .Values.env.DB_URL }}
  /\{\{[^}]*\.([A-Z][A-Z0-9_]{2,})\s*[}|]/g,
];

/**
 * Which datastore a variable name implies.
 *
 * Deliberately conservative: a name has to carry BOTH an engine word and a connection word
 * before it is called a datastore. `MONGO_SLAVE_URL` qualifies; `MONGO_TIMEOUT_MS` does not,
 * and listing it as an access to fill in would be noise the reader has to dismiss.
 */
const ENGINES: Array<[RegExp, string]> = [
  [/\b(POSTGRES|POSTGRESQL|PGSQL|^PG_|_PG_)/, "postgres"],
  [/\b(MYSQL|MARIADB)/, "mysql"],
  [/\b(MONGO|MONGODB)/, "mongodb"],
  [/\b(CLICKHOUSE|^CH_|_CH_)/, "clickhouse"],
  [/\b(BIGQUERY|^BQ_|_BQ_)/, "bigquery"],
  [/\b(SNOWFLAKE)/, "snowflake"],
  [/\b(REDIS)/, "redis"],
  [/\b(ELASTIC|OPENSEARCH)/, "elasticsearch"],
  [/\b(TIMESCALE|TSDB)/, "postgres"],
  [/\b(SQLITE|SQLITE3)/, "sqlite"],
  [/\b(SQLSERVER|MSSQL|AZURESQL)/, "sqlserver"],
  [/\b(CASSANDRA|SCYLLA)/, "cassandra"],
  [/\b(DYNAMO|DYNAMODB)/, "dynamodb"],
  [/\b(ORACLE)/, "oracle"],
];
/**
 * A connection variable ENDS with a connection word.
 *
 * Merely containing one is far too loose: `CLICKHOUSE_DATABASE` names a database, not a way to
 * reach it, and `MONGO_CONNECT_TIMEOUT_MS` is a timeout. Both were being presented as accesses
 * to fill in — noise the reader has to recognise and dismiss, which is exactly what makes a
 * generated file get ignored.
 */
/**
 * Suffixes that mean "this variable holds a connection".
 *
 * One list, used both to CLASSIFY a variable and to trim the suffix off when naming the
 * datastore. They used to be two lists that disagreed — `CONN` and `STRING` were trimmed but
 * never recognised — so `ORDERS_CONN` was filed away as miscellaneous instead of being
 * offered as a datastore to configure.
 */
const CONNECTION_SUFFIXES = ["URL", "URI", "DSN", "CONNECTION_STRING", "CONNECTION", "CONN", "ENDPOINT", "STRING"];
const CONNECTION = new RegExp(`(_|^)(${CONNECTION_SUFFIXES.join("|")})$`);

/**
 * A bare host is NOT a connection string.
 *
 * `PG_HOST=10.0.0.4` cannot be handed to a driver: there is no port, no database, no
 * credentials. Generating a datastore entry for one produces a configuration that can never
 * work and that the reader has to recognise and delete — which teaches them the generated file
 * is not to be trusted. The variable is still listed in `.env` under what was found; it just
 * does not become a datastore on its own.
 */
const HOST_ONLY = /(_|^)(HOST|HOSTS|HOSTNAME)$/;

/**
 * A setting ABOUT a connection is not a connection.
 *
 * `DB_MAX_CONNECTION=10` ends in CONNECTION and names a DB, so it classified as a datastore —
 * and the generated config then asked the reader to fill a "connection string" whose value is
 * the number ten. Pool sizes, limits and timeouts carry one of these words; a real DSN never
 * does (`READ_DB_URL`, `MONGO_DB_URI` stay untouched).
 */
const TUNING = /(_|^)(MAX|MIN|POOL|COUNT|LIMIT|SIZE|TIMEOUT|TTL|IDLE|RETRY|RETRIES)(_|$)/;

function classify(name: string): { kind: DiscoveredVar["kind"]; engine?: string } {
  if (HOST_ONLY.test(name) || TUNING.test(name)) {
    for (const [re, engine] of ENGINES) if (re.test(name)) return { kind: "other", engine };
    return { kind: "other" };
  }
  for (const [re, engine] of ENGINES) {
    if (re.test(name)) {
      // Redis is a cache, not a schema source — recorded, but not something the catalog step
      // can read tables from, so it is not presented as a required access.
      if (CONNECTION.test(name) && engine !== "redis") return { kind: "datastore", engine };
      return { kind: "other", engine };
    }
  }
  // No engine word, but the name says database and connection — `ORDERS_DB_URL`, `MAIN_DSN`.
  // Still a datastore the reader has to fill in; the engine is worked out from the URL scheme
  // when it is used, not guessed from the name.
  if (CONNECTION.test(name) && /(^|_)(DB|DATABASE|SQL)(_|$)/.test(name)) return { kind: "datastore" };
  return { kind: "other" };
}

export interface DiscoverTarget {
  repo: string;
  dir: string;
  /** Refs to read. The default branch alone is enough — env names are stable across branches. */
  refs: string[];
}

/**
 * Scan repos for the environment variables they read.
 *
 * One ref per repo by design: environment variable names barely differ between branches, and
 * reading three refs to find the same names triples the work for no new fact.
 */
export async function discoverEnv(
  targets: DiscoverTarget[], onProgress: (line: string) => void = () => {},
): Promise<DiscoveredVar[]> {
  const found = new Map<string, DiscoveredVar>();

  const note = (name: string, where: string) => {
    const existing = found.get(name);
    if (existing) {
      existing.count++;
      if (existing.sites.length < 4 && !existing.sites.includes(where)) existing.sites.push(where);
      return;
    }
    found.set(name, { name, ...classify(name), sites: [where], count: 1 });
  };

  for (const t of targets) {
    const { found: refs } = await resolveRefs(t.dir, t.refs);
    const ref = refs[0];
    if (!ref) { onProgress(`  ${t.repo}: no readable ref — skipped`); continue; }

    const tree = (await listTree(t.dir, ref.sha)).filter((e) => {
      const ext = extname(e.path);
      if (/node_modules\/|\/dist\/|\/vendor\/|\.min\./.test(e.path)) return false;
      return CODE.has(ext) || MANIFEST.has(ext) || /(^|\/)\.env/.test(e.path);
    });

    const byBlob = new Map<string, string>();
    for (const e of tree) if (!byBlob.has(e.blob)) byBlob.set(e.blob, e.path);
    const contents = await readBlobs(t.dir, [...byBlob.keys()]);

    let hits = 0;
    for (const [blob, path] of byBlob) {
      const src = contents.get(blob);
      if (!src) continue;
      const isManifest = MANIFEST.has(extname(path)) || /(^|\/)\.env/.test(path);
      for (const re of isManifest ? MANIFEST_READERS : READERS) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src))) {
          const name = m[1];
          if (!name || name.length > 64) continue;
          const line = src.slice(0, m.index).split("\n").length;
          note(name, `${t.repo}/${path}:${line}`);
          hits++;
        }
      }
    }
    onProgress(`  ${t.repo}: ${hits} reference(s) across ${byBlob.size} file(s)`);
  }

  // Datastores first — they are the ones the reader must act on — then by how widely used.
  return [...found.values()].sort((a, b) =>
    (a.kind === b.kind ? 0 : a.kind === "datastore" ? -1 : 1) || b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Render a `.env` template.
 *
 * Every line says where the name came from, because an access request without a reason gets
 * guessed at or skipped. Existing values are preserved verbatim on a re-run: this file is
 * where someone's credentials live, and a tool that overwrites it once will not be run twice.
 */
export function renderEnv(vars: DiscoveredVar[], existing = "", required: string[] = []): string {
  const have = new Map<string, string>();
  for (const line of existing.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m?.[1]) have.set(m[1], m[2] ?? "");
  }

  const out: string[] = [
    "# Written by `strata init`. Names were read from your own code and deployment manifests;",
    "# the file and line beside each one is where it is used.",
    "#",
    "# Nothing here is sent anywhere. The index stores NO credentials — the builder uses these",
    "# to read schema, and what it writes down is table and column names only.",
    "",
  ];

  const section = (title: string, note: string, rows: DiscoveredVar[]) => {
    if (!rows.length) return;
    out.push(`# ${"-".repeat(74)}`, `# ${title}`, `# ${note}`, `# ${"-".repeat(74)}`, "");
    for (const v of rows) {
      out.push(`# ${v.sites.slice(0, 2).join("  ")}${v.count > 2 ? `  (+${v.count - 2} more)` : ""}`);
      out.push(`${v.name}=${have.get(v.name) ?? ""}`);
      out.push("");
    }
  };

  const req = vars.filter((v) => required.includes(v.name));
  const stores = vars.filter((v) => v.kind === "datastore" && !required.includes(v.name));
  const rest = vars.filter((v) => v.kind !== "datastore" && !required.includes(v.name));

  section("REQUIRED — indexing cannot start without these", "Repository access.", req);
  section("DATASTORES — fill in what you want schema-aware answers for",
    "Read-only credentials are enough; only the catalog is read, never row data.", stores);
  section("ALSO FOUND — recorded for completeness, not needed to index",
    "Left here so the list is the whole truth rather than a filtered view.", rest);

  // Anything the reader added by hand that we did not discover must survive.
  const known = new Set(vars.map((v) => v.name));
  const extra = [...have.entries()].filter(([k]) => !known.has(k));
  if (extra.length) {
    out.push(`# ${"-".repeat(74)}`, "# YOURS — added by hand, kept as-is", `# ${"-".repeat(74)}`, "");
    for (const [k, v] of extra) out.push(`${k}=${v}`, "");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** Read a `.env` file into a map, without exporting anything into this process. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m?.[1]) continue;
    let v = (m[2] ?? "").trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}


/**
 * Turn discovered variables into datastore entries for `graph.yml`.
 *
 * Without this the discovery is decorative: `init` finds that the code reads `ORDERS_DB_URL`,
 * writes it into `.env` for someone to fill, and then nothing ever uses it because no
 * datastore was configured. The person is left to work out, from nothing, that they must hand-
 * write a `datastores:` block whose shape is documented nowhere they have looked.
 *
 * The engine comes from the variable NAME, which is the only evidence available before a
 * connection is made. Where the name does not say, the entry is still written with the engine
 * left for a human — a stated unknown that can be corrected in one word, rather than a silent
 * omission that has to be discovered.
 */
export function datastoreEntries(vars: DiscoveredVar[]): Array<{
  name: string; engine: string; env: string; urlEnv: string;
}> {
  const out: Array<{ name: string; engine: string; env: string; urlEnv: string }> = [];
  const seen = new Set<string>();

  for (const v of vars) {
    if (v.kind !== "datastore") continue;
    const engine = v.engine ?? "unknown";

    // `PG_DEV_URL` -> `pg-dev`; `CLICKHOUSE_URL` -> `clickhouse`. A readable handle, derived
    // rather than invented, so the entry can be matched to the variable at a glance.
    const base = v.name
      .replace(new RegExp(`_(${CONNECTION_SUFFIXES.join("|")})$`, "i"), "")
      .toLowerCase().replace(/_/g, "-");
    let name = base;
    for (let i = 2; seen.has(name); i++) name = `${base}-${i}`;
    seen.add(name);

    // An environment named in the variable is worth keeping: a schema differs between dev and
    // prod, and a column that exists in one and not the other is exactly the surprise worth
    // catching.
    const env = /(^|[_-])(dev|development)([_-]|$)/i.test(v.name) ? "dev"
      : /(^|[_-])(stg|staging)([_-]|$)/i.test(v.name) ? "staging"
      : /(^|[_-])(prod|production)([_-]|$)/i.test(v.name) ? "prod"
      : "unknown";

    out.push({ name, engine, env, urlEnv: v.name });
  }
  return out;
}
