import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSymbols, resolveEdges } from "../src/symbols.js";
import { callers, symbolsTouching } from "../src/query.js";
import type { SymbolGraph } from "../src/build.js";
import type { Index } from "../src/index-model.js";

const TS = `
import { helper } from "./util";

export class RiderService {
  async compute(id: string) {
    const rows = await this.load(id);
    return helper(rows);
  }
  load(id: string) { return db.query(\`SELECT r.name FROM riders r WHERE r.id = :id\`); }
}

export function entry(id: string) {
  const svc = new RiderService();
  return svc.compute(id);
}
`;

function graph(nodes: ReturnType<typeof extractSymbols>["nodes"], edges: ReturnType<typeof extractSymbols>["edges"]): SymbolGraph {
  const r = resolveEdges(nodes, edges);
  return {
    version: 1, builtAt: "now", nodes, edges: r.edges, coverage: {},
    calls: { resolved: r.resolved, ambiguous: r.ambiguous, external: r.external, crossRepo: r.crossRepo },
    endpoints: [], outbound: [], links: [], unlinked: [], topics: [], sinks: [], sources: [],
  };
}

test("classes, methods and arrow consts all become symbols", () => {
  const out = extractSymbols("svc", "main", "/root", "src/rider.ts", TS);
  const names = out.nodes.map((n) => n.name).sort();
  for (const want of ["RiderService", "RiderService.compute", "RiderService.load", "entry"]) {
    assert.ok(names.includes(want), `missing ${want} (got ${names.join(", ")})`);
  }
  assert.ok(out.calls, "call edges were not produced for TypeScript");
});

test("a method's line range contains its body, so data facts can be attributed to it", () => {
  const out = extractSymbols("svc", "main", "/root", "src/rider.ts", TS);
  const load = out.nodes.find((n) => n.name === "RiderService.load");
  assert.ok(load);
  assert.ok(load.endLine >= load.line, "end line precedes start line");
  const sqlLine = TS.split("\n").findIndex((l) => l.includes("SELECT r.name")) + 1;
  assert.ok(sqlLine >= load.line && sqlLine <= load.endLine,
    `the SQL at line ${sqlLine} is outside load()'s range ${load.line}-${load.endLine}`);
});

test("a call is attributed to the function it sits in, not the file", () => {
  const out = extractSymbols("svc", "main", "/root", "src/rider.ts", TS);
  const g = graph(out.nodes, out.edges);
  const rows = callers(g, "compute");
  assert.ok(rows.result.some((r) => r.symbol.name === "entry"),
    `entry() should call compute() (got ${rows.result.map((r) => r.symbol.name).join(", ") || "nothing"})`);
});

test("a name defined twice resolves to neither, and is counted as ambiguous", () => {
  // Guessing one would produce a blast radius wrong in a way nobody can see.
  const a = extractSymbols("svc", "main", "/root", "a.ts", "export function dup() {}\n");
  const b = extractSymbols("svc", "main", "/root", "b.ts", "export function dup() {}\n");
  const c = extractSymbols("svc", "main", "/root", "c.ts", "export function go() { return dup(); }\n");
  const r = resolveEdges([...a.nodes, ...b.nodes, ...c.nodes], [...a.edges, ...b.edges, ...c.edges]);
  assert.equal(r.ambiguous, 1, "the duplicate name was not reported as ambiguous");
  assert.ok(!r.edges.some((e) => e.kind === "calls" && e.to), "it guessed a target anyway");
});

test("an external call is not counted as a blind spot", () => {
  // `console.log` has no target in the repo and never will. Counting it as unresolved makes an
  // expected 85% look like a broken index.
  const out = extractSymbols("svc", "main", "/root", "a.ts", "export function go() { console.log(1); }\n");
  const r = resolveEdges(out.nodes, out.edges);
  assert.equal(r.ambiguous, 0);
  assert.ok(r.external >= 1);
});

