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
  /** The guard around it, when the template made it conditional. */
  conditional?: string;
  where: string;
}

/**
 * Environments whose values were read from a branch they do not sync from.
 *
 * ArgoCD's `targetRevision` names the branch a cluster actually pulls. When the deploy repo
 * was indexed on a different branch, every value for that environment is the other branch's —
 * which may be identical and may not. The answer has to say so, every time, because the
 * reader has no other way to tell.
 */
export function syncWarnings(ix: Index, environments?: string[]): string[] {
  const d = ix.deploy;
  if (!d) return [];
  const want = environments?.length ? new Set(environments) : null;
  const seen = new Map<string, string>();
  for (const e of d.environments) {
    if (!e.targetRevision || e.targetRevision === e.ref) continue;
    if (want && !want.has(e.name)) continue;
    seen.set(`${e.name}|${e.targetRevision}|${e.ref}`,
      `${e.name} syncs from "${e.targetRevision}"; these values were read from "${e.ref}". ` +
      `They match only if those two branches agree — index "${e.targetRevision}" to be sure.`);
  }
  return [...seen.values()];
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
  const rows = d.resolved.filter((r) =>
    (r.app.toLowerCase() === wanted || r.workload.toLowerCase() === wanted)
    && (!opts.ref || r.ref === opts.ref)
    && (!opts.environment || r.environment === opts.environment));

  if (!rows.length) {
    const near = [...new Set(d.resolved.flatMap((r) => [r.app, r.workload]))]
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
  blindSpots.push(...syncWarnings(ix, environments));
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

  // Two branches of a deploy repository describe the same environment, so the same setting
  // arrives twice. When they AGREE that is one fact and should be one row; when they differ
  // the branch is the point, and both rows stay.
  const byValue = new Map<string, DeployRow[]>();
  for (const r of rows.map(toRow)) {
    const k = `${r.environment}|${r.app}|${r.name}`;
    const list = byValue.get(k) ?? [];
    list.push(r);
    byValue.set(k, list);
  }
  const result: DeployRow[] = [];
  let collapsed = 0;
  for (const list of byValue.values()) {
    const distinct = new Map(list.map((r) => [`${r.value ?? ""}|${r.unresolved ?? ""}`, r]));
    if (distinct.size === 1) { result.push(list[0]!); collapsed += list.length - 1; }
    else result.push(...distinct.values());
  }
  result.sort((a, b) =>
    a.app.localeCompare(b.app) || a.environment.localeCompare(b.environment)
    || a.ref.localeCompare(b.ref));

  const blindSpots: string[] = [];
  if (!result.length) {
    const near = [...new Set(d.resolved.map((r) => r.name))]
      .filter((n) => n.toUpperCase().includes(wanted)).slice(0, 8);
    blindSpots.push(near.length
      ? `no variable is named exactly "${name}". Close: ${near.join(", ")}`
      : `"${name}" is not set by any indexed deployment — it may come from a mounted secret, ` +
        `which names the variable but never its value`);
  }
  if (collapsed) {
    blindSpots.push(`${collapsed} row(s) hidden: more than one branch of the deploy ` +
      `repository describes the same environment and they agree, so each setting is listed ` +
      `once. Where they disagree, both are shown with the branch.`);
  }
  blindSpots.push(...syncWarnings(ix, [...new Set(result.map((r) => r.environment))]));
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
    ...(r.conditional ? { conditional: r.conditional } : {}),
    where: `${r.path}:${r.line}`,
  };
}

