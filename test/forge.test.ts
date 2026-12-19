import { test } from "node:test";
import assert from "node:assert/strict";
import { isIntegrationBranch, compileBranchPattern } from "../src/forge.js";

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
