import { parse } from "yaml";

/**
 * The deployment layer: what each service actually runs with.
 *
 * Code says `process.env.TDD_TOPIC_NAME`. Only the deploy repo knows that in gcp-dev that
 * variable carries `uat.public.trip_distance_day_wises`, and in production something else.
 * Without this layer every such read is a dead end — the graph can see the service reads an
 * environment variable and nothing more. With it, the variable resolves to a Kafka topic, a
 * database host or a sibling service's cluster URL, and the stream, lineage and service
 * questions all join across the gap.
 *
 * Helm templates are not YAML — `{{- if .Values.x }}` is not a mapping key — so templates are
 * READ BY LINE and value files are PARSED. The two are kept apart deliberately: a parser
 * pointed at a template either throws or, worse, half-succeeds.
 *
 * Nothing here guesses. A `{{ .Values.a.b }}` that does not resolve in a given environment is
 * recorded as unresolved WITH the path it wanted, never dropped and never filled in.
 */

export interface DeployEnvVar {
  /** The variable the container sees. */
  name: string;
  /**
   * The condition the template puts around it, when one could not be settled.
   *
   * A `{{- if .Values.featureX }}` guard means the variable is present in some environments
   * and absent in others. Reporting it as simply present is a claim about the running
   * container that may be false — and a reader cannot see the guard from the answer.
   */
  conditional?: string;
  /** The literal, when the template resolved. */
  value?: string;
  /** The values path it referenced, present whether or not it resolved. */
  from?: string;
  line: number;
}

export interface DeploySecretRef {
  /** The variable the container sees. */
  key: string;
  /** Where the secret is kept — a Vault path, an AWS ARN. */
  remote?: string;
  /** The field within it. */
  property?: string;
  line: number;
}

export interface DeployWorkload {
  repo: string;
  ref: string;
  /**
   * The environment whose values rendered this, when one did.
   *
   * Absent for a chart read with only its own defaults — which is a different fact, and must
   * not be reported as if some cluster ran it. The image tag is the reason this matters: the
   * chart default is nobody's production tag.
   */
  environment?: string;
  /** The overlay app name, which is what a person calls the service. */
  app?: string;
  /** The chart directory or manifest file this came from. */
  path: string;
  /** Deployment, StatefulSet, CronJob, Job, DaemonSet, ExternalSecret. */
  kind: string;
  /** The workload's name, resolved where the template allowed. */
  name: string;
  /** The container image, resolved where the template allowed. */
  image?: string;
  /** Whole secrets or config maps mounted as the environment. */
  envFrom: string[];
  env: DeployEnvVar[];
  secrets: DeploySecretRef[];
  /** The ports it listens on, as written in the template. */
  ports: number[];
}

export interface DeployApp {
  /** The app's name in the overlay that enables it. */
  name: string;
  /** The chart it deploys, relative to the charts root. */
  chart: string;
  namespace?: string;
  enabled: boolean;
  /** The value file stem under the environment's config directory. */
  config?: string;
}

export interface DeployEnvironment {
  /** The deploy repo and branch this overlay was read from — see ResolvedEnvVar. */
  repo: string;
  ref: string;
  /** gcp-dev, production — the overlay's own name. */
  name: string;
  cluster?: string;
  namespace?: string;
  /** The config directory its value files come from. */
  config?: string;
  /** Is this overlay itself switched on? */
  enabled: boolean;
  /**
   * The environment the apps believe they are in — `NODE_ENV` and friends.
   *
   * Not the same as the overlay name: the `gcp-dev` overlay deploys with `env: dev`, so an
   * app there sees `dev`. Taking the overlay name reported a value no container ever holds.
   */
  runsAs: string;
  /**
   * The branch this environment's values are actually synced from.
   *
   * ArgoCD's `targetRevision`. It is NOT always the branch the file was read from: an
   * app-of-apps file on `argo-master` can declare that production syncs from `master`. Where
   * the two differ, every value resolved for that environment came from a branch the cluster
   * does not use, and saying so is the difference between a fact and a confident guess.
   */
  targetRevision?: string;
  apps: DeployApp[];
  /** The file the overlay was read from. */
  path: string;
}

/** One environment variable, as it resolves in one environment. */
export interface ResolvedEnvVar {
  /**
   * The workload that receives it.
   *
   * Distinct from `app`: one chart often deploys several containers — `alerts` deploys
   * `watchtower` and `wrench` — and the name a person uses for the service is the workload's,
   * not the chart's. Matching only on the chart name failed to connect `apps/wrench` in the
   * code to the deployment that configures it.
   */
  workload: string;
  /**
   * The deploy repo and branch this was read from.
   *
   * Not decoration: gitops keeps `argo-master` and `argo-dev` tens of thousands of commits
   * apart, and each describes every environment. Reading production's values off the dev
   * branch is a real way to get a confidently wrong answer, so the branch travels with the
   * fact.
   */
  repo: string;
  ref: string;
  environment: string;
  app: string;
  name: string;
  value?: string;
  from?: string;
  /** Why it did not resolve, when it did not. */
  unresolved?: string;
  /** The guard around it, when the template made it conditional — see DeployEnvVar. */
  conditional?: string;
  path: string;
  line: number;
}

export interface DeployFacts {
  workloads: DeployWorkload[];
  environments: DeployEnvironment[];
  /** Every environment variable of every enabled app, per environment. */
  resolved: ResolvedEnvVar[];
  /** What was read but could not be understood, so the silence is explained. */
  gaps: Array<{ path: string; why: string; line: number }>;
}

/** A path that could hold deployment facts. Cheap enough to be generous. */
export function isDeployPath(path: string): boolean {
  return /\.(ya?ml)$/i.test(path);
}

const WORKLOAD_KINDS = new Set([
  "Deployment", "StatefulSet", "DaemonSet", "CronJob", "Job", "Rollout",
]);

/** `{{ .Values.a.b.c }}`, `{{ .Values.x | default "y" }}`, `{{ coalesce .Values.a .Values.b }}`. */
const TEMPLATE = /\{\{-?\s*([^}]+?)\s*-?\}\}/g;

type Values = Record<string, unknown>;

