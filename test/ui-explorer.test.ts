import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { packExplorer } from "../src/explorer.js";
import { renderPage } from "../src/ui-page.js";
import { buildUiData } from "../src/ui.js";
import { emptyIndex, type Index } from "../src/index-model.js";
import type { SymbolGraph } from "../src/graph.js";

/**
 * The page is the one artefact nobody runs a compiler over: it is a string, and a typo in it
 * fails silently as a blank panel rather than an error. So these tests boot the SHIPPED script
 * — extracted from the rendered page, not a copy — against a DOM stub, and then interrogate
 * the graph through it.
 */

function fixture(): { ix: Index; g: SymbolGraph } {
  const ix = emptyIndex("T");
  for (const repo of ["api", "worker"]) {
    ix.refs.push({ repo, ref: "main", sha: "a", remoteSha: "a", remoteChecked: true, behind: 0, files: 1, indexedAt: "now" });
  }
  ix.usages.push({
    repo: "api", ref: "main", table: "orders", column: "status", kind: "FILTERS",
    symbol: "api:h.ts:getOrders", evidence: { repo: "api", path: "h.ts", line: 10, text: "" },
  });
  ix.usages.push({
    repo: "worker", ref: "main", table: "orders", column: "status", kind: "WRITES",
    symbol: "worker:j.ts:markShipped", evidence: { repo: "worker", path: "j.ts", line: 4, text: "" },
  });
  const g: SymbolGraph = {
    version: 1, builtAt: "now", coverage: {},
    calls: { resolved: 1, ambiguous: 0, external: 0, crossRepo: 0 },
    nodes: [
      { id: "api:h.ts:getOrders", repo: "api", ref: "main", path: "h.ts", name: "getOrders", kind: "function", line: 8, endLine: 20, exported: true },
      { id: "api:h.ts:route", repo: "api", ref: "main", path: "h.ts", name: "route", kind: "function", line: 1, endLine: 6, exported: true },
      { id: "worker:j.ts:markShipped", repo: "worker", ref: "main", path: "j.ts", name: "markShipped", kind: "function", line: 2, endLine: 9, exported: true },
      { id: "api:h.ts:NOISE", repo: "api", ref: "main", path: "h.ts", name: "NOISE", kind: "const", line: 3, endLine: 3, exported: false },
    ],
    edges: [{ from: "api:h.ts:route", to: "api:h.ts:getOrders", kind: "calls", repo: "api", ref: "main" }],
    endpoints: [{ repo: "api", ref: "main", method: "GET", path: "/orders", framework: "hapi", file: "h.ts", line: 1, handler: "api:h.ts:getOrders" }],
    outbound: [], links: [], unlinked: [], topics: [], sinks: [], sources: [],
  };
  return { ix, g };
}

test("the pack is complete for search and lean on edges", () => {
  const { ix, g } = fixture();
  const p = packExplorer(ix, g);
  const d = JSON.parse(gunzipSync(Buffer.from(p.b64, "base64")).toString()) as Record<string, unknown[]>;

  const labels = d["L"] as string[];
  // Every searchable symbol survives, so "not found" and "has no edges" stay different answers.
  assert.ok(labels.includes("markShipped"));
  assert.ok(labels.includes("orders.status"));
  assert.ok(labels.includes("GET /orders"));
  // An unreferenced const is the one thing dropped; it would bury real results.
  assert.ok(!labels.includes("NOISE"), "an unreferenced const was kept");

  // `contains` is derived in the page, never stored.
  assert.ok(!(d["et"] as string[]).includes("contains"), "contains edges were shipped");
});

