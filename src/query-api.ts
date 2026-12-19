import type { SymbolGraph } from "./build.js";
import { normalisePath, type Endpoint, type Link } from "./api.js";
import type { Topic, Sink } from "./pipeline.js";
import type { Answer } from "./query.js";

/**
 * Questions about the API layer.
 *
 * Kept in its own module rather than appended to `query.ts`, because the two answer different
 * kinds of question and the imports do not overlap: this one never touches a table or a column.
 */

/** Every route a service serves, or every route matching a path fragment. */
export function endpoints(
  g: SymbolGraph, opts: { repo?: string; ref?: string; match?: string } = {},
): Answer<Endpoint[]> {
  const needle = opts.match?.toLowerCase();
  const result = g.endpoints.filter((e) =>
    (!opts.repo || e.repo === opts.repo) &&
    (!opts.ref || e.ref === opts.ref) &&
    (!needle || e.path.toLowerCase().includes(needle) || e.method.toLowerCase() === needle))
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

  const blindSpots: string[] = [];
  const served = new Set(g.endpoints.map((e) => e.repo));
  if (opts.repo && !served.has(opts.repo)) {
    blindSpots.push(`no routes were found in ${opts.repo} at all — it may use a framework this ` +
      `index does not parse, or build its routes at runtime`);
  }
  return { result, freshness: [`API layer built ${g.builtAt}`], blindSpots };
}

export interface ServiceEdge {
  from: string;
  to: string;
  calls: number;
  /** Strongest evidence seen on this edge: an env-var match beats a path-only one. */
  strongest: Link["via"];
  routes: string[];
}

/**
 * Which services call which, over HTTP.
 *
 * The edge no single repository can see. A call leaves one codebase as a string and arrives in
 * another as a route; no compiler, test or type checker crosses that gap, so this is often the
 * only place a service dependency is written down at all.
 */
export function serviceGraph(g: SymbolGraph, opts: { repo?: string } = {}): Answer<ServiceEdge[]> {
  const acc = new Map<string, ServiceEdge>();
  for (const l of g.links) {
    if (opts.repo && l.from.repo !== opts.repo && l.to.repo !== opts.repo) continue;
    const k = `${l.from.repo} ${l.to.repo}`;
    const e = acc.get(k) ?? { from: l.from.repo, to: l.to.repo, calls: 0, strongest: l.via, routes: [] };
    e.calls++;
    if (l.via === "env-var-and-path") e.strongest = "env-var-and-path";
    const r = `${l.to.method} ${l.to.path}`;
    if (!e.routes.includes(r) && e.routes.length < 8) e.routes.push(r);
    acc.set(k, e);
  }
  const result = [...acc.values()].sort((a, b) => b.calls - a.calls || a.from.localeCompare(b.from));
  return { result, freshness: [`API layer built ${g.builtAt}`], blindSpots: linkGaps(g) };
}

/** Who calls this endpoint, and which handler serves it. */
export function endpointCallers(
  g: SymbolGraph, path: string, opts: { method?: string } = {},
): Answer<{ endpoint: Endpoint[]; callers: Link[] }> {
  const want = normalisePath(path);
  const method = opts.method?.toUpperCase();
  const endpoint = g.endpoints.filter((e) => e.path === want && (!method || e.method === method));
  const callers = g.links.filter((l) => l.to.path === want && (!method || l.to.method === method));

  const blindSpots: string[] = [];
  if (!endpoint.length) {
    blindSpots.push(`no indexed service serves ${method ?? ""} ${want} — check the path, or the branch`);
  } else if (!callers.length) {
    blindSpots.push(`nothing in the index calls it. That is NOT proof it is unused — external ` +
      `clients, mobile apps and runtime-built URLs are all invisible here`);
  }
  return {
    result: { endpoint, callers },
    freshness: [`API layer built ${g.builtAt}`],
    blindSpots: [...blindSpots, ...linkGaps(g)],
  };
}

/**
 * What the link resolver could not see.
 *
 * Printed with every service-graph answer. A dependency graph is read as complete unless it
 * says otherwise, and this one is not: roughly half of all outbound calls build their URL from
 * values no static pass can recover.
 */
function linkGaps(g: SymbolGraph): string[] {
  const runtime = g.unlinked.filter((u) => u.why.includes("built at runtime")).length;
  const ambiguous = g.unlinked.filter((u) => u.why.includes("is served by")).length;
  const unknown = g.unlinked.filter((u) => u.why.includes("no indexed service")).length;
  const out: string[] = [];
  if (runtime) out.push(`${runtime} outbound call(s) build their URL entirely at runtime — no path could be read, so the target is unknown`);
  if (ambiguous) out.push(`${ambiguous} call(s) match a route several services serve; no edge was recorded rather than guessing one`);
  if (unknown) out.push(`${unknown} call(s) go to a route no indexed service serves — third-party APIs, or a service not in this index`);
  return out;
}

/**
 * When a lookup finds nothing, is the term something OTHER than a table?
 *
 * A person asking about `titan_timeout_alert` does not know, and should not have to know,
 * whether it is a table, a function or a route — they know the name. An empty answer that
 * stops there sends them to grep, which is exactly the thing this tool replaces.
 *
 * Only called on an empty result, so it costs nothing on the normal path.
 */
