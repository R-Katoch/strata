import { execFile } from "node:child_process";
import { readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve, basename, dirname, extname } from "node:path";
import type { GraphConfig } from "./config.js";
import { keep } from "./build.js";
import { extractSql, extractDefinitions, KIND_RANK, type Kind } from "./extract.js";
import { extractSymbols, resolveEdges, type SymbolNode, type Edge } from "./symbols.js";
import { extractApi, linkCalls, type Endpoint, type Outbound } from "./api.js";
import { extractPipeline, type Topic, type Sink, type Source } from "./pipeline.js";
import type { SymbolGraph } from "./graph.js";
import type { Index, Usage, Gap } from "./index-model.js";

/**
 * A worktree is not a repository — it is a VERSION of the organisation's graph.
 *
 * The tempting thing is to index a worktree like any other checkout. It is also wrong, and
 * expensively so: you get a second graph that knows one repo at one branch and nothing about
 * the other twenty-three, so the only question it can answer is the one a single-repo tool
 * already answered. Worse, the two graphs disagree and nothing says which is current.
 *
 * What a worktree actually represents is a proposed change to the WHOLE estate. So it is
 * applied as an overlay: take the organisation's index, replace the facts for the files this
 * branch touched, and recompute. Everything downstream — blast radius, where-used, which
 * services are affected — is then answered against the estate AS THIS TICKET WOULD LEAVE IT.
 *
 * That makes the result a versioned graph belonging to the ticket. Two of them can exist at
 * once without colliding, each is thrown away when its branch merges, and the base index never
 * changes. It also makes the genuinely new question askable: not "what does this code touch"
 * but "what does this change ADD to, or REMOVE from, the organisation's data dependencies".
 *
 * Uncommitted work counts. The files are read from the working tree, not from a commit,
 * because the point is to answer the question while the change is still being written.
 */

/**
 * The separator `git -z` writes between records.
 *
 * Built from its code point rather than written literally: a raw zero byte in a source file
 * makes the file binary to grep and survives editors badly. `-z` itself is not optional —
 * without it git QUOTES any path containing a space or a non-ASCII character, and a quoted
 * path matches nothing when compared against paths in the index.
 */
const NUL = String.fromCharCode(0);

export interface WorktreeState {
  repo: string;
  path: string;
  branch: string;
  /** The indexed ref this branch is based on — the one its facts replace. */
  baseRef: string;
  baseSha: string;
  changed: string[];
  deleted: string[];
  /** Files changed but not parseable (config, markdown) — counted, not read. */
  skipped: number;
  dirty: boolean;
  /** Commits between the chosen base and HEAD. Large means the base is probably wrong. */
  baseAhead: number;
  /** Set when the overlay should not be trusted, with the reason. */
  warning?: string;
}

export interface TicketGraph {
  version: 1;
  ticket: string;
  builtAt: string;
  /** The base index this was computed against. A ticket graph is meaningless without it. */
  baseBuiltAt: string;
  worktrees: WorktreeState[];
  /** New facts, already tagged with the base ref they replace. */
  added: Usage[];
  gaps: Gap[];
  /** Symbols from the changed files, tagged with the base ref they replace. */
  symbols: SymbolNode[];
  symbolEdges: Edge[];
  /**
   * The API and pipeline facts of the changed files.
   *
   * Carried for the same reason as the symbols: without them, `--ticket` answers questions
   * about routes and streams from the BASE while claiming to describe the branch. A ticket
   * that adds an endpoint shows nothing new, and one that deletes an endpoint still shows it
   * — a confident answer about code that will not exist.
   */
  endpoints: Endpoint[];
  outbound: Outbound[];
  topics: Topic[];
  sinks: Sink[];
  sources: Source[];
  /** `repo ref path` whose base facts this overlay supersedes. */
  supersedes: string[];
}

/**
 * Run git, keeping stdout and stderr apart.
 *
 * They used to be merged, so a failed command handed its ERROR TEXT back as `out` — and
 * callers that split `out` on NUL to read `--name-status` records parsed the error message as
 * a diff. Keeping them separate means a caller that ignores `code` reads an empty result
 * rather than nonsense.
 */
function git(dir: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((ok) => {
    execFile("git", ["-C", dir, ...args], { maxBuffer: 64 << 20, timeout: 120_000 }, (e, stdout, stderr) =>
      ok({ code: e ? 1 : 0, out: (stdout ?? "").toString(), err: (stderr ?? "").toString() }));
  });
}