test("two branches are never merged into one call graph", () => {
  // A symbol id is `repo:path:name` with no branch in it. Keyed by id alone, one branch
  // overwrites the other and `--ref master` answers with the integration branch's code.
  const main = extractSymbols("svc", "main", "/root", "a.ts",
    "export function target() {}\nexport function onMain() { return target(); }\n");
  const dev = extractSymbols("svc", "dev", "/root", "a.ts",
    "export function target() {}\nexport function onDev() { return target(); }\n");
  const g = graph([...main.nodes, ...dev.nodes], [...main.edges, ...dev.edges]);

  const onMain = callers(g, "target", { ref: "main" }).result.map((r) => r.symbol.name);
  assert.deepEqual(onMain, ["onMain"], `main's callers leaked across branches: ${onMain.join(", ")}`);

  const onDev = callers(g, "target", { ref: "dev" }).result.map((r) => r.symbol.name);
  assert.deepEqual(onDev, ["onDev"], `dev's callers leaked across branches: ${onDev.join(", ")}`);

  // Both branches are reported when no branch is named, each attributed to its own.
  const both = callers(g, "target").result;
  assert.equal(both.length, 2);
  assert.deepEqual([...new Set(both.map((r) => r.symbol.ref))].sort(), ["dev", "main"]);
});

test("symbolsTouching reports the branch asked for, not whichever parsed last", () => {
  const main = extractSymbols("svc", "main", "/root", "a.ts", "export function q() { return 1; }\n");
  const dev = extractSymbols("svc", "dev", "/root", "a.ts", "export function q() { return 1; }\n");
  const g = graph([...main.nodes, ...dev.nodes], []);
  const ix = {
    version: 1, organisation: "t", builtAt: "now", refs: [], gaps: [], missing: [], empty: [],
    usages: [
      { repo: "svc", ref: "main", table: "riders", column: "name", kind: "PROJECTS" as const,
        evidence: { repo: "svc", path: "a.ts", line: 1, text: "" }, symbol: "svc:a.ts:q" },
      { repo: "svc", ref: "dev", table: "riders", column: "name", kind: "PROJECTS" as const,
        evidence: { repo: "svc", path: "a.ts", line: 1, text: "" }, symbol: "svc:a.ts:q" },
    ],
  } satisfies Index;

  const got = symbolsTouching(ix, g, "riders", "name", { ref: "main" });
  assert.equal(got.result.length, 1);
  assert.equal(got.result[0]!.symbol.ref, "main", "returned the wrong branch's symbol");
});

test("python gets declarations with real end lines, and says it has no call graph", () => {
  const py = [
    "class Loader:",
    "    def fetch(self):",
    "        q = 'SELECT a FROM t'",
    "        return q",
    "",
    "def main():",
    "    return 1",
  ].join("\n");
  const out = extractSymbols("svc", "main", "/root", "load.py", py);
  assert.ok(out.parsed);
  assert.equal(out.calls, false, "python must not claim a call graph it does not have");

  const fetch = out.nodes.find((n) => n.name === "Loader.fetch");
  assert.ok(fetch, `method not found (got ${out.nodes.map((n) => n.name).join(", ")})`);
  // The SQL on line 3 has to fall inside fetch(), or no Python data fact is ever attributed.
  assert.ok(fetch.line <= 3 && fetch.endLine >= 3,
    `line 3 is outside fetch()'s range ${fetch.line}-${fetch.endLine}`);
  assert.ok(out.nodes.some((n) => n.name === "main" && n.kind === "function"));
});