export function didYouMean(g: SymbolGraph, term: string): string[] {
  const needle = term.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (needle.length < 4) return [];
  const out: string[] = [];

  const symbols = g.nodes.filter((n) => n.name.toLowerCase().replace(/[^a-z0-9]/g, "").includes(needle));
  if (symbols.length) {
    const names = [...new Set(symbols.map((n) => n.name))].slice(0, 4);
    out.push(`"${term}" is not a table, but it matches ${symbols.length} symbol(s): ` +
      `${names.join(", ")} — try \`strata callers <name>\``);
  }

  const routes = g.endpoints.filter((e) => e.path.toLowerCase().replace(/[^a-z0-9]/g, "").includes(needle));
  if (routes.length) {
    const paths = [...new Set(routes.map((e) => `${e.method} ${e.path}`))].slice(0, 4);
    out.push(`It also matches ${routes.length} route(s): ${paths.join(", ")} — ` +
      `try \`strata endpoint <path>\``);
  }
  return out;
}


export interface LineageHop {
  stage: "source table" | "kafka topic" | "consumer" | "warehouse table";
  what: string;
  where?: string;
  detail?: string;
}

/**
 * How does data get into a table — or out of one?
 *
 * The question every other layer stops short of. A row written to Postgres by one service
 * arrives in ClickHouse through a connector nobody's code mentions and a consumer in a
 * different language in a different repository; no call edge, SQL fact or HTTP link spans
 * that, so without this the warehouse looks like it fills itself.
 *
 * The chain is assembled from three independently-extracted facts — a topic name, the table
 * that topic mirrors, and the table a consumer writes into — and each hop carries where it was
 * found so the whole chain can be checked rather than believed.
 */
export function lineage(g: SymbolGraph, table: string): Answer<LineageHop[]> {
  const want = table.toLowerCase().replace(/^.*\./, "");
  const hops: LineageHop[] = [];
  const blindSpots: string[] = [];

  // Sinks writing into this table — `pidge_dwh.rider_shifts` matches a search for either.
  const intoHere = g.sinks.filter((s) => s.target.toLowerCase().replace(/^.*\./, "") === want);
  // Topics whose change-data-capture name says they mirror this table.
  const mirrors = g.topics.filter((t) => t.source?.table?.toLowerCase() === want);

  // One hop per distinct fact. A consumer that calls both `KafkaConsumer(topic)` and
  // `.subscribe(topic)` yields the same hop twice, and a repeated chain reads as two
  // pipelines where there is one.
  const seen = new Set<string>();
  const once = (hop: LineageHop): void => {
    const k = `${hop.stage}|${hop.what}`;
    if (seen.has(k)) return;
    seen.add(k);
    hops.push(hop);
  };

  for (const t of mirrors) {
    if (t.source) {
      once({
        stage: "source table",
        what: `${t.source.schema ? `${t.source.schema}.` : ""}${t.source.table}`,
        detail: `change-data-capture source, decoded from the topic name`,
      });
    }
    once({
      stage: "kafka topic", what: t.topic,
      where: `${t.repo}/${t.file}:${t.line}`,
      detail: t.role === "consumes" ? "read by this service" : "written by this service",
    });
    once({
      stage: "consumer", what: t.file.replace(/^.*\//, ""),
      where: `${t.repo}/${t.file}:${t.line}`,
    });
  }

  // The warehouse tables written by the same files that consume those topics.
  const consumerFiles = new Set(mirrors.map((t) => `${t.repo}|${t.ref}|${t.file}`));
  const landed = g.sinks.filter((s) => consumerFiles.has(`${s.repo}|${s.ref}|${s.file}`));
  for (const s of [...landed, ...intoHere]) {
    once({
      stage: "warehouse table", what: s.target,
      where: `${s.repo}/${s.file}:${s.line}`,
      detail: s.engine,
    });
  }

  if (!hops.length) {
    blindSpots.push(`no pipeline fact mentions "${table}". It may be loaded by a connector with ` +
      `no code in any indexed repository (a managed Debezium or ClickPipe), by a tool outside ` +
      `these repos, or under a name this index did not decode.`);
  }
  if (!g.topics.length) {
    blindSpots.push(`no Kafka topics were extracted at all — if this organisation uses them, ` +
      `check patterns.cdcTopic in graph.yml`);
  }
  return { result: hops, freshness: [`pipeline layer built ${g.builtAt}`], blindSpots };
}

/** Everything the pipeline layer found, as a summary. */
export function pipelineSummary(g: SymbolGraph): Answer<{ topics: Topic[]; sinks: Sink[] }> {
  return {
    result: { topics: g.topics, sinks: g.sinks },
    freshness: [`pipeline layer built ${g.builtAt}`],
    blindSpots: g.topics.some((t) => t.source) ? [] :
      [`no topic name decoded as change-data-capture — set patterns.cdcTopic in graph.yml to ` +
       `link warehouse tables back to their source tables`],
  };
}
