import type { DeployFacts } from "./deploy.js";
/**
 * How a piece of code touches a column, ordered by how much a change to it hurts.
 *
 * Defined with the model rather than with the parser: the ranking is what every query sorts
 * by and what every reader interprets, so it belongs where the data is described. The parser
 * produces these; it does not own them.
 */
export type Kind = "WRITES" | "FILTERS" | "PROJECTS" | "STAR" | "DEFINES";

export const KIND_RANK: Record<Kind, number> = {
  WRITES: 0, DEFINES: 1, FILTERS: 2, PROJECTS: 3, STAR: 4,
};

/**
 * The index: one file, no service, no credentials.
 *
 * Kept as plain JSON rather than a graph database for v1, because the thing that makes this
 * useful is the data model, not the storage. A file can be committed, diffed, copied to a
 * laptop, and read by a tool with no server running — and swapping the storage later changes
 * nothing about what is stored.
 *
 * Two properties are load-bearing and easy to lose:
 *
 *   - Every fact names the REF it is true on. An answer that cannot say which branch it
 *     describes is the failure this whole tool exists to prevent.
 *   - Every fact carries its evidence (`repo:file:line`) so a person can check it and an agent
 *     can cite it. A graph nobody can verify is a graph nobody should trust.
 */

export const INDEX_VERSION = 1;

/** Where a fact came from, so it can be checked. */
export interface Evidence {
  repo: string;
  path: string;
  line: number;
  /** The source text, trimmed. */
  text: string;
}

/** One way a repo touches a column, on one ref. */
export interface Usage {
  repo: string;
  ref: string;
  table: string;
  /** "" for a SELECT * or a model mapping that names no column. */
  column: string;
  kind: Kind;
  evidence: Evidence;
  /**
   * The function or method this fact sits inside, when the symbol layer resolved one.
   *
   * This is the join between the two layers, and it is what turns a service name into
   * something somebody can act on: "payout-service reads this column" starts a conversation,
   * "payout-service's RiderAttributeExecutor.compute reads it at line 212" ends one.
   */
  symbol?: string;
  /**
   * Which kind of datastore this fact came from. Absent means SQL.
   *
   * Recorded because a Mongo collection and a SQL table can share a name and are not the same
   * thing — reporting them together would make a blast radius silently wrong.
   */
  engine?: "mongo";
  /** Named Mongo connection, when one was declared. */
  connection?: string;
}

/** What the indexer could not read, kept as a first-class fact. */
export interface Gap {
  repo: string;
  ref: string;
  why: string;
  /**
   * The tables the STATEMENT named, and the column that could not be attributed to one.
   *
   * Carried because the evidence is a single clause: a bare column sits in a WHERE while its
   * candidate tables sit in the FROM, so a later pass with the schema has nothing to work with
   * unless the candidates travel with the gap.
   */
  tables?: string[];
  column?: string;
  /** The undeclared qualifier (`o` in `o.status`) — it may itself be a real table's name. */
  qualifier?: string;
  evidence: Evidence;
}

/** What was indexed, and how current it is. */
export interface RefState {
  repo: string;
  ref: string;
  /** The commit indexed. */
  sha: string;
  /** Where the remote was when last checked; "" if it was not asked or could not be reached. */
  remoteSha: string;
  /**
   * Whether the remote was ASKED at all.
   *
   * Without this, an offline build and a failed network call are the same empty string, and
   * both get reported as "the remote was not reachable" — which tells the reader to check
   * their network when the real answer is "you passed --offline, run it again without".
   */
  remoteChecked: boolean;
  /** Commits the remote is ahead; -1 when it could not be worked out. */
  behind: number;
  files: number;
  indexedAt: string;
}