test("a capped caller search says it was capped", () => {
  // A blast radius that quietly stopped at the cap reads as "only N things depend on this".
  const files = Array.from({ length: 40 }, (_, i) =>
    extractSymbols("svc", "main", "/root", `c${i}.ts`, `export function c${i}() { return target(); }\n`));
  const t = extractSymbols("svc", "main", "/root", "t.ts", "export function target() {}\n");
  const nodes = [...files.flatMap((f) => f.nodes), ...t.nodes];
  const edges = [...files.flatMap((f) => f.edges), ...t.edges];
  const g = graph(nodes, edges);

  const capped = callers(g, "target", { cap: 5 });
  assert.ok(capped.truncated, "hitting the cap was not reported");
  assert.ok(capped.blindSpots.some((b) => b.includes("MORE than this")),
    `the cap was applied silently: ${capped.blindSpots.join(" | ")}`);

  const full = callers(g, "target", { cap: 1000 });
  assert.equal(full.truncated, undefined, "reported a cap it never hit");
  assert.equal(full.result.length, 40);
});

test("callers refuses to merge several definitions of one name", async () => {
  // `raise` is defined in five repos in this estate. Merging their callers returns a confident
  // list in which most rows belong to a different function — worse than an empty answer,
  // because it is actionable and wrong.
  const a = extractSymbols("repo-a", "master", "/r", "a.ts", "export class A { raise() {} }\nexport function callsA(){ const x = new A(); return x.raise(); }\n");
  const b = extractSymbols("repo-b", "master", "/r", "b.ts", "export class B { raise() {} }\n");
  const g = graph([...a.nodes, ...b.nodes], [...a.edges, ...b.edges]);

  const ambiguous = callers(g, "raise");
  assert.equal(ambiguous.result.length, 0, "merged callers of two different functions");
  assert.ok(ambiguous.blindSpots.some((s) => s.includes("defined in 2 places")),
    `did not report the ambiguity: ${ambiguous.blindSpots.join(" | ")}`);
  assert.ok(ambiguous.blindSpots.some((s) => s.includes("repo-a")), "did not list the candidates");

  // The fuller name is unambiguous and must still work.
  const precise = callers(g, "A.raise");
  assert.ok(precise.blindSpots.every((s) => !s.includes("defined in")), "a unique name was treated as ambiguous");
});

test("a function assigned as an object property is a function", () => {
  // `module.exports = { fulfill: async (req, h) => {…} }` is the CommonJS controller shape and
  // the most common function declaration in this estate — 1,957 of them in one repo. Missing
  // them makes every route handler invisible, so no data fact can be attributed to it.
  const src = [
    "module.exports = {",
    "  fulfill: async (req, h) => {",
    "    const q = `SELECT t.id FROM trips t WHERE t.status = 1`;",
    "    return q;",
    "  },",
    "  plain: function () { return helper(); },",
    "  async shorthand(req) { return 1; },",
    "  NOT_A_FUNCTION: { timeout: 50 },",
    "  alsoNot: 'string',",
    "};",
  ].join("\n");
  const out = extractSymbols("svc", "master", "/r", "controllers/order.js", src);
  const names = out.nodes.map((n) => n.name).sort();

  for (const want of ["fulfill", "plain", "shorthand"]) {
    assert.ok(names.includes(want), `missing ${want} (got ${names.join(", ")})`);
  }
  assert.ok(!names.includes("NOT_A_FUNCTION"), "a config object was recorded as a function");
  assert.ok(!names.includes("alsoNot"), "a string property was recorded as a function");

  // The range must contain the body, or the SQL inside cannot be attributed to the handler.
  const fulfill = out.nodes.find((n) => n.name === "fulfill")!;
  const sqlLine = src.split("\n").findIndex((l) => l.includes("FROM trips")) + 1;
  assert.ok(sqlLine >= fulfill.line && sqlLine <= fulfill.endLine,
    `the query at line ${sqlLine} falls outside fulfill() (${fulfill.line}-${fulfill.endLine})`);
});

