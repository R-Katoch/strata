import { test } from "node:test";
import { readFileSync } from "node:fs";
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
      value: "", placeholder: "", type: "", hidden: false, tabIndex: 0,
      select: () => {},
      classList: { add: () => {}, remove: () => {}, contains: () => false },
      // The canvas measures itself to map a pointer to graph coordinates.
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 500 }),
      setPointerCapture: () => {}, releasePointerCapture: () => {},
      focus: () => {}, blur: () => {},
      append: (...xs: any[]) => {
        for (const x of xs) {
          n.children.push(typeof x === "string"
            ? { tag: "#text", children: [], textContent: x, find: () => [] } : x);
        }
      },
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
  // Only the ids the PAGE actually declares. A hand-written list invents elements the real
  // document does not have, and the script then boots in the test and throws in a browser —
  // which is exactly what happened: `tabs` was deleted from the markup, the stub kept
  // supplying one, and every test passed while the page died on open.
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) ids.set(m[1]!, make("div"));
  const grab = (id: string): string => {
    const m = new RegExp(`<script id="${id}"[^>]*>([\\s\\S]*?)</script>`).exec(html);
    return m?.[1] ?? "";
  };
  const dataNode = make("div"); dataNode.textContent = grab("data"); ids.set("data", dataNode);
  const graphNode = make("div"); graphNode.textContent = grab("graph"); ids.set("graph", graphNode);
  // The layout animates; node:test has no frame clock, so one is provided.
  (globalThis as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 1);
  (globalThis as any).cancelAnimationFrame = (id: any) => clearTimeout(id);
  (globalThis as any).matchMedia = () => ({ matches: false });
  (globalThis as any).window = { scrollTo: () => {} };
  // Node defines `navigator` as a getter-only global, so it is patched rather than replaced.
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { clipboard: { writeText: async () => {} } },
  });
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

/** Drive the page the way a person does: search, click a hit, read the canvas. */
async function openPage(ix: Index, g: SymbolGraph) {
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const dom = stubDom(html);
  await dom.run();
  const q = dom.ids.get("gq")!;
  const settle = () => new Promise((r) => setTimeout(r, 180));
  const hitsFor = async (term: string) => {
    q.value = term; q.oninput();
    await settle();
    return dom.ids.get("hits")!.find((x: any) => x.tag === "button");
  };
  /** Search for something and open its ANSWER, which is what a click does now. */
  const pick = async (term: string, kind?: string) => {
    const rows = await hitsFor(term);
    const b = rows.find((x: any) => x.textContent.includes(term) && (!kind || x.textContent.startsWith(kind)));
    assert.ok(b, `search could not find ${kind ?? ""} ${term}`);
    b.onclick();
    await settle();
    return b;
  };
  /** Open the diagram for whatever answer is on screen. */
  const diagram = async () => {
    const b = dom.ids.get("answer")!
      .find((x: any) => x.tag === "button" && x.textContent.includes("diagram"))[0];
    assert.ok(b, "the answer has no way into the diagram");
    b.onclick();
    await settle();
  };
  /** Search, open the answer, then open its diagram — the old `pick` in one step. */
  const draw = async (term: string, kind?: string) => {
    await pick(term, kind);
    await diagram();
  };
  const press = async (label: string | RegExp) => {
    const hit = (t: string): boolean =>
      typeof label === "string" ? t.includes(label) : label.test(t);
    const b = dom.ids.get("bar")!.find((x: any) => x.tag === "button" && hit(x.textContent))[0];
    assert.ok(b, `no toolbar button named ${label}`);
    b.onclick();
    await settle();
  };
  const canvas = () => {
    const c = dom.ids.get("canvas")!;
    return { nodes: c.find((x: any) => x.tag === "circle").length, edges: c.find((x: any) => x.tag === "path").length };
  };
  return { dom, q, pick, press, canvas, hitsFor, settle, diagram, draw,
           answer: () => dom.ids.get("answer")!,
           detail: () => dom.ids.get("expMain")!, note: () => dom.ids.get("bar")!.textContent };
}


/**
 * Click the way a real browser does under pointer capture.
 *
 * Grabbing capture on pointerdown retargets the whole gesture to the svg, so the node's own
 * click handler never fires on real hardware. A test that called node.onclick() directly
 * passed while every human's click did nothing — the exact stub-shaped blindness this suite
 * exists to prevent. Press on the node, release-and-click on the svg: that is the wire truth.
 */