/**
 * Compare two paths as the filesystem sees them.
 *
 * `git worktree list` prints RESOLVED paths. A configured root that goes through a symlink —
 * `/var` on macOS, a home directory on a mounted volume, anything behind a convenience link —
 * therefore never string-matches the main checkout, and the main checkout gets treated as a
 * feature worktree. Overlaying it would present the base branch's own code as a ticket's
 * proposed change.
 */
function samePath(a: string, b: string): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return real(a) === real(b);
}

/** Every worktree attached to the repos in this config, excluding the main checkouts. */
export async function findWorktrees(cfg: GraphConfig): Promise<Array<{ repo: string; path: string; branch: string }>> {
  const out: Array<{ repo: string; path: string; branch: string }> = [];
  for (const repo of cfg.repos) {
    const dir = resolve(cfg.root, repo.path ?? repo.name);
    if (!existsSync(join(dir, ".git"))) continue;
    const r = await git(dir, ["worktree", "list", "--porcelain"]);
    if (r.code !== 0) continue;
    let path = "", branch = "";
    const flush = () => {
      if (path && !samePath(path, dir)) out.push({ repo: repo.name, path, branch });
      path = ""; branch = "";
    };
    for (const line of r.out.split("\n")) {
      if (line.startsWith("worktree ")) { flush(); path = line.slice(9).trim(); }
      else if (line.startsWith("branch ")) branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
    }
    flush();
  }
  return out;
}

/**
 * Which indexed ref this branch is based on.
 *
 * Chosen by distance, not by name: the branch with the fewest commits between its merge-base
 * and HEAD is the one this work actually diverged from. Guessing "master" is wrong whenever a
 * ticket was cut from an integration branch, and the wrong base makes every file on the branch
 * look changed.
 */
async function pickBase(dir: string, refs: string[]): Promise<{ ref: string; sha: string; ahead: number }> {
  let best: { ref: string; sha: string; ahead: number } | null = null;
  for (const ref of refs) {
    const mb = await git(dir, ["merge-base", "HEAD", `origin/${ref}`]);
    const sha = mb.out.trim();
    if (mb.code !== 0 || !sha) continue;
    const c = await git(dir, ["rev-list", "--count", `${sha}..HEAD`]);
    const ahead = Number(c.out.trim());
    if (!Number.isFinite(ahead)) continue;
    if (!best || ahead < best.ahead) best = { ref, sha, ahead };
  }
  if (!best) throw new Error(`none of [${refs.join(", ")}] is reachable from this worktree`);
  return best;
}

/** What this branch changes relative to its base, including uncommitted and untracked work. */
async function changedFiles(dir: string, baseSha: string): Promise<{ changed: string[]; deleted: string[] }> {
  const changed = new Set<string>();
  const deleted = new Set<string>();

  const committed = await git(dir, ["diff", "--name-status", "-z", baseSha, "HEAD"]);
  const working = await git(dir, ["diff", "--name-status", "-z", "HEAD"]);
  for (const blob of [committed.out, working.out]) {
    const parts = blob.split(NUL);
    for (let i = 0; i < parts.length; i++) {
      const status = parts[i];
      if (!status) continue;
      // Rename and copy records carry two paths; the destination is the one that exists now.
      if (status.startsWith("R") || status.startsWith("C")) {
        const from = parts[++i], to = parts[++i];
        if (from) deleted.add(from);
        if (to) changed.add(to);
        continue;
      }
      const path = parts[++i];
      if (!path) continue;
      if (status.startsWith("D")) deleted.add(path);
      else changed.add(path);
    }
  }

  const untracked = await git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const p of untracked.out.split(NUL)) if (p) changed.add(p);

  // A path both deleted and re-added is changed, not deleted.
  for (const p of changed) deleted.delete(p);
  return { changed: [...changed], deleted: [...deleted] };
}

/**
 * Build a ticket's graph from one or more worktrees.
 *
 * Several worktrees per ticket is the normal case, not an edge case: a change that matters
 * usually lands in two or three repos at once, and seeing them together is the whole reason to
 * ask the question.
 */
