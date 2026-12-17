import { KIND_RANK, type Kind } from "./extract.js";
import { refsOf, staleness, wasIndexed, type Index, type Usage } from "./index-model.js";

/**
 * The questions, not the graph.
 *
 * Exposing nodes, edges and a query language produces a caller — human or agent — that has to
 * learn the schema before it can learn anything else. Exposing the questions people actually
 * ask produces one that gets an answer on the first try. Each function here is a question
 * somebody asked out loud this month and could not get answered.
 *
 * Every result carries three things, and the third is the one usually missing: the ref it is
 * true on, the evidence behind it, and what the index could NOT see. Without the third, an
 * empty answer reads as proof of absence — which is the specific mistake that started this.
 */

export interface Answer<T> {
  result: T;
  /** Per (repo, ref) currency of everything above. */
  freshness: string[];
  /** Places the index knows it is blind, relevant to this question. */
  blindSpots: string[];
  /** Set when a cap was applied — a truncated list that does not say so reads as complete. */
  truncated?: { shown: number; total: number };
}

/** Where a table or column lives: which repos and refs touch it at all. */
export function existsOn(
  ix: Index, table: string, column?: string,
): Answer<Array<{ repo: string; ref: string; kinds: Kind[]; count: number }>> {
  const t = table.toLowerCase();
  const c = column?.toLowerCase();
  const by = new Map<string, { repo: string; ref: string; kinds: Set<Kind>; count: number }>();

  for (const u of ix.usages) {
    if (u.table !== t) continue;
    if (c && u.column !== c) continue;
    const k = `${u.repo}|${u.ref}`;
    const e = by.get(k) ?? { repo: u.repo, ref: u.ref, kinds: new Set<Kind>(), count: 0 };
    e.kinds.add(u.kind);
    e.count++;
    by.set(k, e);
  }

  const result = [...by.values()]
    .map((e) => ({ repo: e.repo, ref: e.ref, kinds: [...e.kinds].sort(byKind), count: e.count }))
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));

  // EVERY indexed ref is reported as fresh/not — so "it is not in payout-service@master" is
  // distinguishable from "payout-service@master was never indexed".
  const freshness = ix.refs.map((r) => staleness(ix, r.repo, r.ref));
  return { result, freshness, blindSpots: gapsFor(ix, result.map((r) => r.repo)) };
}

export interface UseSite {
  repo: string;
  ref: string;
  column: string;
  kind: Kind;
  where: string;  // repo/path:line
  text: string;
}

/**
 * Every place a column is used, ranked by how much a change would matter.
 *
 * Ranked and capped rather than filtered: a `PROJECTS` hit is weak evidence, not no evidence,
 * and dropping it silently is how a true dependency disappears. The cap exists because
 * `created_at` has hundreds of sites and an answer nobody can read is not an answer — but the
 * count of what was dropped always comes with it.
 */
export function whereUsed(
  ix: Index, table: string, column?: string, opts: { ref?: string; limit?: number } = {},
): Answer<UseSite[]> {
  const t = table.toLowerCase();
  const c = column?.toLowerCase();
  const limit = opts.limit ?? 40;

  const all = ix.usages
    .filter((u) => u.table === t && (!c || u.column === c) && (!opts.ref || u.ref === opts.ref))
    .sort((a, b) => byKind(a.kind, b.kind) || a.repo.localeCompare(b.repo) || a.evidence.path.localeCompare(b.evidence.path));

  const result = all.slice(0, limit).map(toSite);
  const repos = [...new Set(all.map((u) => u.repo))];
  const ans: Answer<UseSite[]> = {
    result,
    freshness: repos.flatMap((r) => refsOf(ix, r).map((ref) => staleness(ix, r, ref))),
    blindSpots: gapsFor(ix, repos),
  };
  if (all.length > result.length) ans.truncated = { shown: result.length, total: all.length };
  return ans;
}

/**
 * Which repos would feel a change to this table or column — the blast radius, by repo.
 *
 * Deliberately coarse. A precise answer about symbols needs the call graph, which this tool
 * joins to rather than reimplements; what it can say on its own, and what nothing else could
 * say before, is WHICH SERVICES are involved and how strongly.
 */
export function blastRadius(
  ix: Index, table: string, column?: string, opts: { ref?: string } = {},
): Answer<Array<{ repo: string; strongest: Kind; sites: number; refs: string[] }>> {
  const t = table.toLowerCase();
  const c = column?.toLowerCase();
  const by = new Map<string, { repo: string; strongest: Kind; sites: number; refs: Set<string> }>();

  for (const u of ix.usages) {
    if (u.table !== t) continue;
    if (c && u.column !== c) continue;
    if (opts.ref && u.ref !== opts.ref) continue;
    const e = by.get(u.repo) ?? { repo: u.repo, strongest: u.kind, sites: 0, refs: new Set<string>() };
    if (KIND_RANK[u.kind] < KIND_RANK[e.strongest]) e.strongest = u.kind;
    e.sites++;
    e.refs.add(u.ref);
    by.set(u.repo, e);
  }

  const result = [...by.values()]
    .map((e) => ({ repo: e.repo, strongest: e.strongest, sites: e.sites, refs: [...e.refs].sort() }))
    .sort((a, b) => KIND_RANK[a.strongest] - KIND_RANK[b.strongest] || b.sites - a.sites);

  return {
    result,
    freshness: result.flatMap((r) => refsOf(ix, r.repo).map((ref) => staleness(ix, r.repo, ref))),
    blindSpots: gapsFor(ix, result.map((r) => r.repo)),
  };
}

/**
 * What differs between two refs — "what does dev have that prod does not".
 *
 * This is the question a single-ref index cannot even express, and the one that cost two days
 * of confusion: a symbol absent from master is not absent from the system.
 */
export function refDiff(
  ix: Index, repo: string, a: string, b: string,
): Answer<{ onlyOnA: string[]; onlyOnB: string[] }> {
  const key = (u: Usage) => (u.column ? `${u.table}.${u.column}` : u.table);
  const setFor = (ref: string) =>
    new Set(ix.usages.filter((u) => u.repo === repo && u.ref === ref).map(key));

  const notIndexed: string[] = [];
  for (const ref of [a, b]) if (!wasIndexed(ix, repo, ref)) notIndexed.push(`${repo}@${ref} was never indexed`);

  const A = setFor(a), B = setFor(b);
  return {
    result: {
      onlyOnA: [...A].filter((x) => !B.has(x)).sort(),
      onlyOnB: [...B].filter((x) => !A.has(x)).sort(),
    },
    freshness: [staleness(ix, repo, a), staleness(ix, repo, b)],
    // An unindexed ref makes a diff meaningless; saying so beats returning a confident set.
    blindSpots: [...notIndexed, ...gapsFor(ix, [repo])],
  };
}

function toSite(u: Usage): UseSite {
  return {
    repo: u.repo, ref: u.ref, column: u.column || "*", kind: u.kind,
    where: `${u.evidence.repo}/${u.evidence.path}:${u.evidence.line}`,
    text: u.evidence.text,
  };
}

function byKind(a: Kind, b: Kind): number {
  return KIND_RANK[a] - KIND_RANK[b];
}

/** The index's known blind spots in these repos, summarised rather than listed in full. */
function gapsFor(ix: Index, repos: string[]): string[] {
  const want = new Set(repos);
  const counts = new Map<string, number>();
  for (const g of ix.gaps) {
    if (!want.has(g.repo)) continue;
    const k = `${g.repo}: ${g.why}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 6)
    .map(([k, n]) => `${k} (${n} place${n === 1 ? "" : "s"})`);
}