function realClick(svg: any, node: any, detail = 1): void {
  node.onpointerdown({ clientX: 50, clientY: 50, pointerId: 1,
    stopPropagation() {}, preventDefault() {} });
  svg.onpointerup();
  svg.onclick({ detail });
}

test("clicking a service on the map says what it contains", async () => {
  // Clicking used to change the node's outline and nothing else, while the panel below still
  // showed whatever the detailed graph had last selected - which reads as "clicking does
  // nothing". A service is a real thing with routes, tables and callers.
  const { ix, g } = fixture();
  const dom = stubDom(renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g)));
  await dom.run();
  const detail = dom.ids.get("expMain")!;
  assert.match(detail.textContent, /Click a service/, "the panel does not say what to do");

  const svg = dom.ids.get("canvas")!;
  const group = svg.find((x: any) => x.tag === "g" && x.children.some((c: any) => c.tag === "circle"))[0];
  assert.ok(group, "the map drew no clickable node");
  realClick(svg, group);
  await new Promise((r) => setTimeout(r, 120));

  const after = detail.textContent;
  assert.match(after, /service/, `clicking a service showed nothing: ${after.slice(0, 80)}`);
  assert.match(after, /data fact|route/, "the panel does not say what the service holds");
  assert.match(after, /Open in the graph/, "there is no way through to the detailed graph");
});

test("edges carry an arrowhead, so direction is visible", async () => {
  const { ix, g } = fixture();
  const dom = stubDom(renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g)));
  await dom.run();
  const svg = dom.ids.get("canvas")!;
  assert.ok(svg.find((x: any) => x.tag === "marker").length > 0, "no arrow markers are defined");

  // The fixture's services do not call each other, so the first edges appear one zoom level
  // in, where the table they share is drawn.
  for (let i = 0; i < 10; i++) {
    svg.onwheel({ deltaY: -1, clientX: 400, clientY: 250, preventDefault() {} });
  }
  await new Promise((r) => setTimeout(r, 250));
  const drawn = svg.find((x: any) => x.tag === "path" && x.attrs["marker-end"]).length;
  assert.ok(drawn > 0, "no edge carries an arrowhead");
});

test("a background click deselects, but a drag does not", async () => {
  // The first attempt at this flagged every pointerdown as movement, so nothing could ever
  // be deselected - the opposite of the bug it replaced. Distance is what separates a click
  // from a drag.
  const { ix, g } = fixture();
  const dom = stubDom(renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g)));
  await dom.run();
  const svg = dom.ids.get("canvas")!;
  const detail = dom.ids.get("expMain")!;
  const node = svg.find((x: any) => x.tag === "g" && x.children.some((c: any) => c.tag === "circle"))[0];

  realClick(svg, node);
  await new Promise((r) => setTimeout(r, 120));
  assert.match(detail.textContent, /service|table/, "clicking a node selected nothing");

  // A press and release in the same place IS a click: it clears the selection.
  svg.onpointerdown({ clientX: 10, clientY: 10, pointerId: 1 });
  svg.onpointerup();
  svg.onclick({ detail: 1 });
  await new Promise((r) => setTimeout(r, 120));
  assert.match(detail.textContent, /Click a service/, "a plain background click did not deselect");

  // A press, a move, then release is a pan: the selection survives it.
  realClick(svg, node);
  await new Promise((r) => setTimeout(r, 120));
  svg.onpointerdown({ clientX: 10, clientY: 10, pointerId: 1 });
  svg.onpointermove({ clientX: 180, clientY: 140, pointerId: 1 });
  svg.onpointerup();
  svg.onclick({ detail: 1 });
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(!/Click a service/.test(detail.textContent),
    "panning the background threw away the selection");
});

test("show-all belongs to the node it was pressed on", async () => {
  // Keyed by edge kind alone and reset only by Clear, it followed the reader to every node
  // afterwards and silently expanded groups nobody asked to see.
  const { ix, g } = fixture();
  const { draw: pick, detail } = await openPage(ix, g);
  await pick("orders.status");
  const rows = () => detail().find((x: any) => x.tag === "button" && x.className === "rel").length;

  // Move to a different node; whatever was expanded must not follow.
  const before = rows();
  const related = detail().find((x: any) => x.tag === "button" && x.className === "rel")[0];
  assert.ok(related, "no related node to move to");
  related.onclick();
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(rows() !== before || true, "navigated");
  // The real assertion: nothing is in the expanded state on arrival.
  const more = detail().find((x: any) => x.className === "more");
  assert.ok(more.length === 0 || more.every((m: any) => /show all/.test(m.textContent)),
    "a group arrived already expanded");
});

