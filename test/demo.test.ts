import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSampleOrg, removeSampleOrg } from "../src/demo.js";
import { extractSql } from "../src/extract.js";
import { extractOrm } from "../src/orm.js";

/**
 * The sample estate exists so somebody can verify an install without their own repositories.
 * If it stops exercising every layer it stops being evidence of anything, so the layers are
 * asserted here rather than assumed.
 */

test("the sample estate is real git repositories", () => {
  const root = mkdtempSync(join(tmpdir(), "strata-demo-test-"));
  try {
    const made = writeSampleOrg(root);
    assert.equal(made.length, 3);
    for (const dir of made) {
      assert.ok(existsSync(join(dir, ".git")), `${dir} is not a git repository`);
      const log = execFileSync("git", ["-C", dir, "log", "--oneline"]).toString();
      assert.ok(log.trim().length > 0, `${dir} has no commit`);
    }
    // Running it twice must not fail on "nothing to commit".
    writeSampleOrg(root);
    removeSampleOrg(root);
    assert.ok(!existsSync(join(root, "checkout-api")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the sample estate exercises every layer", () => {
  const root = mkdtempSync(join(tmpdir(), "strata-demo-test-"));
  try {
    writeSampleOrg(root);
    const read = (p: string) => readFileSync(join(root, p), "utf8");

    // Raw SQL, inside a template literal.
    const sql = extractSql(read("inventory-svc/src/holds.js"), "holds.js");
    assert.ok(sql.hits.some((h) => h.table === "stock" && h.kind === "WRITES"));

    // A .sql file, which is SQL end to end rather than hidden in strings.
    const file = extractSql(read("replenishment/reports/daily.sql"), "daily.sql");
    assert.ok(file.hits.some((h) => h.table === "holds"), "the .sql report found no table");

    // An ORM, where there is no SQL string at all.
    const model = extractOrm("stock.model.ts", read("replenishment/src/stock.model.ts"));
    assert.deepEqual(model.models.map((m) => m.table), ["stock"]);
    const svc = extractOrm("replenish.service.ts", read("replenishment/src/replenish.service.ts"));
    assert.ok(svc.sites.length >= 2, "the ORM service yielded no call sites");
    assert.ok(svc.sites.every((s) => s.certain), "an ORM site was not confidently resolved");
    const cols = new Set(svc.sites.flatMap((s) => s.columns.map((c) => c.column)));
    for (const c of ["sku", "on_hand", "reorder_level"]) {
      assert.ok(cols.has(c), `the ORM layer missed ${c}`);
    }

    // A call from one service to another, which is what makes it an ESTATE.
    assert.ok(read("checkout-api/src/inventory.client.ts").includes("/v1/holds"));
    assert.ok(read("inventory-svc/src/server.js").includes("/v1/holds"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
