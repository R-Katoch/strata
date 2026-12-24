import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sampleRepoCount, writeSampleOrg, removeSampleOrg } from "../src/demo.js";
import { extractSql } from "../src/extract.js";
import { extractOrm } from "../src/orm.js";
import { extractSymbols } from "../src/symbols.js";

/**
 * The sample estate exists so somebody can verify an install without their own repositories.
 * If it stops exercising every layer it stops being evidence of anything, so the layers are
 * asserted here rather than assumed.
 */

test("the sample estate is real git repositories", () => {
  const root = mkdtempSync(join(tmpdir(), "strata-demo-test-"));
  try {
    const made = writeSampleOrg(root);
    // Five services in three languages, plus the deploy repository that says what their
    // configuration actually IS. The count is derived so the tour cannot describe it wrongly.
    assert.equal(made.length, sampleRepoCount());
    assert.ok(made.length >= 5, "the estate must stay big enough to exercise every layer");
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

    // Java and Go, read without a compiler: declarations, and the data inside them.
    const java = extractSymbols("settlement", "main", "",
      "src/main/java/com/sample/SettlementRepository.java",
      read("settlement/src/main/java/com/sample/SettlementRepository.java"));
    assert.ok(java.nodes.some((n) => n.name === "SettlementRepository.dueToday"),
      `Java methods were not found: ${java.nodes.map((n) => n.name).join(", ")}`);
    assert.ok(extractSql(read("settlement/src/main/java/com/sample/SettlementRepository.java"),
      "SettlementRepository.java").hits.some((h) => h.table === "payouts"));

    const go = extractSymbols("ledger", "main", "", "store.go", read("ledger/store.go"));
    assert.ok(go.nodes.some((n) => n.name === "LedgerStore.Record"),
      `Go receivers were not kept: ${go.nodes.map((n) => n.name).join(", ")}`);
    assert.ok(extractSql(read("ledger/store.go"), "store.go").hits
      .some((h) => h.table === "ledger_entries"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
