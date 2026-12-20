import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIndex, saveIndex } from "../src/build.js";
import { emptyIndex } from "../src/index-model.js";
import type { GraphConfig } from "../src/config.js";

/**
 * The index is cached in-process because the MCP server is long-lived and was re-parsing up to
 * 120MB of JSON per tool call. A cache that can serve a stale answer is worse than that cost,
 * so these tests are about invalidation, not speed.
 */
function fixture(): { cfg: GraphConfig; clean: () => void } {
  const root = mkdtempSync(join(tmpdir(), "strata-cache-"));
  return {
    cfg: {
      organisation: "T", root, refs: ["master"], repos: [], datastores: [],
      patterns: { internalPackages: [], exclude: [] }, out: ".strata", checks: [],
    },
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("a rebuild in this process is never served from the cache", () => {
  const { cfg, clean } = fixture();
  try {
    const a = emptyIndex("T");
    a.usages.push({ repo: "r", ref: "master", table: "first", column: "c", kind: "FILTERS",
      evidence: { repo: "r", path: "a.ts", line: 1, text: "" } });
    saveIndex(cfg, a);
    assert.equal(loadIndex(cfg).usages[0]?.table, "first");

    const b = emptyIndex("T");
    b.usages.push({ repo: "r", ref: "master", table: "second", column: "c", kind: "FILTERS",
      evidence: { repo: "r", path: "a.ts", line: 1, text: "" } });
    saveIndex(cfg, b);
    assert.equal(loadIndex(cfg).usages[0]?.table, "second", "served the pre-rebuild index");
  } finally { clean(); }
});

test("a rebuild by another process is picked up", () => {
  // The common case: a build runs in one terminal while an MCP server answers in another.
  // Holding the parse forever would serve stale answers until the server restarted.
  const { cfg, clean } = fixture();
  try {
    const a = emptyIndex("T");
    a.usages.push({ repo: "r", ref: "master", table: "before", column: "c", kind: "FILTERS",
      evidence: { repo: "r", path: "a.ts", line: 1, text: "" } });
    saveIndex(cfg, a);
    assert.equal(loadIndex(cfg).usages[0]?.table, "before");

    // Written behind the loader's back, as another process would.
    const file = join(cfg.root, cfg.out, "index.json");
    const outside = emptyIndex("T");
    outside.usages.push({ repo: "r", ref: "master", table: "after", column: "c", kind: "FILTERS",
      evidence: { repo: "r", path: "a.ts", line: 1, text: "" } });
    writeFileSync(file, JSON.stringify(outside));

    assert.equal(loadIndex(cfg).usages[0]?.table, "after", "served a stale index after an external write");
  } finally { clean(); }
});

test("a missing index says how to create one", () => {
  const { cfg, clean } = fixture();
  try {
    assert.throws(() => loadIndex(cfg), /strata build/);
  } finally { clean(); }
});
