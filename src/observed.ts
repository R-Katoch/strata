import type { Index } from "./index-model.js";
import type { SymbolGraph } from "./graph.js";
import { normalisePath, expandOptionalParams } from "./api.js";

/**
 * The graph, checked against what production actually did.
 *
 * Everything else here is read from code; this reads from traffic. OpenTelemetry span metrics
 * (`traces_spanmetrics_calls_total`) are emitted per service and span name by any OTel
 * collector — nothing vendor- or estate-specific — and the SERVER spans of the last N hours
 * are the routes that were genuinely served. Comparing them against the index answers the two
 * questions no amount of reading code can:
 *
 *   - a service emitting spans that the index does not know AT ALL is a repo nobody
 *     configured, or a deployable the detectors missed;
 *   - a route production served that the index did not find is a READER blind spot — the
 *     exact edge-case hunt, driven by evidence instead of imagination.
 *
 * The other direction — indexed but unobserved — is NOT reported as a defect: low-traffic
 * routes are silent for a day at a time, and "dead code" needs a much longer window to claim.
 */

export interface ObservedRow {
  service: string;
  spanName: string;
  calls: number;
}

export interface ObservedReport {
  window: string;
  /** Observed services the index has no service for — whole blind spots. */
  unknownServices: Array<{ service: string; calls: number; routes: number }>;
  /** Per matched service: routes production served that the index does not know. */
  missingRoutes: Array<{ service: string; matched: string; route: string; calls: number }>;
  /** How much of the observed traffic the index explains. */
  matchedRoutes: number;
  observedRoutes: number;
  matchedServices: number;
  observedServices: number;
}

/** `GET /x/:id` → `{method, path}`; `grpc.pkg.Svc/Method` → the proto route shape. */
export function parseSpanName(span: string): { method: string; path: string } | null {
  // gRPC, however the collector spelled it: "grpc.pkg.Svc/M", bare "pkg.Svc/M", or an HTTP
  // verb in front of either (gRPC rides POST on the wire). The index spells the method RPC,
  // because the wire verb says nothing a reader wants.
  const grpc = /^(?:[A-Z]+\s+)?(?:grpc\.)?([\w.-]+\.[\w-]+\/[\w-]+)$/.exec(span);
  if (grpc?.[1]) return { method: "RPC", path: grpc[1] };
  const m = /^([A-Z]+)\s+(\/\S*)$/.exec(span);
  if (m?.[1] && m[2]) return { method: m[1], path: normalisePath(m[2]) };
  // A bare verb ("GET") or an internal name carries no route to compare — skipped, counted.
  return null;
}

/**
 * Which indexed service an observed name is.
 *
 * Observed names are the DEPLOYABLES' — which is the model's own claim, so the match order
 * is: an app name, a repo name, then the config's deploy aliases for the historical renames.
 */
export function matchService(
  observed: string, ix: Index, aliases: Record<string, string>,
): string | null {
  const alias = aliases[observed]
    ?? Object.entries(aliases).find(([k]) => k.toLowerCase() === observed.toLowerCase())?.[1];
  const want = (alias ?? observed).toLowerCase();
  for (const [repo, perRef] of Object.entries(ix.apps ?? {})) {
    for (const apps of Object.values(perRef)) {
      for (const a of apps) {
        if (a.name.toLowerCase() === want) return `${repo}/${a.name}`;
      }
    }
  }
  for (const r of ix.refs) {
    if (r.repo.toLowerCase() === want) return r.repo;
  }
  // "cash" for cash-management, "payment" for payments: a strict prefix of exactly one repo
  // is not a guess — report which rule matched by returning the repo itself.
  const pref = [...new Set(ix.refs.map((r) => r.repo))]
    .filter((r) => r.toLowerCase().startsWith(want) && want.length >= 4);
  if (pref.length === 1 && pref[0]) return pref[0];
  // A worker POOL numbers its members: webhook-w-0, retry-w-15, consumer-3. The number is a
  // replica, not a service, so one stripped retry covers the whole pool.
  const pool = /-(?:w-)?\d+$/.exec(observed);
  if (pool) return matchService(observed.slice(0, -pool[0].length), ix, aliases);
  return null;
}