/** Read a value file. A file that is not a mapping is not a value file. */
function readValues(text: string, path: string, gaps: DeployFacts["gaps"]): Values | undefined {
  try {
    // Helm takes the LAST of two duplicate keys; the strict parser refuses the whole file,
    // which would lose every other value in it. So it is read the way the cluster reads it,
    // and the duplicate is reported — it is a real defect, and four of them were sitting in
    // this estate unnoticed.
    const dup = duplicateKeys(text);
    for (const d of dup) {
      gaps.push({
        path, line: d.line,
        why: `"${d.key}" is set twice at the same level — Helm keeps the one on line ` +
          `${d.line}, silently discarding the earlier one on line ${d.first}`,
      });
    }
    const v: unknown = parse(text, { uniqueKeys: false });
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Values;
    return undefined;
  } catch (err) {
    gaps.push({ path, why: `not read: ${(err as Error).message.split("\n")[0]}`, line: 1 });
    return undefined;
  }
}

/**
 * Keys set twice at the same nesting level.
 *
 * Only top-of-block duplicates are found — enough to catch the real shape of the mistake,
 * which is a whole stanza pasted in twice, and never a false positive on a key that legally
 * repeats under different parents.
 */
function duplicateKeys(text: string): Array<{ key: string; line: number; first: number }> {
  const out: Array<{ key: string; line: number; first: number }> = [];
  /** indent -> key -> the line it was first seen on, within the current parent. */
  const seen = new Map<number, Map<string, number>>();
  /** Everything nested deeper than `ind` belongs to a scope that has just ended. */
  const clearDeeper = (ind: number): void => {
    for (const d of [...seen.keys()]) if (d >= ind) seen.delete(d);
  };
  text.split("\n").forEach((raw, i) => {
    if (/^\s*#/.test(raw) || !raw.trim()) return;
    // A sequence item starts a fresh scope: `- name:` repeating down a list is the whole
    // point of a list, not a duplicate. Missing this reported 3,500 defects that were none.
    const item = /^( *)-\s*(.*)$/.exec(raw);
    if (item) {
      const ind = item[1]!.length;
      clearDeeper(ind);
      const inline = /^([\w.\-\/]+):(?:\s|$)/.exec(item[2]!);
      if (inline) seen.set(ind + 2, new Map([[inline[1]!, i + 1]]));
      return;
    }
    const m = /^( *)([\w.\-\/]+):(?:\s|$)/.exec(raw);
    if (!m) return;
    const ind = m[1]!.length;
    for (const d of [...seen.keys()]) if (d > ind) seen.delete(d);
    const at = seen.get(ind) ?? new Map<string, number>();
    const first = at.get(m[2]!);
    if (first !== undefined) out.push({ key: m[2]!, line: i + 1, first });
    else at.set(m[2]!, i + 1);
    seen.set(ind, at);
  });
  return out;
}

/** `a.b.c` against a nested mapping. Returns undefined when any hop is missing. */
export function dig(values: Values, dotted: string): unknown {
  let cur: unknown = values;
  for (const part of dotted.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Later files win, nested maps merge — Helm's own rule for a list of value files. */
export function mergeValues(...layers: Array<Values | undefined>): Values {
  const out: Values = {};
  const put = (dst: Values, src: Values): void => {
    for (const [k, v] of Object.entries(src)) {
      if (v && typeof v === "object" && !Array.isArray(v)
        && dst[k] && typeof dst[k] === "object" && !Array.isArray(dst[k])) {
        put(dst[k] as Values, v as Values);
      } else {
        dst[k] = v;
      }
    }
  };
  for (const l of layers) if (l) put(out, l);
  return out;
}

/**
 * One template expression against a set of values.
 *
 * Only the forms that actually appear are handled — a reference, a `default`, a `coalesce`.
 * Anything else returns the expression unresolved rather than a wrong literal: a deployment
 * fact invented from a template is exactly the kind of answer this tool must not give.
 */
export function resolveExpression(expr: string, values: Values): { value?: string; from?: string } {
  const refs = [...expr.matchAll(/\.Values\.([\w.]+)/g)].map((m) => m[1]!);
  const from = refs[0];
  const t = expr.trim();

  // The SHAPE has to be recognised before the values are used. Coalescing every `.Values.x`
  // in any expression returned `.Values.a` for `printf "%s-%s" .Values.a .Values.b` — a bare
  // fragment presented as the whole rendered string — and the true branch of a `ternary`
  // whatever the test said. Both are confidently wrong values, which is the one thing this
  // layer must never produce.

  // Filters that do not change the value for our purposes: `| quote`, `| toString`, `| trim`.
  const piped = /^(.*?)\s*\|\s*(quote|squote|toString|toYaml|trim|lower|upper|int|int64|b64enc)\s*$/.exec(t);
  if (piped) return resolveExpression(piped[1]!, values);

  // `a | default b`, and `a | default b | default c`.
  const def = /^(.*?)\s*\|\s*default\s+(.+)$/.exec(t);
  if (def) {
    const first = resolveExpression(def[1]!, values);
    if (first.value !== undefined && first.value !== "") return first;
    const fallback = resolveExpression(def[2]!, values);
    if (fallback.value !== undefined) {
      return { value: fallback.value, ...(from ? { from } : {}) };
    }
    const lit = /^("([^"]*)"|'([^']*)'|[\w.-]+)$/.exec(def[2]!.trim());
    const text = lit?.[2] ?? lit?.[3] ?? lit?.[1];
    if (text !== undefined && !text.startsWith(".") && !text.startsWith("$")) {
      return { value: text, ...(from ? { from } : {}) };
    }
    return from ? { from } : {};
  }

  // `coalesce a b c` — the first argument that has a value, which IS a coalesce of refs.
  const co = /^coalesce\s+(.*)$/.exec(t);
  if (co) {
    for (const arg of splitArgs(co[1]!)) {
      const r = resolveExpression(arg, values);
      if (r.value !== undefined && r.value !== "") return { value: r.value, ...(from ? { from } : {}) };
    }
    return from ? { from } : {};
  }

  // `printf "%s-%s" a b`, and anything else evalHelm knows how to finish exactly.
  if (/^printf\s/.test(t)) {
    const made = evalHelm(t, values, {});
    return made === undefined ? (from ? { from } : {}) : { value: made, ...(from ? { from } : {}) };
  }

  // A plain reference, with nothing else in the expression.
  const bare = /^\$?\.Values\.([\w.]+)$/.exec(t);
  if (bare) {
    const v = dig(values, bare[1]!);
    if (v !== undefined && v !== null && typeof v !== "object") {
      return { value: String(v), from: bare[1]! };
    }
    return { from: bare[1]! };
  }

  // A plain literal, which a template writes for a constant.
  const lit = /^("([^"]*)"|'([^']*)')$/.exec(t);
  if (lit) return { value: lit[2] ?? lit[3] ?? "" };

  // Anything else — a ternary, a comparison, an include, a function this does not model.
  // Unresolved WITH the path it wanted, so the gap names something actionable.
  return from ? { from } : {};
}

/**
 * A template string with every expression substituted.
 *
 * Returns no value when any expression in it failed, because half a connection string or
 * half an image tag is worse than none — it looks like a value and is not one.
 */
export function resolveTemplate(raw: string, values: Values): { value?: string; from?: string } {
  let from: string | undefined;
  let failed = false;
  const out = raw.replace(TEMPLATE, (_m, expr: string) => {
    const r = resolveExpression(expr, values);
    from ??= r.from;
    if (r.value === undefined) { failed = true; return ""; }
    return r.value;
  });
  if (failed) return from ? { from } : {};
  return { value: out, ...(from ? { from } : {}) };
}

/** How deep a line is indented, in spaces. Tabs are not legal YAML indentation. */
function indentOf(line: string): number {
  return line.length - line.replace(/^ +/, "").length;
}

function unquote(s: string): string {
  return s.trim().replace(/^["']|["']$/g, "");
}

/**
 * How far ahead a block's `{{ end }}` is looked for.
 *
 * Generous for any real template and finite for a malformed one: without it, a file of
 * unclosed `range` openers scans to EOF once per opener.
 */
const MAX_BLOCK_LINES = 4000;

/** Helm actions that open a block an `{{ end }}` closes. */
const BLOCK_OPENERS = /^(range|if|with|define|block)\b/;

/**
 * `{{ range $w := .Values.workers }} … {{ end }}` unrolled, once per item.
 *
 * A chart that declares several containers writes them as ONE templated block over a list —
 * the webhook chart's workers, the cronjob charts' schedules. Scanning the block as written
 * finds a single workload whose name is `{{ $w.name }}`, which is not the name of anything.
 * Unrolling it against the values produces the workloads that actually exist.
 *
 * A range whose list does not resolve is LEFT AS IT IS, so it still reports an unresolved
 * reference rather than disappearing.
 */
export function expandRanges(text: string, values: Values, depth = 0): string {
  if (depth > 3) return text;
  const lines = text.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = /\{\{-?\s*range\s+(\$\w+)(?:\s*,\s*(\$\w+))?\s*:=\s*([^}]+?)\s*-?\}\}/.exec(line);
    if (!open) { out.push(line); continue; }

    // Find this range's own `end`, counting every block that opens inside it. Bounded: an
    // unclosed `range` would otherwise scan to the end of the file, once per unclosed range,
    // which is quadratic in a malformed template.
    let level = 1, close = -1;
    const limit = Math.min(lines.length, i + 1 + MAX_BLOCK_LINES);
    for (let j = i + 1; j < limit; j++) {
      for (const m of lines[j]!.matchAll(TEMPLATE)) {
        const action = String(m[1]).trim();
        if (BLOCK_OPENERS.test(action)) level++;
        else if (/^end\b/.test(action)) level--;
        if (level === 0) { close = j; break; }
      }
      if (close >= 0) break;
    }
    if (close < 0) { out.push(line); continue; }

    const body = lines.slice(i + 1, close);
    const path = /\.Values\.([\w.]+)/.exec(open[3]!)?.[1];
    const list = path ? dig(values, path) : undefined;
    const items: unknown[] = Array.isArray(list) ? list
      : list && typeof list === "object" ? Object.values(list) : [];
    const keys: string[] = Array.isArray(list) ? list.map((_, n) => String(n))
      : list && typeof list === "object" ? Object.keys(list) : [];

    if (!items.length) {
      // Unresolvable, or an empty list. Keep the block so its references are still reported.
      out.push(line, ...body, lines[close]!);
      i = close;
      continue;
    }

    const [, varA, varB] = open;
    items.forEach((item, n) => {
      const key = keys[n] ?? String(n);
      // `range $k, $v := list` binds the index first; `range $v := list` binds the item.
      const local: Record<string, unknown> = varB
        ? { [varB.slice(1)]: item, [varA!.slice(1)]: key }
        : { [varA!.slice(1)]: item };
      for (const b of body) {
        // `{{- $name := printf "%s-%s" $.Values.x $w.name -}}` declares a local and renders
        // nothing. Without it every workload in a multi-worker chart is called `{{ $name }}`.
        const assign = /^\s*\{\{-?\s*\$(\w+)\s*:=\s*(.+?)\s*-?\}\}\s*$/.exec(b);
        if (assign) {
          const v = evalHelm(assign[2]!, values, local);
          if (v !== undefined) local[assign[1]!] = v;
          continue;
        }
        out.push(bindVars(b, local));
      }
    });
    i = close;
  }

  const joined = out.join("\n");
  return joined === text ? text : expandRanges(joined, values, depth + 1);
}

/**
 * A Helm expression, evaluated far enough to name things.
 *
 * Only the forms that name a workload or carry a value: a values reference, a range
 * variable, a string literal, and `printf`. Anything else returns undefined, which leaves
 * the template as written rather than inventing a value for it.
 */
function evalHelm(expr: string, values: Values, local: Record<string, unknown>): string | undefined {
  const t = expr.trim();

  const pf = /^printf\s+(.*)$/.exec(t);
  if (pf) {
    const args = splitArgs(pf[1]!);
    const fmt = args.shift();
    if (fmt === undefined) return undefined;
    const format = /^["'](.*)["']$/.exec(fmt)?.[1];
    if (format === undefined) return undefined;
    let n = 0;
    let failed = false;
    const made = format.replace(/%[sdv]/g, () => {
      const a = args[n++];
      const v = a === undefined ? undefined : evalHelm(a, values, local);
      if (v === undefined) failed = true;
      return v ?? "";
    });
    return failed ? undefined : made;
  }

  const lit = /^["'](.*)["']$/.exec(t);
  if (lit) return lit[1];

  const ref = /^\$?\.Values\.([\w.]+)$/.exec(t);
  if (ref) {
    const v = dig(values, ref[1]!);
    return v === undefined || v === null || typeof v === "object" ? undefined : String(v);
  }

  const bound = /^\$(\w+)((?:\.\w+)*)$/.exec(t);
  if (bound && bound[1]! in local) {
    let cur: unknown = local[bound[1]!];
    for (const part of (bound[2] ?? "").split(".").filter(Boolean)) {
      if (!cur || typeof cur !== "object") return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return cur === undefined || cur === null || typeof cur === "object" ? undefined : String(cur);
  }
  return undefined;
}

/** Split a Helm argument list on spaces, keeping quoted strings whole. */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "", quote = "";
  for (const c of s) {
    if (quote) { cur += c; if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === " ") { if (cur) out.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** Replace `$w.name` and `$w` in one line with the item the range bound them to. */
function bindVars(line: string, bound: Record<string, unknown>): string {
  return line.replace(TEMPLATE, (whole, expr: string) => {
    const e = String(expr);
    const m = /^\$(\w+)((?:\.\w+)*)\s*(\|.*)?$/.exec(e.trim());
    if (!m || !(m[1]! in bound)) return whole;
    let cur: unknown = bound[m[1]!];
    for (const part of (m[2] ?? "").split(".").filter(Boolean)) {
      if (!cur || typeof cur !== "object") return whole;
      cur = (cur as Record<string, unknown>)[part];
    }
    if (cur === undefined || cur === null || typeof cur === "object") return whole;
    return String(cur);
  });
}

/**
 * `{{ if … }}` branches the values settle, removed.
 *
 * A guarded `- name: DEBUG` is present in some environments and absent in others. Scanning
 * the block as written reported it present in ALL of them. Conditions this can evaluate are
 * resolved and the dead branch dropped; conditions it cannot are LEFT IN PLACE, and the
 * variables inside them are marked conditional rather than claimed.
 */
export function pruneConditionals(text: string, values: Values): string {
  const lines = text.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = /^\s*\{\{-?\s*if\s+(.+?)\s*-?\}\}\s*$/.exec(line);
    if (!open) { out.push(line); continue; }

    const verdict = truthOf(open[1]!, values);
    if (verdict === undefined) { out.push(line); continue; }

    // Find this `if`'s own `else` and `end`, counting every block opened inside it.
    let level = 1, elseAt = -1, close = -1;
    const stop = Math.min(lines.length, i + 1 + MAX_BLOCK_LINES);
    for (let j = i + 1; j < stop && close < 0; j++) {
      for (const m of lines[j]!.matchAll(TEMPLATE)) {
        const action = String(m[1]).trim();
        if (BLOCK_OPENERS.test(action)) level++;
        else if (/^end\b/.test(action)) { level--; if (level === 0) { close = j; break; } }
        else if (level === 1 && /^else\b/.test(action) && elseAt < 0) elseAt = j;
      }
    }
    if (close < 0) { out.push(line); continue; }

    // An `else if` chain is one block with one `end`; keeping the `else` branch whole and
    // letting the next pass judge it is correct and much simpler than unrolling the chain.
    const taken = verdict
      ? lines.slice(i + 1, elseAt >= 0 ? elseAt : close)
      : (elseAt >= 0 ? lines.slice(elseAt + 1, close) : []);
    const elseLine = elseAt >= 0 ? lines[elseAt]!.trim() : "";
    if (!verdict && /^\{\{-?\s*else\s+if\b/.test(elseLine)) {
      // `{{ else if X }}` becomes `{{ if X }}` so the next pass can settle it on its own.
      out.push(elseLine.replace(/else\s+if/, "if"), ...lines.slice(elseAt + 1, close), lines[close]!);
    } else {
      out.push(...taken);
    }
    i = close;
  }

  const joined = out.join("\n");
  return joined === text ? text : pruneConditionals(joined, values);
}

/**
 * Is this `if` condition true, false, or not something we can judge?
 *
 * Only the forms a chart really uses for a feature flag. Everything else is `undefined`,
 * which keeps the branch and marks what is inside it as conditional.
 */
function truthOf(cond: string, values: Values): boolean | undefined {
  const t = cond.trim();

  const not = /^not\s+(.+)$/.exec(t);
  if (not) {
    const inner = truthOf(not[1]!, values);
    return inner === undefined ? undefined : !inner;
  }

  const eq = /^(eq|ne)\s+(.+)$/.exec(t);
  if (eq) {
    const args = splitArgs(eq[2]!);
    if (args.length !== 2) return undefined;
    const a = resolveExpression(args[0]!, values).value;
    const b = resolveExpression(args[1]!, values).value;
    if (a === undefined || b === undefined) return undefined;
    return eq[1] === "eq" ? a === b : a !== b;
  }

  const bare = /^\$?\.Values\.([\w.]+)$/.exec(t);
  if (bare) {
    const v = dig(values, bare[1]!);
    // Helm's own emptiness: absent, null, false, 0, "" and an empty list/map are all false.
    if (v === undefined || v === null || v === false || v === 0 || v === "") return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return Object.keys(v).length > 0;
    return true;
  }
  return undefined;
}

/**
 * The workloads a Helm template declares, read line by line.
 *
 * A template is scanned, not parsed: the control flow (`{{- if }}`, `{{- range }}`) is not
 * YAML, and the indentation inside a `nindent` block is produced at render time. What IS
 * reliable is the shape of the keys — `kind:`, `- name:` / `value:` pairs under `env:`,
 * `secretRef:` under `envFrom:` — and that is what this reads.
 */
export function readTemplate(
  repo: string, ref: string, path: string, text: string, values: Values,
): DeployWorkload[] {
  const lines = pruneConditionals(expandRanges(text, values), values).split("\n");
  const out: DeployWorkload[] = [];
  let cur: DeployWorkload | undefined;
  /** Which list we are inside: the container's `env`, its `envFrom`, or a secret's `data`. */
  let section: "" | "env" | "envFrom" | "secretData" | "configData" = "";
  let sectionIndent = -1;
  let pendingEnv: DeployEnvVar | undefined;
  let pendingSecret: DeploySecretRef | undefined;
  /** `if` conditions still open here — the ones `pruneConditionals` could not settle. */
  const guards: string[] = [];

  const flush = (): void => {
    if (pendingEnv && cur) cur.env.push(pendingEnv);
    pendingEnv = undefined;
    if (pendingSecret && cur) cur.secrets.push(pendingSecret);
    pendingSecret = undefined;
  };

  lines.forEach((raw, i) => {
    const line = i + 1;
    const t = raw.trim();
    if (!t || t.startsWith("#")) return;
    const ind = indentOf(raw);

    // Guards left standing by `pruneConditionals` are the ones it could not judge. What sits
    // inside them is present in some environments and absent in others.
    const ifHere = /^\{\{-?\s*if\s+(.+?)\s*-?\}\}$/.exec(t);
    if (ifHere) { guards.push(ifHere[1]!); return; }
    if (/^\{\{-?\s*end\s*-?\}\}$/.test(t)) { guards.pop(); return; }

    // A new `kind:` starts a new object, whatever document it is in.
    const kind = /^kind:\s*(\w+)/.exec(t);
    if (kind) {
      flush();
      section = "";
      const k = kind[1]!;
      // A ConfigMap's `data:` is plain, fully-resolved configuration that a container mounts
      // with `envFrom`. Skipping it meant those keys existed nowhere, with no gap to say so.
      cur = WORKLOAD_KINDS.has(k) || k === "ExternalSecret" || k === "Secret" || k === "ConfigMap"
        ? { repo, ref, path, kind: k, name: "", envFrom: [], env: [], secrets: [], ports: [] }
        : undefined;
      if (cur) out.push(cur);
      return;
    }
    if (!cur) return;

    if (!cur.name) {
      const name = /^name:\s*(.+)$/.exec(t);
      if (name && ind <= 2) {
        const r = resolveTemplate(unquote(name[1]!), values);
        cur.name = r.value ?? unquote(name[1]!);
      }
    }

    const image = /^image:\s*(.+)$/.exec(t);
    if (image) {
      const r = resolveTemplate(unquote(image[1]!), values);
      if (r.value) cur.image = r.value;
    }

    // `containerPort` is unambiguous. A bare `port:` is also written by a readinessProbe and
    // by a Service, and folding those in gave workloads ports no container listens on.
    const port = /^-?\s*containerPort:\s*(\d+)\s*$/.exec(t);
    if (port) cur.ports.push(Number(port[1]));

    if (/^env:\s*$/.test(t)) { flush(); section = "env"; sectionIndent = ind; return; }
    if (/^envFrom:\s*$/.test(t)) { flush(); section = "envFrom"; sectionIndent = ind; return; }
    if (/^data:\s*$/.test(t) && cur.kind === "ConfigMap") {
      flush(); section = "configData"; sectionIndent = ind; return;
    }
    if (/^data:\s*$/.test(t) && (cur.kind === "Secret" || cur.kind === "ExternalSecret")) {
      flush(); section = "secretData"; sectionIndent = ind; return;
    }
    // Leaving the list ends the section — otherwise a `name:` three keys later is read as
    // another variable and the workload acquires environment it does not have.
    if (section && ind <= sectionIndent && !t.startsWith("-") && !t.startsWith("{{")) {
      flush(); section = "";
    }

    if (section === "env") {
      const n = /^-\s*name:\s*(.+)$/.exec(t);
      if (n) {
        flush();
        pendingEnv = {
          name: unquote(n[1]!), line,
          ...(guards.length ? { conditional: guards[guards.length - 1]! } : {}),
        };
        return;
      }
      const v = /^value:\s*(.*)$/.exec(t);
      if (v && pendingEnv) {
        const r = resolveTemplate(unquote(v[1]!), values);
        if (r.value !== undefined) pendingEnv.value = r.value;
        if (r.from) pendingEnv.from = r.from;
        return;
      }
      if (/^(?:secretKeyRef|configMapKeyRef):/.test(t) && pendingEnv) pendingEnv.from ??= "secret";
      return;
    }

    if (section === "envFrom") {
      const n = /^name:\s*(.+)$/.exec(t);
      if (n) {
        const r = resolveTemplate(unquote(n[1]!), values);
        cur.envFrom.push(r.value ?? unquote(n[1]!));
      }
      return;
    }

    if (section === "configData") {
      // `KEY: value` at one level under `data:` — the shape of every ConfigMap.
      const kv = /^([A-Za-z_][\w.-]*):\s*(.*)$/.exec(t);
      if (kv && ind > sectionIndent) {
        const r = resolveTemplate(unquote(kv[2]!), values);
        cur.env.push({
          name: kv[1]!, line,
          ...(r.value !== undefined && r.value !== "" ? { value: r.value } : {}),
          ...(r.from ? { from: r.from } : {}),
          ...(guards.length ? { conditional: guards[guards.length - 1]! } : {}),
        });
      }
      return;
    }

    if (section === "secretData") {
      const k = /^-\s*secretKey:\s*(.+)$/.exec(t);
      if (k) { flush(); pendingSecret = { key: unquote(k[1]!), line }; return; }
      const key = /^key:\s*(.+)$/.exec(t);
      if (key && pendingSecret) {
        const r = resolveTemplate(unquote(key[1]!), values);
        pendingSecret.remote = r.value ?? unquote(key[1]!);
        return;
      }
      const prop = /^property:\s*(.+)$/.exec(t);
      if (prop && pendingSecret) { pendingSecret.property = unquote(prop[1]!); return; }
    }
  });
  flush();
  return out.filter((w) => w.name || w.env.length || w.secrets.length);
}

/** An overlay file listing the apps an environment runs. */
function readOverlay(path: string, text: string, gaps: DeployFacts["gaps"]): DeployApp[] | undefined {
  const v = readValues(text, path, gaps);
  const apps = v?.["apps"];
  if (!Array.isArray(apps)) return undefined;
  const out: DeployApp[] = [];
  for (const a of apps) {
    if (!a || typeof a !== "object") continue;
    const r = a as Record<string, unknown>;
    if (typeof r["name"] !== "string") continue;
    out.push({
      name: r["name"],
      chart: typeof r["chart"] === "string" ? r["chart"] : r["name"],
      enabled: r["enabled"] !== false,
      ...(typeof r["namespace"] === "string" ? { namespace: r["namespace"] } : {}),
      ...(typeof r["config"] === "string" ? { config: r["config"] } : {}),
    });
  }
  return out;
}

/**
 * The chain of value files an ArgoCD Application declares for its apps.
 *
 * Read from the repo's own `valueFiles:` list rather than assumed, so the merge order is the
 * one the cluster actually uses. The entries carry `{{ }}` placeholders for the environment
 * and the app; they are kept as a pattern and filled per app below.
 */
export function readValueFileChain(text: string): ValueFileRef[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s*valueFiles:\s*$/.test(l));
  if (start < 0) return [];
  const out: ValueFileRef[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^\s*-\s*(.+)$/.exec(lines[i]!);
    if (!m) break;
    const raw = m[1]!.trim();
    // `$values/` names ArgoCD's second source — the repository root. Without the prefix the
    // path is relative to the CHART. Treating both the same looked for the shared
    // `configs/base/common.yaml` inside every chart directory, where it never is, so every
    // value that only base sets came back unresolved.
    out.push(raw.startsWith("$values/")
      ? { path: raw.slice("$values/".length), root: "repo" }
      : { path: raw, root: "chart" });
  }
  return out;
}

/** One entry of an ArgoCD `valueFiles:` list, and what its path is relative to. */
export interface ValueFileRef {
  path: string;
  root: "repo" | "chart";
}

/** The marker a filled chain uses for a placeholder it could not resolve. */
const UNFILLED = "\u0001";

/** Fill `{{ $.Values.project.config }}` / `{{ $app.config }}` in a value-file pattern. */
export function fillChain(
  pattern: string, env: { name: string; config?: string }, app: DeployApp,
): string | undefined {
  const filled = pattern.replace(TEMPLATE, (_m, expr: string) => {
    const e = String(expr);
    if (/\$app\.config/.test(e)) return app.config ?? app.name;
    if (/\$app\.chart/.test(e)) return app.chart;
    if (/\$app\.name/.test(e)) return app.name;
    if (/project\.config/.test(e)) return env.config ?? env.name;
    if (/project\.(name|env)/.test(e)) return env.name;
    return UNFILLED;
  });
  return filled.includes(UNFILLED) ? undefined : filled;
}

/**
 * Deployment shapes other than Helm-plus-ArgoCD.
 *
 * Helm is one convention among several, and an organisation that uses another would otherwise
 * get an index with its whole deployment layer missing — which is indistinguishable from an
 * organisation that has none. These are the three shapes that cover almost everything else:
 * Kustomize overlays, plain Kubernetes manifests, and Compose files.
 *
 * Each reads the SAME facts into the SAME shape, so every question above works regardless of
 * how the estate happens to be laid out.
 */

/** Directory names that conventionally name an environment. Never inferred from anything else. */
const ENV_DIRS = new Set([
  "dev", "development", "develop", "staging", "stg", "stage", "prod", "production", "prd",
  "qa", "uat", "test", "testing", "sandbox", "preprod", "pre-prod", "local", "default",
]);

/**
 * The environment a path belongs to, when the path says so.
 *
 * Returns undefined rather than a guess. A manifest in `k8s/base/` belongs to every
 * environment and none, and naming one would be an invention.
 */
export function environmentOfPath(path: string): string | undefined {
  const parts = path.split("/");
  // A manifest under a test or fixture directory describes nothing a cluster runs. Without
  // this, `src/test/fixtures/pod.yaml` in ANY repo claimed the "test" environment, and a
  // fixture's values were reported as deployment fact.
  if (parts.some((p) => /^(?:__)?(?:tests?|fixtures?|testdata|mocks?|examples?|samples?)(?:__)?$/i
    .test(p))) return undefined;
  // `overlays/<env>/…` and `envs/<env>/…` are explicit; a bare `<env>/…` is only trusted when
  // the segment is one of the conventional names.
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!.toLowerCase();
    if ((p === "overlays" || p === "overlay" || p === "envs" || p === "environments")
      && parts[i + 1]) return parts[i + 1]!;
  }
  // A conventional name is only trusted under a directory that is about deployment. On its
  // own, `test/` and `local/` occur all over a codebase and mean nothing about a cluster.
  if (!parts.some((p) => DEPLOY_DIRS.has(p.toLowerCase()))) return undefined;
  for (const p of parts.slice(0, -1)) {
    if (ENV_DIRS.has(p.toLowerCase())) return p;
  }
  return undefined;
}

/** Directory names that say a tree is about deploying, not about building or testing. */
const DEPLOY_DIRS = new Set([
  "deploy", "deploys", "deployment", "deployments", "k8s", "kube", "kubernetes",
  "manifests", "overlays", "overlay", "envs", "environments", "enviroments", "charts",
  "helm", "infra", "infrastructure", "gitops", "argocd", "kustomize", "config", "configs",
]);

/**
 * A Kustomize overlay: the image tags it pins and the literals it generates.
 *
 * Kustomize has no templating, so there is nothing to resolve — a value in a `literals:` list
 * IS the value the container receives. What it does have is per-overlay patches, which is why
 * the overlay directory is the environment.
 */
export function readKustomization(
  repo: string, ref: string, path: string, text: string, gaps: DeployFacts["gaps"],
): { env: ResolvedEnvVar[]; images: Array<{ name: string; tag: string }>; namespace?: string } {
  const out = { env: [] as ResolvedEnvVar[], images: [] as Array<{ name: string; tag: string }> };
  const v = readValues(text, path, gaps);
  if (!v) return out;

  const environment = environmentOfPath(path) ?? "";
  const app = path.split("/").slice(-2)[0] ?? repo;
  const namespace = typeof v["namespace"] === "string" ? v["namespace"] : undefined;

  for (const gen of ["configMapGenerator", "secretGenerator"]) {
    const list = v[gen];
    if (!Array.isArray(list)) continue;
    for (const g of list) {
      if (!g || typeof g !== "object") continue;
      const r = g as Record<string, unknown>;
      // A secretGenerator's literals ARE the secret, in git. Reported as variables because
      // that is what they are; redaction is the index's job, not this reader's.
      const literals = Array.isArray(r["literals"]) ? r["literals"] : [];
      for (const lit of literals) {
        if (typeof lit !== "string") continue;
        const eq = lit.indexOf("=");
        if (eq <= 0) continue;
        out.env.push({
          repo, ref, workload: typeof r["name"] === "string" ? r["name"] : app, app,
          environment, name: lit.slice(0, eq), value: lit.slice(eq + 1), path, line: 1,
        });
      }
    }
  }

  const images = v["images"];
  if (Array.isArray(images)) {
    for (const i of images) {
      if (!i || typeof i !== "object") continue;
      const r = i as Record<string, unknown>;
      const name = typeof r["newName"] === "string" ? r["newName"]
        : typeof r["name"] === "string" ? r["name"] : "";
      const tag = typeof r["newTag"] === "string" ? r["newTag"]
        : typeof r["digest"] === "string" ? r["digest"] : "";
      if (name && tag) out.images.push({ name, tag });
    }
  }
  return namespace ? { ...out, namespace } : out;
}

/**
 * A Compose file: services, their images, and the environment each is given.
 *
 * Compose is how most estates run locally and how plenty run in production. Its `environment`
 * block is the same fact as a Deployment's `env` list, and a `${VAR}` in it is the same
 * unresolved reference as a Helm `{{ }}` — reported, never filled in.
 */
export function readCompose(
  repo: string, ref: string, path: string, text: string, gaps: DeployFacts["gaps"],
): { workloads: DeployWorkload[]; env: ResolvedEnvVar[] } {
  const out = { workloads: [] as DeployWorkload[], env: [] as ResolvedEnvVar[] };
  const v = readValues(text, path, gaps);
  const services = v?.["services"];
  if (!services || typeof services !== "object") return out;

  // `docker-compose.prod.yml` names its environment; a bare `docker-compose.yml` does not,
  // and saying "default" would claim it is the one a cluster runs.
  const file = path.split("/").pop() ?? "";
  const m = /^(?:docker-)?compose\.([\w-]+)\.ya?ml$/.exec(file);
  const environment = m?.[1] ?? environmentOfPath(path) ?? "";

  for (const [name, raw] of Object.entries(services as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const svc = raw as Record<string, unknown>;
    const w: DeployWorkload = {
      repo, ref, path, kind: "ComposeService", name,
      ...(environment ? { environment } : {}),
      app: name, envFrom: [], env: [], secrets: [], ports: [],
      ...(typeof svc["image"] === "string" ? { image: svc["image"] } : {}),
    };
    for (const p of Array.isArray(svc["ports"]) ? svc["ports"] : []) {
      const port = /(\d+)\s*$/.exec(String(p));
      if (port) w.ports.push(Number(port[1]));
    }
    for (const f of Array.isArray(svc["env_file"]) ? svc["env_file"] : []) {
      if (typeof f === "string") w.envFrom.push(f);
    }

    // Compose accepts either a mapping or a list of `NAME=value` strings.
    const envBlock = svc["environment"];
    const pairs: Array<[string, string | undefined]> = Array.isArray(envBlock)
      ? envBlock.filter((x): x is string => typeof x === "string").map((x) => {
        const eq = x.indexOf("=");
        return eq < 0 ? [x, undefined] : [x.slice(0, eq), x.slice(eq + 1)];
      })
      : envBlock && typeof envBlock === "object"
        ? Object.entries(envBlock as Record<string, unknown>)
          .map(([k, val]) => [k, val === null || val === undefined ? undefined : String(val)])
        : [];

    for (const [key, value] of pairs) {
      // `${DB_URL}` means "whatever the shell had" — a reference, not a value.
      const ref2 = value !== undefined ? /^\$\{?([A-Za-z_]\w*)/.exec(value) : null;
      const resolved = ref2 ? undefined : value;
      w.env.push({ name: key, line: 1, ...(resolved !== undefined ? { value: resolved } : {}) });
      out.env.push({
        repo, ref, workload: name, app: name, environment, name: key, path, line: 1,
        ...(resolved !== undefined ? { value: resolved } : {}),
        ...(resolved === undefined
          ? {
            unresolved: ref2
              ? `takes its value from the shell variable ${ref2[1]} at compose time`
              : `declared with no value, so it is passed through from the host`,
          }
          : {}),
      });
    }
    out.workloads.push(w);
  }
  return out;
}

/**
 * Everything the deploy repo knows, from its whole tree at once.
 *
 * Deliberately not per-file: a workload's environment is a template in one file and its
 * values are in four others, and the join IS the fact. A per-file pass can only report that
 * a template mentions `.Values.kafka.topics.x`, which is not an answer to anything.
 */
export function extractDeploy(repo: string, ref: string, files: Map<string, string>): DeployFacts {
  const facts: DeployFacts = { workloads: [], environments: [], resolved: [], gaps: [] };
  const paths = [...files.keys()];

  // 1. Environments. An overlay file lists the apps; the app-of-apps values file, when there
  //    is one, says which overlays are switched on and what config directory each reads.
  const overlayMeta = new Map<string, {
    cluster?: string; namespace?: string; config?: string; env?: string;
    targetRevision?: string; enabled: boolean;
  }>();
  for (const p of paths) {
    if (!/values\.ya?ml$/.test(p)) continue;
    const v = readValues(files.get(p)!, p, facts.gaps);
    const list = v?.["overlays"];
    if (!Array.isArray(list)) continue;
    for (const o of list) {
      if (!o || typeof o !== "object") continue;
      const r = o as Record<string, unknown>;
      if (typeof r["name"] !== "string") continue;
      overlayMeta.set(r["name"], {
        enabled: r["enabled"] !== false,
        ...(typeof r["cluster"] === "string" ? { cluster: r["cluster"] } : {}),
        ...(typeof r["namespace"] === "string" ? { namespace: r["namespace"] } : {}),
        ...(typeof r["config"] === "string" ? { config: r["config"] } : {}),
        ...(typeof r["env"] === "string" ? { env: r["env"] } : {}),
        ...(typeof r["targetRevision"] === "string" ? { targetRevision: r["targetRevision"] } : {}),
      });
    }
  }

  for (const p of paths) {
    const m = /(?:^|\/)overlays\/([^/]+)\/services\.ya?ml$/.exec(p);
    if (!m) continue;
    const apps = readOverlay(p, files.get(p)!, facts.gaps);
    if (!apps) continue;
    const name = m[1]!;
    const meta = overlayMeta.get(name);
    facts.environments.push({
      repo, ref, name, apps, path: p, enabled: meta?.enabled ?? true,
      ...(meta?.cluster ? { cluster: meta.cluster } : {}),
      ...(meta?.namespace ? { namespace: meta.namespace } : {}),
      config: meta?.config ?? name,
      runsAs: meta?.env ?? name,
      ...(meta?.targetRevision ? { targetRevision: meta.targetRevision } : {}),
    });
  }

  for (const e of facts.environments) {
    if (!e.targetRevision || e.targetRevision === ref) continue;
    facts.gaps.push({
      path: e.path, line: 1,
      why: `${e.name} syncs from "${e.targetRevision}", not "${ref}" — every value below was ` +
        `read from ${ref} and is only what ${e.targetRevision} has if the two branches agree. ` +
        `Add "${e.targetRevision}" to this repo's refs in graph.yml to answer for it directly.`,
    });
  }

  // 2. The value-file chain, from the Application template that declares it.
  //
  // Taken from the app-of-apps Application — the one whose chart path is itself templated
  // over a list of apps. A vendored chart can ship its own `kind: Application` with a longer
  // `valueFiles:` list, and "the longest list anywhere in the tree" would then be applied to
  // every app in the estate.
  let chain: ValueFileRef[] = [];
  const appOfApps = paths.filter((p) => {
    const text = files.get(p)!;
    return /kind:\s*Application\b/.test(text)
      && /path:\s*.*\{\{/.test(text)
      && /\{\{-?\s*range\b/.test(text);
  });
  for (const p of (appOfApps.length ? appOfApps : paths)) {
    const text = files.get(p)!;
    if (!/kind:\s*Application\b/.test(text)) continue;
    const c = readValueFileChain(text);
    if (c.length > chain.length) chain = c;
  }
  if (!chain.length) chain = [{ path: "values.yaml", root: "chart" }];
  if (appOfApps.length > 1) {
    facts.gaps.push({
      path: appOfApps[0]!, line: 1,
      why: `${appOfApps.length} app-of-apps templates declare a value-file chain; the longest ` +
        `was used for every app. If they differ, some apps were resolved through the wrong ` +
        `chain: ${appOfApps.slice(0, 4).join(", ")}`,
    });
  }

  // 3. Charts. A directory holding `Chart.yaml` is one; its templates are the workloads.
  const chartDirs = new Set<string>();
  for (const p of paths) {
    const m = /^(.*)\/Chart\.ya?ml$/.exec(p);
    if (m) chartDirs.add(m[1]!);
  }
  const chartValues = new Map<string, Values>();
  for (const dir of chartDirs) {
    const vf = files.get(`${dir}/values.yaml`) ?? files.get(`${dir}/values.yml`);
    if (vf) chartValues.set(dir, readValues(vf, `${dir}/values.yaml`, facts.gaps) ?? {});
  }
  const templatesOf = new Map<string, string[]>();
  for (const p of paths) {
    // `.+`, not `[^/]+`: a chart with more than one workload puts each in its own directory
    // under `templates/`, and matching only direct children skipped those charts entirely —
    // including every multi-workload service in this estate.
    const m = /^(.*)\/templates\/.+$/.exec(p);
    if (m && chartDirs.has(m[1]!)) {
      const list = templatesOf.get(m[1]!) ?? [];
      list.push(p);
      templatesOf.set(m[1]!, list);
    }
  }

  // 4. Every environment times every app it enables, resolved through that environment's chain.
  const seen = new Set<string>();
  for (const env of facts.environments) {
    for (const app of env.apps) {
      if (!app.enabled) continue;
      const dir = [...chartDirs].find((d) => d.endsWith(`/${app.chart}`) || d === app.chart);
      if (!dir) {
        facts.gaps.push({
          path: env.path, line: 1,
          why: `${env.name}/${app.name}: no chart directory matches "${app.chart}" — ` +
            `the app is enabled but nothing here says what it runs`,
        });
        continue;
      }
      const layers: Array<Values | undefined> = [];
      for (const entry of chain) {
        const filled = entry.path.includes("{{") ? fillChain(entry.path, env, app) : entry.path;
        if (!filled) continue;
        const file = entry.root === "chart" ? `${dir}/${filled}` : filled;
        const text = files.get(file);
        if (text === undefined) continue;
        layers.push(readValues(text, file, facts.gaps));
      }
      // ArgoCD passes these two straight in, not through a file.
      layers.push({ env: env.runsAs, project: { name: env.name } });
      const values = mergeValues(...layers);

      for (const p of templatesOf.get(dir) ?? []) {
        for (const w of readTemplate(repo, ref, p, files.get(p)!, values)) {
          const key = `${env.name}|${app.name}|${w.kind}|${w.name}|${p}`;
          if (!seen.has(key)) {
            seen.add(key);
            facts.workloads.push({ ...w, environment: env.name, app: app.name });
          }
          for (const e of w.env) {
            facts.resolved.push({
              repo, ref, workload: w.name,
              environment: env.name, app: app.name, name: e.name, path: p, line: e.line,
              ...(e.value !== undefined ? { value: e.value } : {}),
              ...(e.from ? { from: e.from } : {}),
              ...(e.conditional ? { conditional: e.conditional } : {}),
              ...(e.value === undefined
                ? {
                  unresolved: e.from
                    ? `.Values.${e.from} is not set in ${env.name}`
                    : "the template is not a plain value reference",
                }
                : {}),
            });
          }
        }
      }
    }
  }

  // 5. Charts nothing enables are still read, so a workload is never invisible just because
  //    no overlay mentions it. Their values are the chart's own defaults.
  for (const dir of chartDirs) {
    const values = chartValues.get(dir) ?? {};
    for (const p of templatesOf.get(dir) ?? []) {
      for (const w of readTemplate(repo, ref, p, files.get(p)!, values)) {
        if (facts.workloads.some((x) => x.path === p && x.name === w.name && x.kind === w.kind)) {
          continue;
        }
        facts.workloads.push(w);
      }
    }
  }

  // 6. Everything that is not a Helm chart. An estate laid out with Kustomize, plain
  //    manifests or Compose would otherwise index with its whole deployment layer missing,
  //    which looks exactly like an estate that has no deployment at all.
  const inChart = (p: string): boolean =>
    [...chartDirs].some((d) => p.startsWith(`${d}/`));

  for (const p of paths) {
    const text = files.get(p)!;
    const file = p.split("/").pop() ?? "";

    if (/^kustomization\.ya?ml$/.test(file)) {
      const k = readKustomization(repo, ref, p, text, facts.gaps);
      facts.resolved.push(...k.env);
      continue;
    }

    if (/^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/.test(file)) {
      const c = readCompose(repo, ref, p, text, facts.gaps);
      facts.workloads.push(...c.workloads);
      facts.resolved.push(...c.env);
      continue;
    }

    // A plain manifest: Kubernetes YAML outside any chart. It has no templating, so the
    // values map is empty and every string in it is already the literal.
    if (inChart(p) || !/^kind:\s*\w+/m.test(text)) continue;
    const environment = environmentOfPath(p);
    for (const w of readTemplate(repo, ref, p, text, {})) {
      const app = w.name || (p.split("/").slice(-2)[0] ?? repo);
      facts.workloads.push({ ...w, app, ...(environment ? { environment } : {}) });
      for (const e of w.env) {
        facts.resolved.push({
          repo, ref, workload: w.name, app, environment: environment ?? "",
          name: e.name, path: p, line: e.line,
          ...(e.value !== undefined ? { value: e.value } : {}),
          ...(e.conditional ? { conditional: e.conditional } : {}),
          ...(e.value === undefined
            ? { unresolved: "the manifest names the variable but not its value" }
            : {}),
        });
      }
    }
  }

  // The same value file is read once per environment that uses it, so a defect in it is
  // found several times. It is one defect.
  const byKey = new Map<string, DeployFacts["gaps"][number]>();
  for (const g of facts.gaps) byKey.set(`${g.path}|${g.line}|${g.why}`, g);
  facts.gaps = [...byKey.values()];
  return facts;
}
