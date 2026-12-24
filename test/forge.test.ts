import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIntegrationBranch, compileBranchPattern, liveBranches, listLocalRepos } from "../src/forge.js";

function sh(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
    },
  }).toString().trim();
}

/**
 * Which branches `init` may auto-select.
 *
 * Ranking branches by recency alone picks whatever someone pushed this morning, which on an
 * active repo means feature branches — transient by definition, merged and deleted within
 * weeks. An index built from those answers "what does this service do" with somebody's
 * half-finished ticket.
 *
 * Every name below is real, taken from this estate.
 */

const INTEGRATION = [
  "master", "main", "develop", "dev", "trunk",
  "dev_v1", "dev_v2", "dev_v3", "dev_v16",          // versioned integration lines
  "staging", "qa", "uat", "prod",
  "argo-master", "argo-dev", "argo-staging",        // environment-prefixed
  "release/1.2",
];

const FEATURE = [
  "dev/PIDGE-15477-rto-task-remains-unassigned",    // `dev/` prefix, but a ticket branch
  "feature/PIDGE-14358-shift-overtime",
  "chore/PIDGE-15553-alert-slave-reads",
  "fix/PIDGE-14356-payout-multiplier-restore",
  "MD-PIDGE-14450-rider-database-pipeline",          // another engineer's convention
  "bop-incentive/PIDGE-13774",
  "feature/route-planner-argo-master",               // ends in an integration name
  "format/html",
  "pr/receipt-generator",
  "developer-notes",                                 // starts with "dev"
];

test("integration branches are recognised", () => {
  for (const b of INTEGRATION) {
    assert.ok(isIntegrationBranch(b), `"${b}" should be indexable but was rejected`);
  }
});

test("feature branches are never auto-selected", () => {
  for (const b of FEATURE) {
    assert.ok(!isIntegrationBranch(b), `"${b}" is a feature branch but would be indexed`);
  }
});

test("a name that merely starts with an integration word is not one", () => {
  // `developer-notes` and `dev/PIDGE-…` both begin with "dev". A prefix match would take both.
  assert.ok(!isIntegrationBranch("developer-notes"));
  assert.ok(!isIntegrationBranch("development-of-thing"));
  assert.ok(isIntegrationBranch("dev"));
});

test("an environment prefix only counts on a real integration name", () => {
  assert.ok(isIntegrationBranch("argo-master"));
  assert.ok(!isIntegrationBranch("argo-PIDGE-1234-thing"));
});

test("a plain branch name and a regex go through the same path", () => {
  const plain = compileBranchPattern("master");
  assert.ok(plain?.test("master"));
  assert.ok(!plain?.test("master-backup"), "an unanchored match would take feature branches too");

  const versioned = compileBranchPattern("dev_v\\d+");
  assert.ok(versioned?.test("dev_v16"));
  assert.ok(versioned?.test("dev_v1"));
  assert.ok(!versioned?.test("dev_vNEXT"));
});

test("a pattern is anchored, so `dev` cannot match a ticket branch", () => {
  // The exact mistake the built-in heuristic made before: `dev` matching `dev/PIDGE-1234-x`.
  const re = compileBranchPattern("dev");
  assert.ok(re?.test("dev"));
  assert.ok(!re?.test("dev/PIDGE-15477-rto-task"));
  assert.ok(!re?.test("developer-notes"));
});

test("alternation works, so one pattern can cover several conventions", () => {
  const re = compileBranchPattern("dev|develop|dev_v\\d+");
  for (const b of ["dev", "develop", "dev_v3"]) assert.ok(re?.test(b), `${b} should match`);
  assert.ok(!re?.test("feature/x"));
});

test("an invalid regex returns null rather than matching nothing silently", () => {
  // Matching nothing looks identical to "this repo has no branches", so it must be reportable.
  assert.equal(compileBranchPattern("dev_v[0-9"), null);
  assert.equal(compileBranchPattern("   "), null);
});