/** Every environment the deploy repo describes, and what it runs. */
export function environments(ix: Index, opts: { allBranches?: boolean } = {}): Answer<Array<{
  repo: string;
  /** The branch this description was read from. */
  ref: string;
  /** Other branches that describe the same environment, when there are any. */
  alsoOn: string[];
  name: string; cluster?: string; runsAs: string; enabled: boolean; apps: number; disabled: number;
}>> {
  const d = ix.deploy;
  if (!d) {
    return {
      result: [], freshness: [],
      blindSpots: ["no deployment repo is indexed — add it to graph.yml and run `strata build`"],
    };
  }

  /**
   * ONE row per environment, not one per branch of the deploy repository.
   *
   * A deploy repo keeps every environment's description on every branch, so indexing two
   * branches produced two rows for each environment and a label — `gcp-dev@argo-master` —
   * that a reader had to decode: it meant "gcp-dev, as the argo-master branch describes
   * it", which is a sentence, not a name. Where the branches disagree that is a FINDING,
   * reported in words below, and not a suffix on every row.
   */
  const byName = new Map<string, typeof d.environments>();
  for (const e of d.environments) {
    const list = byName.get(e.name) ?? [];
    list.push(e);
    byName.set(e.name, list);
  }

  const disagree: string[] = [];
  const result: Array<{
    repo: string; ref: string; alsoOn: string[]; name: string; cluster?: string;
    runsAs: string; enabled: boolean; apps: number; disabled: number;
  }> = [];

  for (const [name, all] of byName) {
    const enabledOn = (e: typeof all[number]): string[] =>
      e.apps.filter((a) => a.enabled).map((a) => a.name).sort();
    // The branch the index was told about first — the reader's own declared primary.
    const order = ix.refs.filter((r) => r.repo === all[0]!.repo).map((r) => r.ref);
    const pick = [...all].sort((a, b) => order.indexOf(a.ref) - order.indexOf(b.ref))[0]!;
    const shown = opts.allBranches ? all : [pick];

    if (all.length > 1) {
      const base = new Set(enabledOn(pick));
      for (const other of all) {
        if (other.ref === pick.ref) continue;
        const theirs = new Set(enabledOn(other));
        const only = [...theirs].filter((x) => !base.has(x));
        const missing = [...base].filter((x) => !theirs.has(x));
        if (!only.length && !missing.length) continue;
        disagree.push(`${name}: the "${pick.ref}" and "${other.ref}" branches of ` +
          `${pick.repo} describe it differently — ${other.ref} also runs ` +
          `${only.length} app(s)${only.length ? ` (${only.slice(0, 4).join(", ")})` : ""}` +
          `${missing.length ? `, and does not run ${missing.length} that ${pick.ref} does` : ""}. ` +
          `These rows follow "${pick.ref}"; pass --all-branches to see both.`);
      }
    }

    for (const e of shown) {
      result.push({
        repo: e.repo, ref: e.ref,
        alsoOn: all.filter((x) => x.ref !== e.ref).map((x) => x.ref),
        name: e.name,
        ...(e.cluster ? { cluster: e.cluster } : {}),
        runsAs: e.runsAs,
        enabled: e.enabled,
        apps: e.apps.filter((a) => a.enabled).length,
        disabled: e.apps.filter((a) => !a.enabled).length,
      });
    }
  }
  result.sort((a, b) => a.name.localeCompare(b.name) || a.ref.localeCompare(b.ref));
  return { result, freshness: [], blindSpots: [...disagree, ...syncWarnings(ix)] };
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
  blindSpots.push(...syncWarnings(ix, [a, b]));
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

/**
 * What an environment variable carries for ONE service, named by its repo and file.
 *
 * The stream layer records a topic as `ALERT_QUEUE_URL` when that is all the code says. This
 * is the only thing that can finish the sentence — but finishing it wrongly would invent a
 * dependency between two services, so the rules are strict and the method is always reported:
 *
 *  - `app`         the file's own deployment sets it. The strongest answer.
 *  - `unambiguous` several apps set it and they all agree, so which app this is does not
 *                  change the value.
 *  - `ambiguous`   several apps set it to different things. NO value is returned; the apps
 *                  are named so a person can pick, which is the honest end of the road.
 */
export interface EnvResolution {
  how: "app" | "unambiguous" | "ambiguous" | "unset";
  /** environment -> value. Empty when `how` is "ambiguous" or "unset". */
  byEnv: Record<string, string>;
  /** The apps that set it, named whenever more than one does. */
  apps: string[];
  /** The app whose deployment was matched, when one was. */
  matched?: string;
}

/** `apps/wrench/src/main.ts` -> `wrench`; `src/main.ts` -> the repo's own name. */
export function appOfFile(repo: string, file: string): string[] {
  const names = new Set<string>([repo]);
  const m = /(?:^|\/)(?:apps|services|packages|cmd)\/([^/]+)\//.exec(file);
  if (m) names.add(m[1]!);
  return [...names];
}

/**
 * Variable names that plausibly carry a topic or a queue.
 *
 * The stream layer records an ALL-CAPS token when the code names its topic by a variable.
 * Substituting ANY variable of that name risks joining two services through something that
 * is not a topic at all — a region, a log level — so a substitution has to come from a name
 * that is at least about messaging.
 */
export const MESSAGING_VAR = /(?:TOPIC|QUEUE|STREAM|SUBJECT|CHANNEL|EXCHANGE|SQS|KAFKA|PUBSUB)/;

export function resolveEnvFor(ix: Index, repo: string, file: string, name: string): EnvResolution {
  const d = ix.deploy;
  if (!d) return { how: "unset", byEnv: {}, apps: [] };
  const wanted = name.toUpperCase();
  const rows = d.resolved.filter((r) => r.name.toUpperCase() === wanted && r.value !== undefined);
  if (!rows.length) return { how: "unset", byEnv: {}, apps: [] };

  const apps = [...new Set(rows.map((r) => r.app))].sort();
  const candidates = appOfFile(repo, file);
  // Either name identifies the service: the chart it is deployed by, or the container the
  // chart names. `apps/wrench` in the code is workload `wrench` of chart `alerts`.
  const mine = rows.filter((r) => candidates.includes(r.app) || candidates.includes(r.workload));
  if (mine.length) {
    return {
      how: "app", byEnv: byEnvOf(mine), apps, matched: mine[0]!.workload || mine[0]!.app,
    };
  }

  // The same variable set to the same thing by everyone is still a fact about this service,
  // whichever app it turns out to be.
  const perEnv = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = perEnv.get(r.environment) ?? new Set<string>();
    set.add(r.value!);
    perEnv.set(r.environment, set);
  }
  if ([...perEnv.values()].every((s) => s.size === 1)) {
    return { how: "unambiguous", byEnv: byEnvOf(rows), apps };
  }
  return { how: "ambiguous", byEnv: {}, apps };
}

