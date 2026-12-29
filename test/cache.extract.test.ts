import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtractCache, EXTRACT_VERSION } from "../src/cache.js";

test("the extraction cache round-trips, and a foreign generator empties it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "strata-cache-"));
  const a = new ExtractCache(dir, "strata 0.1.0");
  a.set("sha1", "repo|src/a.ts", { endpoints: [{ path: "/x" }] });
  a.set("sha2", "repo|src/b.ts", { endpoints: [] });
  a.save(new Set(["sha1|repo|src/a.ts", "sha2|repo|src/b.ts"]));

  const b = new ExtractCache(dir, "strata 0.1.0");
  assert.equal(await b.load(), 2);
  assert.deepEqual(b.get("sha1", "repo|src/a.ts"), { endpoints: [{ path: "/x" }] });

  // A different strata may extract differently in ways nobody bumped the version for — its
  // cache is nothing to us, and that is the backstop, not an error.
  const c = new ExtractCache(dir, "strata 9.9.9");
  assert.equal(await c.load(), 0);

  // A corrupt file is an empty cache, never a crash: the cache is an optimisation.
  writeFileSync(join(dir, `extract-v${EXTRACT_VERSION}.jsonl`), "not json\n{broken");
  const d = new ExtractCache(dir, "strata 0.1.0");
  assert.equal(await d.load(), 0);
});

test("saving keeps only what this build saw, so branch churn cannot grow it forever", async () => {
  const dir = mkdtempSync(join(tmpdir(), "strata-cache-"));
  const a = new ExtractCache(dir, "g");
  a.set("sha1", "r|a.ts", 1);
  a.set("sha2", "r|b.ts", 2);
  a.save(new Set(["sha1|r|a.ts"]));
  const raw = readFileSync(join(dir, `extract-v${EXTRACT_VERSION}.jsonl`), "utf8");
  assert.ok(raw.includes("sha1") && !raw.includes("sha2"),
    "an unreferenced entry must not survive the save");
});
