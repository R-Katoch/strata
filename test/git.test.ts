import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRefs, listTree, readBlobs } from "../src/git.js";

function sh(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).toString().trim();
}

/** A clone whose LOCAL `dev` is deliberately behind `origin/dev` — the real-world trap. */
function fixture(): { dir: string; clean: () => void } {
  const base = mkdtempSync(join(tmpdir(), "strata-"));
  const up = join(base, "up"), down = join(base, "down");
  execFileSync("git", ["init", "-q", "-b", "master", up]);
  writeFileSync(join(up, "a.sql"), "SELECT old_col FROM riders;\n");
  sh(up, "add", "-A"); sh(up, "commit", "-qm", "one");
  sh(up, "checkout", "-qb", "dev");
  writeFileSync(join(up, "a.sql"), "SELECT old_col FROM riders WHERE x = 1;\n");
  sh(up, "add", "-A"); sh(up, "commit", "-qm", "dev base");

  execFileSync("git", ["clone", "-q", up, down]);
  sh(down, "checkout", "-q", "dev");          // local dev now == origin/dev

  // Upstream moves on; the clone fetches the ref but never merges it — the ordinary state of
  // any checkout somebody has not touched in months.
  writeFileSync(join(up, "a.sql"), "SELECT new_col FROM riders;\n");
  sh(up, "add", "-A"); sh(up, "commit", "-qm", "dev ahead");
  sh(down, "fetch", "-q", "origin");

  return { dir: down, clean: () => rmSync(base, { recursive: true, force: true }) };
}

test("a ref is read at the REMOTE commit, not the stale local branch", async () => {
  // The bug this catches: `resolveRefs` reported origin/dev's sha while `listTree` was handed
  // the ref NAME and re-resolved it to the local branch — 1,839 commits behind in
  // pidge_backend. The index then labelled a year-old tree with today's sha.
  const { dir, clean } = fixture();
  try {
    const { found } = await resolveRefs(dir, ["dev"]);
    const dev = found.find((f) => f.ref === "dev");
    assert.ok(dev, "dev was not resolved");
    assert.equal(dev.sha, sh(dir, "rev-parse", "origin/dev"), "resolved the local branch, not origin");
    assert.notEqual(dev.sha, sh(dir, "rev-parse", "dev"), "fixture is wrong: local and origin agree");

    const tree = await listTree(dir, dev.sha);
    const entry = tree.find((e) => e.path === "a.sql");
    assert.ok(entry);
    const src = (await readBlobs(dir, [entry.blob])).get(entry.blob) ?? "";
    assert.match(src, /new_col/, "read the stale local tree instead of the remote one");
  } finally { clean(); }
});

test("a missing ref is reported, never silently skipped", async () => {
  const { dir, clean } = fixture();
  try {
    const { found, missing } = await resolveRefs(dir, ["dev", "dev_v99"]);
    assert.deepEqual(missing, ["dev_v99"]);
    assert.equal(found.length, 1);
  } finally { clean(); }
});

test("readBlobs is byte-exact, including non-ASCII", async () => {
  // The batch protocol frames by BYTE length. Reading it as a string desyncs every frame after
  // the first multi-byte character, so each later file gets a neighbour's contents.
  const { dir, clean } = fixture();
  try {
    const sha = sh(dir, "rev-parse", "origin/dev");
    const tree = await listTree(dir, sha);
    // Add files with multi-byte content to the object store and read them in one batch.
    const shas: string[] = [];
    for (const text of ["-- ₹ rupee\nSELECT a FROM t;\n", "-- émoji 🚚\nSELECT b FROM u;\n", "plain\n"]) {
      const f = join(dir, "tmp.txt");
      writeFileSync(f, text);
      shas.push(sh(dir, "hash-object", "-w", f));
    }
    const got = await readBlobs(dir, [...shas, ...tree.map((e) => e.blob)]);
    assert.match(got.get(shas[0]!) ?? "", /₹ rupee/);
    assert.match(got.get(shas[1]!) ?? "", /émoji 🚚/);
    assert.equal(got.get(shas[2]!), "plain\n", "the frame after multi-byte content desynced");
  } finally { clean(); }
});

test("a symlink is not listed as a source file", async () => {
  // git reports a symlink as a blob; its contents are the TARGET PATH, which would then be
  // parsed as that file's own source, under the link's name. Only the mode tells them apart.
  const dir = mkdtempSync(join(tmpdir(), "strata-symlink-"));
  try {
    sh(dir, "init", "-q");
    writeFileSync(join(dir, "real.ts"), "export const a = 1;\n");
    symlinkSync("real.ts", join(dir, "alias.ts"));
    sh(dir, "add", "-A");
    sh(dir, "commit", "-q", "-m", "x");
    const sha = sh(dir, "rev-parse", "HEAD");
    const paths = (await listTree(dir, sha)).map((e) => e.path);
    assert.ok(paths.includes("real.ts"), "the real file is missing");
    assert.ok(!paths.includes("alias.ts"), "the symlink was listed as a source file");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