test("a call through an injected client resolves to the class it was imported from", () => {
  // `this.alertClient.raise(...)` recorded the bare name `raise`, which five repositories
  // define, so it resolved to none of them and the cross-repo edge was lost entirely.
  // The declared type qualifies it; the import decides WHICH class when the name is shared.
  const alerts = extractSymbols("alerts", "master", "/r", "libs/alert-client/src/client.ts",
    "export class AlertClient { async raise(c: unknown) { return 1; } }\n");
  const trace = extractSymbols("trace_backend", "master", "/r", "libs/alert/src/alert.client.ts",
    "export class AlertClient { async raise(c: unknown) { return 2; } }\n");
  const caller = extractSymbols("dd-int", "master", "/r", "svc.ts", [
    "import { AlertClient } from '@pidge/alert-client';",
    "export class S {",
    "  constructor(private readonly alertClient: AlertClient) {}",
    "  async go() { return this.alertClient.raise({}); }",
    "}",
  ].join("\n"));

  const edge = caller.edges.find((e) => e.kind === "calls" && e.raw === "AlertClient.raise");
  assert.ok(edge, "the call was not qualified with the receiver's declared type");
  assert.equal(edge.via, "@pidge/alert-client", "the import specifier was not recorded");

  const r = resolveEdges([...alerts.nodes, ...trace.nodes, ...caller.nodes],
                         [...alerts.edges, ...trace.edges, ...caller.edges]);
  const hit = r.edges.find((e) => e.raw === "AlertClient.raise" && e.to);
  assert.ok(hit, "a qualified cross-repo call stayed unresolved");
  assert.ok(hit.to.startsWith("alerts:"), `resolved to the wrong class: ${hit.to}`);
  assert.equal(r.crossRepo, 1, "the edge was not counted as crossing a repository");
});

test("a bare name is never resolved across repositories", () => {
  // `handler` means nothing across repos; matching it globally would invent edges wholesale.
  const a = extractSymbols("repo-a", "master", "/r", "a.ts", "export function handler() {}\n");
  const b = extractSymbols("repo-b", "master", "/r", "b.ts",
    "export function go() { return handler(); }\n");
  const r = resolveEdges([...a.nodes, ...b.nodes], [...a.edges, ...b.edges]);
  assert.equal(r.crossRepo, 0, "a bare name was matched across repositories");
  assert.ok(!r.edges.some((e) => e.raw === "handler" && e.to), "invented a cross-repo edge");
});

test("an ambiguous qualified name with no import stays unresolved", () => {
  const a = extractSymbols("repo-a", "master", "/r", "x/a.ts", "export class C { go() {} }\n");
  const b = extractSymbols("repo-b", "master", "/r", "y/b.ts", "export class C { go() {} }\n");
  const caller = extractSymbols("repo-c", "master", "/r", "c.ts",
    "export class S { constructor(private c: C) {} run() { return this.c.go(); } }\n");
  const r = resolveEdges([...a.nodes, ...b.nodes, ...caller.nodes],
                         [...a.edges, ...b.edges, ...caller.edges]);
  assert.ok(!r.edges.some((e) => e.raw === "C.go" && e.to), "picked one of two equal candidates");
  assert.ok(r.ambiguous >= 1, "the ambiguity was not counted");
});

test("a near miss suggests the real name instead of a dead end", async () => {
  // A document said `addLog`; the code has `addLogs`. An honest "not found" sent the reader
  // to grep, which is the thing this replaces.
  const a = extractSymbols("svc", "master", "/r", "a.ts",
    "export class MongoAlertDatabase { addLogs(x: unknown) {} }\n");
  const g = graph(a.nodes, a.edges);
  const miss = callers(g, "MongoAlertDatabase.addLog");
  assert.ok(miss.blindSpots.some((s) => s.includes("addLogs")),
    `no suggestion offered: ${miss.blindSpots.join(" | ")}`);

  // And it must not offer substrings that merely overlap — `add` and `log` are both inside
  // `addlog`, and each one has to be checked before it can be dismissed.
  const noisy = extractSymbols("svc", "master", "/r", "b.ts",
    "export class Q { add(x: number) {} }\nexport function log() {}\n");
  const g2 = graph([...a.nodes, ...noisy.nodes], [...a.edges, ...noisy.edges]);
  const hint = callers(g2, "MongoAlertDatabase.addLog").blindSpots.find((s) => s.includes("did you mean")) ?? "";
  assert.ok(hint.includes("addLogs"), "lost the real suggestion");
  assert.ok(!/\badd\b|\blog\b/.test(hint.replace(/addLogs/g, "")), `offered noise: ${hint}`);
});

