import { KIND_RANK, type Kind } from "./extract.js";
import type { SymbolGraph } from "./graph.js";
import type { SymbolNode } from "./symbols.js";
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
  /**
   * Set when a cap was applied — a truncated list that does not say so reads as complete.
   *
   * `total` is present only when the real total is KNOWN. A traversal that stopped at its cap
   * never finished counting, and claiming `total === shown` there made the answer print
   * "0 further sites not shown" directly under a warning that there were more. `more` names
   * the flag that would raise the cap, because the two commands use different ones.
   */
  truncated?: { shown: number; total?: number; more?: string };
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
  /** The enclosing function, when the symbol layer identified one. */
  symbol?: string;
}

/**
 * Every place a column is used, ranked by how much a change would matter.
 *
 * Ranked and capped rather than filtered: a `PROJECTS` hit is weak evidence, not no evidence,
 * and dropping it silently is how a true dependency disappears. The cap exists because
 * `created_at` has hundreds of sites and an answer nobody can read is not an answer — but the
 * count of what was dropped always comes with it.
 */
/**
 * "No site on that branch" and "that branch was never indexed" are different answers, and
 * only one of them is about the code.
 *
 * Filtering by a ref that is not in the index leaves nothing to derive currency or gaps from,
 * so the answer came back bare — reading as proof the branch does not touch the column, when
 * the truth is that nobody ever looked. `refDiff` already names this; these two did not.
 */
function unindexedRef(ix: Index, ref?: string): string[] {
  if (!ref) return [];
  const known = ix.refs.some((r) => r.ref === ref);
  return known ? [] : [`no branch named "${ref}" is in this index — nothing was searched. ` +
    `Indexed branches: ${[...new Set(ix.refs.map((r) => r.ref))].sort().join(", ") || "none"}`];
}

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
    blindSpots: [...unindexedRef(ix, opts.ref), ...gapsFor(ix, repos)],
  };
  if (all.length > result.length) {
    ans.truncated = { shown: result.length, total: all.length, more: "--limit" };
  }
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
    blindSpots: [...unindexedRef(ix, opts.ref), ...gapsFor(ix, result.map((r) => r.repo))],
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
    ...(u.symbol ? { symbol: u.symbol } : {}),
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

// ───────────────────────────────────────────────────────────────────────────────────────────
// The symbol layer
// ───────────────────────────────────────────────────────────────────────────────────────────

export interface CallerRow {
  symbol: SymbolNode;
  /** How it reaches the target: 1 = direct caller, 2 = caller of a caller. */
  depth: number;
}

/**
 * Who calls this — transitively, with the depth that got there.
 *
 * Transitive because the useful question is almost never "who calls this function" but "what
 * breaks if it changes", and the thing that breaks is usually two hops away, in a route handler
 * whose author has never read this file.
 *
 * Bounded by depth rather than run to exhaustion: in a monolith everything eventually reaches
 * everything, and an answer naming four hundred functions is the same as no answer.
 */