export interface Index {
  version: number;
  organisation: string;
  builtAt: string;
  /**
   * Which strata built this, and when it was last touched by a person.
   *
   * The tool and the graph have different owners: strata is maintained in one place and the
   * graph belongs to the organisation whose code it describes. They therefore drift, and a
   * graph built by an older strata can be missing a whole layer while looking complete. The
   * stamp makes that visible instead of mysterious.
   */
  generator?: { tool: string; version: string };
  refs: RefState[];
  usages: Usage[];
  gaps: Gap[];
  /** Refs that were configured but are not in the clone — a finding, not a silent skip. */
  missing: Array<{ repo: string; ref: string }>;
  /**
   * The deployable apps of each repo, per ref — `repo -> ref -> [{name, dir}]`.
   *
   * Detected from the ref's file list (apps/, cmd/, JVM modules) or set in graph.yml. Every
   * projection spells a service as repo/app through ONE helper, so the map, the links and the
   * deployment agree on what a service is.
   */
  apps?: Record<string, Record<string, Array<{ name: string; dir: string }>>>;
  /**
   * What people know that the code does not say, attached to the thing it is about.
   *
   * Written by hand in a file the team owns and re-attached on every build, because the graph
   * itself is rebuilt from scratch and would otherwise erase it. `orphans` are notes whose
   * key matches nothing — usually a rename, which is exactly when a note is most valuable and
   * most easily lost, so they are reported rather than dropped.
   */
  knowledge?: {
    file: string;
    notes: Array<{ key: string; note: string; tags?: string[]; source?: string; by?: string }>;
    orphans: Array<{ key: string; note: string; why: string }>;
  };
  /**
   * Repos that were read but yielded no parseable file at all.
   *
   * The most dangerous result this tool can produce, because it looks exactly like success: a
   * repo appears in `status`, answers every query with nothing, and nobody learns that the
   * branch indexed was a stub, or that the repo is in a language with no extractor.
   */
  empty: Array<{ repo: string; ref: string; why: string }>;
  /**
   * What each service is deployed with, per environment — the layer that joins
   * `process.env.X` in code to the Kafka topic, database host or sibling URL it carries.
   *
   * Optional because an organisation may keep no deploy repo, and an index built before this
   * layer existed is still readable.
   */
  deploy?: DeployFacts;
}

export function emptyIndex(organisation: string, generator?: { tool: string; version: string }): Index {
  return {
    version: INDEX_VERSION,
    organisation,
    builtAt: new Date().toISOString(),
    ...(generator ? { generator } : {}),
    refs: [],
    usages: [],
    gaps: [],
    missing: [],
    empty: [],
  };
}

/**
 * Was this (repo, ref) indexed at all?
 *
 * The question exists because "no usages" and "never looked" must be different answers. An
 * index that cannot tell them apart reports an unindexed branch as an empty one, which is
 * precisely how a search returning nothing gets read as "there are no callers".
 */
export function wasIndexed(ix: Index, repo: string, ref: string): boolean {
  return ix.refs.some((r) => r.repo === repo && r.ref === ref);
}

/** Refs indexed for a repo, in the order they were configured. */
export function refsOf(ix: Index, repo: string): string[] {
  return ix.refs.filter((r) => r.repo === repo).map((r) => r.ref);
}

/** How stale an answer about this (repo, ref) is — to be attached to every result. */
export function staleness(ix: Index, repo: string, ref: string): string {
  const st = ix.refs.find((r) => r.repo === repo && r.ref === ref);
  if (!st) return `${repo}@${ref} is NOT indexed`;
  const at = st.sha.slice(0, 9);
  if (st.behind > 0) return `${repo}@${ref} indexed at ${at}, ${st.behind} commit(s) behind the remote`;
  if (!st.remoteSha) {
    return st.remoteChecked
      ? `${repo}@${ref} indexed at ${at} — the remote could not be reached, so currency is unverified`
      : `${repo}@${ref} indexed at ${at} — the remote was not checked (offline build); run \`strata build --fetch\``;
  }
  // The remote moved to a commit this clone has never fetched. "Unknown distance" would read
  // as "we could not check"; the truth is the opposite — we checked, and it IS behind. The
  // number is unavailable only because the commits are not local. Saying so tells the reader
  // to fetch, which is the action that fixes it.
  if (st.remoteSha !== st.sha) {
    return `${repo}@${ref} indexed at ${at}, but the remote is at ${st.remoteSha.slice(0, 9)} ` +
      `which this clone has not fetched — run \`strata build --fetch\``;
  }
  return `${repo}@${ref} is current at ${at}`;
}

