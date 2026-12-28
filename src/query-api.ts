import type { SymbolGraph } from "./graph.js";
import { normalisePath, type Endpoint, type Link } from "./api.js";
import type { Topic, Sink, Source } from "./pipeline.js";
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
  // The service is the deployable: pidge_backend calls alerts/watchtower, not "alerts" — the
  // repo answers no pages and runs no pods. A filter by repo still matches its apps.
  const sid = (end: { repo: string; app?: string }): string =>
    end.app ? `${end.repo}/${end.app}` : end.repo;
  for (const l of g.links) {
    if (opts.repo && l.from.repo !== opts.repo && l.to.repo !== opts.repo) continue;
    const from = sid(l.from), to = sid(l.to);
    const k = `${from} ${to}`;
    const e = acc.get(k) ?? { from, to, calls: 0, strongest: l.via, routes: [] };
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
  stage: "source table" | "kafka topic" | "consumer" | "batch job" | "reads from" | "warehouse table";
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

  // A batch job: not every warehouse table arrives by stream. Where a file writes this table
  // and also reads a database directly, that read IS the source, and saying so is the
  // difference between "loaded by alert_logs.py from Mongo" and "nothing loads this".
  for (const sink of intoHere) {
    const inSameFile = g.sources.filter((src) =>
      src.repo === sink.repo && src.ref === sink.ref && src.file === sink.file);
    for (const src of inSameFile) {
      once({
        stage: "reads from", what: src.target ? `${src.engine}:${src.target}` : src.engine,
        where: `${src.repo}/${src.file}:${src.line}`,
        detail: src.target ? "read directly by a batch job" :
          "read directly by a batch job; the collection is configured at runtime",
      });
    }
    if (inSameFile.length) {
      once({
        stage: "batch job", what: sink.file.replace(/^.*\//, ""),
        where: `${sink.repo}/${sink.file}:${sink.line}`,
        detail: "scheduled, not streamed — the schedule lives in the deployment, not the code",
      });
    }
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


export interface StreamEdge {
  from: string;
  to: string;
  topic: string;
  /** kafka or sqs — the two behave alike here, but a reader needs to know which. */
  transport: string;
  /** Where the produce and the consume were found. */
  producedAt: string;
  consumedAt: string;
}

/**
 * Which services are joined by a Kafka topic.
 *
 * The produce and the consume are two independent facts in two repositories that never
 * reference each other; the topic NAME is the only thing they share, and matching on it is the
 * only way this edge can be recovered. It is also the hop that carries most asynchronous work
 * in a service estate, so without it the dependency graph stops at every queue.
 *
 * A topic with producers but no consumer, or the reverse, is reported rather than dropped: it
 * usually means the other side is a connector, a service outside the index, or a dead topic —
 * all three are findings.
 */
export function streamGraph(g: SymbolGraph, opts: { repo?: string } = {}): Answer<StreamEdge[]> {
  const producers = new Map<string, Topic[]>();
  const consumers = new Map<string, Topic[]>();
  for (const t of g.topics) {
    const m = t.role === "produces" ? producers : consumers;
    const list = m.get(t.topic);
    if (list) list.push(t); else m.set(t.topic, [t]);
  }

  const seen = new Set<string>();
  const result: StreamEdge[] = [];
  for (const [topic, prods] of producers) {
    for (const p of prods) {
      for (const c of consumers.get(topic) ?? []) {
        // A service reading its own topic is a queue, not a dependency between services.
        if (p.repo === c.repo) continue;
        if (opts.repo && p.repo !== opts.repo && c.repo !== opts.repo) continue;
        const k = `${p.repo}|${c.repo}|${topic}`;
        if (seen.has(k)) continue;
        seen.add(k);
        result.push({
          from: p.repo, to: c.repo, topic, transport: p.transport ?? "kafka",
          producedAt: `${p.repo}/${p.file}:${p.line}`,
          consumedAt: `${c.repo}/${c.file}:${c.line}`,
        });
      }
    }
  }
  result.sort((a, b) => a.from.localeCompare(b.from) || a.topic.localeCompare(b.topic));

  const orphanProduced = [...producers.keys()].filter((t) => !consumers.has(t));
  const orphanConsumed = [...consumers.keys()].filter((t) => !producers.has(t));
  const blindSpots: string[] = [];

  // A site whose queue arrives as a function PARAMETER is not a failure to look: the name
  // genuinely is not in that file. Saying only "unnamed" left a reader with no next move,
  // when the call graph answers it exactly.
  const unnamed = [...producers.keys(), ...consumers.keys()].filter((t) => t.startsWith("sqs:unnamed("));
  if (unnamed.length) {
    const where = unnamed.map((t) => t.slice("sqs:unnamed(".length, -1));
    blindSpots.push(`${unnamed.length} queue site(s) take the queue as an argument, so the name ` +
      `is at the CALLER, not here: ${where.slice(0, 4).join(", ")}. ` +
      `Run \`strata callers <function>\` on the enclosing function to find who passes it.`);
  }
  if (orphanProduced.length) {
    blindSpots.push(`${orphanProduced.length} topic(s) are produced but consumed by nothing indexed ` +
      `— a consumer outside these repos, or a dead topic: ${orphanProduced.slice(0, 5).join(", ")}`);
  }
  if (orphanConsumed.length) {
    blindSpots.push(`${orphanConsumed.length} topic(s) are consumed but produced by nothing indexed ` +
      `— usually a change-data-capture connector, which has no code here: ` +
      `${orphanConsumed.slice(0, 5).join(", ")}`);
  }
  return { result, freshness: [`pipeline layer built ${g.builtAt}`], blindSpots };
}


export interface BranchRow {
  /** The condition, as written. */
  when: string;
  /** What is called only when it holds. */
  calls: string;
  repo: string;
  ref: string;
  resolved: boolean;
}

/**
 * What happens only when a configuration value is set.
 *
 * A call graph shows both branches of an `if` as edges from the same function, so a workflow
 * that routes one way with a flag on and another way with it off looks like one workflow that
 * does everything. Matching the recorded guard against a field name separates them.
 *
 * The condition is quoted rather than interpreted. Whether `!cfg.disabled` means the feature is
 * on depends on the data, and inventing an answer to that would be worse than showing the
 * reader the line and letting them judge.
 */
export function branches(
  g: SymbolGraph, field: string, opts: { repo?: string } = {},
): Answer<BranchRow[]> {
  const needle = field.toLowerCase();
  const byId = new Map(g.nodes.map((n) => [`${n.ref}\u0000${n.id}`, n]));
  const result: BranchRow[] = [];
  const seen = new Set<string>();

  for (const e of g.edges) {
    if (e.kind !== "calls" || !e.when) continue;
    if (!e.when.toLowerCase().includes(needle)) continue;
    if (opts.repo && e.repo !== opts.repo) continue;
    const target = e.to ? byId.get(`${e.ref}\u0000${e.to}`)?.name ?? e.to : e.raw ?? "?";
    const k = `${e.repo}|${e.ref}|${e.when}|${target}`;
    if (seen.has(k)) continue;
    seen.add(k);
    result.push({ when: e.when, calls: target, repo: e.repo, ref: e.ref, resolved: !!e.to });
  }
  result.sort((a, b) => a.repo.localeCompare(b.repo) || a.when.localeCompare(b.when));

  const blindSpots: string[] = [];
  if (!result.length) {
    blindSpots.push(`no call is guarded by a condition mentioning "${field}". It may be read ` +
      `into a variable first, checked in a helper, or used to pick a strategy by name rather ` +
      `than in an if — none of which this records.`);
  }
  blindSpots.push(`conditions are quoted, not evaluated: whether a guard means the feature is ` +
    `ON depends on the value, which is data this index does not hold`);
  return { result, freshness: [`symbol layer built ${g.builtAt}`], blindSpots };
}