export function compareObserved(
  ix: Index, g: SymbolGraph | null, rows: ObservedRow[], window: string,
  aliases: Record<string, string> = {},
): ObservedReport {
  // Indexed routes per service id. The repo bucket holds ONLY app-less routes: putting every
  // app's routes there too made the shared-code fallback a union of the whole repo, so a route
  // only billing serves excused a miss on zone — a real blind spot, hidden.
  const served = new Map<string, Set<string>>();
  for (const e of g?.endpoints ?? []) {
    const sid = e.app ? `${e.repo}/${e.app}` : e.repo;
    (served.get(sid) ?? served.set(sid, new Set()).get(sid)!).add(`${e.method} ${e.path}`);
  }

  const perService = new Map<string, ObservedRow[]>();
  for (const r of rows) {
    (perService.get(r.service) ?? perService.set(r.service, []).get(r.service)!).push(r);
  }

  const report: ObservedReport = {
    window, unknownServices: [], missingRoutes: [],
    matchedRoutes: 0, observedRoutes: 0,
    matchedServices: 0, observedServices: perService.size,
  };

  for (const [svc, its] of [...perService.entries()].sort()) {
    const matched = matchService(svc, ix, aliases);
    if (!matched) {
      report.unknownServices.push({
        service: svc,
        calls: Math.round(its.reduce((a, r) => a + r.calls, 0)),
        routes: its.length,
      });
      continue;
    }
    report.matchedServices++;
    let known = served.get(matched) ?? new Set<string>();
    // An alias may say "this observed name IS that repo" about a multi-app monorepo. The
    // person asserted the whole repo, so the whole repo answers — app routes included.
    // Without this, gig-service aliased to allocation compared against only the app-less
    // routes and reported indexed HTTP routes as blind spots.
    if (!matched.includes("/") && ix.apps?.[matched]) {
      known = new Set(known);
      for (const [svc2, routes] of served) {
        if (svc2.startsWith(`${matched}/`)) for (const r2 of routes) known.add(r2);
      }
    }
    // An app also serves what its repo declares OUTSIDE every app directory: the gRPC protos
    // live in proto/ at the repo root, so zone.ZoneService sat on "misc-services" while the
    // observed service was misc-services/zone. Shared code is ambiguous across the repo's
    // apps — which is exactly why it stays repo-level — so the comparison accepts both.
    const slash = matched.indexOf("/");
    const repoLevel = slash > 0 ? served.get(matched.slice(0, slash)) : undefined;
    for (const r of its) {
      const parsed = parseSpanName(r.spanName);
      if (!parsed) continue;
      report.observedRoutes++;
      const key = `${parsed.method} ${parsed.path}`;
      // OTel span names often repeat the package — the rpc.service attribute already carries
      // it, so "distance.DistanceService" becomes "distance.distance.DistanceService/…".
      // The collapsed spelling is tried too; nothing is invented, both are the same route.
      const dedup = parsed.path.replace(/^([\w-]+)\.\1\./, "$1.");
      // A span can carry the router's own optional marker (:id? → {param}?): the route is any
      // of its expansions, exactly as the index expands them.
      const keys = [...new Set(
        expandOptionalParams([{ path: parsed.path }, ...(dedup === parsed.path ? [] : [{ path: dedup }])])
          .map((v) => `${parsed.method} ${v.path}`))];
      // ALL-method endpoints and health probes the platform adds are not blind spots.
      // OPTIONS is CORS plumbing the platform answers, and health/readiness probes live at
      // conventional paths under ANY prefix — neither says anything about the index.
      if (keys.some((k) => known.has(k) || repoLevel?.has(k))
        || known.has(`ALL ${parsed.path}`) || repoLevel?.has(`ALL ${parsed.path}`)
        || parsed.method === "OPTIONS"
        || /\/(health|healthz|ready|live|metrics)$/.test(parsed.path)
        || /(^|\.)health\.v1\.Health\//.test(parsed.path)
        || /^\/(favicon\.ico)?$/.test(parsed.path)) {
        report.matchedRoutes++;
        continue;
      }
      report.missingRoutes.push({ service: svc, matched, route: key, calls: Math.round(r.calls) });
    }
  }
  report.missingRoutes.sort((a, b) => b.calls - a.calls);
  return report;
}

/**
 * Fetch the observed rows from any Prometheus-compatible API.
 *
 * The URL and headers come from config; header VALUES may name environment variables
 * (`Bearer $GRAFANA_TOKEN`) so a token never sits in a file this tool asks anyone to commit.
 */
export async function fetchObserved(
  prometheus: string, headers: Record<string, string>, range: string,
): Promise<ObservedRow[]> {
  const expanded: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    expanded[k] = v.replace(/\$([A-Z_][A-Z0-9_]*)/g, (_, name: string) => process.env[name] ?? "");
  }
  const q = `sum by (service, span_name) (increase(traces_spanmetrics_calls_total`
    + `{span_kind="SPAN_KIND_SERVER"}[${range}]))`;
  const url = `${prometheus.replace(/\/$/, "")}/api/v1/query?query=${encodeURIComponent(q)}`;
  const res = await fetch(url, { headers: expanded });
  if (!res.ok) throw new Error(`telemetry query failed: ${res.status} ${await res.text()}`);
  const body = await res.json() as {
    data?: { result?: Array<{ metric: Record<string, string>; value: [number, string] }> };
  };
  const out: ObservedRow[] = [];
  for (const r of body.data?.result ?? []) {
    const calls = Number(r.value?.[1] ?? 0);
    if (!r.metric["service"] || !r.metric["span_name"] || calls <= 0) continue;
    out.push({ service: r.metric["service"], spanName: r.metric["span_name"], calls });
  }
  return out;
}