/** The smallest DOM the page actually touches. */
function stubDom(html: string): { ids: Map<string, any>; run: () => Promise<void> } {
  const ids = new Map<string, any>();
  const make = (tag: string): any => {
    const n: any = {
      tag, children: [] as any[], attrs: {} as Record<string, string>,
      style: {}, _text: "", className: "",
      // A real <input> has an empty string here, never undefined.
      value: "", placeholder: "", type: "",
      get textContent(): string {
        return n._text || n.children.map((c: any) => c.textContent).join("");
      },
      set textContent(v: string) { n._text = String(v); n.children = []; },
      set innerHTML(v: string) { n.children = []; n._text = ""; },
      appendChild: (c: any) => { n.children.push(c); return c; },
      setAttribute: (k: string, v: string) => { n.attrs[k] = String(v); },
      getAttribute: (k: string) => n.attrs[k],
      addEventListener: () => {},
      querySelectorAll: () => [],
      /** Everything clickable in the panel, flattened — this is what the tests drive. */
      find(pred: (x: any) => boolean): any[] {
        const hits: any[] = [];
        const walk = (x: any): void => { if (pred(x)) hits.push(x); x.children.forEach(walk); };
        walk(n); return hits;
      },
    };
    return n;
  };
  const bodies = new Map<string, any>();
  (globalThis as any).document = {
    getElementById: (id: string) => ids.get(id) ?? null,
    // The summary tables are reached as "#id tbody"; the explorer never uses this.
    querySelector: (sel: string) => {
      const id = /^#([\w-]+) tbody$/.exec(sel)?.[1];
      if (!id) return null;
      if (!bodies.has(id)) bodies.set(id, make("tbody"));
      return bodies.get(id);
    },
    createElement: make,
    createElementNS: (_ns: string, t: string) => make(t),
    createTextNode: (t: string) => ({ tag: "#text", children: [], textContent: String(t), find: () => [] }),
  };
  for (const id of ["stats", "map", "shared", "lineage", "gaps", "repos", "fresh", "q", "exp", "hits", "expMain", "gq"]) {
    ids.set(id, make("div"));
  }
  const grab = (id: string): string => {
    const m = new RegExp(`<script id="${id}"[^>]*>([\\s\\S]*?)</script>`).exec(html);
    return m?.[1] ?? "";
  };
  const dataNode = make("div"); dataNode.textContent = grab("data"); ids.set("data", dataNode);
  const graphNode = make("div"); graphNode.textContent = grab("graph"); ids.set("graph", graphNode);
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  return {
    ids,
    run: async () => {
      const fn = new Function(script);
      fn();
      // The explorer boots off a promise; let it settle.
      for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 2));
    },
  };
}

test("the shipped page script boots and renders the explorer", async () => {
  const { ix, g } = fixture();
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const dom = stubDom(html);
  await dom.run();

  const hits = dom.ids.get("hits")!;
  const main = dom.ids.get("expMain")!;
  assert.ok(hits.children.length > 0, "the search panel rendered nothing at all");
  assert.ok(main.children.length > 0, "the focus panel rendered nothing at all");
  // A boot failure renders into the shell instead; make sure that is not what we are seeing.
  const shell = dom.ids.get("exp")!.textContent;
  assert.ok(!/could not/.test(shell), `the explorer reported a failure: ${shell}`);
});

test("searching finds a column and focusing it shows who reads and writes it", async () => {
  const { ix, g } = fixture();
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const dom = stubDom(html);
  await dom.run();

  const q = dom.ids.get("gq")!;
  q.value = "orders.status";
  q.oninput();
  await new Promise((r) => setTimeout(r, 150));

  const hits = dom.ids.get("hits")!;
  const row = hits.find((x: any) => x.tag === "button" && x.textContent.includes("orders.status"))[0];
  assert.ok(row, "searching for a column did not find it");
  row.onclick();

  const main = dom.ids.get("expMain")!;
  const text = main.textContent;
  // The reader and the writer are different relationships and must not be merged.
  assert.ok(text.includes("is read by"), "no reader group");
  assert.ok(text.includes("is written by"), "no writer group");
  assert.ok(text.includes("getOrders") && text.includes("markShipped"));
  // Evidence travels with the edge, so any claim on the page can be checked.
  assert.ok(text.includes("h.ts:10"), "a relationship arrived without its file and line");
});

test("a schema-qualified table keeps its columns", async () => {
  // Column names cannot contain a dot; table names can. Splitting a column label on the first
  // dot files warehouse.trips.id under "warehouse" and quietly empties the table.
  const { ix, g } = fixture();
  ix.usages.push({
    repo: "worker", ref: "main", table: "warehouse.trips", column: "fare", kind: "WRITES",
    symbol: "worker:j.ts:markShipped", evidence: { repo: "worker", path: "j.ts", line: 7, text: "" },
  });
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const dom = stubDom(html);
  await dom.run();

  const q = dom.ids.get("gq")!;
  q.value = "warehouse.trips"; q.oninput();
  await new Promise((r) => setTimeout(r, 150));
  const row = dom.ids.get("hits")!.find(
    (x: any) => x.tag === "button" && /table/.test(x.textContent))[0];
  assert.ok(row, "the schema-qualified table is not findable");
  row.onclick();
  assert.ok(dom.ids.get("expMain")!.textContent.includes("warehouse.trips.fare"),
    "the table lost its column to a first-dot split");
});

