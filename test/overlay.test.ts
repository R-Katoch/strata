import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTicket, applyTicket, ticketImpact, findWorktrees } from "../src/overlay.js";
import { build } from "../src/build.js";
import { blastRadius } from "../src/query.js";
import { liveBranches } from "../src/forge.js";
import type { GraphConfig } from "../src/config.js";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
function sh(dir: string, ...a: string[]): string {
  return execFileSync("git", ["-C", dir, ...a], { env: ENV }).toString().trim();
}

/**
 * Two services sharing one table, cloned from upstreams, plus a worktree on a feature branch.
 * This is the smallest fixture that can show the thing worth showing: a change in one repo
 * landing on a column another repo already writes.
 */
function estate(): { cfg: GraphConfig; base: string; clean: () => void } {
  const base = mkdtempSync(join(tmpdir(), "strata-est-"));
  const clones = join(base, "clones");
  mkdirSync(clones, { recursive: true });

  const make = (name: string, body: string) => {
    const up = join(base, "up", name);
    mkdirSync(up, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", up], { env: ENV });
    writeFileSync(join(up, "app.js"), body);
    sh(up, "add", "-A"); sh(up, "commit", "-qm", "one");
    execFileSync("git", ["clone", "-q", up, join(clones, name)], { env: ENV });
  };
  make("writer", "const q = `UPDATE orders SET status = 3 WHERE id = :id`;\n");
  make("reader", "const q = `SELECT o.id FROM orders o`;\n");

  const cfg: GraphConfig = {
    organisation: "Test", root: clones, refs: ["main"],
    repos: [{ name: "writer", refs: ["main"], exclude: [] }, { name: "reader", refs: ["main"], exclude: [] }],
    datastores: [], patterns: { internalPackages: [], exclude: [] }, out: ".strata", checks: [],
  };
  return { cfg, base, clean: () => rmSync(base, { recursive: true, force: true }) };
}

test("a worktree overlays the org graph instead of becoming its own", async () => {
  const { cfg, base, clean } = estate();
  try {
    const ix = await build(cfg, { checkRemote: false });
    assert.equal(blastRadius(ix, "orders", "status").result.length, 1, "fixture: only writer should touch status");

    // The feature branch starts reading a column the other service writes.
    const wt = join(base, "wt-reader");
    sh(join(cfg.root, "reader"), "worktree", "add", "-q", "-b", "feature/T-1", wt, "origin/main");
    writeFileSync(join(wt, "app.js"), "const q = `SELECT o.id FROM orders o WHERE o.status = 3`;\n");

    const found = await findWorktrees(cfg);
    assert.equal(found.length, 1, "the worktree was not discovered");
    assert.equal(found[0]!.repo, "reader");
    assert.equal(found[0]!.branch, "feature/T-1");

    const tg = await buildTicket(cfg, ix, "T-1", [{ repo: "reader", path: wt }]);
    assert.equal(tg.worktrees.length, 1);
    assert.ok(tg.worktrees[0]!.dirty, "uncommitted work was not noticed");
    assert.equal(tg.worktrees[0]!.baseRef, "main");

    const merged = applyTicket(ix, tg);
    const after = blastRadius(merged, "orders", "status").result.map((r) => r.repo).sort();
    assert.deepEqual(after, ["reader", "writer"], "the ticket's read did not reach the org-wide answer");

    // The base must be untouched — two tickets have to coexist without seeing each other.
    assert.equal(blastRadius(ix, "orders", "status").result.length, 1, "applyTicket mutated the base index");
  } finally { clean(); }
});

test("impact names the services already standing on what the ticket touches", async () => {
  const { cfg, base, clean } = estate();
  try {
    const ix = await build(cfg, { checkRemote: false });
    const wt = join(base, "wt-reader");
    sh(join(cfg.root, "reader"), "worktree", "add", "-q", "-b", "feature/T-2", wt, "origin/main");
    writeFileSync(join(wt, "app.js"), "const q = `SELECT o.id FROM orders o WHERE o.status = 3`;\n");

    const tg = await buildTicket(cfg, ix, "T-2", [{ repo: "reader", path: wt }]);
    const rows = ticketImpact(ix, applyTicket(ix, tg), tg);

    const added = rows.find((r) => r.table === "orders" && r.column === "status" && r.change === "added");
    assert.ok(added, `no added dependency on orders.status (got ${rows.map((r) => r.table + "." + r.column).join(", ")})`);
    assert.ok(added.alsoTouchedBy.some((o) => o.repo === "writer" && o.strongest === "WRITES"),
      "did not report that another service writes this column");
    assert.ok(!added.alsoTouchedBy.some((o) => o.repo === "reader"), "counted the ticket's own repo as another service");
  } finally { clean(); }
});

test("removing a read is reported as removed", async () => {
  const { cfg, base, clean } = estate();
  try {
    const ix = await build(cfg, { checkRemote: false });
    const wt = join(base, "wt-reader");
    sh(join(cfg.root, "reader"), "worktree", "add", "-q", "-b", "feature/T-3", wt, "origin/main");
    writeFileSync(join(wt, "app.js"), "const q = `SELECT 1`;\n");

    const tg = await buildTicket(cfg, ix, "T-3", [{ repo: "reader", path: wt }]);
    const rows = ticketImpact(ix, applyTicket(ix, tg), tg);
    assert.ok(rows.some((r) => r.table === "orders" && r.change === "removed"),
      "dropping the only read of a table was not reported");
  } finally { clean(); }
});

test("liveBranches never returns origin/HEAD as a branch", async () => {
  // `%(refname:short)` shortens refs/remotes/origin/HEAD to "origin", which then passed the
  // prefix strip and was written into graph.yml as a branch that resolves to nothing.
  const { cfg, clean } = estate();
  try {
    const dir = join(cfg.root, "writer");
    execFileSync("git", ["-C", dir, "remote", "set-head", "origin", "main"], { env: ENV });
    const refs = (await liveBranches(dir, "main", { max: 5 })).map((b) => b.ref);
    assert.ok(!refs.includes("origin"), `"origin" leaked in as a branch: ${refs.join(", ")}`);
    assert.ok(!refs.includes("HEAD"), `"HEAD" leaked in as a branch: ${refs.join(", ")}`);
    assert.ok(refs.includes("main"));
  } finally { clean(); }
});

test("a ticket's new endpoint appears, and a removed one disappears", async () => {
  // Without carrying API facts, `--ticket` answered about routes from the BASE while claiming
  // to describe the branch: a ticket that adds an endpoint showed nothing, and one that
  // deletes an endpoint still showed it.
  const { buildTicket, applyTicketGraph } = await import("../src/overlay.js");
  const { endpoints: listEndpoints } = await import("../src/query-api.js");
  const { buildAll } = await import("../src/build.js");

  const base = mkdtempSync(join(tmpdir(), "strata-tkt-"));
  const clones = join(base, "clones");
  mkdirSync(clones, { recursive: true });
  try {
    const up = join(base, "up", "svc");
    mkdirSync(up, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", up], { env: ENV });
    writeFileSync(join(up, "routes.js"),
      `module.exports = [{ method: 'GET', path: '/old', options: { handler: h } }]\n`);
    sh(up, "add", "-A"); sh(up, "commit", "-qm", "one");
    execFileSync("git", ["clone", "-q", up, join(clones, "svc")], { env: ENV });

    const cfg: GraphConfig = {
      organisation: "T", root: clones, refs: ["main"],
      repos: [{ name: "svc", refs: ["main"], exclude: [] }],
      datastores: [], patterns: { internalPackages: [], exclude: [] }, out: ".strata", checks: [],
    };
    const { index, graph } = await buildAll(cfg, { checkRemote: false });
    assert.deepEqual(listEndpoints(graph).result.map((e) => e.path), ["/old"]);

    // The branch replaces the route.
    const wt = join(base, "wt");
    sh(join(clones, "svc"), "worktree", "add", "-q", "-b", "feature/T-9", wt, "origin/main");
    writeFileSync(join(wt, "routes.js"),
      `module.exports = [{ method: 'GET', path: '/new', options: { handler: h } }]\n`);

    const tg = await buildTicket(cfg, index, "T-9", [{ repo: "svc", path: wt }]);
    const merged = applyTicketGraph(graph, tg);
    const paths = listEndpoints(merged).result.map((e) => e.path);

    assert.ok(paths.includes("/new"), `the ticket's new route is missing: ${paths.join(", ")}`);
    assert.ok(!paths.includes("/old"), `a route the ticket deleted is still reported: ${paths.join(", ")}`);
    // The base must be untouched — two tickets have to coexist.
    assert.deepEqual(listEndpoints(graph).result.map((e) => e.path), ["/old"], "applyTicketGraph mutated the base");
  } finally { rmSync(base, { recursive: true, force: true }); }
});