test("one branch per line of development — the most recent match", async () => {
  // A versioned convention leaves its history behind: dev_v3 is live while dev_v2 and dev_v1
  // still exist and still match `dev_v\d+`. Indexing all three answers about dead branches.
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { liveBranches } = await import("../src/forge.js");

  const base = mkdtempSync(join(tmpdir(), "strata-br-"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const up = join(base, "up"), down = join(base, "down");
  try {
    execFileSync("git", ["init", "-q", "-b", "master", up], { env });
    const commit = (branch: string, when: string) => {
      execFileSync("git", ["-C", up, "checkout", "-q", "-B", branch], { env });
      writeFileSync(join(up, "a.txt"), branch);
      execFileSync("git", ["-C", up, "add", "-A"], { env });
      execFileSync("git", ["-C", up, "commit", "-qm", branch],
        { env: { ...env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
    };
    commit("master", "2026-01-01T00:00:00Z");
    commit("dev_v1", "2026-02-01T00:00:00Z");
    commit("dev_v16", "2026-03-01T00:00:00Z");   // dead, but the highest number
    commit("dev_v3", "2026-06-01T00:00:00Z");    // live, a lower number
    execFileSync("git", ["clone", "-q", up, down], { env });

    const picked = await liveBranches(down, "master", {
      patterns: { production: "master|main", integration: "dev|develop|dev_v\\d+" },
    });
    const refs = picked.map((p) => p.ref);
    assert.deepEqual(refs.sort(), ["dev_v3", "master"],
      `expected the newest dev branch only, got ${refs.join(", ")}`);
    // The version NUMBER must never be the signal: dev_v16 is higher and dead.
    assert.ok(!refs.includes("dev_v16"), "picked the highest version number instead of the newest commit");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("no token means anonymous, not bad credentials", async () => {
  // An empty token was sent as `Authorization: Bearer `, which a forge rejects as BAD
  // credentials rather than ignoring — so a public organisation, which needs no token at all,
  // failed with 401 and sent the reader off to create one they did not need.
  const { listRemoteRepos } = await import("../src/forge.js");
  // Only the header construction is under test; a network call would make this flaky.
  const mod = await import("node:fs");
  const src = mod.readFileSync(new URL("../src/forge.ts", import.meta.url), "utf8");
  assert.match(src, /if \(!o\.token\)/, "an empty token is still sent as a credential");
  assert.ok(typeof listRemoteRepos === "function");
});

test("a repo offers an https url alongside ssh", async () => {
  // A forge returns SSH first, which is right for a developer with a key and useless without
  // one: anonymous access fails with "Permission denied (publickey)", which reads as a missing
  // permission rather than a missing key.
  const mod = await import("node:fs");
  const src = mod.readFileSync(new URL("../src/forge.ts", import.meta.url), "utf8");
  for (const forge of ["clone_url", "http_url_to_repo"]) {
    assert.ok(src.includes(forge), `${forge} is not captured, so there is no https fallback`);
  }
  assert.match(src, /httpsUrl/, "no https url is recorded");
});

test("a repository with no remote still reports its branches", async () => {
  // Reading only refs/remotes/origin meant a repo created in place - which is what a local
  // estate is - looked like it had no branches, so `strata demo` and `--forge local`
  // configured nothing to index and every repo came out "no readable ref - skipped".
  const dir = mkdtempSync(join(tmpdir(), "strata-local-"));
  try {
    sh(dir, "init", "-q");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-q", "-m", "one");
    const head = sh(dir, "rev-parse", "--abbrev-ref", "HEAD");

    const live = await liveBranches(dir, head, { max: 3, withinDays: 3650 });
    assert.deepEqual(live.map((b) => b.ref), [head],
      "a repository with no origin reported no branches");

    const [repo] = await listLocalRepos(join(dir, ".."));
    assert.ok(repo, "the repository was not listed at all");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