export function callers(
  g: SymbolGraph, target: string, opts: { ref?: string; maxDepth?: number; cap?: number } = {},
): Answer<CallerRow[]> {
  const maxDepth = opts.maxDepth ?? 2;
  // Bounded, and the bound is REPORTED rather than silently applied. A blast radius that
  // quietly stopped at 500 reads as "only 500 things depend on this", when the honest answer
  // is "at least 500, and the question you are asking is probably the wrong shape".
  const cap = opts.cap ?? 500;
  // Keyed by REF and id, never id alone. A symbol id is `repo:path:name` with no branch in it,
  // so one Map keyed by id keeps whichever branch was parsed last and silently answers about
  // that one. It also merges the two branches' call edges into a single graph, so "who calls
  // this on master" can come back with a function that only exists on an integration branch.
  const key = (ref: string, id: string) => `${ref}\u0000${id}`;
  const byKey = new Map(g.nodes.map((n) => [key(n.ref, n.id), n]));

  // Match on id, on `Class.method`, or on a bare name — a person types the name they can see.
  const wanted = target.toLowerCase();
  const seeds = g.nodes.filter((n) =>
    (!opts.ref || n.ref === opts.ref) &&
    (n.id.toLowerCase() === wanted || n.name.toLowerCase() === wanted ||
     n.name.toLowerCase().endsWith(`.${wanted}`)));

  const inbound = new Map<string, string[]>();
  /**
   * Edges that reached this target by matching a BARE method name.
   *
   * `log.info()` resolves to the only `info` in the repository when nothing identified what
   * `log` is. That is an inference, and usually a good one — but it is a different kind of
   * claim from `AlertClient.raise`, where the receiver's type named the class, and an answer
   * that mixes them without saying so overstates what it knows.
   */
  const inferredInto = new Set<string>();
  for (const e of g.edges) {
    if (e.kind !== "calls" || !e.to) continue;
    if (opts.ref && e.ref !== opts.ref) continue;
    const k = key(e.ref, e.to);
    if (e.unknownReceiver) inferredInto.add(k);
    const list = inbound.get(k);
    if (list) list.push(key(e.ref, e.from)); else inbound.set(k, [key(e.ref, e.from)]);
  }

  const seen = new Map<string, number>();
  let frontier = seeds.map((s) => key(s.ref, s.id));
  for (const s of frontier) seen.set(s, 0);
  let hitCap = false;
  for (let depth = 1; depth <= maxDepth && frontier.length && !hitCap; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const from of inbound.get(id) ?? []) {
        if (seen.has(from)) continue;
        seen.set(from, depth);
        next.push(from);
        if (seen.size > cap) { hitCap = true; break; }
      }
      if (hitCap) break;
    }
    frontier = next;
  }

  // A name defined in several places is NOT one question. `raise` is defined in five repos
  // here; merging their callers returns a confident list in which most rows belong to a
  // different function entirely — worse than an empty answer, because it is actionable and
  // wrong. Report the choices instead of picking.
  const distinct = [...new Set(seeds.map((s) => `${s.repo}/${s.path}:${s.name}`))];
  if (distinct.length > 1) {
    return {
      result: [],
      freshness: [`symbol layer built ${g.builtAt}`],
      blindSpots: [
        `"${target}" is defined in ${distinct.length} places, so "who calls it" has ${distinct.length} ` +
        `different answers. No callers are listed rather than merging them. Name one:`,
        ...distinct.slice(0, 8).map((d) => `    ${d}`),
        ...(distinct.length > 8 ? [`    … and ${distinct.length - 8} more`] : []),
        `Pass the fuller name (\`Class.method\`) or add --ref to narrow it.`,
      ],
    };
  }

  const result: CallerRow[] = [];
  for (const [k, depth] of seen) {
    if (depth === 0) continue;
    const symbol = byKey.get(k);
    if (symbol) result.push({ symbol, depth });
  }
  result.sort((a, b) => a.depth - b.depth || a.symbol.repo.localeCompare(b.symbol.repo) ||
    a.symbol.name.localeCompare(b.symbol.name));

  const blindSpots: string[] = [];
  if (!seeds.length) {
    blindSpots.push(`no symbol named "${target}" is indexed — check the spelling, or the branch`);
    // A near miss is the common case and the one an exact-match answer handles worst: a
    // document said `addLog`, the code had `addLogs`, and the honest "not found" sent the
    // reader to grep. Naming the close matches turns a dead end into the next query.
    const near = nearestNames(g.nodes.map((n) => n.name), target);
    if (near.length) blindSpots.push(`did you mean: ${near.join(", ")}`);
  }
  const inferredSeeds = seeds.filter((x) => inferredInto.has(key(x.ref, x.id))).length;
  if (inferredSeeds) {
    blindSpots.push(`some of these reached ${target} by matching a bare method name on an ` +
      `object whose type nothing identified — a reasonable inference, not a call site that ` +
      `names this function`);
  }
  if (g.calls.ambiguous) {
    blindSpots.push(`${g.calls.ambiguous} call site(s) name a function defined in more than one ` +
      `place and were NOT resolved to any of them — callers of those are missing from this answer`);
  }
  if (g.calls.unknownReceiver) {
    // Reported apart from the line above, because it is a different claim. These are almost
    // all `logger.info()` and `res.send()` — calls into something that was never going to be
    // in this graph, not holes in it.
    blindSpots.push(`${g.calls.unknownReceiver} further call site(s) are a method on an object ` +
      `whose type nothing identified — usually a logger or a framework object, so a missing ` +
      `caller here is rarely one of yours`);
  }
  for (const [ext, c] of Object.entries(g.coverage)) {
    if (c.files && !c.calls) blindSpots.push(`${ext}: ${c.files} file(s) parsed for declarations only — no call edges`);
  }

  const answer: Answer<CallerRow[]> = {
    result, freshness: [`symbol layer built ${g.builtAt}`], blindSpots,
  };
  if (hitCap) {
    // No `total`: the traversal stopped early, so the real number was never counted.
    answer.truncated = { shown: result.length, more: "--cap" };
    blindSpots.unshift(
      `the search stopped at ${cap} callers before reaching depth ${maxDepth} — there are MORE ` +
      `than this, so treat the list as a sample and narrow the question`);
  }
  return answer;
}