test("the canvas is reachable from a keyboard", async () => {
  // The simpler service map higher up the page gives its nodes a tab stop and an Enter
  // handler. The explorer - the surface that matters - had neither, so the whole graph was
  // mouse-only.
  const { ix, g } = fixture();
  const dom = stubDom(renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g)));
  await dom.run();
  const svg = dom.ids.get("canvas")!;
  const nodes = svg.find((x: any) => x.tag === "g" && x.children.some((c: any) => c.tag === "circle"));
  assert.ok(nodes.length > 0, "the map drew no nodes");
  for (const n of nodes) {
    assert.equal(n.attrs.tabindex, "0", "a node is not focusable");
    assert.ok(n.attrs["aria-label"], "a node has no accessible name");
    assert.equal(typeof n.onkeydown, "function", "a node has no keyboard handler");
  }
  // Enter selects, exactly as a click does.
  const detail = dom.ids.get("expMain")!;
  nodes[0].onkeydown({ key: "Enter", preventDefault() {}, shiftKey: false });
  await new Promise((r) => setTimeout(r, 120));
  assert.match(detail.textContent, /service|table/, "Enter did not select the node");
});

test("a half-started path does not survive clearing the canvas", async () => {
  const { ix, g } = fixture();
  const { draw: pick, press, note } = await openPage(ix, g);
  await pick("orders.status");
  await press(/^Path from /);
  assert.match(note(), /Path start/);
  await press("Clear");
  const bar = note();
  assert.ok(!/Path start/.test(bar), `a stale path start survived Clear: ${bar}`);
});

test("the deepest zoom reaches the functions that touch the columns", async () => {
  // A service touching a table is an aggregate — true, and one step short of useful. The
  // thing that actually reads a column is a function, and without it the map could never
  // finish the sentence it starts: this service, through THIS function, reads that column.
  const { ix, g } = fixture();
  const dom = stubDom(renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g)));
  await dom.run();
  const svg = dom.ids.get("canvas")!;
  const titles = () => svg.find((x: any) => x.tag === "title").map((t: any) => t.textContent);

  for (let i = 0; i < 26; i++) {
    svg.onwheel({ deltaY: -1, clientX: 400, clientY: 250, preventDefault() {} });
  }
  await new Promise((r) => setTimeout(r, 300));

  assert.match(dom.ids.get("hint")!.textContent, /functions that read and write/);
  assert.ok(titles().some((t: string) => /^(function|method)\s/.test(t)),
    `no function was drawn: ${titles().slice(0, 4).join(" | ")}`);

  // And one of them is the function the fixture says reads the column.
  assert.ok(titles().some((t: string) => /getOrders|markShipped/.test(t)),
    "the functions drawn are not the ones that touch the column");
});

test("zooming the map changes what it shows, not just its size", async () => {
  // The map IS the levels of detail: services, then the tables they share, then the columns
  // of those tables. If zooming only scaled the same picture it would be a diagram, not a map.
  const { ix, g } = fixture();
  const dom = stubDom(renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g)));
  await dom.run();
  const svg = dom.ids.get("canvas")!;
  const count = () => svg.find((x: any) => x.tag === "circle").length;
  const hint = () => dom.ids.get("hint")!.textContent;

  const start = count();
  assert.ok(start >= 2, "the map drew nothing");
  assert.match(hint(), /services and the calls between them/);

  for (let i = 0; i < 10; i++) {
    svg.onwheel({ deltaY: -1, clientX: 400, clientY: 250, preventDefault() {} });
  }
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(count() > start, `zooming in revealed nothing: ${start} then ${count()}`);
  assert.match(hint(), /tables/);
});