test("a language builtin is not a call into this codebase", () => {
  // `rows.map(...)` recorded a call to `map`. In a large estate some repo always defines a
  // method of that name, so the call resolved to it — a false edge — or was counted as
  // ambiguous, filling the blind-spot figure with the language itself.
  const src = [
    "export class Repo { find(x: number) { return x; } }",
    "export function go(rows: number[], p: Promise<number>) {",
    "  rows.map(r => r);",
    "  rows.filter(r => r > 1);",
    "  p.then(v => v).catch(e => e);",
    "  return rows.find(r => r > 2);",
    "}",
  ].join("\n");
  const out = extractSymbols("svc", "master", "/r", "a.ts", src);
  const called = out.edges.filter((e) => e.kind === "calls").map((e) => e.raw);

  for (const builtin of ["map", "filter", "then", "catch", "find"]) {
    assert.ok(!called.includes(builtin), `"${builtin}" was recorded as a call into the codebase`);
  }
});

test("a builtin NAME on a declared type still resolves", () => {
  // `this.orderModel.find()` is a real call to a real method. Skipping every `find` would
  // throw away the qualified ones, which are the accurate half.
  const src = [
    "import { Repo } from '@acme/repo';",
    "export class S {",
    "  constructor(private readonly repo: Repo) {}",
    "  go() { return this.repo.find(1); }",
    "}",
  ].join("\n");
  const out = extractSymbols("svc", "master", "/r", "a.ts", src);
  assert.ok(out.edges.some((e) => e.raw === "Repo.find"),
    `a qualified builtin name was dropped: ${out.edges.map((e) => e.raw).join(", ")}`);
});

test("two classes in one file do not share a collaborator's type", () => {
  // One flat type map per file meant the later class overwrote the earlier for BOTH, so
  // OrderService.save() recorded a call to UserRepository.save — and if that name resolved
  // uniquely elsewhere, the result was a confident edge to the wrong class.
  const src = `
class OrderService {
  constructor(private readonly repository: OrderRepository) {}
  async save() { this.repository.save(1); }
}
class UserService {
  constructor(private readonly repository: UserRepository) {}
  async save() { this.repository.save(2); }
}`;
  const { edges } = extractSymbols("svc", "main", "", "s.ts", src);
  const calls = edges.filter((e) => e.kind === "calls");
  const of = (owner: string) => calls.find((e) => e.from.endsWith(owner))?.raw;
  assert.equal(of("OrderService.save"), "OrderRepository.save");
  assert.equal(of("UserService.save"), "UserRepository.save");
});

test("a name with two conflicting declared types is left unresolved, not guessed", () => {
  const src = `
function a() { const client: AlertClient = get(); client.raise(1); }
function b() { const client: MailClient = get(); client.raise(2); }`;
  const { edges } = extractSymbols("svc", "main", "", "s.ts", src);
  // Only the calls ON the contested receiver; the initializer's own call is a real edge too.
  const onClient = edges.filter((x) => x.kind === "calls" && /raise/.test(x.raw ?? ""));
  assert.ok(onClient.length >= 2, "the calls under test were not extracted");
  for (const e of onClient) {
    assert.equal(e.raw, "raise", `a contested name was qualified anyway: ${e.raw}`);
  }
});

