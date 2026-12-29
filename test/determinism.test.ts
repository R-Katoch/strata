import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSampleOrg } from "../src/demo.js";
import { runInit } from "../src/init.js";
import { loadConfig } from "../src/config.js";
import { buildAll } from "../src/build.js";

/**
 * A cached build IS a fresh build, byte for byte — enforced, not promised.
 *
 * The extraction cache is only safe while this holds, and "the author ran the diff once by
 * hand" is not a guarantee. The sample estate builds in seconds, so the proof runs with every
 * test run: build fresh (which seeds the cache), build again from the cache, and compare
 * everything but the timestamps. The first divergence fails the suite and names itself.
 */

const STAMPS = new Set(["builtAt", "indexedAt", "remoteChecked", "remoteSha", "behind"]);

function comparable(x: unknown): string {
  return JSON.stringify(x, function (k, v: unknown) {
    return STAMPS.has(k) ? undefined : v;
  });
}

test("a cached build is byte-identical to a fresh one", async () => {
  const root = mkdtempSync(join(tmpdir(), "strata-determinism-"));
  try {
    writeSampleOrg(root);
    const cfgPath = join(root, "graph.yml");
    await runInit({
      configPath: cfgPath, envPath: join(root, ".env"),
      forge: "local", root, organisation: "Sample",
      production: "master|main", integration: "develop|dev",
      all: true, yes: true, skipCredentials: true,
    });
    const cfg = loadConfig(cfgPath);

    const fresh = await buildAll(cfg, { checkRemote: false, fetch: false, fresh: true });
    const cacheDir = join(root, ".strata", "cache");
    assert.ok(existsSync(cacheDir) && readdirSync(cacheDir).length > 0,
      "the fresh build must seed the cache for the next build to use");

    const cached = await buildAll(cfg, { checkRemote: false, fetch: false });

    assert.equal(comparable(cached.index), comparable(fresh.index),
      "the cached index differs from the fresh one — the cache is serving wrong facts");
    assert.equal(comparable(cached.graph), comparable(fresh.graph),
      "the cached graph differs from the fresh one — the cache is serving wrong facts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
