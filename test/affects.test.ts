import { test } from "node:test";
import assert from "node:assert/strict";
import { affects } from "../src/affects.js";
import { emptyIndex, type Index } from "../src/index-model.js";
import type { SymbolGraph } from "../src/graph.js";

/**
 * "What changes if this stored value changes" is the question a coding agent has to ask
 * before it edits a configuration row — and the one question no single other layer answers.
 * Getting it wrong is expensive in a specific way: an agent that sees only the reads edits a
 * column believing two call sites are affected, having missed that a guard on its value
 * switches an entire pathway off.
 */

function estate(): { ix: Index; g: SymbolGraph } {
  const ix = emptyIndex("Acme");
  ix.refs.push({
    repo: "orders", ref: "main", sha: "a", remoteSha: "", remoteChecked: false,
    behind: 0, files: 1, indexedAt: "",
  });
  ix.usages.push({
    repo: "orders", ref: "main", table: "allocation_configs", column: "breach_mode",
    kind: "PROJECTS", symbol: "orders:src/cfg.ts:loadConfig",
    evidence: { repo: "orders", path: "src/cfg.ts", line: 10, text: "select breach_mode" },
  }, {
    repo: "orders", ref: "main", table: "allocation_configs", column: "created_at",
    kind: "PROJECTS",
    evidence: { repo: "orders", path: "src/cfg.ts", line: 11, text: "select created_at" },
  });
  // `created_at` also belongs to four other tables, which is what makes it useless as evidence.
  for (const t of ["orders", "riders", "trips", "payouts"]) {
    ix.usages.push({
      repo: "orders", ref: "main", table: t, column: "created_at", kind: "PROJECTS",
      evidence: { repo: "orders", path: `src/${t}.ts`, line: 1, text: "select created_at" },
    });
  }

  const node = (id: string, name: string): SymbolGraph["nodes"][number] => ({
    id, repo: "orders", ref: "main", path: "src/x.ts", name, kind: "function",
    line: 1, endLine: 9, exported: true,
  });
  const g: SymbolGraph = {
    version: 1, builtAt: "", coverage: {},
    calls: { resolved: 0, ambiguous: 0, external: 0, crossRepo: 0 },
    endpoints: [], outbound: [], links: [], unlinked: [], topics: [], sinks: [], sources: [],
    nodes: [node("orders:src/cfg.ts:loadConfig", "loadConfig"),
      node("orders:src/a.ts:fulfill", "fulfill"),
      node("orders:src/a.ts:applyBreach", "applyBreach"),
      node("orders:src/a.ts:deepHelper", "deepHelper")],
    edges: [
      {
        from: "orders:src/a.ts:fulfill", to: "orders:src/a.ts:applyBreach", kind: "calls",
        repo: "orders", ref: "main", when: "cfg.breach_mode === 'hard'",
      },
      {
        from: "orders:src/a.ts:applyBreach", to: "orders:src/a.ts:deepHelper", kind: "calls",
        repo: "orders", ref: "main",
      },
    ],
  };
  return { ix, g };
}

test("a guard on the value, and everything past it, is part of the answer", () => {
  const { ix, g } = estate();
  const a = affects(ix, g, "allocation_configs.breach_mode");
  const how = (k: string): string[] => a.result.rows.filter((r) => r.how === k).map((r) => r.what);

  assert.equal(how("read").length, 1, "the read is reported");
  assert.equal(how("guard").length, 1, "the condition that gates a call is reported");
  assert.match(how("guard")[0] ?? "", /fulfill calls applyBreach/);
  // The part a reader cannot work out alone: the guard turns off applyBreach, and whatever
  // applyBreach calls goes with it.
  assert.deepEqual(how("gated call"), ["deepHelper"]);
});

test("a column many tables share is not treated as evidence, and the skip is reported", () => {
  // `created_at` belongs to five tables here. A condition mentioning it says nothing about
  // which one, and matching on it reported unrelated code as gated by this config.
  const { ix, g } = estate();
  const a = affects(ix, g, "allocation_configs");
  assert.equal(a.blindSpots.some((b) => /named the same as columns of many other tables/.test(b)
    && b.includes("created_at")), true);
  // Asking for it BY NAME searches it anyway — the asker knows something this does not.
  const named = affects(ix, g, "allocation_configs.created_at");
  assert.equal(named.blindSpots.some((b) => /named the same/.test(b)), false);
});

test("a guard in a repository that never touches the table is not counted", () => {
  // A condition on `breach_mode` inside a service that never reads `allocation_configs` is a
  // different `breach_mode`.
  const { ix, g } = estate();
  g.nodes.push({
    id: "other:src/z.ts:unrelated", repo: "other", ref: "main", path: "src/z.ts",
    name: "unrelated", kind: "function", line: 1, endLine: 2, exported: true,
  });
  g.edges.push({
    from: "other:src/z.ts:unrelated", to: "other:src/z.ts:unrelated", kind: "calls",
    repo: "other", ref: "main", when: "x.breach_mode === 'soft'",
  });
  const a = affects(ix, g, "allocation_configs");
  assert.equal(a.result.rows.some((r) => r.repo === "other"), false);
});

test("it never says which WAY the behaviour changes", () => {
  // The condition is quoted, never evaluated. Whether `!cfg.disabled` means the feature is on
  // depends on the value — data this index does not hold, and the worst possible thing to be
  // confidently wrong about.
  const { ix, g } = estate();
  const a = affects(ix, g, "allocation_configs.breach_mode");
  assert.equal(a.blindSpots.some((b) => /quoted, never evaluated/.test(b)), true);
});

test("nothing indexed is said plainly, not as an empty answer", () => {
  const { ix, g } = estate();
  const a = affects(ix, g, "zzz_no_such_table.zzz");
  assert.deepEqual(a.result.rows, []);
  assert.equal(a.blindSpots.some((b) => /nothing indexed reads/.test(b)), true);
});