export async function buildTicket(
  cfg: GraphConfig, base: Index, ticket: string,
  worktrees: Array<{ repo: string; path: string }>,
  onProgress: (line: string) => void = () => {},
): Promise<TicketGraph> {
  const tg: TicketGraph = {
    version: 1, ticket, builtAt: new Date().toISOString(), baseBuiltAt: base.builtAt,
    worktrees: [], added: [], gaps: [], symbols: [], symbolEdges: [],
    endpoints: [], outbound: [], topics: [], sinks: [], sources: [], supersedes: [],
  };

  /**
   * Record a worktree that could not be used, rather than only mentioning it.
   *
   * A skipped repo used to leave NOTHING in the ticket graph — just a line on stderr at build
   * time. `strata impact` is usually read later, often by an agent in another session, and it
   * showed a clean two-repo report for a three-repo ticket with nothing saying the third was
   * ever in scope. The "unrelated branch" case below always persisted its warning; these did
   * not, which made the omission look deliberate.
   */
  const skip = (repo: string, path: string, warning: string): void => {
    onProgress(`  ${repo}: ${warning}`);
    tg.worktrees.push({
      repo, path, branch: "", baseRef: "", baseSha: "",
      changed: [], deleted: [], skipped: 0, dirty: false, baseAhead: 0, warning,
    });
  };

  for (const wt of worktrees) {
    const dir = resolve(wt.path);
    if (!existsSync(join(dir, ".git"))) {
      skip(wt.repo, wt.path, `${wt.path} is not a worktree, so nothing from this repo is in this ticket graph`);
      continue;
    }

    const repoCfg = cfg.repos.find((r) => r.name === wt.repo);
    const refs = repoCfg?.refs?.length ? repoCfg.refs : cfg.refs;
    const indexed = refs.filter((r) => base.refs.some((b) => b.repo === wt.repo && b.ref === r));
    if (!indexed.length) {
      skip(wt.repo, wt.path,
        `no indexed branch to base on, so nothing from this repo is in this ticket graph — ` +
        `run \`strata build\` for it first`);
      continue;
    }

    const branch = (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).out.trim();
    const bse = await pickBase(dir, indexed);
    const { changed, deleted } = await changedFiles(dir, bse.sha);

    // A branch that diverged thousands of commits ago is not based on anything being indexed.
    // It happens when a repo's live branches are not the ones in the config — the overlay is
    // then a comparison against an unrelated line of history, and "0 files changed" reads as
    // "this ticket changes nothing" when the truth is "nothing here can be compared".
    const unrelated = bse.ahead > 500 || changed.length + deleted.length > 400;
    const warning = unrelated
      ? `${wt.repo}: this branch is ${bse.ahead} commit(s) from "${bse.ref}", the nearest ` +
        `branch in your config. It is almost certainly based on a branch that is not indexed, ` +
        `so this overlay means nothing. Add the right branch to graph.yml.`
      : "";
    const dirty = (await git(dir, ["status", "--porcelain"])).out.trim().length > 0;

    const parseable = changed.filter((p) => keep(p, cfg, repoCfg?.exclude ?? []));
    let skipped = changed.length - parseable.length;

    for (const path of [...parseable, ...deleted]) {
      tg.supersedes.push(`${wt.repo} ${bse.ref} ${path}`);
    }

    for (const path of parseable) {
      const full = join(dir, path);
      if (!existsSync(full)) continue;
      let src: string;
      try { src = readFileSync(full, "utf8"); } catch { skipped++; continue; }

      // The symbol layer is rebuilt for changed files too, so `callers --ticket` describes the
      // branch rather than quietly falling back to the base's version of the same function.
      const sym = extractSymbols(wt.repo, bse.ref, dir, path, src);
      tg.symbols.push(...sym.nodes);
      tg.symbolEdges.push(...sym.edges);

      const api = extractApi(wt.repo, bse.ref, path, src);
      tg.endpoints.push(...api.endpoints);
      tg.outbound.push(...api.outbound);

      const pipe = extractPipeline(wt.repo, bse.ref, path, src, cfg.patterns.cdcTopic ?? "");
      tg.topics.push(...pipe.topics);
      tg.sinks.push(...pipe.sinks);
      tg.sources.push(...pipe.sources);

      const sql = extractSql(src, path);
      const defs = extname(path) === ".sql" || /migration|model|entit/i.test(path)
        ? extractDefinitions(src, path) : [];
      for (const h of [...sql.hits, ...defs]) {
        tg.added.push({
          repo: wt.repo, ref: bse.ref, table: h.table, column: h.column, kind: h.kind,
          evidence: { repo: wt.repo, path, line: h.line, text: h.evidence },
        });
      }
      for (const g of sql.unsure) {
        tg.gaps.push({
          repo: wt.repo, ref: bse.ref, why: g.why,
          evidence: { repo: wt.repo, path, line: g.line, text: g.evidence },
        });
      }
    }

    if (warning) {
      // The facts are discarded rather than merged: a wrong overlay is worse than no overlay,
      // because it answers confidently.
      tg.added = tg.added.filter((u) => u.repo !== wt.repo || u.ref !== bse.ref);
      tg.symbols = tg.symbols.filter((n) => n.repo !== wt.repo || n.ref !== bse.ref);
      tg.symbolEdges = tg.symbolEdges.filter((e) => e.repo !== wt.repo || e.ref !== bse.ref);
      const mine = (x: { repo: string; ref: string }) => x.repo !== wt.repo || x.ref !== bse.ref;
      tg.endpoints = tg.endpoints.filter(mine);
      tg.outbound = tg.outbound.filter(mine);
      tg.topics = tg.topics.filter(mine);
      tg.sinks = tg.sinks.filter(mine);
      tg.sources = tg.sources.filter(mine);
      tg.supersedes = tg.supersedes.filter((x) => !x.startsWith(`${wt.repo} ${bse.ref} `));
    }
    tg.worktrees.push({
      repo: wt.repo, path: dir, branch, baseRef: bse.ref, baseSha: bse.sha,
      changed: warning ? [] : parseable, deleted: warning ? [] : deleted,
      skipped, dirty, baseAhead: bse.ahead, ...(warning ? { warning } : {}),
    });
    if (warning) { onProgress(`  ${warning}`); continue; }
    onProgress(`  ${wt.repo} @ ${branch} (based on ${bse.ref})  ${parseable.length} file(s) changed` +
      `${deleted.length ? `, ${deleted.length} deleted` : ""}${dirty ? ", uncommitted work included" : ""}`);
  }

  return tg;
}