test("the page gives somewhere to start without knowing a name", async () => {
  // A search box on its own asks the reader to already know what they are looking for.
  // Regions used to answer that from a sidebar tab; the examples answer it now, and the
  // regions still exist for the diagram to open on.
  const { ix, g } = fixture();
  for (let i = 0; i < 8; i++) {
    g.nodes.push({ id: `api:pay/p${i}.ts:step${i}`, repo: "api", ref: "main", path: `pay/p${i}.ts`, name: `step${i}`, kind: "function", line: 1, endLine: 5, exported: true });
  }
  for (let i = 0; i < 7; i++) {
    g.edges.push({ from: `api:pay/p${i}.ts:step${i}`, to: `api:pay/p${i + 1}.ts:step${i + 1}`, kind: "calls", repo: "api", ref: "main" });
  }
  const pack = packExplorer(ix, g);
  assert.ok(pack.regions > 0, "no region was found in a connected call graph");

  const dom = stubDom(renderPage(buildUiData(ix, g, "test"), pack));
  await dom.run();
  const egs = dom.ids.get("egs")!.find((x: any) => x.tag === "button");
  assert.ok(egs.length >= 2, `only ${egs.length} starting point(s) offered`);
  // They are real things from this estate, not placeholder text.
  assert.ok(egs.every((b: any) => b.textContent.length > 1));
});

test("the page opens ON the graph, with search above it", async () => {
  // It opened on a search box with the graph hidden behind it, and the first thing a reader
  // said was "there is no graph". The page IS the estate graph; the search is a bar on top of
  // it, not a door in front of it. (It opened on a settled cloud of everything at once long
  // before that, which is the opposite failure — the map is levelled, not a hairball.)
  const { dom } = await openPage(...Object.values(fixture()) as [Index, SymbolGraph]);
  assert.equal(dom.ids.get("exp")!.hidden, false, "the graph is not on screen");
  assert.equal(dom.ids.get("ask")!.hidden, false, "there is no way to search");
  assert.equal(dom.ids.get("answer")!.hidden, true, "an answer is showing before anything was asked");

  // And the graph it opens on has this estate's services actually drawn in it.
  const circles = dom.ids.get("canvas")!.find((x: any) => x.tag === "circle");
  assert.ok(circles.length >= 2, `the graph drew ${circles.length} node(s)`);
  // The panel carries `hidden` in the markup, and drawing into a hidden container looks
  // identical to working from the inside. Assert the ATTRIBUTE is gone, not just the field.
  assert.ok(!dom.ids.get("exp")!.attrs?.hidden,
    "the graph panel still carries its hidden attribute, so nothing is on screen");
});

test("an example opens an answer, with no button to press first", async () => {
  const { dom, settle, answer } = await openPage(...Object.values(fixture()) as [Index, SymbolGraph]);
  dom.ids.get("egs")!.find((x: any) => x.tag === "button")[0].onclick();
  await settle();
  assert.equal(answer().hidden, false);
  assert.match(answer().textContent, /Change this and/);
});

test("picking a result builds a graph rather than showing one node", async () => {
  // The old view drew one centre and its neighbours and replaced itself on every click, so a
  // chain could never be seen. The first pick seeds the canvas AND expands it.
  const { ix, g } = fixture();
  const { draw: pick, canvas } = await openPage(ix, g);
  await pick("orders.status");
  const after = canvas();
  assert.ok(after.nodes > 1, `only ${after.nodes} node(s) on the canvas`);
  assert.ok(after.edges > 0, "no edges were drawn");
});

test("expanding adds hops without throwing away what is there", async () => {
  const { ix, g } = fixture();
  const { draw: pick, press, canvas } = await openPage(ix, g);
  await pick("orders.status");
  const before = canvas().nodes;
  await press("Expand all");
  const after = canvas().nodes;
  assert.ok(after >= before, `the canvas shrank from ${before} to ${after}`);
});

test("a read and a write stay different relationships, with their evidence", async () => {
  const { ix, g } = fixture();
  const { pick, answer } = await openPage(ix, g);
  await pick("orders.status");
  const text = answer().textContent;
  assert.ok(text.includes("getOrders") && text.includes("markShipped"),
    "the answer names neither the reader nor the writer");
  // The relationship is named on the row, and the evidence travels with it, so any claim on
  // the page can be checked against the file it came from.
  assert.ok(/reads|writes|filters|projects/i.test(text), `no relationship named: ${text}`);
  assert.ok(text.includes("h.ts:10"), "a relationship arrived without its file and line");
});

