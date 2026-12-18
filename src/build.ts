import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join, resolve, extname } from "node:path";
import type { GraphConfig } from "./config.js";
import { repoPath } from "./config.js";
import { isRepo, resolveRefs, listTree, readBlobs, remoteSha, behindBy, fetchRemote } from "./git.js";
import { extractSql, extractDefinitions } from "./extract.js";
import { emptyIndex, type Index, type Usage, type Gap } from "./index-model.js";

/**
 * Building the index.
 *
 * The shape of the work, and why it is cheap: for each repo, read every ref's tree, collect the
 * UNION of blob shas across those refs, read each blob exactly once, parse it once, and tag the
 * result with every ref whose tree contained it. A file identical on `master` and `dev_v2` is
 * parsed once. In practice dev and master differ in tens of files out of thousands, so indexing
 * three refs costs barely more than indexing one — which is what makes per-ref indexing
 * affordable rather than a three-fold tax.
 *
 * No model is involved anywhere in here. This is a parser and some git plumbing: the entire
 * build costs CPU and a handful of subprocesses, not tokens.
 */

export const PARSEABLE = new Set([".ts", ".js", ".tsx", ".jsx", ".mjs", ".cjs", ".sql", ".py"]);

export interface BuildOptions {
  /** Repos to build; empty means all of them. */
  only?: string[];
  /** Ask the forge where each ref actually points. Off makes a build fully offline. */
  checkRemote?: boolean;
  /**
   * Fetch before reading. Updates remote-tracking refs only — it does not touch the working
   * tree, any local branch, or anything uncommitted, so it stays safe to run against a clone
   * somebody is working in. Without it the index is only as current as their last fetch.
   */
  fetch?: boolean;
  onProgress?: (line: string) => void;
}

export async function build(cfg: GraphConfig, opts: BuildOptions = {}): Promise<Index> {
  const ix = emptyIndex(cfg.organisation);
  const say = opts.onProgress ?? (() => {});
  const wanted = opts.only?.length ? new Set(opts.only) : null;

  for (const repo of cfg.repos) {
    if (wanted && !wanted.has(repo.name)) continue;
    const dir = repoPath(cfg, repo);
    if (!isRepo(dir)) {
      say(`  ${repo.name}: not a git clone at ${dir} — skipped`);
      // Not silent: a repo in the config that is not on disk is a finding about the config.
      ix.missing.push(...(repo.refs ?? []).map((ref) => ({ repo: repo.name, ref })));
      continue;
    }

    if (opts.fetch) {
      const f = await fetchRemote(dir);
      if (!f.ok) say(`  ${repo.name}: fetch failed (${f.why}) — indexing what the clone already has`);
    }
    const { found, missing } = await resolveRefs(dir, repo.refs ?? cfg.refs);
    for (const ref of missing) ix.missing.push({ repo: repo.name, ref });

    // One tree per ref, then the union of blobs — each read and parsed exactly once.
    const trees = new Map<string, Awaited<ReturnType<typeof listTree>>>();
    const blobRefs = new Map<string, Set<string>>();   // blob -> refs containing it
    const blobPath = new Map<string, string>();        // blob -> a path (for evidence)

    // Read by SHA, not by ref name — see listTree. The sha is the one `resolveRefs` reported,
    // so what is parsed and what the index claims was parsed cannot drift apart.
    for (const { ref, sha } of found) {
      const tree = (await listTree(dir, sha)).filter((e) => keep(e.path, cfg, repo.exclude ?? []));
      trees.set(ref, tree);
      for (const e of tree) {
        if (!blobRefs.has(e.blob)) { blobRefs.set(e.blob, new Set()); blobPath.set(e.blob, e.path); }
        blobRefs.get(e.blob)!.add(ref);
      }
    }

    const blobs = [...blobRefs.keys()];
    const contents = await readBlobs(dir, blobs);
    let usages = 0;

    for (const blob of blobs) {
      const src = contents.get(blob);
      const path = blobPath.get(blob)!;
      if (!src) continue;
      const refs = [...blobRefs.get(blob)!];

      const sql = extractSql(src);
      const defs = extname(path) === ".sql" || /migration|model|entit/i.test(path)
        ? extractDefinitions(src, path)
        : [];

      for (const h of [...sql.hits, ...defs]) {
        for (const ref of refs) {
          ix.usages.push({
            repo: repo.name, ref, table: h.table, column: h.column, kind: h.kind,
            evidence: { repo: repo.name, path, line: h.line, text: h.evidence },
          } satisfies Usage);
          usages++;
        }
      }
      for (const g of sql.unsure) {
        for (const ref of refs) {
          ix.gaps.push({
            repo: repo.name, ref, why: g.why,
            evidence: { repo: repo.name, path, line: g.line, text: g.evidence },
          } satisfies Gap);
        }
      }
    }

    for (const { ref, sha } of found) {
      const rs = opts.checkRemote ? await remoteSha(dir, ref) : "";
      ix.refs.push({
        repo: repo.name, ref, sha,
        remoteSha: rs,
        behind: rs ? await behindBy(dir, sha, rs) : -1,
        files: trees.get(ref)?.length ?? 0,
        indexedAt: new Date().toISOString(),
      });
    }
    say(`  ${repo.name}: ${found.length} ref(s), ${blobs.length} unique file(s), ${usages} usage(s)` +
        (missing.length ? ` — missing ref(s): ${missing.join(", ")}` : ""));
  }
  return ix;
}

/** Is this file worth parsing? */
export function keep(path: string, cfg: GraphConfig, repoExclude: string[]): boolean {
  if (!PARSEABLE.has(extname(path))) return false;
  for (const ex of [...cfg.patterns.exclude, ...repoExclude]) {
    if (ex.endsWith("/") ? path.includes(ex) : path.endsWith(ex) || path.includes(`/${ex}`)) return false;
  }
  return true;
}

export function indexFile(cfg: GraphConfig): string {
  return resolve(cfg.root, cfg.out, "index.json");
}

export function saveIndex(cfg: GraphConfig, ix: Index): string {
  const file = indexFile(cfg);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(ix));
  return file;
}

export function loadIndex(cfg: GraphConfig): Index {
  const file = indexFile(cfg);
  if (!existsSync(file)) {
    throw new Error(`no index at ${file} — run \`orggraph build\` first`);
  }
  return JSON.parse(readFileSync(file, "utf8")) as Index;
}