/**
 * The organisation's graph as this ticket would leave it.
 *
 * The base index is not mutated — a ticket graph is a lens over it, and two tickets must be
 * able to exist at the same time without either seeing the other's changes.
 */
export function applyTicket(base: Index, tg: TicketGraph): Index {
  const dead = new Set(tg.supersedes);
  const touched = new Set(tg.worktrees.map((w) => `${w.repo} ${w.baseRef}`));

  const usages = base.usages.filter((u) =>
    !touched.has(`${u.repo} ${u.ref}`) || !dead.has(`${u.repo} ${u.ref} ${u.evidence.path}`));
  const gaps = base.gaps.filter((g) =>
    !touched.has(`${g.repo} ${g.ref}`) || !dead.has(`${g.repo} ${g.ref} ${g.evidence.path}`));

  return { ...base, usages: [...usages, ...tg.added], gaps: [...gaps, ...tg.gaps] };
}

/**
 * The symbol graph as this ticket would leave it.
 *
 * Call edges are re-resolved across the merged node set rather than carried over: a function
 * the branch ADDS has to become a resolvable target for calls that already existed, and one it
 * removes has to stop being one. Keeping the base's resolution would answer "who calls this"
 * with the shape of the code before the change.
 */
export function applyTicketGraph(base: SymbolGraph, tg: TicketGraph): SymbolGraph {
  const dead = new Set(tg.supersedes);
  const touched = new Set(tg.worktrees.filter((w) => !w.warning).map((w) => `${w.repo} ${w.baseRef}`));
  const live = (repo: string, ref: string, path: string) =>
    !touched.has(`${repo} ${ref}`) || !dead.has(`${repo} ${ref} ${path}`);

  const nodes = [...base.nodes.filter((n) => live(n.repo, n.ref, n.path)), ...tg.symbols];

  // API and pipeline facts are replaced file by file, exactly like the symbols. Anything the
  // branch did not touch is kept; anything it did is taken from the branch.
  const endpoints = [...base.endpoints.filter((e) => live(e.repo, e.ref, e.file)), ...tg.endpoints];
  const outbound = [...base.outbound.filter((o) => live(o.repo, o.ref, o.file)), ...tg.outbound];
  const topics = [...base.topics.filter((t) => live(t.repo, t.ref, t.file)), ...tg.topics];
  const sinks = [...base.sinks.filter((k) => live(k.repo, k.ref, k.file)), ...tg.sinks];
  const sources = [...base.sources.filter((x) => live(x.repo, x.ref, x.file)), ...tg.sources];

  // Re-linked, not carried over: a route the branch ADDS has to become reachable by calls that
  // already existed, and one it removes has to stop being reachable.
  const relinked = linkCalls(endpoints, outbound, {});
  // An edge belongs to the file its SOURCE is in, which is encoded in the node id.
  const pathOf = (id: string) => { const i = id.indexOf(":"); const j = id.indexOf(":", i + 1); return id.slice(i + 1, j); };
  const kept = base.edges.filter((e) => live(e.repo, e.ref, pathOf(e.from)));
  const r = resolveEdges(nodes, [...kept, ...tg.symbolEdges]);

  return {
    ...base,
    nodes,
    edges: r.edges,
    calls: { resolved: r.resolved, ambiguous: r.ambiguous, external: r.external, crossRepo: r.crossRepo },
    endpoints, outbound, topics, sinks, sources,
    links: relinked.links,
    unlinked: relinked.unlinked,
  };
}

