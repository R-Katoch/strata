import { test } from "node:test";
import assert from "node:assert/strict";
import { projectGraph, neighbours, path, findNodes, nodeId } from "../src/graph-view.js";
import { emptyIndex, type Index } from "../src/index-model.js";
import type { SymbolGraph } from "../src/graph.js";

/**
 * The graph is a VIEW over facts that already exist, not a second extraction.
 *
 * Re-scraping to produce the same facts in a different shape would double the work and
 * guarantee the two eventually disagree. These tests are therefore about the projection being
 * faithful and the traversal being meaningful, not about parsing.
 */

function fixture(): { ix: Index; g: SymbolGraph } {
  const ix = emptyIndex("T");
  ix.refs.push({ repo: "api", ref: "main", sha: "a", remoteSha: "a", remoteChecked: true, behind: 0, files: 2, indexedAt: "now" });
  ix.refs.push({ repo: "worker", ref: "main", sha: "b", remoteSha: "b", remoteChecked: true, behind: 0, files: 1, indexedAt: "now" });

  // api: a handler reads orders.status; worker: a job writes it.
  ix.usages.push({
    repo: "api", ref: "main", table: "orders", column: "status", kind: "FILTERS",
    symbol: "api:h.ts:getOrders",
    evidence: { repo: "api", path: "h.ts", line: 10, text: "" },
  });
  ix.usages.push({
    repo: "worker", ref: "main", table: "orders", column: "status", kind: "WRITES",
    symbol: "worker:j.ts:markShipped",
    evidence: { repo: "worker", path: "j.ts", line: 4, text: "" },
  });

  const g: SymbolGraph = {
    version: 1, builtAt: "now", coverage: {},
    calls: { resolved: 1, ambiguous: 0, external: 0, crossRepo: 0 },
    nodes: [
      { id: "api:h.ts:getOrders", repo: "api", ref: "main", path: "h.ts", name: "getOrders", kind: "function", line: 8, endLine: 20, exported: true },
      { id: "api:h.ts:route", repo: "api", ref: "main", path: "h.ts", name: "route", kind: "function", line: 1, endLine: 6, exported: true },
      { id: "worker:j.ts:markShipped", repo: "worker", ref: "main", path: "j.ts", name: "markShipped", kind: "function", line: 2, endLine: 9, exported: true },
    ],
    edges: [{ from: "api:h.ts:route", to: "api:h.ts:getOrders", kind: "calls", repo: "api", ref: "main" }],
    endpoints: [{ repo: "api", ref: "main", method: "GET", path: "/orders", framework: "hapi", file: "h.ts", line: 1, handler: "api:h.ts:getOrders" }],
    outbound: [], links: [], unlinked: [], topics: [], sinks: [], sources: [],
  };
  return { ix, g };
}

test("every kind of entity becomes a node", () => {
  const { ix, g } = fixture();
  const v = projectGraph(ix, g);
  for (const id of [
    nodeId.service("api"), nodeId.service("worker"),
    nodeId.table("orders"), nodeId.column("orders", "status"),
    nodeId.endpoint("api", "GET", "/orders"),
    nodeId.symbol("api:h.ts:getOrders", "main"),
  ]) {
    assert.ok(v.nodes.has(id), `missing node: ${id}`);
  }
  assert.equal(v.nodes.get(nodeId.column("orders", "status"))!.kind, "column");
});

test("a read and a write are different edges", () => {
  const { ix, g } = fixture();
  const v = projectGraph(ix, g);
  const col = nodeId.column("orders", "status");
  const kinds = neighbours(v, col).incoming.map((e) => e.kind);
  assert.ok(kinds.includes("reads"), "the reading function has no read edge");
  assert.ok(kinds.includes("writes"), "the writing function has no write edge");
});

test("a data fact is attributed to the function, not the repository", () => {
  const { ix, g } = fixture();
  const v = projectGraph(ix, g);
  const incoming = neighbours(v, nodeId.column("orders", "status")).incoming;
  assert.ok(incoming.some((e) => e.from === nodeId.symbol("api:h.ts:getOrders", "main")),
    "the fact was attributed to the service when a function was known");
});