/** Last writer per environment — the rows are already scoped to one variable. */
function byEnvOf(rows: ResolvedEnvVar[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.value !== undefined) out[`${r.environment}@${r.ref}`] = r.value;
  return out;
}

/**
 * Which indexed repository each deployed workload belongs to.
 *
 * The deployment names apps and containers; the index names repositories; nothing writes
 * down the correspondence. Three rules settle it, and anything they do not settle is left
 * UNATTRIBUTED and counted — a workload assigned to the wrong repository would put a service
 * in an environment it does not run in, which is worse than an honest blank.
 *
 *  1. the image repository path contains the repo name as a whole segment
 *  2. the app or workload name IS the repo name
 *  3. the app or workload name is a directory under the repo's `apps/`, `services/`,
 *     `packages/` or `cmd/` — the monorepo case
 */
export function attributeWorkloads(
  ix: Index, appDirs: Map<string, Set<string>>, aliases: Record<string, string> = {},
): {
  repoOf: Map<string, string>;
  unattributed: string[];
  suggestions: Array<[string, string]>;
  conflicts: Array<[string, string[]]>;
} {
  const repoOf = new Map<string, string>();
  const unattributed = new Set<string>();
  const suggestions: Array<[string, string]> = [];
  /** Apps more than one rule claims, for different repos. Reported, never resolved by order. */
  const conflicts: Array<[string, string[]]> = [];
  const d = ix.deploy;
  if (!d) return { repoOf, unattributed: [], suggestions: [], conflicts: [] };

  const repos = [...new Set(ix.refs.map((r) => r.repo))];
  for (const w of d.workloads) {
    // A Secret or an ExternalSecret is not a service. Counting them as unattributed apps
    // reported hundreds of "unmatched" rows that nobody could have matched.
    if (w.kind === "Secret" || w.kind === "ExternalSecret") continue;
    const names = [w.app, w.name].filter((x): x is string => !!x);
    const key = names[0];
    if (!key || repoOf.has(key)) continue;

    const bySegment = w.image
      ? repos.find((r) => w.image!.split(/[/:]/).includes(r))
      : undefined;
    const byName = repos.find((r) => names.includes(r));
    const byDir = repos.find((r) => names.some((n) => appDirs.get(r)?.has(n)));

    // A declared alias outranks every rule: it is somebody's statement of fact. It may be
    // written against the app name, the image name, or the image PATH — `backend` is a name
    // three charts in an estate can share, and `trace/backend` is not.
    const imagePath = w.image ? w.image.split(":")[0]!.split("/") : [];
    const declared = names.map((n) => aliases[n]).find(Boolean)
      ?? (imagePath.length ? aliases[imagePath.slice(-1).join("/")!] : undefined)
      ?? (imagePath.length > 1 ? aliases[imagePath.slice(-2).join("/")] : undefined);

    if (declared) { repoOf.set(key, declared); continue; }

    // Where the rules DISAGREE there is no answer, only two candidates. Taking the first in
    // rule order would silently prefer one repo over another on nothing but ordering — and a
    // workload put in the wrong repo lands a service in an environment it does not run in.
    // Sorted so the report is the same on every run — a list that reorders between builds
    // reads as a change when nothing changed.
    const voted = ([...new Set([bySegment, byName, byDir].filter(Boolean))] as string[]).sort();
    if (voted.length === 1) { repoOf.set(key, voted[0]!); continue; }
    if (voted.length > 1) {
      for (const n of names) unattributed.add(n);
      conflicts.push([key, voted]);
      continue;
    }

    for (const n of names) unattributed.add(n);
    // A near-miss is OFFERED, never applied. `data-pipeline` is almost certainly
    // `pidge-data-pipeline`, and "almost certainly" is the thing this tool does not trade in.
    const near = nearestRepo(names, w.image, repos);
    if (near) suggestions.push([key, near]);
  }
  return {
    repoOf,
    unattributed: [...unattributed].sort(),
    suggestions: [...new Map(suggestions).entries()].sort((a, b) => a[0].localeCompare(b[0])),
    conflicts,
  };
}

