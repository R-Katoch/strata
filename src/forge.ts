import { execFile } from "node:child_process";
import { readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Where the list of repositories comes from.
 *
 * Two sources, and both matter. A forge token gives the ORGANISATION's repos — including the
 * ones nobody has cloned, which are exactly the ones a cross-repo question misses. A local
 * scan gives what is on this machine, which is what works offline and for someone who has no
 * token to spare.
 *
 * Both return the same shape, sorted by last activity, because the only way a human picks 24
 * repos out of 44 is by recency: the dormant ones are at the bottom and stay unticked.
 *
 * NOTE on the local scan: it asks the REMOTE-tracking refs, not the working tree, and it never
 * judges activity from a local branch. A clone you have not fetched in months reports its last
 * fetch, not the repo's last commit, and that is how a live repo gets called dormant.
 */

export type ForgeKind = "bitbucket" | "github" | "gitlab" | "local";

export interface RemoteRepo {
  name: string;
  /** ISO date of the last push/commit seen. "" when genuinely unknown. */
  updatedAt: string;
  /** The forge's idea of the default branch. */
  defaultBranch: string;
  cloneUrl: string;
  /**
   * The same repository over HTTPS.
   *
   * A forge returns an SSH URL first, which is right for a developer with a key loaded and
   * useless for anyone without one — anonymous access to a public estate fails with
   * "Permission denied (publickey)", which reads as a missing permission rather than a
   * missing key. Kept so a clone can retry over HTTPS instead of giving up.
   */
  httpsUrl?: string;
  /** Present for a local scan. */
  path?: string;
}

/** The env var a forge's token is read from, by convention. Overridable. */
export const DEFAULT_TOKEN_ENV: Record<Exclude<ForgeKind, "local">, string> = {
  bitbucket: "BITBUCKET_TOKEN",
  github: "GITHUB_TOKEN",
  gitlab: "GITLAB_TOKEN",
};

/** Bitbucket's API is the one that also wants a username alongside the token. */
export const DEFAULT_USER_ENV: Partial<Record<ForgeKind, string>> = {
  bitbucket: "BITBUCKET_USER",
};

export interface ForgeOptions {
  kind: ForgeKind;
  /** Workspace (Bitbucket), org or user (GitHub), group (GitLab). */
  workspace: string;
  token: string;
  /** Bitbucket app passwords authenticate as user:token. */
  user?: string;
  /** Self-hosted GitLab/GitHub Enterprise. */
  baseUrl?: string;
}

/**
 * Credentials, or none at all.
 *
 * An empty token used to be sent as `Authorization: Bearer `, which a forge rejects as BAD
 * credentials rather than ignoring — so a public organisation, which needs no token, failed
 * with "401 Bad credentials" and sent the reader hunting for one they do not need. Sending no
 * header falls back to anonymous access, which is enough to read any public estate.
 */
function authHeader(o: ForgeOptions): Record<string, string> {
  if (!o.token) {
    return o.kind === "github" ? { Accept: "application/vnd.github+json" } : {};
  }
  if (o.kind === "bitbucket") {
    // An app password needs Basic user:password; an access token is a Bearer. Both exist in
    // the wild, so the shape of what was supplied decides.
    if (o.user) return { Authorization: `Basic ${Buffer.from(`${o.user}:${o.token}`).toString("base64")}` };
    return { Authorization: `Bearer ${o.token}` };
  }
  if (o.kind === "gitlab") return { "PRIVATE-TOKEN": o.token };
  return { Authorization: `Bearer ${o.token}`, Accept: "application/vnd.github+json" };
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const r = await fetch(url, { headers });
  if (!r.ok) {
    const body = (await r.text()).slice(0, 200);
    throw new Error(`${r.status} ${r.statusText} from ${new URL(url).host}${body ? ` — ${body}` : ""}`);
  }
  return r.json();
}

/**
 * Every repository the token can see, most recently active first.
 *
 * Paged to completion rather than capped: a cap would silently hide the tail, and "the repo I
 * needed was not in the list" is indistinguishable from "it does not exist".
 */
export async function listRemoteRepos(o: ForgeOptions): Promise<RemoteRepo[]> {
  const h = authHeader(o);
  const out: RemoteRepo[] = [];

  if (o.kind === "bitbucket") {
    const base = o.baseUrl ?? "https://api.bitbucket.org";
    let url = `${base}/2.0/repositories/${encodeURIComponent(o.workspace)}` +
      `?sort=-updated_on&pagelen=100&fields=next,values.slug,values.updated_on,values.mainbranch.name,values.links.clone`;
    while (url) {
      const page = await getJson(url, h) as {
        next?: string;
        values?: Array<{ slug: string; updated_on?: string; mainbranch?: { name?: string };
                         links?: { clone?: Array<{ name: string; href: string }> } }>;
      };
      for (const v of page.values ?? []) {
        const ssh = v.links?.clone?.find((c) => c.name === "ssh")?.href;
        const https = v.links?.clone?.find((c) => c.name === "https")?.href;
        out.push({
          name: v.slug,
          updatedAt: v.updated_on ?? "",
          defaultBranch: v.mainbranch?.name ?? "",
          cloneUrl: ssh ?? https ?? "",
          ...(https ? { httpsUrl: https } : {}),
        });
      }
      url = page.next ?? "";
    }
    return out;
  }

  if (o.kind === "github") {
    const base = o.baseUrl ?? "https://api.github.com";
    for (let page = 1; ; page++) {
      // An org and a user are different endpoints and the caller may not know which they have,
      // so try the org first and fall back rather than making them tell us.
      let rows: Array<Record<string, unknown>> = [];
      try {
        rows = await getJson(`${base}/orgs/${encodeURIComponent(o.workspace)}/repos?sort=pushed&per_page=100&page=${page}`, h) as [];
      } catch {
        rows = await getJson(`${base}/users/${encodeURIComponent(o.workspace)}/repos?sort=pushed&per_page=100&page=${page}`, h) as [];
      }
      for (const r of rows) {
        out.push({
          name: String(r.name ?? ""),
          updatedAt: String(r.pushed_at ?? r.updated_at ?? ""),
          defaultBranch: String(r.default_branch ?? ""),
          cloneUrl: String(r.ssh_url ?? r.clone_url ?? ""),
          ...(r.clone_url ? { httpsUrl: String(r.clone_url) } : {}),
        });
      }
      if (rows.length < 100) break;
    }
    return out;
  }

  if (o.kind === "gitlab") {
    const base = o.baseUrl ?? "https://gitlab.com";
    for (let page = 1; ; page++) {
      const rows = await getJson(
        `${base}/api/v4/groups/${encodeURIComponent(o.workspace)}/projects` +
        `?order_by=last_activity_at&sort=desc&per_page=100&page=${page}&include_subgroups=true`, h) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          name: String(r.path ?? ""),
          updatedAt: String(r.last_activity_at ?? ""),
          defaultBranch: String(r.default_branch ?? ""),
          cloneUrl: String(r.ssh_url_to_repo ?? r.http_url_to_repo ?? ""),
          ...(r.http_url_to_repo ? { httpsUrl: String(r.http_url_to_repo) } : {}),
        });
      }
      if (rows.length < 100) break;
    }
    return out;
  }

  throw new Error(`"${o.kind}" is not a forge — use listLocalRepos for a directory scan`);
}