test("a fact whose function is unknown still reaches the graph", () => {
  // The honest fallback: the fact is real, only its owner is unknown. Dropping it would make
  // a column look untouched.
  const { ix, g } = fixture();
  ix.usages.push({
    repo: "api", ref: "main", table: "orders", column: "total", kind: "FILTERS",
    evidence: { repo: "api", path: "x.ts", line: 1, text: "" },
  });
  const v = projectGraph(ix, g);
  const incoming = neighbours(v, nodeId.column("orders", "total")).incoming;
  assert.ok(incoming.some((e) => e.from === nodeId.service("api")));
});

test("an unresolved call never becomes an edge to nowhere", () => {
  // A graph edge pointing at nothing is worse than a missing one: it survives every filter
  // and shows up in answers as a relationship.
  const { ix, g } = fixture();
  g.edges.push({ from: "api:h.ts:route", to: "", kind: "calls", repo: "api", ref: "main", raw: "mystery" });
  const v = projectGraph(ix, g);
  for (const list of v.out.values()) {
    for (const e of list) assert.ok(v.nodes.has(e.to), `edge points at a missing node: ${e.to}`);
  }
});

test("a path crosses services and says which way each hop goes", () => {
  const { ix, g } = fixture();
  const v = projectGraph(ix, g);
  const chain = path(v, nodeId.endpoint("api", "GET", "/orders"), nodeId.symbol("worker:j.ts:markShipped", "main"));
  assert.ok(chain, "no path between an endpoint and the worker that writes what it reads");
  assert.ok(chain.some((e) => e.kind === "handles"), "the handler hop is missing");
  assert.ok(chain.some((e) => e.kind === "writes" || e.kind === "reads"), "the data hop is missing");
});

test("a path never travels through a hub", () => {
  // A service touches everything in its repository; a table touches all its columns. Allowing
  // a walk to cross them makes any two things two hops apart, which is true and useless.
  const { ix, g } = fixture();
  const v = projectGraph(ix, g);
  const chain = path(v, nodeId.symbol("api:h.ts:route", "main"), nodeId.column("orders", "status"));
  assert.ok(chain, "no path at all");
  for (const e of chain) {
    for (const end of [e.from, e.to]) {
      const n = v.nodes.get(end)!;
      const isDestination = end === nodeId.column("orders", "status");
      if (n.kind === "service" && !isDestination) assert.fail(`path routed through the service hub`);
    }
  }
});

test("a queue hop belongs to the function, so an async flow can be walked", () => {
  // Attributed to the service, a topic is something a REPOSITORY produces — and a service is
  // a hub a path may not cross, so the producing and consuming functions stay unconnected
  // even though the index knows both.
  const { ix, g } = fixture();
  // Two functions whose ONLY connection is the queue, so the assertion cannot be satisfied
  // by some other route the fixture happens to contain.
  g.nodes.push(
    { id: "api:p.ts:emit", repo: "api", ref: "main", path: "p.ts", name: "emit", kind: "function", line: 1, endLine: 5, exported: true },
    { id: "worker:c.ts:onEvent", repo: "worker", ref: "main", path: "c.ts", name: "onEvent", kind: "function", line: 1, endLine: 5, exported: true },
  );
  g.topics.push(
    { repo: "api", ref: "main", topic: "orders.placed", transport: "kafka", role: "produces",
      file: "p.ts", line: 2, symbol: "api:p.ts:emit" },
    { repo: "worker", ref: "main", topic: "orders.placed", transport: "kafka", role: "consumes",
      file: "c.ts", line: 3, symbol: "worker:c.ts:onEvent" },
  );
  const v = projectGraph(ix, g);
  const topic = nodeId.topic("orders.placed");
  const from = neighbours(v, topic).incoming.map((e) => e.from);
  assert.ok(from.includes(nodeId.symbol("api:p.ts:emit", "main")),
    "the producing function was not credited");
  assert.ok(!from.includes(nodeId.service("api")),
    "the hop was left on the service as well, duplicating it");

  const chain = path(v, nodeId.symbol("api:p.ts:emit", "main"),
                        nodeId.symbol("worker:c.ts:onEvent", "main"));
  assert.ok(chain, "no path across the queue between the two functions");
  assert.ok(chain.some((e) => e.kind === "produces" || e.kind === "consumes"),
    "the path avoided the queue it was supposed to cross");
});