/** A repository whose name differs from the app's only by a prefix, suffix or separator. */
function nearestRepo(names: string[], image: string | undefined, repos: string[]): string | undefined {
  const flat = (x: string): string => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const candidates = [...names, ...(image ? [image.split("/").pop()!.split(":")[0]!] : [])];
  for (const c of candidates.map(flat)) {
    if (!c) continue;
    const hit = repos.find((r) => {
      const f = flat(r);
      return f !== c && (f.endsWith(c) || c.endsWith(f) || f.includes(c) || c.includes(f));
    });
    if (hit) return hit;
  }
  return undefined;
}

/** Which services run in each environment, as far as the attribution can say. */
export function servicesByEnvironment(
  ix: Index, appDirs: Map<string, Set<string>>, aliases: Record<string, string> = {},
): Answer<Array<{ environment: string; ref: string; cluster?: string; repos: string[] }>> {
  const d = ix.deploy;
  if (!d) {
    return {
      result: [], freshness: [],
      blindSpots: ["no deployment repo is indexed — add it to graph.yml and run `strata build`"],
    };
  }
  const { repoOf, unattributed, suggestions, conflicts } = attributeWorkloads(ix, appDirs, aliases);
  const byEnv = new Map<string, { ref: string; cluster?: string; repos: Set<string> }>();
  for (const e of d.environments) {
    const k = `${e.name}@${e.ref}`;
    const cur = byEnv.get(k) ?? {
      ref: e.ref, repos: new Set<string>(), ...(e.cluster ? { cluster: e.cluster } : {}),
    };
    for (const a of e.apps) {
      if (!a.enabled) continue;
      const r = repoOf.get(a.name);
      if (r) cur.repos.add(r);
    }
    byEnv.set(k, cur);
  }
  const result = [...byEnv.entries()].map(([k, v]) => ({
    environment: k.slice(0, k.indexOf("@")),
    ref: v.ref,
    ...(v.cluster ? { cluster: v.cluster } : {}),
    repos: [...v.repos].sort(),
  })).sort((a, b) => a.environment.localeCompare(b.environment) || a.ref.localeCompare(b.ref));

  // This is a finding about the INDEX, not about the deployment: the cluster runs these and
  // nothing here can answer a question about them. It is the most useful thing the deploy
  // layer says, because it is the only measure of how much of the estate is actually covered.
  const blindSpots: string[] = [];
  if (unattributed.length) {
    blindSpots.push(`${unattributed.length} app(s) are deployed from repositories this index ` +
      `does not cover, so no question about them can be answered: ` +
      `${unattributed.slice(0, 10).join(", ")}` +
      `${unattributed.length > 10 ? `, and ${unattributed.length - 10} more` : ""}`);
  }
  if (suggestions.length) {
    blindSpots.push(`${suggestions.length} of those look like an indexed repository under ` +
      `another name. Declare them under \`patterns.deployAliases\` in graph.yml and they ` +
      `join the graph — nothing is matched on a resemblance: ` +
      suggestions.slice(0, 6).map(([a, r]) => `${a}: ${r}`).join(", ") +
      `${suggestions.length > 6 ? `, and ${suggestions.length - 6} more` : ""}`);
  }
  if (conflicts.length) {
    blindSpots.push(`${conflicts.length} app(s) could belong to more than one indexed ` +
      `repository and none was chosen — declare them under \`patterns.deployAliases\`: ` +
      conflicts.slice(0, 6).map(([a, rs]) => `${a} (${rs.join(" or ")})`).join(", ") +
      `${conflicts.length > 6 ? `, and ${conflicts.length - 6} more` : ""}`);
  }
  return { result, freshness: [], blindSpots };
}