test("same-named functions in one file get distinct ids", () => {
  // The commonest shape in this estate is an array of route objects each with a `handler`
  // property. They all got one id, so anything looking a symbol up by id found the first
  // and the rest did not exist.
  const src = `module.exports = [
  { method: 'GET', path: '/a', handler: async (req, h) => { return 1; } },
  { method: 'GET', path: '/b', handler: async (req, h) => { return 2; } },
];`;
  const { nodes } = extractSymbols("svc", "main", "", "routes.js", src);
  const handlers = nodes.filter((n) => n.name === "handler");
  assert.equal(handlers.length, 2);
  assert.equal(new Set(handlers.map((n) => n.id)).size, 2, "both handlers share one id");
  // The NAME is untouched, so searching by name still finds both.
  assert.ok(handlers.every((n) => n.name === "handler"));
});

test("functions inside an object assigned to a variable are symbols", () => {
  // `let mx = { ... }` is the commonest helper shape in this estate. The variable branch
  // walked the initializer's CHILDREN, so the object-literal branch never saw the object and
  // the whole file contributed one file-spanning `const` — every data fact inside it was then
  // attributed to `mx` rather than to the function that actually touches the column.
  const src = `
let mx = {
  async add_log(id) { await db.query("INSERT INTO logs (id) VALUES ($1)", [id]); },
  describe: (x) => x,
};
module.exports = mx;`;
  const { nodes } = extractSymbols("svc", "main", "", "helper.js", src);
  const byName = new Map(nodes.map((n) => [n.name, n]));
  assert.equal(byName.get("add_log")?.kind, "function", "a shorthand method was not extracted");
  assert.equal(byName.get("describe")?.kind, "function", "an arrow property was not extracted");
  // The holder is still recorded, and still spans the whole object.
  assert.equal(byName.get("mx")?.kind, "const");
  // The inner function's range is inside the holder's, so innermost-wins picks the function.
  const mx = byName.get("mx")!, fn = byName.get("add_log")!;
  assert.ok(fn.line >= mx.line && fn.endLine <= mx.endLine);
});

test("a configuration object does not become a pile of functions", () => {
  const src = `const config = { host: "localhost", port: 5432, retries: 3 };`;
  const { nodes } = extractSymbols("svc", "main", "", "cfg.js", src);
  assert.deepEqual(nodes.filter((n) => n.kind === "function").map((n) => n.name), []);
});

test("a named class expression resolves its own collaborators", () => {
  // The type map is keyed by enclosing class. collectTypes keyed a class EXPRESSION by its
  // name, but the walk only tracked class DECLARATIONS — so the lookup missed and a call
  // that used to resolve silently stopped.
  const src = `
import { AlertClient } from "@pidge/alerts";
const Watcher = class Named {
  constructor(private readonly alertClient: AlertClient) {}
  go() { this.alertClient.raise("x"); }
};`;
  const { edges } = extractSymbols("svc", "main", "", "s.ts", src);
  const call = edges.find((e) => e.kind === "calls");
  assert.equal(call?.raw, "AlertClient.raise", `receiver type was lost: ${call?.raw}`);
});

test("a call belongs to the function around it, not the variable holding the result", () => {
  // `const base = await basePrice(sku)` inside `quote` made `base` the caller, so the graph
  // recorded "base calls basePrice" and `quote` called nothing. 50,225 of 192,000 call edges
  // hung off variable names that way, which fragments every caller query.
  const src = `
function quote(sku) {
  const base = basePrice(sku);
  const extra = surcharge(sku);
  return base + extra;
}`;
  const { nodes, edges } = extractSymbols("svc", "main", "", "p.ts", src);
  const quote = nodes.find((n) => n.name === "quote")!;
  const calls = edges.filter((e) => e.kind === "calls");
  assert.equal(calls.length, 2, `expected two calls, got ${calls.map((c) => c.raw).join(", ")}`);
  for (const c of calls) {
    assert.equal(c.from, quote.id, `a call was attributed to ${c.from}, not to quote`);
  }
  // The variables are still symbols — they are just not the caller.
  assert.ok(nodes.some((n) => n.name === "base" && n.kind === "const"));
});

