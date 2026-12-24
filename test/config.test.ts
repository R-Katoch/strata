import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findConfig } from "../src/config.js";
import { DEPLOY_REPO_NAME } from "../src/init.js";

/**
 * A cross-repo index is used from OTHER repositories by definition. Resolving the config
 * against the current directory alone made `strata blast` say "no graph.yml, run init" from
 * every service repo, while a perfectly good index sat one folder away.
 */
test("the config is found from a nested working directory", () => {
  // realpath, because `process.chdir` resolves symlinks: on macOS the temp dir is /var, which
  // is a link to /private/var, so a raw string compare fails on a correct result.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "strata-cfg-")));
  try {
    writeFileSync(join(base, "graph.yml"), "organisation: T\n");
    const deep = join(base, "a", "b", "c");
    mkdirSync(deep, { recursive: true });
    const cwd = process.cwd();
    try {
      process.chdir(deep);
      assert.equal(findConfig(), resolve(base, "graph.yml"));
    } finally { process.chdir(cwd); }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("an explicit --config always wins", () => {
  const base = mkdtempSync(join(tmpdir(), "strata-cfg-"));
  try {
    const here = join(base, "graph.yml");
    const other = join(base, "other.yml");
    writeFileSync(here, "organisation: A\n");
    writeFileSync(other, "organisation: B\n");
    const cwd = process.cwd();
    try {
      process.chdir(base);
      assert.equal(findConfig(other), other);
    } finally { process.chdir(cwd); }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("STRATA_CONFIG is used, and a missing one is ignored rather than returned", () => {
  const base = mkdtempSync(join(tmpdir(), "strata-cfg-"));
  try {
    const real = join(base, "env.yml");
    writeFileSync(real, "organisation: E\n");
    const prev = process.env.STRATA_CONFIG;
    try {
      process.env.STRATA_CONFIG = real;
      assert.equal(findConfig(), real);
      // A stale pointer must not be handed back as if it existed — the caller would then fail
      // with a confusing parse error instead of clear guidance.
      process.env.STRATA_CONFIG = join(base, "gone.yml");
      assert.notEqual(findConfig(), join(base, "gone.yml"));
    } finally {
      if (prev === undefined) delete process.env.STRATA_CONFIG; else process.env.STRATA_CONFIG = prev;
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("the deploy-repo prompt matches real names and not every repo", () => {
  // Being wrong here costs one extra question in `init`; being silent costs a whole layer of
  // the graph, because nothing then explains why every `process.env.X` is a dead end.
  for (const yes of ["gitops", "infra", "k8s", "helm-charts", "platform-gitops",
    "company-infrastructure", "deployments", "argocd", "kubernetes"]) {
    assert.ok(DEPLOY_REPO_NAME.test(yes), `${yes} should look like a deployment repo`);
  }
  for (const no of ["payout-service", "pidge_backend", "checkout-api", "inventory",
    "platform-api", "deploy-notifier-service"]) {
    assert.equal(DEPLOY_REPO_NAME.test(no), false, `${no} should NOT be taken for one`);
  }
});