/**
 * The sub-application directories of each repo — `apps/wrench`, `services/billing`.
 *
 * A monorepo deploys several apps whose names appear nowhere in the repository's own name,
 * and this is what lets a workload called `wrench` be recognised as part of `alerts`.
 */
export function appDirsOf(g: { nodes: Array<{ repo: string; path: string }> } | null): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const n of g?.nodes ?? []) {
    const m = /^(?:apps|services|packages|cmd)\/([^/]+)\//.exec(n.path);
    if (!m) continue;
    const set = out.get(n.repo) ?? new Set<string>();
    set.add(m[1]!);
    out.set(n.repo, set);
  }
  return out;
}

/**
 * Environment variables whose value IS a sibling service's address.
 *
 * `linkCalls` can only attribute `axios.get(process.env.DEMAND_URL + "/x")` when something
 * says which service `DEMAND_URL` reaches. That has had to be written by hand in graph.yml —
 * but the deployment already states it: `DEMAND_URL: http://demand.demand.svc.cluster.local`.
 * Deriving it closes a large share of the calls reported as "built at runtime".
 *
 * Only cluster-internal addresses, and only where the service resolves to exactly one indexed
 * repository in every environment that sets it. A variable pointing at two different services
 * in dev and production is not a hint, it is a question.
 */
export function serviceUrlHints(
  ix: Index, appDirs: Map<string, Set<string>>, aliases: Record<string, string> = {},
): { hints: Record<string, string>; rejected: string[] } {
  const d = ix.deploy;
  if (!d) return { hints: {}, rejected: [] };
  const { repoOf } = attributeWorkloads(ix, appDirs, aliases);
  const repos = new Set(ix.refs.map((r) => r.repo));

  /** variable -> the repos its value points at, across every environment that sets it. */
  const seen = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  for (const r of d.resolved) {
    if (r.value === undefined) continue;
    const svc = clusterService(r.value);
    if (!svc) continue;
    const repo = repoOf.get(svc) ?? (repos.has(svc) ? svc : aliases[svc]);
    if (!repo || !repos.has(repo)) { unknown.add(`${r.name} -> ${svc}`); continue; }
    const set = seen.get(r.name) ?? new Set<string>();
    set.add(repo);
    seen.set(r.name, set);
  }

  const hints: Record<string, string> = {};
  const rejected: string[] = [];
  for (const [name, set] of seen) {
    if (set.size === 1) hints[name] = [...set][0]!;
    else rejected.push(`${name} points at ${[...set].sort().join(" and ")} in different environments`);
  }
  return { hints, rejected: [...rejected, ...[...unknown].sort()].sort() };
}

/**
 * The Kubernetes service a cluster-internal URL names, or nothing.
 *
 * `http://demand.demand.svc.cluster.local:3000` -> `demand`. A public hostname is not a
 * sibling service and must not be read as one.
 */
export function clusterService(url: string): string | undefined {
  const m = /^https?:\/\/([a-z0-9-]+)(?:\.([a-z0-9-]+))?(?:\.svc(?:\.cluster\.local)?)?(?::\d+)?\/?$/i
    .exec(url.trim());
  if (!m) return undefined;
  const host = m[1]!;
  // A bare `http://watchtower` is a cluster name; `http://api.example.com` is not, and the
  // difference is that a public name has a dotted public suffix.
  if (m[2] && !/^(?:svc|cluster|local)$/i.test(m[2]) && /\.(?:com|net|org|io|in|dev|co)$/i.test(url)) {
    return undefined;
  }
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/i.test(host)) return undefined;
  return host;
}

/**
 * How to label an environment, given everything else in the index.
 *
 * Most organisations keep one branch of one deploy repository, and `production@main` is then
 * noise on every row — a detail that only means something here. The branch is shown when it
 * DISTINGUISHES something: when two branches describe the same environment and can disagree
 * about what it runs. Otherwise the environment's own name is the whole answer.
 */
export function environmentLabel(ix: Index): (name: string, ref: string) => string {
  const refsPerName = new Map<string, Set<string>>();
  for (const e of ix.deploy?.environments ?? []) {
    const set = refsPerName.get(e.name) ?? new Set<string>();
    set.add(e.ref);
    refsPerName.set(e.name, set);
  }
  return (name, ref) => ((refsPerName.get(name)?.size ?? 1) > 1 ? `${name}@${ref}` : name);
}