test("a module-level variable still owns the calls in its initializer", () => {
  // There is no function around it, so the declaration really is the best owner available.
  const src = `const client = makeClient(buildConfig());`;
  const { nodes, edges } = extractSymbols("svc", "main", "", "m.ts", src);
  const client = nodes.find((n) => n.name === "client")!;
  const calls = edges.filter((e) => e.kind === "calls");
  assert.ok(calls.length > 0, "the module-level calls were dropped");
  for (const c of calls) assert.equal(c.from, client.id);
});

test("a call into a package is external, however many local symbols share its name", () => {
  // `moment()` in a file that required moment is a call into moment. Counting it as an
  // ambiguity between 126 local definitions reported a hole in this codebase that is not one.
  const src = `const moment = require("moment");
function moment2() {}
function go() { return moment().format(); }`;
  const a = extractSymbols("svc", "main", "", "a.js", src);
  const b = extractSymbols("svc", "main", "", "b.js", `function moment() { return 1; }`);
  const r = resolveEdges([...a.nodes, ...b.nodes], [...a.edges, ...b.edges], ["@acme/"]);
  assert.equal(r.ambiguous, 0, "a required package is not an ambiguity in this codebase");
});

test("an internal package still counts as local, so a real collision is still reported", () => {
  const src = `const { raise } = require("@acme/alerts");
function go() { return raise(); }`;
  const a = extractSymbols("svc", "main", "", "a.js", src);
  const b = extractSymbols("svc", "main", "", "b.js", `function raise() {}`);
  const c = extractSymbols("svc", "main", "", "c.js", `function raise() {}`);
  const r = resolveEdges([...a.nodes, ...b.nodes, ...c.nodes],
    [...a.edges, ...b.edges, ...c.edges], ["@acme/"]);
  assert.equal(r.ambiguous, 1, "two definitions of an internally-imported name is a real hole");
});

test("a method on an unidentified receiver is counted apart from a real ambiguity", () => {
  // `logger.info()` is not a call to whichever local function is also called `info`. Lumping
  // the two together made the index look tens of thousands of facts short of the truth.
  const src = `function go(logger) { logger.info("x"); }`;
  const a = extractSymbols("svc", "main", "", "a.js", src);
  const b = extractSymbols("svc", "main", "", "b.js", `function info() {}`);
  const c = extractSymbols("svc", "main", "", "c.js", `function info() {}`);
  const r = resolveEdges([...a.nodes, ...b.nodes, ...c.nodes],
    [...a.edges, ...b.edges, ...c.edges]);
  assert.equal(r.unknownReceiver, 1);
  assert.equal(r.ambiguous, 0);
});

test("a call never resolves to a const — a const holds a value, not a body", () => {
  // `t` is a local `const` in 34 files of this estate, and every `t(...)` anywhere was being
  // reported as ambiguous between all of them. A const is not a candidate for a call.
  const a = extractSymbols("svc", "main", "", "a.js", `const t = 5;\nfunction go() { return t(); }`);
  const b = extractSymbols("svc", "main", "", "b.js", `const t = 6;`);
  const c = extractSymbols("svc", "main", "", "c.js", `function t() { return 1; }`);
  const r = resolveEdges([...a.nodes, ...b.nodes, ...c.nodes],
    [...a.edges, ...b.edges, ...c.edges]);
  assert.equal(r.ambiguous, 0);
  assert.equal(r.resolved, 1, "the one callable definition is the answer");
  const edge = r.edges.find((e) => e.raw === "t" && e.kind === "calls");
  assert.ok(edge?.to?.includes("c.js"), `resolved to ${edge?.to} instead of the function`);
});