test("the page answers a path question the same way the command line does", async () => {
  // The page carries its own copy of the traversal. When the copy was stricter, asking how a
  // service relates to a function it contains gave NO CONNECTION in the page and a one-hop
  // answer on the command line — two answers to one question.
  const { ix, g } = fixture();
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const dom = stubDom(html);
  await dom.run();

  const q = dom.ids.get("gq")!;
  const main = dom.ids.get("expMain")!;
  const focusOn = async (name: string, kind?: string): Promise<void> => {
    q.value = name; q.oninput();
    await new Promise((r) => setTimeout(r, 150));
    const b = dom.ids.get("hits")!.find((x: any) =>
      x.tag === "button" && x.textContent.includes(name) && (!kind || x.textContent.includes(kind)))[0];
    assert.ok(b, `search could not find ${name}`);
    b.onclick();
  };

  await focusOn("api", "service");
  main.find((x: any) => x.tag === "button" && x.textContent.includes("path start"))[0].onclick();
  await focusOn("getOrders");
  // Assert on the rendered chain, not on prose: the stub concatenates text without spaces.
  const steps = main.find((x: any) => x.tag === "ol")[0];
  assert.ok(steps && steps.children.length >= 1,
    "the page found no path from a service to a function it contains");
  assert.ok(steps.textContent.includes("contains"), "the containment hop was not named");
});

test("a class in the page lists its own methods", async () => {
  // Containment is stripped from the pack and rebuilt in the browser. Service and table
  // containment were rebuilt; class containment was not, so a class and its own methods were
  // structurally unconnected — and once rebuilt, keying it without the branch made the map
  // point at one ref's class while the reader was focused on the other's.
  const { ix, g } = fixture();
  g.nodes.push(
    { id: "api:h.ts:Helper", repo: "api", ref: "main", path: "h.ts", name: "Helper", kind: "class", line: 30, endLine: 60, exported: true },
    { id: "api:h.ts:Helper.load", repo: "api", ref: "main", path: "h.ts", name: "Helper.load", kind: "method", line: 32, endLine: 40, exported: true },
  );
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const dom = stubDom(html);
  await dom.run();

  const q = dom.ids.get("gq")!;
  q.value = "Helper"; q.oninput();
  await new Promise((r) => setTimeout(r, 150));
  const cls = dom.ids.get("hits")!.find(
    (x: any) => x.tag === "button" && x.textContent.startsWith("class"))[0];
  assert.ok(cls, "the class is not findable");
  cls.onclick();
  const groups = dom.ids.get("expMain")!.find((x: any) => x.tag === "h4").map((h: any) => h.textContent);
  assert.ok(groups.some((t: string) => t.startsWith("contains")),
    `the class lists none of its methods: ${groups.join(" | ")}`);
  assert.ok(dom.ids.get("expMain")!.textContent.includes("Helper.load"));
});

test("a path across services is found and reads as a sentence", async () => {
  const { ix, g } = fixture();
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const dom = stubDom(html);
  await dom.run();

  const q = dom.ids.get("gq")!;
  const main = dom.ids.get("expMain")!;
  const focusOn = async (name: string): Promise<void> => {
    q.value = name; q.oninput();
    await new Promise((r) => setTimeout(r, 150));
    const b = dom.ids.get("hits")!.find((x: any) => x.tag === "button" && x.textContent.includes(name))[0];
    assert.ok(b, `search could not find ${name}`);
    b.onclick();
  };

  await focusOn("GET /orders");
  const setStart = main.find((x: any) => x.tag === "button" && x.textContent.includes("path start"))[0];
  assert.ok(setStart, "no way to start a path");
  setStart.onclick();

  await focusOn("markShipped");
  const text = main.textContent;
  assert.ok(text.includes("hop"), "no path was reported between an endpoint and a cross-service writer");
  assert.ok(/handle|read|write/.test(text), "the path did not name its relationships");
});
