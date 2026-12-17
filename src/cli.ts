#!/usr/bin/env node
import { resolve } from "node:path";
import { loadConfig } from "./config.js";
import { build, saveIndex, loadIndex, indexFile } from "./build.js";
import { existsOn, whereUsed, blastRadius, refDiff, type Answer } from "./query.js";
import { staleness } from "./index-model.js";
import { serve } from "./mcp.js";

/**
 * The command line, shaped like the tool people already use.
 *
 * `gitnexus analyze` is the habit that exists in this estate, so the verbs here mirror it
 * rather than inventing a vocabulary. A tool that has to be learned before it can be tried
 * mostly does not get tried.
 */

const HELP = `orggraph — one index of an organisation's code and data, per ref, with evidence

  orggraph build [--repo R]...      index the repos in graph.yml
  orggraph status                   what is indexed, and how far behind each ref is
  orggraph exists-on <table[.col]>  which repos and refs touch it at all
  orggraph where-used <table[.col]> every site, ranked by how much a change matters
  orggraph blast <table[.col]>      which services would feel a change
  orggraph diff <repo> <refA> <refB>  what one ref has that the other does not
  orggraph check                    run the golden queries in graph.yml
  orggraph mcp                      serve the index over MCP stdio (for Claude et al.)

  --config <path>   default ./graph.yml
  --ref <ref>       restrict to one ref
  --limit <n>       cap a list (default 40)
  --fetch           fetch remote-tracking refs first (build only; safe on a live clone)
  --offline         do not ask the remote where refs point (build only)
  --json            machine-readable output
`;

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
function flag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}
/** `rider_attendances.login_time_real` → table + column. */
function split(spec: string): { table: string; column?: string } {
  const i = spec.indexOf(".");
  return i < 0 ? { table: spec } : { table: spec.slice(0, i), column: spec.slice(i + 1) };
}

/**
 * Printing an answer.
 *
 * Freshness and blind spots are printed with the result, never behind a flag. Their whole
 * purpose is to be seen by someone who did not think to ask: "the index is 60 commits behind"
 * is useless as an option and essential as a footer.
 */
