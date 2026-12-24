import type { Index } from "./index-model.js";
import type { Answer } from "./query.js";
import type { ResolvedEnvVar } from "./deploy.js";

/**
 * Questions answered by the deployment layer.
 *
 * The one that matters most is the join back to code: a service reads `process.env.X`, and
 * only the deploy repo knows what X carries in each environment. Everything else here — what
 * a service runs with, which environments differ, what a variable is worth in production — is
 * the same fact asked from a different side.
 */

export interface DeployRow {
  repo: string;
  ref: string;
  app: string;
  environment: string;
  name: string;
  value?: string;
  unresolved?: string;
  where: string;
}

/** Everything one app is given, per environment, with the environments side by side. */
export function deployOf(
  ix: Index, app: string, opts: { environment?: string; ref?: string } = {},
): Answer<{
  app: string;
  environments: string[];
  vars: Array<{ name: string; byEnv: Record<string, string>; unresolvedIn: string[] }>;
  secrets: Array<{ key: string; remote?: string; property?: string; where: string }>;
  images: Array<{ environment: string; image: string }>;
}> {
  const d = ix.deploy;
  const blindSpots: string[] = [];
  if (!d) {
    return {
      result: { app, environments: [], vars: [], secrets: [], images: [] },
      freshness: [],
      blindSpots: ["no deployment repo is indexed — add it to graph.yml and run `strata build`"],
    };
  }

  const wanted = app.toLowerCase();
  const rows = d.resolved.filter((r) => r.app.toLowerCase() === wanted
    && (!opts.ref || r.ref === opts.ref)
    && (!opts.environment || r.environment === opts.environment));

  if (!rows.length) {
    const near = [...new Set(d.resolved.map((r) => r.app))]
      .filter((a) => a.toLowerCase().includes(wanted) || wanted.includes(a.toLowerCase()));
    blindSpots.push(near.length
      ? `no app is named exactly "${app}". Close: ${near.slice(0, 8).join(", ")}`
      : `no app named "${app}" is deployed by any indexed environment`);
  }

  const environments = [...new Set(rows.map((r) => r.environment))].sort();
  const byName = new Map<string, { byEnv: Record<string, string>; unresolvedIn: string[] }>();
  for (const r of rows) {
    const e = byName.get(r.name) ?? { byEnv: {}, unresolvedIn: [] };
    if (r.value !== undefined) e.byEnv[r.environment] = r.value;
    else e.unresolvedIn.push(r.environment);
    byName.set(r.name, e);
  }

  // A workload carries its secrets once; the app's environments all mount the same list.
  const workloads = d.workloads.filter((w) =>
    (w.app ?? w.name).toLowerCase() === wanted || w.name.toLowerCase() === wanted);
  const secrets = workloads.flatMap((w) => w.secrets.map((s) => ({
    key: s.key,
    ...(s.remote ? { remote: s.remote } : {}),
    ...(s.property ? { property: s.property } : {}),
    where: `${w.repo}/${w.path}:${s.line}`,
  })));
  // An image is a property of (app, environment) — the chart's own default tag is nobody's
  // production tag, and labelling every tag "chart default" said the opposite.
  const byImage = new Map<string, string>();
  for (const w of workloads) {
    if (!w.image) continue;
    byImage.set(`${w.environment ?? "chart default"}@${w.ref}|${w.image}`, w.image);
  }
  const images = [...byImage.keys()].sort().map((k) => ({
    environment: k.slice(0, k.indexOf("|")), image: byImage.get(k)!,
  }));

  const vars = [...byName.entries()]
    .map(([name, e]) => ({ name, byEnv: e.byEnv, unresolvedIn: e.unresolvedIn.sort() }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // A variable that differs between environments is the one that causes the incident, so it
  // is called out rather than left to be spotted in a table.
  const differs = vars.filter((v) => new Set(Object.values(v.byEnv)).size > 1);
  if (differs.length) {
    blindSpots.push(`${differs.length} variable(s) differ between environments: ` +
      differs.slice(0, 10).map((v) => v.name).join(", "));
  }

  return {
    result: { app, environments, vars, secrets, images },
    freshness: ix.refs.filter((r) => d.workloads.some((w) => w.repo === r.repo))
      .map((r) => `${r.repo}@${r.ref} indexed at ${r.sha.slice(0, 9)}`),
    blindSpots,
  };
}

/**
 * What an environment variable name is actually set to, wherever it is set.
 *
 * This is the join that closes the gap between the code graph and the cluster: code reads
 * `process.env.TDD_TOPIC_NAME` and stops there, and this is the only place that says the
 * value is `uat.public.trip_distance_day_wises` in dev and something else in production.
 */
export function envValue(
  ix: Index, name: string,
): Answer<DeployRow[]> {
  const d = ix.deploy;
  if (!d) {
    return {
      result: [], freshness: [],
      blindSpots: ["no deployment repo is indexed — add it to graph.yml and run `strata build`"],
    };
  }
  const wanted = name.toUpperCase();
  const rows = d.resolved.filter((r) => r.name.toUpperCase() === wanted);
  const result = rows.map(toRow).sort((a, b) =>
    a.app.localeCompare(b.app) || a.environment.localeCompare(b.environment));

  const blindSpots: string[] = [];
  if (!result.length) {
    const near = [...new Set(d.resolved.map((r) => r.name))]
      .filter((n) => n.toUpperCase().includes(wanted)).slice(0, 8);
    blindSpots.push(near.length
      ? `no variable is named exactly "${name}". Close: ${near.join(", ")}`
      : `"${name}" is not set by any indexed deployment — it may come from a mounted secret, ` +
        `which names the variable but never its value`);
  }
  const values = new Set(result.map((r) => r.value).filter((v) => v !== undefined));
  if (values.size > 1) {
    blindSpots.push(`${values.size} different values across environments — the value is not ` +
      `a property of the variable, only of the variable IN an environment`);
  }
  return { result, freshness: [], blindSpots };
}

function toRow(r: ResolvedEnvVar): DeployRow {
  return {
    repo: r.repo, ref: r.ref, app: r.app, environment: r.environment, name: r.name,
    ...(r.value !== undefined ? { value: r.value } : {}),
    ...(r.unresolved ? { unresolved: r.unresolved } : {}),
    where: `${r.path}:${r.line}`,
  };
}

/** Every environment the deploy repo describes, and what it runs. */
export function environments(ix: Index): Answer<Array<{
  repo: string; ref: string;
  name: string; cluster?: string; runsAs: string; enabled: boolean; apps: number; disabled: number;
}>> {
  const d = ix.deploy;
  if (!d) {
    return {
      result: [], freshness: [],
      blindSpots: ["no deployment repo is indexed — add it to graph.yml and run `strata build`"],
    };
  }
  const result = d.environments.map((e) => ({
    repo: e.repo, ref: e.ref,
    name: e.name,
    ...(e.cluster ? { cluster: e.cluster } : {}),
    runsAs: e.runsAs,
    enabled: e.enabled,
    apps: e.apps.filter((a) => a.enabled).length,
    disabled: e.apps.filter((a) => !a.enabled).length,
  })).sort((a, b) => a.name.localeCompare(b.name) || a.ref.localeCompare(b.ref));
  return { result, freshness: [], blindSpots: [] };
}

/**
 * Apps enabled in one environment but not another.
 *
 * The question behind every "it works in dev" — and the one the overlay files answer exactly,
 * because an app is enabled by a boolean a person wrote, not by anything inferred.
 */
export function envDiff(
  ix: Index, a: string, b: string,
): Answer<{ onlyOnA: string[]; onlyOnB: string[]; both: number; ref: string }> {
  const d = ix.deploy;
  const empty = { onlyOnA: [], onlyOnB: [], both: 0, ref: "" };
  if (!d) {
    return {
      result: empty, freshness: [],
      blindSpots: ["no deployment repo is indexed — add it to graph.yml and run `strata build`"],
    };
  }
  // Both sides must come from the SAME deploy branch: comparing gcp-dev as argo-dev sees it
  // with gcp-production as argo-master sees it reports differences that are branch drift,
  // not environment drift.
  const refs = [...new Set(d.environments.map((e) => e.ref))];
  const ref = refs.find((r) =>
    d.environments.some((e) => e.ref === r && e.name === a)
    && d.environments.some((e) => e.ref === r && e.name === b)) ?? refs[0];
  const envA = d.environments.find((e) => e.ref === ref && e.name === a);
  const envB = d.environments.find((e) => e.ref === ref && e.name === b);
  const blindSpots: string[] = [];
  for (const [name, env] of [[a, envA], [b, envB]] as const) {
    if (!env) {
      blindSpots.push(`no environment named "${name}". Indexed: ` +
        d.environments.map((e) => e.name).join(", "));
    }
  }
  if (!envA || !envB) return { result: empty, freshness: [], blindSpots };

  const setA = new Set(envA.apps.filter((x) => x.enabled).map((x) => x.name));
  const setB = new Set(envB.apps.filter((x) => x.enabled).map((x) => x.name));
  return {
    result: {
      onlyOnA: [...setA].filter((x) => !setB.has(x)).sort(),
      onlyOnB: [...setB].filter((x) => !setA.has(x)).sort(),
      both: [...setA].filter((x) => setB.has(x)).length,
      ref: ref ?? "",
    },
    freshness: [], blindSpots,
  };
}