/**
 * Names close enough to be what was meant.
 *
 * Deliberately narrow: a substring match either way, or a one-character difference in length.
 * A looser distance would offer a list of plausible-looking wrong answers, which is worse than
 * none — the reader has to check each one.
 */
function nearestNames(all: string[], target: string): string[] {
  // Both sides are reduced to their last segment before comparing. `Class.addLog` and
  // `Class.addLogs` differ by one character in the part that matters; comparing the full
  // names against short ones finds nothing, which is how the suggestion silently never fired.
  const short = (n: string) => n.slice(n.lastIndexOf(".") + 1).toLowerCase();
  const t = short(target);
  if (t.length < 4) return [];
  // Scored, not merely matched. `add` and `log` are both substrings of `addlog`, and offering
  // them is worse than offering nothing: each one has to be checked before it can be dismissed.
  // A real near miss differs by a character or two in a name of comparable length.
  const scored: Array<{ name: string; delta: number }> = [];
  for (const name of all) {
    const sh = short(name);
    if (sh === t || sh.length < 4) continue;
    const delta = Math.abs(sh.length - t.length);
    if (delta > 2) continue;
    if (!sh.includes(t) && !t.includes(sh)) continue;
    scored.push({ name, delta });
  }
  scored.sort((a, b) => a.delta - b.delta || a.name.localeCompare(b.name));
  return [...new Set(scored.map((x) => x.name))].slice(0, 5);
}

/** The functions that touch a column — the join between the two layers. */
export function symbolsTouching(
  ix: Index, g: SymbolGraph, table: string, column?: string, opts: { ref?: string } = {},
): Answer<Array<{ symbol: SymbolNode; kinds: Kind[]; sites: number }>> {
  const t = table.toLowerCase();
  const c = column?.toLowerCase();
  // Same reason as in `callers`: an id carries no branch, so it must be paired with one.
  const key = (ref: string, id: string) => `${ref}\u0000${id}`;
  const byKey = new Map(g.nodes.map((n) => [key(n.ref, n.id), n]));
  const acc = new Map<string, { symbol: SymbolNode; kinds: Set<Kind>; sites: number }>();
  let unlinked = 0;

  for (const u of ix.usages) {
    if (u.table !== t || (c && u.column !== c)) continue;
    if (opts.ref && u.ref !== opts.ref) continue;
    if (!u.symbol) { unlinked++; continue; }
    const k = key(u.ref, u.symbol);
    const symbol = byKey.get(k);
    if (!symbol) { unlinked++; continue; }
    const e = acc.get(k) ?? { symbol, kinds: new Set<Kind>(), sites: 0 };
    e.kinds.add(u.kind);
    e.sites++;
    acc.set(k, e);
  }

  const result = [...acc.values()]
    .map((e) => ({ symbol: e.symbol, kinds: [...e.kinds].sort(byKind), sites: e.sites }))
    .sort((a, b) => byKind(a.kinds[0]!, b.kinds[0]!) || b.sites - a.sites);

  const blindSpots: string[] = [];
  if (unlinked) {
    blindSpots.push(`${unlinked} use(s) of this column sit outside any function the symbol layer ` +
      `could identify — module-level code, or a language with no parser`);
  }
  return { result, freshness: [`symbol layer built ${g.builtAt}`], blindSpots };
}
