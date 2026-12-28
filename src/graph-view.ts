import type { Index } from "./index-model.js";
import type { SymbolGraph } from "./graph.js";

/**
 * One graph: every entity a node, every relationship a directed edge.
 *
 * The layers each answer their own question well, but they are separate fact tables — symbols
 * here, columns there, routes somewhere else — and a question that crosses them has to be
 * assembled by hand. "Which function, in which service, reads the column this endpoint's
 * handler writes" is three queries and a join the reader performs in their head.
 *
 * This projects all of it into a single traversable graph, so that question is a walk.
 *
 * PROJECTED, NOT RE-SCRAPED. Every fact below already exists in the index: the parse happened
 * once, and building a second extraction pass to produce the same facts in a different shape
 * would double the work and guarantee the two eventually disagree. The graph is a VIEW, so it
 * cannot drift from what it is a view of.
 *
 * Held in memory rather than stored. A third artefact on disk is a third thing to rebuild, to
 * ship, and to find stale; projection over an already-cached index costs about a second.
 */

export type NodeKind =
  | "service" | "function" | "method" | "class" | "interface" | "type" | "enum" | "const"
  // A parameter, a destructured binding and a field are NOT functions. They used to be
  // mapped to "function" by an else-branch, which made 116,000 of them answer to "which
  // functions does this service contain" — a list headed `id, input, nativeId`.
  | "param" | "binding" | "field"
  | "table" | "column" | "endpoint" | "topic" | "external";

export type EdgeKind =
  | "contains"      // service → symbol, table → column
  | "calls"         // function → function
  | "imports"       // file → file or package
  | "implements"    // class → interface
  | "reads"         // function → column  (FILTERS, PROJECTS, JOINS, STAR)
  | "writes"        // function → column  (WRITES)
  | "defines"       // service → table/column (a migration or model)
  | "serves"        // service → endpoint
  | "handles"       // endpoint → function
  | "requests"      // function → endpoint (an outbound call that resolved)
  | "produces"      // service → topic
  | "consumes"      // service → topic
  | "mirrors"       // topic → table (change-data-capture)
  | "dispatches";   // column → endpoint, from a value in a config row

export interface GraphNode {
  id: string;
  kind: NodeKind;
  /** What a person would call it. */
  label: string;
  repo?: string;
  ref?: string;
  file?: string;
  line?: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  ref?: string;
  /** `repo/path:line`, so any edge can be checked. */
  where?: string;
}

export interface GraphView {
  nodes: Map<string, GraphNode>;
  out: Map<string, GraphEdge[]>;
  in: Map<string, GraphEdge[]>;
}

/** Stable, readable identifiers. A reader can type most of these from memory. */
export const nodeId = {
  service: (repo: string) => `service:${repo}`,
  symbol: (id: string, ref: string) => `sym:${ref}:${id}`,
  table: (table: string) => `table:${table}`,
  column: (table: string, column: string) => `column:${table}.${column}`,
  /**
   * Scoped by service, because a route is not unique on its own.
   *
   * Two services exposing `GET /health` are two routes. Keyed on method and path alone they
   * became ONE node: the second service's file and line were discarded, the node showed as
   * handled by two unrelated functions in two repositories, and an outbound call to any
   * common path could be wired to the wrong service's handler.
   */
  endpoint: (repo: string, method: string, path: string) => `endpoint:${repo}:${method} ${path}`,
  topic: (topic: string) => `topic:${topic}`,
  external: (host: string) => `external:${host}`,
};

const READ_KINDS = new Set(["FILTERS", "PROJECTS", "JOINS", "STAR"]);

