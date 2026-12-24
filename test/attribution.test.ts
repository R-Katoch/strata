import { test } from "node:test";
import assert from "node:assert/strict";
import { enclosing } from "../src/build.js";
import type { SymbolNode } from "../src/symbols.js";

/**
 * Which symbol owns a fact.
 *
 * This is the join between the data layer and the symbol layer, and it decides the answer to
 * the question the whole tool exists for: WHICH FUNCTION touches this column.
 */

const n = (name: string, kind: SymbolNode["kind"], line: number, endLine: number): SymbolNode =>
  ({ id: `svc:f.ts:${name}`, repo: "svc", ref: "main", path: "f.ts", name, kind, line, endLine, exported: false });

test("a query inside a variable belongs to the function around it", () => {
  // Strictly innermost-wins attributed `const hold = await db.query(...)` to `hold`, so
  // "which function reads this column" answered with a local variable name. On the live
  // estate that was 81% of every attributed fact.
  const owner = enclosing([
    n("createHold", "function", 4, 20),
    n("hold", "const", 9, 11),
  ]);
  assert.equal(owner("svc", "main", "f.ts", 10), "svc:f.ts:createHold");
});

test("a method wins over the class that holds it", () => {
  const owner = enclosing([
    n("Repo", "class", 1, 40),
    n("Repo.save", "method", 10, 20),
  ]);
  assert.equal(owner("svc", "main", "f.ts", 15), "svc:f.ts:Repo.save");
});

test("the innermost function wins over an outer one", () => {
  const owner = enclosing([
    n("outer", "function", 1, 40),
    n("inner", "function", 10, 20),
  ]);
  assert.equal(owner("svc", "main", "f.ts", 15), "svc:f.ts:inner");
});

test("a module-level declaration keeps the fact when no function encloses it", () => {
  // Dropping it would make the column look untouched; the declaration really is the best
  // owner available here.
  const owner = enclosing([n("SQL", "const", 3, 6)]);
  assert.equal(owner("svc", "main", "f.ts", 4), "svc:f.ts:SQL");
});

test("a line inside nothing is attributed to nothing", () => {
  const owner = enclosing([n("f", "function", 10, 20)]);
  assert.equal(owner("svc", "main", "f.ts", 2), undefined);
  assert.equal(owner("svc", "main", "other.ts", 15), undefined);
});