function show<T>(a: Answer<T>, lines: string[], json: boolean): void {
  if (json) { console.log(JSON.stringify(a, null, 2)); return; }
  for (const l of lines) console.log(l);
  if (a.truncated) console.log(`\n  … ${a.truncated.total - a.truncated.shown} more not shown (of ${a.truncated.total})`);
  if (a.blindSpots.length) {
    console.log(`\n  not visible to the index:`);
    for (const b of a.blindSpots) console.log(`    · ${b}`);
  }
  const stale = a.freshness.filter((f) => !f.includes("is current"));
  if (stale.length) {
    console.log(`\n  currency:`);
    for (const f of [...new Set(stale)].slice(0, 8)) console.log(`    · ${f}`);
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "help" || cmd === "--help") { console.log(HELP); return 0; }

  const cfg = loadConfig(resolve(arg(argv, "config") ?? "graph.yml"));
  const json = flag(argv, "json");

  if (cmd === "build") {
    const only: string[] = [];
    for (let i = 0; i < argv.length; i++) if (argv[i] === "--repo" && argv[i + 1]) only.push(argv[i + 1]!);
    console.error(`building ${cfg.organisation}…`);
    const t0 = Date.now();
    const ix = await build(cfg, {
      only, checkRemote: !flag(argv, "offline"), fetch: flag(argv, "fetch"),
      onProgress: (l) => console.error(l),
    });
    const file = saveIndex(cfg, ix);
    console.error(
      `\n${ix.refs.length} ref(s) across ${new Set(ix.refs.map((r) => r.repo)).size} repo(s) · ` +
      `${ix.usages.length} usages · ${ix.gaps.length} gaps · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (ix.missing.length) {
      console.error(`\nconfigured but not found (${ix.missing.length}):`);
      for (const m of ix.missing.slice(0, 10)) console.error(`  · ${m.repo}@${m.ref}`);
    }
    console.error(`\nindex: ${file}`);
    return 0;
  }

  if (cmd === "mcp") {
    // Serves until stdin closes. Nothing is written to stdout except JSON-RPC, so progress and
    // errors must go to stderr or they corrupt the protocol.
    serve(cfg);
    await new Promise(() => {});
  }

  if (cmd === "status") {
    const ix = loadIndex(cfg);
    if (json) { console.log(JSON.stringify(ix.refs, null, 2)); return 0; }
    console.log(`${ix.organisation} · built ${ix.builtAt}`);
    console.log(`${ix.usages.length} usages · ${ix.gaps.length} known gaps\n`);
    for (const r of ix.refs) console.log(`  ${staleness(ix, r.repo, r.ref)}  (${r.files} files)`);
    if (ix.missing.length) {
      console.log(`\n  configured but absent:`);
      for (const m of ix.missing) console.log(`    · ${m.repo}@${m.ref}`);
    }
    return 0;
  }

  const ix = loadIndex(cfg);
  const ref = arg(argv, "ref");
  const limit = Number(arg(argv, "limit") ?? 40);

  if (cmd === "exists-on") {
    const { table, column } = split(argv[1] ?? "");
    const a = existsOn(ix, table, column);
    const lines = a.result.length
      ? [`${argv[1]} is touched by:`, ...a.result.map((r) => `  ${r.repo} @ ${r.ref}  [${r.kinds.join(", ")}]  ${r.count} site(s)`)]
      : [`${argv[1]}: no usage found in any indexed ref.`,
         `  This is NOT proof it is unused — check the currency and blind spots below.`];
    show(a, lines, json);
    return 0;
  }

  if (cmd === "where-used") {
    const { table, column } = split(argv[1] ?? "");
    const a = whereUsed(ix, table, column, { ...(ref ? { ref } : {}), limit });
    show(a, [
      `${argv[1]} — ${a.truncated?.total ?? a.result.length} site(s), strongest first:`,
      ...a.result.map((s) => `  ${s.kind.padEnd(8)} ${s.column.padEnd(22)} ${s.where}  @${s.ref}`),
    ], json);
    return 0;
  }

  if (cmd === "blast") {
    const { table, column } = split(argv[1] ?? "");
    const a = blastRadius(ix, table, column, ref ? { ref } : {});
    show(a, [
      `changing ${argv[1]} would be felt by:`,
      ...a.result.map((r) => `  ${r.repo.padEnd(22)} ${r.strongest.padEnd(8)} ${r.sites} site(s)  [${r.refs.join(", ")}]`),
    ], json);
    return 0;
  }

  if (cmd === "check") {
    // Exits non-zero on failure so a rebuild can be gated on it in CI or a cron.
    let failed = 0;
    for (const c of cfg.checks) {
      const { table, column } = split(c.subject);
      const a = blastRadius(ix, table, column);
      const repos = a.result.map((r) => r.repo);
      const sites = a.result.reduce((n, r) => n + r.sites, 0);
      const bad: string[] = [];

      for (const want of c.expectRepos ?? []) if (!repos.includes(want)) bad.push(`missing repo ${want}`);
      for (const no of c.rejectRepos ?? []) if (repos.includes(no)) bad.push(`should not appear in ${no}`);
      if (c.expectNowhere && repos.length) bad.push(`resolved as a table in ${repos.join(", ")} — it is not one`);
      if (c.expectKind && !a.result.some((r) => r.strongest === c.expectKind)) {
        bad.push(`no repo has ${c.expectKind} (strongest seen: ${repos.length ? a.result[0]!.strongest : "none"})`);
      }
      if (c.minSites !== undefined && sites < c.minSites) bad.push(`${sites} site(s), expected at least ${c.minSites}`);

      if (bad.length) {
        failed++;
        console.log(`FAIL  ${c.name}`);
        console.log(`      subject: ${c.subject}`);
        for (const b of bad) console.log(`      ${b}`);
        console.log(`      found: ${repos.length ? repos.join(", ") : "nothing"}`);
      } else {
        console.log(`ok    ${c.name}  (${repos.length} repo(s), ${sites} site(s))`);
      }
    }
    if (!cfg.checks.length) {
      console.log("no checks configured — add a `checks:` list to graph.yml");
      return 0;
    }
    console.log(`\n${cfg.checks.length - failed}/${cfg.checks.length} passed`);
    return failed ? 1 : 0;
  }

  if (cmd === "diff") {
    const [, repo, a1, b1] = argv;
    if (!repo || !a1 || !b1) { console.error("usage: orggraph diff <repo> <refA> <refB>"); return 2; }
    const a = refDiff(ix, repo, a1, b1);
    show(a, [
      `${repo}: only on ${a1} (${a.result.onlyOnA.length}):`,
      ...a.result.onlyOnA.slice(0, limit).map((x) => `  ${x}`),
      ``,
      `${repo}: only on ${b1} (${a.result.onlyOnB.length}):`,
      ...a.result.onlyOnB.slice(0, limit).map((x) => `  ${x}`),
    ], json);
    return 0;
  }

  console.error(`unknown command "${cmd}"\n`);
  console.error(HELP);
  return 2;
}

main().then((c) => process.exit(c)).catch((err) => {
  console.error(String((err as Error)?.message ?? err));
  process.exit(1);
});