export function projectGraph(
  ix: Index, g: SymbolGraph | null,
  dispatch: Array<{ table: string; column: string; value: string; methods?: string[]; path?: string; repo?: string }> = [],
): GraphView {
  const unclassified = new Set<string>();
  const nodes = new Map<string, GraphNode>();
  const out = new Map<string, GraphEdge[]>();
  const inc = new Map<string, GraphEdge[]>();

  const addNode = (n: GraphNode): string => {
    if (!nodes.has(n.id)) nodes.set(n.id, n);
    return n.id;
  };
  const addEdge = (e: GraphEdge): void => {
    // Both directions are indexed. "What does this reach" and "what reaches this" are asked
    // about equally often, and walking backwards over a forward-only index is the slow half.
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
    (inc.get(e.to) ?? inc.set(e.to, []).get(e.to)!).push(e);
  };

  /**
   * The service a fact belongs to is the DEPLOYABLE, not the repository.
   *
   * ix.apps carries each repo's apps per ref; a file inside apps/watchtower/ belongs to
   * alerts/watchtower, and a file in libs/ belongs to the repo node, disclosed as shared.
   * One resolver, used by every fact below, so nothing can disagree about what a service is.
   */
  const svcOf = (repo: string, ref: string, file: string): string => {
    const apps = ix.apps?.[repo]?.[ref];
    if (apps) {
      for (const a of apps) {
        if (file.startsWith(a.dir)) return nodeId.service(`${repo}/${a.name}`);
      }
    }
    return nodeId.service(repo);
  };
  const svcNode = (id: string): string => {
    const name = id.slice("service:".length);
    const slash = name.indexOf("/");
    addNode({ id, kind: "service", label: slash > 0 ? name.slice(slash + 1) : name,
      repo: slash > 0 ? name.slice(0, slash) : name });
    return id;
  };

  for (const r of ix.refs) {
    svcNode(nodeId.service(r.repo));
    for (const a of ix.apps?.[r.repo]?.[r.ref] ?? []) {
      const id = svcNode(nodeId.service(`${r.repo}/${a.name}`));
      // The repo contains its deployables, so the two layers stay connected and walkable.
      addEdge({ from: nodeId.service(r.repo), to: id, kind: "contains", ref: r.ref });
    }
  }

  // ── symbols, and what contains them ────────────────────────────────────────────────
  if (g) {
    for (const n of g.nodes) {
      // Carried through as it is, so a kind the symbol layer knows is not flattened into a
      // kind it never was. Anything genuinely unrecognised is still a function, which is what
      // an unnamed callable in these languages almost always is.
      const KNOWN: Record<string, NodeKind> = {
        method: "method", class: "class", interface: "interface", type: "type",
        enum: "enum", const: "const", param: "param", binding: "binding", field: "field",
        function: "function",
      };
      const kind: NodeKind = KNOWN[n.kind] ?? "function";
      const id = addNode({
        id: nodeId.symbol(n.id, n.ref), kind, label: n.name,
        repo: n.repo, ref: n.ref, file: n.path, line: n.line,
      });
      addEdge({ from: svcNode(svcOf(n.repo, n.ref, n.path)), to: id, kind: "contains",
        ref: n.ref, where: `${n.repo}/${n.path}:${n.line}` });
    }

    for (const e of g.edges) {
      // An unresolved call has no target node; it is counted in the coverage figures rather
      // than invented here. A graph edge pointing at nothing is worse than a missing one.
      if (!e.to) continue;
      const from = nodeId.symbol(e.from, e.ref);
      const to = e.kind === "imports" ? null : nodeId.symbol(e.to, e.ref);
      if (!to || !nodes.has(from) || !nodes.has(to)) continue;
      const kind: EdgeKind = e.kind === "calls" ? "calls"
        : e.kind === "implements" ? "implements" : "contains";
      addEdge({ from, to, kind, ref: e.ref });
    }
  }

  // ── tables, columns, and the functions that touch them ─────────────────────────────
  const held = new Set<string>();
  for (const u of ix.usages) {
    const t = addNode({ id: nodeId.table(u.table), kind: "table", label: u.table });
    const svc = svcNode(svcOf(u.repo, u.ref, u.evidence.path));
    if (!u.column) {
      addEdge({ from: svc, to: t, kind: u.kind === "DEFINES" ? "defines" : "reads", ref: u.ref,
        where: `${u.repo}/${u.evidence.path}:${u.evidence.line}` });
      continue;
    }

    const c = addNode({ id: nodeId.column(u.table, u.column), kind: "column",
      label: `${u.table}.${u.column}` });
    // Once per column, not once per fact. Node creation already deduplicates; this edge did
    // not, so a column read from forty call sites was listed as contained forty times.
    if (!held.has(c)) { held.add(c); addEdge({ from: t, to: c, kind: "contains" }); }

    const where = `${u.repo}/${u.evidence.path}:${u.evidence.line}`;
    // Both arms of a "reads : reads" ternary meant READ_KINDS was inert, so a usage kind
    // added later would have become a read with nothing left to notice it.
    const kind: EdgeKind = u.kind === "DEFINES" ? "defines"
      : u.kind === "WRITES" ? "writes"
      : READ_KINDS.has(u.kind) ? "reads"
      : "reads";
    if (!READ_KINDS.has(u.kind) && u.kind !== "DEFINES" && u.kind !== "WRITES") {
      unclassified.add(u.kind);
    }

    // Attributed to the FUNCTION when one was identified, and to the service otherwise. The
    // service-level edge is the honest fallback: the fact is real, only its owner is unknown.
    const owner = u.symbol && nodes.has(nodeId.symbol(u.symbol, u.ref))
      ? nodeId.symbol(u.symbol, u.ref) : svc;
    addEdge({ from: owner, to: c, kind, ref: u.ref, where });
  }

  // ── endpoints, their handlers, and who calls them ──────────────────────────────────
  if (g) {
    for (const e of g.endpoints) {
      const id = addNode({ id: nodeId.endpoint(e.repo, e.method, e.path), kind: "endpoint",
        label: `${e.method} ${e.path}`, repo: e.repo, ref: e.ref, file: e.file, line: e.line });
      addEdge({ from: svcNode(svcOf(e.repo, e.ref, e.file)), to: id, kind: "serves", ref: e.ref,
        where: `${e.repo}/${e.file}:${e.line}` });
      if (e.handler) {
        const h = nodeId.symbol(e.handler, e.ref);
        if (nodes.has(h)) addEdge({ from: id, to: h, kind: "handles", ref: e.ref });
      }
    }

    for (const l of g.links) {
      const to = nodeId.endpoint(l.to.repo, l.to.method, l.to.path);
      if (!nodes.has(to)) continue;
      const from = l.from.caller && nodes.has(nodeId.symbol(l.from.caller, l.from.ref))
        ? nodeId.symbol(l.from.caller, l.from.ref)
        : svcNode(svcOf(l.from.repo, l.from.ref, l.from.file));
      addEdge({ from, to, kind: "requests", ref: l.from.ref,
        where: `${l.from.repo}/${l.from.file}:${l.from.line}` });
    }

    /**
     * Third-party services this estate depends on.
     *
     * Every one was already in the index as an outbound call that linked to nothing. Drawn
     * as a node, "which of our services call Stripe, and from where" becomes a question the
     * graph answers — and the dependency stops looking like a gap in the data.
     */
    // Only calls that LINKED to an indexed service are services; the rest are dependencies,
    // named by their host when the URL gave one and by the variable that configures them
    // otherwise. The variable name is what the deployment calls that dependency, so it is
    // the name the people running this estate would recognise.
    const linkedAt = new Set(g.links.map((l) => `${l.from.repo}|${l.from.file}|${l.from.line}`));
    for (const o of g.outbound) {
      const name = o.host ?? o.envVar ?? "";
      if (!name) continue;
      if (linkedAt.has(`${o.repo}|${o.file}|${o.line}`)) continue;
      const id = addNode({ id: nodeId.external(name), kind: "external", label: name });
      const from = o.caller && nodes.has(nodeId.symbol(o.caller, o.ref))
        ? nodeId.symbol(o.caller, o.ref) : svcNode(svcOf(o.repo, o.ref, o.file));
      addEdge({ from, to: id, kind: "requests", ref: o.ref,
        where: `${o.repo}/${o.file}:${o.line}` });
    }

    for (const t of g.topics) {
      const id = addNode({ id: nodeId.topic(t.topic), kind: "topic", label: t.topic });
      // Attributed to the producing or consuming FUNCTION when one encloses the call, and to
      // the service otherwise — the same rule as a data fact. Without it every asynchronous
      // hop lands on the service, which is a hub, and a queue stops being something a path
      // can cross.
      const owner = t.symbol && nodes.has(nodeId.symbol(t.symbol, t.ref))
        ? nodeId.symbol(t.symbol, t.ref) : svcNode(svcOf(t.repo, t.ref, t.file ?? ""));
      addEdge({ from: owner, to: id,
        kind: t.role === "produces" ? "produces" : "consumes", ref: t.ref,
        where: `${t.repo}/${t.file}:${t.line}` });
      if (t.source?.table) {
        const tbl = addNode({ id: nodeId.table(t.source.table), kind: "table", label: t.source.table });
        addEdge({ from: id, to: tbl, kind: "mirrors" });
      }
    }
  }

  /**
   * Config rows that name a route.
   *
   * The one edge the code alone cannot produce: a dispatcher calls whatever its configuration
   * says, so the target is a value in a row rather than a name in a file. With this edge,
   * "which config calls this endpoint, and what does it write" is a walk like any other.
   */
  for (const d of dispatch) {
    if (!d.path || !d.repo) continue;
    const bare = d.table.includes(".") ? d.table.slice(d.table.lastIndexOf(".") + 1) : d.table;
    const col = nodeId.column(bare, d.column);
    if (!nodes.has(col)) continue;
    for (const m of d.methods ?? []) {
      const to = nodeId.endpoint(d.repo, m, d.path);
      if (!nodes.has(to)) continue;
      addEdge({ from: col, to, kind: "dispatches", where: `${d.table}.${d.column} = ${d.value.slice(0, 80)}` });
    }
  }

  if (unclassified.size) {
    // Loud rather than silent: a kind nobody mapped is being shown to readers as a read.
    console.error(`[strata: usage kind(s) ${[...unclassified].join(", ")} are not classified ` +
      `as read, write or define — they are being drawn as reads]`);
  }
  return { nodes, out, in: inc };
}