test("a module-level queue call stays on the service rather than guessing a function", () => {
  const { ix, g } = fixture();
  g.topics.push({ repo: "worker", ref: "main", topic: "orders.placed", transport: "kafka",
    role: "consumes", file: "j.ts", line: 1 });
  const v = projectGraph(ix, g);
  const from = neighbours(v, nodeId.topic("orders.placed")).incoming.map((e) => e.from);
  assert.deepEqual(from, [nodeId.service("worker")]);
});

test("the same route in two services is two nodes", () => {
  // Keyed on method and path alone they merged: the second service's file and line were
  // discarded and one node showed as handled by two unrelated functions in two repositories.
  const { ix, g } = fixture();
  g.nodes.push({ id: "worker:j.ts:health", repo: "worker", ref: "main", path: "j.ts", name: "health", kind: "function", line: 20, endLine: 24, exported: true });
  g.endpoints.push(
    { repo: "api", ref: "main", method: "GET", path: "/health", framework: "hapi", file: "h.ts", line: 30, handler: "api:h.ts:getOrders" },
    { repo: "worker", ref: "main", method: "GET", path: "/health", framework: "hapi", file: "j.ts", line: 20, handler: "worker:j.ts:health" },
  );
  const v = projectGraph(ix, g);
  const a = nodeId.endpoint("api", "GET", "/health");
  const b = nodeId.endpoint("worker", "GET", "/health");
  assert.ok(v.nodes.has(a) && v.nodes.has(b), "the two routes collapsed into one node");
  assert.equal(v.nodes.get(a)!.file, "h.ts");
  assert.equal(v.nodes.get(b)!.file, "j.ts");
  for (const [id, want] of [[a, "getOrders"], [b, "health"]] as const) {
    const handled = neighbours(v, id).outgoing.filter((e) => e.kind === "handles");
    assert.equal(handled.length, 1, `${id} is handled by more than its own function`);
    assert.ok(handled[0]!.to.includes(want));
  }
});

test("a table contains each column once, however many facts touch it", () => {
  const { ix, g } = fixture();
  for (let i = 0; i < 3; i++) {
    ix.usages.push({
      repo: "api", ref: "main", table: "orders", column: "status", kind: "PROJECTS",
      evidence: { repo: "api", path: "h.ts", line: 40 + i, text: "" },
    });
  }
  const v = projectGraph(ix, g);
  const held = neighbours(v, nodeId.table("orders")).outgoing.filter((e) => e.kind === "contains");
  assert.equal(held.length, new Set(held.map((e) => e.to)).size,
    "a column is listed as contained once per fact instead of once");
});

test("nodes are findable by the name a person would type", () => {
  const { ix, g } = fixture();
  const v = projectGraph(ix, g);
  assert.ok(findNodes(v, "getOrders").nodes.some((n) => n.kind === "function"));
  assert.ok(findNodes(v, "orders.status").nodes.some((n) => n.kind === "column"));
  assert.equal(findNodes(v, "nothing-like-this").nodes.length, 0);
});

test("a search reports how many matched, not how many it showed", () => {
  // It stopped counting at the cap and the caller printed that as the total, so a name on
  // thirty-seven thousand nodes answered "20 node(s)" — a cap reported as a total, which
  // gives the reader no reason to look further.
  const { ix, g } = fixture();
  for (let i = 0; i < 30; i++) {
    g.nodes.push({ id: `api:h.ts:handler${i}`, repo: "api", ref: "main", path: "h.ts",
      name: `handler${i}`, kind: "function", line: 100 + i, endLine: 100 + i, exported: true });
  }
  const v = projectGraph(ix, g);
  const found = findNodes(v, "handler", 5);
  assert.equal(found.nodes.length, 5, "the cap was not applied");
  assert.equal(found.total, 30, `the total was reported as ${found.total}`);
});