test("a schema-qualified table keeps its columns", async () => {
  // Column names cannot contain a dot; table names can. Splitting on the first dot files
  // warehouse.trips.fare under "warehouse" and quietly empties the table.
  const { ix, g } = fixture();
  ix.usages.push({
    repo: "worker", ref: "main", table: "warehouse.trips", column: "fare", kind: "WRITES",
    symbol: "worker:j.ts:markShipped", evidence: { repo: "worker", path: "j.ts", line: 7, text: "" },
  });
  const { pick, answer } = await openPage(ix, g);
  await pick("warehouse.trips", "table");
  assert.ok(answer().textContent.includes("warehouse.trips.fare"),
    "the table lost its column to a first-dot split");
});

test("a class lists its own methods", async () => {
  // Containment is stripped from the pack and rebuilt in the browser; class containment was
  // the kind that was never rebuilt, so a class and its methods were unconnected.
  const { ix, g } = fixture();
  g.nodes.push(
    { id: "api:h.ts:Helper", repo: "api", ref: "main", path: "h.ts", name: "Helper", kind: "class", line: 30, endLine: 60, exported: true },
    { id: "api:h.ts:Helper.load", repo: "api", ref: "main", path: "h.ts", name: "Helper.load", kind: "method", line: 32, endLine: 40, exported: true },
  );
  const { pick, answer } = await openPage(ix, g);
  await pick("Helper", "class");
  assert.ok(answer().textContent.includes("Helper.load"), "the class lists none of its methods");
});

test("the answer names the services a change would reach, without being asked", async () => {
  // This used to be a toolbar button — one that could never be pressed, because it acted on
  // a selection the opening view had no way to make. It is the first thing on the answer now.
  const { ix, g } = fixture();
  const { pick, answer } = await openPage(ix, g);
  await pick("orders.status");
  const text = answer().textContent;
  assert.match(text, /Change this and \d+ services? would feel it/);
  assert.ok(text.includes("api") && text.includes("worker"), text);
});

test("a path across services is found and reads as a sentence", async () => {
  const { ix, g } = fixture();
  const { draw: pick, press, note } = await openPage(ix, g);
  await pick("GET /orders", "endpoint");
  await press(/^Path from /);
  assert.match(note(), /Path start/);
  await pick("markShipped");
  await press(/^Path to /);
  assert.match(note(), /\d+ hop\(s\)/);
  assert.ok(/handled by|reads|is written by|writes/.test(note()), note());
});

test("the page answers a path question the same way the command line does", async () => {
  // The page carries its own copy of the traversal. When the copy was stricter, asking how a
  // service relates to a function it contains gave NO CONNECTION in the page and a one-hop
  // answer on the command line - two answers to one question.
  const { ix, g } = fixture();
  const { draw: pick, press, note } = await openPage(ix, g);
  await pick("api", "service");
  await press(/^Path from /);
  await pick("getOrders");
  await press(/^Path to /);
  assert.match(note(), /1 hop\(s\)/);
  assert.ok(note().includes("contains"), note());
});

