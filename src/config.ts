import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, isAbsolute, join } from "node:path";
import { parse } from "yaml";

/**
 * What the tool is told about an organisation, and nothing it assumes.
 *
 * Every heuristic that makes one company's graph good is an assumption about that company.
 * `dev_v1` is a Pidge branch name; `<server>.<schema>.<table>` is one Debezium convention among
 * several; `@pidge/*` is one workspace prefix. In a tool meant to run anywhere, each of those
 * has to be STATED here rather than compiled in — otherwise the first organisation it meets
 * that does things differently gets silently wrong answers, which is the failure this whole
 * design exists to avoid.
 *
 * Credentials never appear in this file. They come from the environment, named here only by
 * the variable that holds them, so a config can be committed to a repo without thought.
 */

export interface RepoConfig {
  /** Directory name and the name used in queries. */
  name: string;
  /**
   * The deployable apps inside this repo, for an estate whose layout the detectors do not
   * recognise. Most repos never set this: apps/, cmd/ and JVM modules are detected from the
   * ref's file list. An override is total — detection is skipped entirely.
   */
  apps?: Array<{ name: string; dir: string }>;
  /** Where the clone is. Relative paths resolve against `root`. */
  path?: string;
  /**
   * The refs to index, most authoritative first.
   *
   * Order matters: the first ref is what "does this exist in production" is answered against
   * when a query does not say. Listing only `master` reproduces exactly the gap that makes a
   * single-ref index dangerous — code on a dev branch reads as absent rather than as elsewhere.
   */
  refs?: string[];
  /** Skipped entirely. Vendored trees and generated output belong here. */
  exclude?: string[];
}

export interface DatastoreConfig {
  name: string;
  /** postgres | mysql | clickhouse | mongodb | bigquery */
  engine: string;
  /**
   * Environment this datastore IS, e.g. "dev" or "prod". Schemas drift between them, and a
   * column that exists in one and not the other is exactly the kind of surprise worth catching.
   */
  env: string;
  /** The env var holding the connection string. Never the value itself. */
  urlEnv?: string;
  /**
   * Env vars holding the credentials, when they are kept apart from the URL.
   *
   * Common enough to need first-class support: a ClickHouse endpoint is often configured as a
   * bare `http://host:8123` with user and password supplied separately, and forcing them into
   * the URL means rewriting a working deployment convention to suit this tool.
   */
  userEnv?: string;
  passwordEnv?: string;
  /** Collections/tables to sample for shape, where the engine has no schema (Mongo). */
  sample?: number;
}