function git(dir: string, args: string[]): Promise<string> {
  return new Promise((ok) => {
    execFile("git", ["-C", dir, ...args], { timeout: 30_000 }, (err, stdout) => ok(err ? "" : stdout.toString().trim()));
  });
}

/**
 * Git clones directly inside a directory, most recently active first.
 *
 * Activity is taken from the newest REMOTE-tracking ref, never from a local branch or the
 * working tree. A clone nobody has fetched for months would otherwise report itself dormant
 * when the repo is busy — and a repo wrongly called dormant quietly stops being indexed.
 */
export async function listLocalRepos(dir: string): Promise<RemoteRepo[]> {
  const root = resolve(dir);
  const out: RemoteRepo[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (!existsSync(join(path, ".git"))) continue;
    const newestIn = async (where: string): Promise<string> => git(path, [
      "for-each-ref", "--sort=-committerdate", "--count=1",
      "--format=%(committerdate:iso-strict)%09%(refname:short)", where,
    ]);
    // Remote-tracking refs first, because on a clone they are the truth about the project.
    // Falling back to local heads matters: a repository created in place has no `origin` at
    // all, and reading only refs/remotes/origin reported it as having no branches — which is
    // how a perfectly good local estate came out as "no readable ref — skipped".
    let newest = await newestIn("refs/remotes/origin");
    let local = false;
    if (!newest) { newest = await newestIn("refs/heads"); local = Boolean(newest); }
    const head = local
      ? await git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"])
      : await git(path, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    out.push({
      name: entry.name,
      updatedAt: newest.split("\t")[0] ?? "",
      defaultBranch: head.replace(/^origin\//, ""),
      cloneUrl: await git(path, ["remote", "get-url", "origin"]),
      path,
    });
  }
  return out.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

/**
 * Branch names that represent a LINE OF DEVELOPMENT rather than a piece of work.
 *
 * Only these are auto-selected. Ranking branches purely by recency picks whatever someone
 * pushed this morning, which on any active repo means three feature branches — transient by
 * definition, merged and deleted within weeks, and useless as a description of the system. An
 * index full of them answers "what does this service do" with somebody's half-finished ticket.
 *
 * Covers the conventional names plus the versioned integration branches this kind of estate
 * grows (`dev_v2`, `dev_v16`) and release lines (`release/1.2`, `argo-master`).
 */
const EXACT = new Set([
  "master", "main", "develop", "dev", "trunk", "default",
  "staging", "stage", "qa", "uat", "preprod", "pre-prod", "production", "prod",
]);

/** `dev_v16`, `dev2`, `release/1.2`, `v3` — a line of development with a version on it. */
const VERSIONED = /^(dev|develop|release|rel|staging|stage|v)[._/-]?v?\d+(\.\d+)*$/i;

/** `argo-master`, `argo-dev` — an environment prefix on an exact name. */
const PREFIXED = /^(argo|gcp|aws|env)[-_/](.+)$/i;

/**
 * Compile a branch pattern supplied by a person.
 *
 * A plain name is a valid regular expression matching itself, so `master` and `dev_v\d+` go
 * through the same path and nobody has to know which they typed. Anchored, because an
 * unanchored `dev` would match `dev/PIDGE-1234-thing` — the exact mistake this replaces.
 * Case-insensitive, because branch names are typed by hand.
 *
 * Returns null for an invalid expression so the caller can say so rather than silently
 * matching nothing, which would look like "this repo has no branches".
 */
export function compileBranchPattern(pattern: string): RegExp | null {
  const p = pattern.trim();
  if (!p) return null;
  try {
    return new RegExp(`^(?:${p})$`, "i");
  } catch {
    return null;
  }
}

export function isIntegrationBranch(ref: string): boolean {
  const r = ref.toLowerCase();
  if (EXACT.has(r)) return true;
  if (VERSIONED.test(r)) return true;
  const p = PREFIXED.exec(r);
  if (p?.[2] && (EXACT.has(p[2]) || VERSIONED.test(p[2]))) return true;
  return false;
}

/**
 * The branches worth indexing for a repo, newest first.
 *
 * Asked of the clone's remote-tracking refs so it reflects the server. The default branch is
 * always included even when quiet — it is the production line, and an index without it cannot
 * answer "is this live".
 */
export async function liveBranches(
  dir: string, defaultBranch: string,
  opts: { max?: number; withinDays?: number; patterns?: { production?: string; integration?: string } } = {},
): Promise<Array<{ ref: string; updatedAt: string }>> {
  // `%(refname)` not `%(refname:short)`: git shortens `refs/remotes/origin/HEAD` to just
  // `origin`, which then survives the prefix strip and enters the config as a branch named
  // "origin" that resolves to nothing.
  const read = async (where: string): Promise<string> => git(dir, [
    "for-each-ref", "--sort=-committerdate",
    "--format=%(committerdate:iso-strict)%09%(refname)", where,
  ]);

  // Remote-tracking refs are the truth about a project that was cloned. A repository created
  // in place has none, and reading only those reported it as having NO BRANCHES — so a local
  // estate was configured with nothing to index and every repo came out "no readable ref".
  let raw = await read("refs/remotes/origin");
  let prefix = "refs/remotes/origin/";
  if (!raw.trim()) { raw = await read("refs/heads"); prefix = "refs/heads/"; }

  const all: Array<{ ref: string; updatedAt: string }> = [];
  for (const line of raw.split("\n")) {
    const [date, name] = line.split("\t");
    if (!date || !name) continue;
    if (name.endsWith("/HEAD")) continue;
    const ref = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    if (!ref || ref === "HEAD") continue;
    all.push({ ref, updatedAt: date });
  }
  // `for-each-ref --sort=-committerdate` already returns newest first; relied on below.

  const prod = compileBranchPattern(opts.patterns?.production ?? "");
  const integ = compileBranchPattern(opts.patterns?.integration ?? "");

  if (prod || integ) {
    /**
     * ONE branch per line of development — the most recent that matches.
     *
     * A versioned convention leaves its history behind: `dev_v3` is live while `dev_v2` and
     * `dev_v1` still exist and still match `dev_v\d+`. Indexing all of them answers questions
     * about branches nobody has deployed for a year, and worse, mixes them with the live one
     * so a reader cannot tell which answer is current. The most recent commit is the only
     * signal that holds across conventions — and it is why the version NUMBER is never used:
     * in this estate one repo's `dev_v16` has been dead since June while its `dev_v1` runs.
     */
    const picked: Array<{ ref: string; updatedAt: string }> = [];
    const take = (re: RegExp | null) => {
      if (!re) return;
      const hit = all.find((b) => re.test(b.ref));
      if (hit && !picked.some((p) => p.ref === hit.ref)) picked.push(hit);
    };
    take(prod);
    take(integ);

    // The declared default is kept even when it matches neither, because a repo whose
    // production branch is named something nobody anticipated is still better indexed than
    // not indexed at all.
    if (defaultBranch && !picked.some((p) => p.ref === defaultBranch)) {
      const d = all.find((b) => b.ref === defaultBranch);
      if (d) picked.push(d);
    }
    return picked;
  }

  // No patterns supplied: fall back to the built-in heuristic, newest first.
  const cutoff = opts.withinDays ? Date.now() - opts.withinDays * 86_400_000 : 0;
  const rows = all.filter((b) => {
    if (cutoff && Date.parse(b.updatedAt) < cutoff && b.ref !== defaultBranch) return false;
    return isIntegrationBranch(b.ref) || b.ref === defaultBranch;
  });

  const max = opts.max ?? 4;
  const picked = rows.slice(0, max);
  if (defaultBranch && !picked.some((r) => r.ref === defaultBranch)) {
    const d = rows.find((r) => r.ref === defaultBranch) ?? all.find((r) => r.ref === defaultBranch);
    picked.unshift(d ?? { ref: defaultBranch, updatedAt: "" });
  }
  return picked;
}

/**
 * Is the forge's declared default branch actually where the code is?
 *
 * Seen on a real estate: Bitbucket reported `main` as the default for a service whose `main`
 * held ONE commit while `master` held fifty-one and was newer. Indexing the declared default
 * produced a repo with zero files and no error — the worst possible outcome, because it looks
 * like success.
 *
 * Returns the better candidate and the evidence, or null when the default is fine.
 */
export async function suspectDefault(
  dir: string, defaultBranch: string,
): Promise<{ better: string; defaultCommits: number; betterCommits: number } | null> {
  if (!defaultBranch) return null;
  const count = async (ref: string): Promise<number> => {
    const out = await git(dir, ["rev-list", "--count", `refs/remotes/origin/${ref}`]);
    const n = Number(out.trim());
    return Number.isFinite(n) ? n : 0;
  };
  const d = await count(defaultBranch);
  // Only the conventional alternatives are considered. Any branch with more history would
  // otherwise flag every repo that has a long-running feature branch.
  for (const candidate of ["master", "main", "develop", "dev"]) {
    if (candidate === defaultBranch) continue;
    const c = await count(candidate);
    // Ten times the history is not a close call; it is a stub versus the real line.
    if (c > 0 && c >= Math.max(10, d * 10)) {
      return { better: candidate, defaultCommits: d, betterCommits: c };
    }
  }
  return null;
}