export interface ImpactRow {
  table: string;
  column: string;
  change: "added" | "removed";
  kind: Kind;
  /** Where in the ticket this comes from. */
  sites: string[];
  /** Other services that already touch it — the reason this matters. */
  alsoTouchedBy: Array<{ repo: string; strongest: Kind; sites: number }>;
}

/**
 * What this ticket CHANGES about the organisation's data dependencies.
 *
 * Not "what does this branch touch" — a diff already says that. The question worth asking is
 * which of those touches is NEW, and who else is standing on it. A ticket that starts reading
 * a column three other services write is the one that needs a conversation before it merges,
 * and nothing in a pull request makes that visible.
 */
export function ticketImpact(base: Index, merged: Index, tg: TicketGraph): ImpactRow[] {
  const key = (u: Usage) => `${u.repo} ${u.table} ${u.column} ${u.kind}`;
  const touched = new Set(tg.worktrees.map((w) => `${w.repo} ${w.baseRef}`));
  const inScope = (u: Usage) => touched.has(`${u.repo} ${u.ref}`);

  const before = new Map<string, Usage>();
  for (const u of base.usages) if (inScope(u)) before.set(key(u), u);

  const after = new Map<string, Usage[]>();
  for (const u of merged.usages) {
    if (!inScope(u)) continue;
    const k = key(u);
    const list = after.get(k);
    if (list) list.push(u); else after.set(k, [u]);
  }

  // Who else touches a column — computed on the BASE, so it answers "who is already relying on
  // this", not "who relies on it including me".
  const others = new Map<string, Map<string, { strongest: Kind; sites: number }>>();
  for (const u of base.usages) {
    const tk = `${u.table} ${u.column}`;
    let byRepo = others.get(tk);
    if (!byRepo) { byRepo = new Map(); others.set(tk, byRepo); }
    const e = byRepo.get(u.repo) ?? { strongest: u.kind, sites: 0 };
    if (KIND_RANK[u.kind] < KIND_RANK[e.strongest]) e.strongest = u.kind;
    e.sites++;
    byRepo.set(u.repo, e);
  }

  const rows: ImpactRow[] = [];
  const emit = (u: Usage, change: ImpactRow["change"], sites: string[]) => {
    const byRepo = others.get(`${u.table} ${u.column}`) ?? new Map<string, { strongest: Kind; sites: number }>();
    rows.push({
      table: u.table, column: u.column || "*", change, kind: u.kind, sites,
      alsoTouchedBy: [...byRepo.entries()]
        .filter(([repo]) => repo !== u.repo)
        .map(([repo, v]) => ({ repo, strongest: v.strongest, sites: v.sites }))
        .sort((a, b) => KIND_RANK[a.strongest] - KIND_RANK[b.strongest] || b.sites - a.sites),
    });
  };

  for (const [k, list] of after) {
    if (before.has(k)) continue;
    const u = list[0]!;
    emit(u, "added", [...new Set(list.map((x) => `${x.evidence.path}:${x.evidence.line}`))].slice(0, 4));
  }
  for (const [k, u] of before) {
    if (after.has(k)) continue;
    emit(u, "removed", [`${u.evidence.path}:${u.evidence.line}`]);
  }

  // Changes other services already depend on come first — those are the ones to look at.
  return rows.sort((a, b) =>
    b.alsoTouchedBy.length - a.alsoTouchedBy.length ||
    KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
    a.table.localeCompare(b.table));
}

export function ticketPath(cfg: GraphConfig, ticket: string): string {
  return resolve(cfg.root, cfg.out, "tickets", `${ticket.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

export function saveTicket(cfg: GraphConfig, tg: TicketGraph): string {
  const p = ticketPath(cfg, tg.ticket);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(tg));
  return p;
}

export function loadTicket(cfg: GraphConfig, ticket: string): TicketGraph {
  const p = ticketPath(cfg, ticket);
  if (!existsSync(p)) throw new Error(`no graph for ${ticket} — run \`strata ticket ${ticket}\` first`);
  return JSON.parse(readFileSync(p, "utf8")) as TicketGraph;
}

export function listTickets(cfg: GraphConfig): string[] {
  const dir = resolve(cfg.root, cfg.out, "tickets");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => basename(f, ".json")).sort();
}