export interface GraphConfig {
  organisation: string;
  /** Base for relative repo paths. Defaults to the config file's directory. */
  root: string;
  /** Default refs for a repo that names none. */
  refs: string[];
  /**
   * How THIS organisation names its long-lived branches, as regular expressions.
   *
   * Asked rather than guessed, because the convention is organisational and unguessable from
   * outside: one estate's integration branch is `develop`, another's is `dev_v16`, and in a
   * third the higher version number is the dead one. A built-in heuristic gets most of them
   * and silently mis-picks the rest — and a mis-picked branch produces an index that answers
   * confidently about code nobody runs.
   */
  branchPatterns?: { production?: string; integration?: string };
  /**
   * Where the team's own notes live. Defaults to `strata-notes.yml` beside this config.
   *
   * Configurable because the knowledge belongs to the organisation, not to the tool: some
   * teams will want it in a docs repository or behind different review rules than the graph
   * config itself.
   */
  notes?: string;
  /**
   * Where production's own account of itself can be asked — any Prometheus-compatible API
   * serving OpenTelemetry span metrics. `strata observed` compares it with the graph: a
   * service or route production ran that the index does not know is a blind spot found by
   * evidence rather than imagination. Header values may name env vars ($GRAFANA_TOKEN); a
   * token never belongs in this file.
   */
  telemetry?: { prometheus: string; headers?: Record<string, string> };
  repos: RepoConfig[];
  datastores: DatastoreConfig[];
  patterns: {
    /**
     * How this organisation's CDC topics are named, as a template.
     * `{server}`, `{schema}`, `{table}` are substituted.
     */
    cdcTopic?: string;
    /** Internal package prefixes, e.g. "@pidge/" — used to tell internal deps from third-party. */
    internalPackages: string[];
    /** File globs never parsed, on top of each repo's own excludes. */
    exclude: string[];
    /**
     * Which repository answers a given base-URL environment variable —
     * `ALLOCATION_SERVICE_URL: allocation`.
     *
     * Configuration rather than inference, because it is an organisational fact: the variable
     * name is chosen by whoever wrote the deployment, and nothing in the calling code reveals
     * which service responds. Without it, a call whose path several services serve is reported
     * as ambiguous instead of being attributed to one of them at random.
     */
    serviceUrls?: Record<string, string>;
    /**
     * Deployed app name -> the repository it is built from.
     *
     * The deployment names apps and container images; the index names repositories; the two
     * agree only by convention and often not at all — `bop` is built from `pidge_backend`,
     * `data-pipeline` from `pidge-data-pipeline`. Inferring it from a near-match would put a
     * service in an environment it does not run in, so it is DECLARED. `strata status` lists
     * the near-misses it can see, as suggestions, and applies none of them.
     */
    deployAliases?: Record<string, string>;
  };
  /**
   * Where the datastore credentials live, when they are not in a `.env` beside this file.
   *
   * Without it, `strata catalog` has to be given `--env` every time, and a run that forgets
   * reads nothing — which previously overwrote a complete schema with an empty one.
   * Relative to this config file.
   */
  envFile?: string;
  /** Where the index is written. Relative to `root`. */
  out: string;
  /**
   * Golden queries — facts about this organisation that are known to be true, checked against
   * every rebuild by `strata check`.
   *
   * An index can degrade silently: a parser change, a repo that stopped being fetched, a
   * renamed branch, and the answers get quieter rather than wrong-looking. Nothing complains,
   * because "no usages found" is a valid-looking result. These are the canaries — each one is
   * a question somebody already answered the hard way, so a build that stops answering it has
   * regressed no matter what the totals say.
   */
  checks: Check[];
}

export interface Check {
  /** What this proves, in one line — printed on failure. */
  name: string;
  /** `rider_attendances` or `rider_attendances.login_time_real`. */
  subject: string;
  /** Repos that MUST appear in the blast radius. */
  expectRepos?: string[];
  /** Repos that must NOT appear. */
  rejectRepos?: string[];
  /** The subject must not resolve to a table ANYWHERE — for names that are not tables at all. */
  expectNowhere?: boolean;
  /** The strongest edge expected, e.g. WRITES. */
  expectKind?: string;
  /** Minimum number of sites, to catch a parser that quietly stops matching. */
  minSites?: number;
}

/** Warned once per process, not once per loadConfig — tests and CLIs call this repeatedly. */
const warnedExcludes = new Set<string>();

const DEFAULT_EXCLUDE = [
  "node_modules/", "dist/", "build/", ".next/", "coverage/",
  // Root-anchored (the leading slash): Go and PHP vendor their dependencies into a top-level
  // vendor/, and Rust/Maven build into a top-level target/ — but "vendor" is also an ordinary
  // DOMAIN word, and matching it anywhere deleted dd-int-backbone's src/vendor/ controllers:
  // every /channel/vendor route production serves read as a blind spot because the reader had
  // silently never seen the file.
  "/vendor/", "__pycache__/", ".venv/", "/target/",
  // Minified and generated output parses slowly and tells you nothing.
  ".min.js", ".bundle.js", ".d.ts", ".pb.go",
];