test("a name the calling file binds is not ambiguous — the call goes to the binding", () => {
  // `const t = 5` then `t()` is a call to that const, whatever else in the estate is called
  // `t`. Reporting it as a collision between two unrelated functions was 13,895 ordinary
  // calls presented as holes in the blast radius.
  const a = extractSymbols("svc", "main", "", "a.js", `const t = 5;\nfunction go() { return t(); }`);
  const b = extractSymbols("svc", "main", "", "b.js", `function t() {}`);
  const c = extractSymbols("svc", "main", "", "c.js", `function t() {}`);
  const r = resolveEdges([...a.nodes, ...b.nodes, ...c.nodes],
    [...a.edges, ...b.edges, ...c.edges]);
  assert.equal(r.ambiguous, 0);
  assert.equal(r.shadowed, 1);
  assert.equal(r.resolved, 0, "a const has no body to resolve to");
});

test("every name a declaration binds is a node, with an edge to what holds it", () => {
  // "Every const or variable in that repo is mapped" — which means the destructured half of
  // a modern codebase too, and the parameters, loop variables and class fields that had no
  // record at all. Containment becomes an EDGE here, not an interval test over line ranges:
  // a graph query cannot ask "which variables does this function touch" of a line number.
  const src = `
export function outer(param, { opt }) {
  const plain = 1;
  const { picked, nested: { deep } } = param;
  const [first, , third] = param.list;
  for (const row of param.list) { use(row); }
  return param.list.map((item) => item + plain);
}
class K {
  field = 7;
  static S = 8;
  constructor(private readonly store) {}
  method(x) { const local = 9; return local; }
}
`;
  const { nodes, edges } = extractSymbols("svc", "main", "", "a.ts", src);
  const kinds = new Map(nodes.map((n) => [n.name, n.kind]));
  for (const [name, kind] of [
    ["param", "param"], ["opt", "param"], ["item", "param"], ["x", "param"], ["store", "param"],
    ["plain", "const"], ["local", "const"],
    ["picked", "binding"], ["deep", "binding"], ["first", "binding"], ["third", "binding"],
    ["row", "binding"],
    ["K.field", "field"], ["K.S", "field"],
  ] as const) {
    assert.equal(kinds.get(name), kind, `${name} should be a ${kind}`);
  }
  // An array pattern's hole binds nothing and must not become a node.
  assert.equal(nodes.some((n) => n.name === ""), false);

  const holder = new Map(edges.filter((e) => e.kind === "contains").map((e) => [e.to, e.from]));
  const ownerOf = (name: string): string | undefined => {
    const n = nodes.find((x) => x.name === name);
    const h = n && holder.get(n.id);
    return h ? nodes.find((x) => x.id === h)?.name : undefined;
  };
  assert.equal(ownerOf("plain"), "outer");
  assert.equal(ownerOf("picked"), "outer");
  assert.equal(ownerOf("row"), "outer");
  assert.equal(ownerOf("item"), "outer", "a callback's parameter belongs to the function around it");
  assert.equal(ownerOf("local"), "K.method");
  assert.equal(ownerOf("store"), "K.constructor");
  assert.equal(ownerOf("K.field"), "K");
});

test("a call never resolves to a parameter or a field — neither has a body", () => {
  const a = extractSymbols("svc", "main", "", "a.js",
    `function go(handler) { return handler(); }`);
  const b = extractSymbols("svc", "main", "", "b.js", `function handler() { return 1; }`);
  const c = extractSymbols("svc", "main", "", "c.js", `function handler() { return 2; }`);
  const r = resolveEdges([...a.nodes, ...b.nodes, ...c.nodes],
    [...a.edges, ...b.edges, ...c.edges]);
  // The parameter is not a third candidate — and because the calling file binds the name,
  // the call goes to the parameter rather than to either function.
  assert.equal(r.resolved, 0);
  assert.equal(r.shadowed, 1);
});