/** Everything one hop away, in both directions. */
export function neighbours(
  v: GraphView, id: string,
): { outgoing: GraphEdge[]; incoming: GraphEdge[] } {
  return { outgoing: v.out.get(id) ?? [], incoming: v.in.get(id) ?? [] };
}

/**
 * The shortest chain of relationships between two nodes.
 *
 * Breadth-first and undirected: "how are these two connected" is almost never a question
 * about which way the arrows point, and insisting on direction returns nothing for the pairs
 * people actually ask about — an endpoint and a column, say, where the path runs forward
 * through the handler and backward through the write.
 */
/**
 * Nodes a path may not travel THROUGH.
 *
 * A service touches every symbol, route and table in its repository, and a table touches every
 * one of its columns. Allowing a walk to cross them makes any two things in one repo two hops
 * apart — "this endpoint is connected to that column, via the repository they are both in" —
 * which is true and tells the reader nothing they did not already know.
 *
 * They remain valid ENDPOINTS of a path: asking how a service relates to a column is a fair
 * question. It is passing through them that is meaningless.
 */
const HUB_KINDS = new Set<NodeKind>(["service", "table"]);

export function path(
  v: GraphView, from: string, to: string, maxHops = 6, throughStructure = false,
): GraphEdge[] | null {
  if (from === to) return [];
  const prev = new Map<string, { edge: GraphEdge; from: string }>();
  let frontier = [from];
  const seen = new Set([from]);

  for (let hop = 0; hop < maxHops && frontier.length; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      const step = [
        ...(v.out.get(id) ?? []).map((e) => ({ e, other: e.to })),
        ...(v.in.get(id) ?? []).map((e) => ({ e, other: e.from })),
      ];
      for (const { e, other } of step) {
        if (seen.has(other)) continue;
        // A hub may be the destination, never a staging post.
        if (!throughStructure && other !== to && HUB_KINDS.has(v.nodes.get(other)?.kind ?? "function")) {
          continue;
        }
        seen.add(other);
        prev.set(other, { edge: e, from: id });
        if (other === to) {
          const chain: GraphEdge[] = [];
          let cur = to;
          while (cur !== from) {
            const p = prev.get(cur)!;
            chain.unshift(p.edge);
            cur = p.from;
          }
          return chain;
        }
        next.push(other);
      }
    }
    frontier = next;
  }
  return null;
}

/** Nodes whose label or id matches, so a person can find one without knowing its id. */
/**
 * Nodes whose label or id matches, with the TOTAL that matched.
 *
 * It used to stop early and return only the capped list, and the caller printed that length
 * as the count — so `strata find rider` answered "20 node(s)" for a name that appears on
 * thousands. A cap reported as a total is worse than a cap: the reader has no reason to look
 * further.
 */
export function findNodes(
  v: GraphView, query: string, limit = 20,
): { nodes: GraphNode[]; total: number } {
  const q = query.toLowerCase();
  const exact: GraphNode[] = [];
  const partial: GraphNode[] = [];
  for (const n of v.nodes.values()) {
    const label = n.label.toLowerCase();
    if (label === q || n.id.toLowerCase() === q) exact.push(n);
    else if (label.includes(q) || n.id.toLowerCase().includes(q)) partial.push(n);
  }
  return { nodes: [...exact, ...partial].slice(0, limit), total: exact.length + partial.length };
}
