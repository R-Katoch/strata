import type { GraphConfig } from "./config.js";
import type { Index } from "./index-model.js";
import type { SymbolGraph } from "./graph.js";

/**
 * How much of the estate actually mapped.
 *
 * Not "did the build exit zero" — how many of the repositories, files, tables, routes and
 * calls that exist ended up answerable, and what is still missing. A build prints what it
 * did; this says what you can now ask about, which is the only number that matters when you
 * are deciding whether to trust the thing.
 *
 * Every figure is a ratio against something real. A count on its own ("281,507 symbols")
 * sounds like coverage and is not: it is equally consistent with having read everything and
 * with having read a third of it very thoroughly.
 */

export interface CoverageRow {
  group: string;
  label: string;
  value: number;
  /** The denominator this is a share of, when it is a share of anything. */
  of?: number;
  note?: string;
}

export function coverage(cfg: GraphConfig, ix: Index, g: SymbolGraph | null): CoverageRow[] {
  const rows: CoverageRow[] = [];
  const add = (group: string, label: string, value: number, of?: number, note?: string): void => {
    rows.push({ group, label, value, ...(of !== undefined ? { of } : {}), ...(note ? { note } : {}) });
  };

  const indexed = [...new Set(ix.refs.map((r) => r.repo))];
  const withFacts = new Set(ix.usages.map((u) => u.repo));
  const withSymbols = new Set((g?.nodes ?? []).map((n) => n.repo));
  const configured = cfg.repos.map((r) => r.name);

  add("Repositories", "configured", configured.length);
  add("Repositories", "indexed", indexed.length, configured.length);
  const missing = configured.filter((r) => !indexed.includes(r));
  if (missing.length) {
    add("Repositories", "configured but NOT indexed", missing.length, configured.length,
      missing.slice(0, 6).join(", "));
  }
  add("Repositories", "contributed code symbols", withSymbols.size, indexed.length);
  add("Repositories", "contributed data facts", withFacts.size, indexed.length,
    "a repo with no SQL and no ORM is not a failure");
  // A deploy repository has no SQL and no call graph and is the most informative repo in the
  // estate — flagging it as silent is the same mistake as reporting `.sql 0/310`.
  const withDeploy = new Set((ix.deploy?.workloads ?? []).map((w) => w.repo));
  add("Repositories", "describe the deployment", withDeploy.size, indexed.length);
  const silent = indexed.filter((r) =>
    !withFacts.has(r) && !withSymbols.has(r) && !withDeploy.has(r));
  if (silent.length) {
    add("Repositories", "answered NOTHING AT ALL", silent.length, indexed.length,
      silent.join(", "));
  }

  if (g) {
    let files = 0, parsed = 0, dataOnly = 0;
    for (const c of Object.values(g.coverage)) {
      files += c.files;
      if (c.claimsSymbols) parsed += c.parsed; else dataOnly += c.files;
    }
    add("Files", "read", files);
    add("Files", "parsed for symbols", parsed, files - dataOnly);
    add("Files", "read for data only", dataOnly, files, "no symbol extractor, by design");
  }
  add("Files", "skipped as binary or generated",
    ix.gaps.filter((x) => /^not read:/.test(x.why)).length);

  add("Answerable", "services", indexed.length);
  add("Answerable", "tables", new Set(ix.usages.map((u) => u.table)).size);
  add("Answerable", "columns",
    new Set(ix.usages.filter((u) => u.column).map((u) => `${u.table}.${u.column}`)).size);
  add("Answerable", "symbols", g?.nodes.length ?? 0);
  add("Answerable", "routes", g?.endpoints.length ?? 0);
  add("Answerable", "topics and queues", new Set((g?.topics ?? []).map((t) => t.topic)).size);
  add("Answerable", "environments",
    new Set((ix.deploy?.environments ?? []).map((e) => e.name)).size);
  add("Answerable", "config values resolved",
    (ix.deploy?.resolved ?? []).filter((r) => r.value !== undefined).length);

  const attributed = ix.usages.filter((u) => u.symbol).length;
  add("Joined up", "data facts inside a known function", attributed, ix.usages.length,
    "the join that turns a service name into a line number");
  if (g) {
    const c = g.calls;
    // Against the calls that COULD point at something here. A call into a library was never
    // going to resolve, and putting it in the denominator only makes the number look worse.
    const reachable = c.resolved + c.ambiguous + (c.unknownReceiver ?? 0) + (c.shadowed ?? 0);
    add("Joined up", "calls resolved to a definition", c.resolved, reachable);
    add("Joined up", "calls still genuinely ambiguous", c.ambiguous, reachable,
      "a real blind spot");
    add("Joined up", "calls into libraries", c.external, undefined, "expected");
    add("Joined up", "service-to-service HTTP edges", g.links.length);
  }

  const byWhy = new Map<string, number>();
  for (const x of ix.gaps) {
    const k = x.why.replace(/`[^`]*`/g, "…").replace(/\b\d+\b/g, "N");
    byWhy.set(k, (byWhy.get(k) ?? 0) + 1);
  }
  for (const [why, n] of [...byWhy.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
    add("Still missing", why.slice(0, 64), n, ix.gaps.length);
  }
  add("Still missing", "TOTAL known gaps", ix.gaps.length, ix.usages.length + ix.gaps.length,
    "of everything the readers saw");

  return rows;
}