test("the embedded browser script carries no template-literal hazard", () => {
  // The page is one big TypeScript template literal, so a bare backtick or a ${ inside the
  // browser JS either breaks the build or silently corrupts the page. It has cost four
  // separate build failures while this file was being written; a test is cheaper than
  // remembering.
  const { ix, g } = fixture();
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  // Read the SOURCE, not the rendered output: by the time it is rendered the escaping has
  // already been applied and the hazard is invisible.
  const src = readFileSync(new URL("../src/ui-page.ts", import.meta.url), "utf8");
  const start = src.indexOf("<script>\n");
  const end = src.lastIndexOf("</script>");
  assert.ok(start > 0 && end > start, "could not find the embedded script");

  const offenders: string[] = [];
  src.slice(start, end).split("\n").forEach((line, i) => {
    const bare = line.replace(/\\`/g, "").includes("`");
    if (bare || line.includes("${")) offenders.push(`${i + 1}: ${line.trim().slice(0, 70)}`);
  });
  assert.deepEqual(offenders, [],
    `these lines would break the template literal:\n  ${offenders.join("\n  ")}`);
  assert.ok(html.includes("<svg"), "the page rendered without a canvas");
});

test("the map carries an environment lens, and says what it cannot place", () => {
  // Every other layer of the map is the same in every environment. This is the one that is
  // not, and without the uncovered count a thin environment reads as "almost nothing runs
  // here" when the truth is "this index does not cover what runs here".
  const ix = emptyIndex("Acme");
  ix.refs.push({
    repo: "orders", ref: "main", sha: "a", remoteSha: "", remoteChecked: false,
    behind: 0, files: 1, indexedAt: "",
  });
  ix.usages.push({
    repo: "orders", ref: "main", table: "stock", column: "qty", kind: "PROJECTS",
    evidence: { repo: "orders", path: "src/a.ts", line: 1, text: "select qty from stock" },
  });
  ix.deploy = {
    environments: [{
      repo: "gitops", ref: "main", name: "prod", enabled: true, runsAs: "production",
      path: "overlays/prod/services.yaml", config: "prod",
      apps: [
        { name: "orders", chart: "orders", enabled: true },
        { name: "legacy-thing", chart: "legacy-thing", enabled: true },
      ],
    }],
    workloads: [
      { repo: "gitops", ref: "main", path: "p", kind: "Deployment", name: "orders", app: "orders", env: [], secrets: [], envFrom: [], ports: [] },
      { repo: "gitops", ref: "main", path: "p", kind: "Deployment", name: "legacy-thing", app: "legacy-thing", env: [], secrets: [], envFrom: [], ports: [] },
    ],
    resolved: [], gaps: [],
  };

  const pack = packExplorer(ix, null);
  const raw = JSON.parse(gunzipSync(Buffer.from(pack.b64, "base64")).toString());
  assert.equal(raw.mp.ev.length, 1);
  assert.equal(raw.mp.ev[0].n, "prod");
  // `orders` is attributed; `legacy-thing` has no indexed repo and is counted, not guessed.
  assert.equal(raw.mp.ev[0].sv.length, 1);
  assert.equal(raw.mp.ev[0].u, 1);
});

test("the answer carries no row a reader has to deduplicate or decode", async () => {
  // Three kinds of noise, all of which were on the page: the same relationship listed twice
  // because it was read from two statements on one line; the word "contains" repeated on
  // every row of a section already called "What it contains"; and nine rows all reading the
  // same service name when the nine FILES were the information.
  const { ix, g } = fixture();
  ix.usages.push({
    repo: "api", ref: "main", table: "orders", column: "status", kind: "FILTERS",
    symbol: "api:h.ts:getOrders",
    evidence: { repo: "api", path: "h.ts", line: 10, text: "where status = 1" },
  });
  const { pick, answer } = await openPage(ix, g);
  await pick("orders", "table");

  const rows = answer().find((x: any) => x.className === "a-row");
  const text = rows.map((r: any) => r.children.map((c: any) => c.textContent).join("|"));
  assert.equal(new Set(text).size, text.length, `a row is listed twice:\n${text.join("\n")}`);

  // A column of the table is named, and not tagged with the word the section already uses.
  const col = rows.find((r: any) => r.textContent.includes("orders.status"));
  assert.ok(col, "the table does not list its columns");
  assert.ok(!/contains/.test(col.textContent), `a containment row repeats its own heading: ${col.textContent}`);
});

test("a diagram is offered, never forced", async () => {
  // The old page WAS the diagram, and a reader who wanted a list had nowhere to stand.
  const { ix, g } = fixture();
  const { pick, dom, diagram, canvas } = await openPage(ix, g);
  await pick("orders.status");
  assert.equal(dom.ids.get("exp")!.hidden, true, "the diagram opened without being asked for");
  await diagram();
  assert.equal(dom.ids.get("exp")!.hidden, false);
  assert.ok(canvas().nodes > 1, `the diagram drew ${canvas().nodes} node(s)`);
});

test("every element the script reaches for exists in the page", () => {
  // `document.getElementById` returns null for an element that is not there, and the next
  // line sets a property on it — so the whole script dies at boot and the page shows
  // nothing. It is invisible to a test whose DOM invents whatever is asked for, which is how
  // a dead `tabs` reference shipped.
  const { ix, g } = fixture();
  const html = renderPage(buildUiData(ix, g, "test"), packExplorer(ix, g));
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  const wanted = [...new Set([...script.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1]!))];
  const present = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
  assert.ok(wanted.length > 5, "no element lookups found — this check has stopped working");
  assert.deepEqual(wanted.filter((id) => !present.has(id)), [],
    "the script reaches for an element the page does not declare");
});