/** Read and normalise `graph.yml`. Throws with a usable message rather than a stack. */
export function loadConfig(file: string): GraphConfig {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`no config at ${path} — write a graph.yml, or pass --config`);

  let raw: Record<string, unknown>;
  try {
    raw = (parse(readFileSync(path, "utf8")) ?? {}) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`${path} is not valid YAML: ${String((err as Error).message).slice(0, 200)}`);
  }

  const root = typeof raw.root === "string"
    ? (isAbsolute(raw.root) ? raw.root : resolve(dirname(path), raw.root))
    : dirname(path);

  const refs = asStrings(raw.refs);
  if (!refs.length) {
    throw new Error(
      `${path} lists no \`refs\`. Name the branches to index — at least the production one and ` +
      `each live integration branch. A single-ref index reports code on other branches as absent.`,
    );
  }

  const repos = asArray(raw.repos).map((r, i) => {
    const o = typeof r === "string" ? { name: r } : (r as Record<string, unknown>);
    const name = typeof o.name === "string" ? o.name : "";
    if (!name) throw new Error(`${path}: repos[${i}] has no name`);
    const own = asStrings(o.refs);
    return {
      name,
      ...(typeof o.path === "string" ? { path: o.path } : {}),
      refs: own.length ? own : refs,
      exclude: asStrings(o.exclude),
    } satisfies RepoConfig;
  });
  // An empty repo list is not fatal here. `strata catalog` reads databases and needs no repos
  // at all, and refusing to load the config would make the schema unreadable until the code
  // index exists — an ordering nobody asked for. Commands that genuinely need repos say so.
  if (!repos.length && !process.env.STRATA_ALLOW_EMPTY_REPOS) {
    // Deliberately a warning, not a throw: see above.
  }

  const datastores = asArray(raw.datastores).map((d, i) => {
    const o = (d ?? {}) as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name : "";
    const engine = typeof o.engine === "string" ? o.engine : "";
    if (!name || !engine) throw new Error(`${path}: datastores[${i}] needs a name and an engine`);
    return {
      name, engine,
      env: typeof o.env === "string" ? o.env : "unknown",
      ...(typeof o.urlEnv === "string" ? { urlEnv: o.urlEnv } : {}),
      ...(typeof o.userEnv === "string" ? { userEnv: o.userEnv } : {}),
      ...(typeof o.passwordEnv === "string" ? { passwordEnv: o.passwordEnv } : {}),
      ...(typeof o.sample === "number" ? { sample: o.sample } : {}),
    } satisfies DatastoreConfig;
  });

  const p = (raw.patterns ?? {}) as Record<string, unknown>;
  return {
    organisation: typeof raw.organisation === "string" ? raw.organisation : "unnamed",
    root,
    refs,
    repos,
    datastores,
    patterns: {
      ...(typeof p.cdcTopic === "string" ? { cdcTopic: p.cdcTopic } : {}),
      internalPackages: asStrings(p.internalPackages),
      ...(p.serviceUrls && typeof p.serviceUrls === "object"
        ? { serviceUrls: Object.fromEntries(
            Object.entries(p.serviceUrls as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }
        : {}),
      ...(p.deployAliases && typeof p.deployAliases === "object"
        ? { deployAliases: Object.fromEntries(
            Object.entries(p.deployAliases as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }
        : {}),
      exclude: [...DEFAULT_EXCLUDE, ...asStrings(p.exclude).map((ex) => {
        // A bare vendor/ or target/ matches ANYWHERE, which is how src/vendor/ application
        // code got silently deleted. Configs written before the root-anchor rule keep
        // working, loudly.
        if ((ex === "vendor/" || ex === "target/") && !warnedExcludes.has(ex)) {
          warnedExcludes.add(ex);
          console.error(`graph.yml: exclude "${ex}" matches anywhere — src/${ex} application `
            + `code would be silently skipped. Use "/${ex}" to anchor it to the repo root; `
            + `treating it as "/${ex}".`);
          return `/${ex}`;
        }
        if (ex === "vendor/" || ex === "target/") return `/${ex}`;
        return ex;
      })],
    },
    ...(typeof raw.envFile === "string" ? { envFile: raw.envFile } : {}),
    ...(typeof raw.notes === "string" ? { notes: raw.notes } : {}),
    ...(raw.telemetry && typeof raw.telemetry === "object"
      && typeof (raw.telemetry as Record<string, unknown>).prometheus === "string"
      ? { telemetry: {
          prometheus: String((raw.telemetry as Record<string, unknown>).prometheus),
          ...(((raw.telemetry as Record<string, unknown>).headers
              && typeof (raw.telemetry as Record<string, unknown>).headers === "object")
            ? { headers: Object.fromEntries(Object.entries(
                (raw.telemetry as Record<string, unknown>).headers as Record<string, unknown>)
                .map(([k, v]) => [k, String(v)])) }
            : {}),
        } }
      : {}),
    out: typeof raw.out === "string" ? raw.out : ".strata",
    ...(raw.branchPatterns && typeof raw.branchPatterns === "object"
      ? { branchPatterns: {
          ...(typeof (raw.branchPatterns as Record<string, unknown>).production === "string"
            ? { production: String((raw.branchPatterns as Record<string, unknown>).production) } : {}),
          ...(typeof (raw.branchPatterns as Record<string, unknown>).integration === "string"
            ? { integration: String((raw.branchPatterns as Record<string, unknown>).integration) } : {}),
        } }
      : {}),
    checks: asArray(raw.checks).map((c) => {
      const o = (c ?? {}) as Record<string, unknown>;
      return {
        name: String(o.name ?? o.subject ?? "unnamed"),
        subject: String(o.subject ?? ""),
        ...(o.expectRepos ? { expectRepos: asStrings(o.expectRepos) } : {}),
        ...(o.rejectRepos ? { rejectRepos: asStrings(o.rejectRepos) } : {}),
        ...(o.expectNowhere === true ? { expectNowhere: true } : {}),
        ...(typeof o.expectKind === "string" ? { expectKind: o.expectKind } : {}),
        ...(typeof o.minSites === "number" ? { minSites: o.minSites } : {}),
      } satisfies Check;
    }),
  };
}

/**
 * Where this machine remembers its graph lives.
 *
 * A cross-repo index is used from OTHER repositories by definition, so a config path resolved
 * against the current directory is wrong almost every time it matters: `strata blast` run from
 * a service repo would say "no graph.yml here, run init" when a perfectly good index exists.
 */
export function pointerPath(): string {
  return resolve(homedir(), ".strata", "config-path");
}

/** Remember this config as the default, so later commands work from anywhere. */
export function rememberConfig(configPath: string): void {
  const p = pointerPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, resolve(configPath));
}

/**
 * Find the config, in the order that surprises a reader least:
 *
 *   1. `--config`, because an explicit answer always wins.
 *   2. `STRATA_CONFIG`, for CI and for anyone running several estates.
 *   3. `graph.yml` in this directory or any parent — the git-style search, so a workspace that
 *      contains its own graph is found without configuration.
 *   4. The last one `init` or `build` used on this machine.
 *
 * Returns "" when nothing is found, so the caller can print its own guidance.
 */
export type ConfigSource = "flag" | "env" | "search" | "remembered" | "none";

export function findConfigWithSource(explicit?: string): { path: string; source: ConfigSource } {
  if (explicit) return { path: resolve(explicit), source: "flag" };
  const fromEnv = process.env.STRATA_CONFIG;
  if (fromEnv && existsSync(fromEnv)) return { path: resolve(fromEnv), source: "env" };

  let dir = process.cwd();
  for (;;) {
    const candidate = join(dir, "graph.yml");
    if (existsSync(candidate)) return { path: candidate, source: "search" };
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }

  const pointer = pointerPath();
  if (existsSync(pointer)) {
    const remembered = readFileSync(pointer, "utf8").trim();
    if (remembered && existsSync(remembered)) return { path: remembered, source: "remembered" };
  }
  return { path: "", source: "none" };
}

export function findConfig(explicit?: string): string {
  return findConfigWithSource(explicit).path;
}

/** Absolute path to a repo's clone. */
export function repoPath(cfg: GraphConfig, repo: RepoConfig): string {
  const p = repo.path ?? repo.name;
  return isAbsolute(p) ? p : resolve(cfg.root, p);
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asStrings(v: unknown): string[] {
  return asArray(v).filter((x): x is string => typeof x === "string" && x.trim() !== "");
}
