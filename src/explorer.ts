import { gzipSync } from "node:zlib";
import type { Index } from "./index-model.js";
import type { SymbolGraph } from "./graph.js";
import { projectGraph, type GraphView, type NodeKind } from "./graph-view.js";

/**
 * The graph, packed small enough to put in a page.
 *
 * `strata find` / `node` / `path` answer a question you already know how to ask. This is the
 * other half: somebody who does not yet know the name of the thing they are looking for, and
 * needs to search, land somewhere, and walk. That is only useful if every symbol in the estate
 * is reachable, so the packing below optimises for keeping NODES complete while making the
 * edge list small.
 *
 * Three decisions do all the work:
 *
 * 1. `contains` edges are NOT stored. Service → symbol and table → column are ~60% of all
 *    edges and every one of them is already implied by the node's own `repo` field, or by a
 *    column label being `table.column`. Storing them would triple the payload to restate
 *    something the page can derive in a loop. They are rebuilt in the browser.
 *
 * 2. Every symbol stays searchable even with no relationships, because "I cannot find it" and
 *    "it has no edges" are different answers and only one of them is true. The exception is a
 *    `const` with no relationships: those are overwhelmingly string literals, they outnumber
 *    everything else, and a search that returns them buries the result that was wanted.
 *
 * 3. Strings are interned. 4,166 distinct file paths carry 68,000 symbols; repeating each path
 *    per symbol is most of the uncompressed size.
 *
 * The result is gzipped and base64'd into the page. That is not premature: it is the difference
 * between a file that can be attached to a message and one that cannot, and the page stays a
 * single self-contained artefact with no fetch, which is the property the whole UI is built on.
 */

/** Node kinds that stay searchable regardless of whether anything links to them. */
const ALWAYS_KEEP = new Set<NodeKind>([
  "service", "function", "method", "class", "interface", "type", "enum",
  "table", "column", "endpoint", "topic",
]);

export interface ExplorerPack {
  /** base64 of gzipped JSON — decompressed by the page. */
  b64: string;
  nodes: number;
  edges: number;
  /** Unreferenced constants omitted, across the estate. */
  dropped: number;
  /** Uncompressed and on-the-wire sizes, for the build log. */
  rawBytes: number;
  packedBytes: number;
}

interface Packed {
  /** String tables. */
  kt: string[]; rt: string[]; ft: string[]; xt: string[]; et: string[];
  /** Parallel node arrays. */
  L: string[]; K: number[]; R: number[]; F: number[]; N: number[]; X: number[];
  /** Edges as [from, to, kind] triples, flattened. */
  E: number[];
  /** Per-edge evidence, `repo/path:line`, interned; 0 means none. */
  W: number[]; wt: string[];
  /**
   * Unreferenced constants left out, per repository.
   *
   * The page must be able to say so. A service panel listing 6,001 symbols when `strata node`
   * says 13,713 is the kind of quiet disagreement that makes people stop trusting both.
   */
  drop: Record<string, number>;
}

export function packExplorer(ix: Index, g: SymbolGraph | null): ExplorerPack {
  const v: GraphView = projectGraph(ix, g);

  // Degree over real relationships only — `contains` says nothing about a node being
  // interesting, and counting it would keep every string literal in the estate.
  const deg = new Map<string, number>();
  for (const list of v.out.values()) {
    for (const e of list) {
      if (e.kind === "contains") continue;
      deg.set(e.from, (deg.get(e.from) ?? 0) + 1);
      deg.set(e.to, (deg.get(e.to) ?? 0) + 1);
    }
  }

  const keep: string[] = [];
  const slot = new Map<string, number>();
  const drop: Record<string, number> = {};
  for (const n of v.nodes.values()) {
    if (!ALWAYS_KEEP.has(n.kind) && !(deg.get(n.id) ?? 0)) {
      const r = n.repo ?? "";
      drop[r] = (drop[r] ?? 0) + 1;
      continue;
    }
    slot.set(n.id, keep.length);
    keep.push(n.id);
  }

  const table = (): [Map<string, number>, string[]] => [new Map<string, number>(), []];
  const [km, kt] = table(), [rm, rt] = table(), [fm, ft] = table();
  const [xm, xt] = table(), [em, et] = table(), [wm, wt] = table();
  const id = (m: Map<string, number>, t: string[], s: string): number => {
    const hit = m.get(s);
    if (hit !== undefined) return hit;
    m.set(s, t.length); t.push(s); return t.length - 1;
  };
  // Slot 0 of the evidence table is "no evidence", so the common case packs as a zero.
  id(wm, wt, "");

  const p: Packed = {
    kt, rt, ft, xt, et, wt, drop,
    L: [], K: [], R: [], F: [], N: [], X: [], E: [], W: [],
  };

  for (const nid of keep) {
    const n = v.nodes.get(nid)!;
    p.L.push(n.label);
    p.K.push(id(km, kt, n.kind));
    p.R.push(id(rm, rt, n.repo ?? ""));
    p.F.push(id(fm, ft, n.file ?? ""));
    p.N.push(n.line ?? 0);
    p.X.push(id(xm, xt, n.ref ?? ""));
  }

  for (const list of v.out.values()) {
    for (const e of list) {
      if (e.kind === "contains") continue;
      const a = slot.get(e.from), b = slot.get(e.to);
      if (a === undefined || b === undefined) continue;
      p.E.push(a, b, id(em, et, e.kind));
      p.W.push(e.where ? id(wm, wt, e.where) : 0);
    }
  }

  const raw = JSON.stringify(p);
  const b64 = gzipSync(raw, { level: 9 }).toString("base64");
  return {
    b64,
    nodes: keep.length,
    edges: p.W.length,
    dropped: Object.values(drop).reduce((a, b) => a + b, 0),
    rawBytes: raw.length,
    packedBytes: b64.length,
  };
}
