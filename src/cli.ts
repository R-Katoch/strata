#!/usr/bin/env node
import { resolve, dirname, join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { loadConfig, type GraphConfig } from "./config.js";
import { build, saveIndex, loadIndex } from "./build.js";
import { existsOn, whereUsed, blastRadius, refDiff, type Answer } from "./query.js";
import { staleness, type Index } from "./index-model.js";
import { serve } from "./mcp.js";
import { runInit, loadState } from "./init.js";
import {
  findWorktrees, buildTicket, applyTicket, ticketImpact,
  saveTicket, loadTicket, listTickets,
} from "./overlay.js";
import { emitSkills } from "./emit.js";

/**
 * The command line.
 *
 * Verbs are the questions people ask out loud, not the data model. Someone who has never read
 * this file should be able to guess `orggraph blast <table>` and be right; nobody guesses
 * `orggraph query --node table --edge writes`.
 */

const HELP = `orggraph — one index of an organisation's code and data, per branch, with evidence

  Getting started
    orggraph init                     set up from scratch; resumable — run it again to continue

  Keeping it current
    orggraph build [--fetch]          index the repos in graph.yml
    orggraph status                   what is indexed, and how far behind each branch is
    orggraph check                    re-run the golden queries in graph.yml

  Asking
    orggraph blast <table[.col]>      which services would feel a change
    orggraph where-used <table[.col]> every site, ranked by how much a change matters
    orggraph exists-on <table[.col]>  which repos and branches touch it at all
    orggraph diff <repo> <refA> <refB>  what one branch has that the other does not

  In-flight work
    orggraph ticket <id> [--worktree <path>]   build this ticket's version of the graph
    orggraph impact <id>              what the ticket adds to or removes from the estate
    orggraph tickets                  ticket graphs that exist
    (every question above also takes --ticket <id>)

  For agents
    orggraph mcp                      serve the index over MCP stdio
    orggraph skills                   regenerate the Claude skill files and .mcp.json

  Options
    --config <path>   default ./graph.yml
    --ticket <id>     answer against a ticket's version of the graph
    --ref <ref>       restrict to one branch
    --limit <n>       cap a list (default 40)
    --fetch           update remote-tracking refs first (build only)
    --offline         do not ask the remote where refs point (build only)
    --json            machine-readable output
`;

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
function args(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]!);
  return out;
}
function flag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}
/** `rider_attendances.login_time_real` -> table + column. */
function split(spec: string): { table: string; column?: string } {
  const i = spec.indexOf(".");
  return i < 0 ? { table: spec } : { table: spec.slice(0, i), column: spec.slice(i + 1) };
}

/**
 * Printing an answer.
 *
 * Freshness and blind spots print with the result, never behind a flag. Their whole purpose is
 * to reach someone who did not think to ask: "the index is 60 commits behind" is useless as an
 * option and essential as a footer.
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

/**
 * The index a question is answered against.
 *
 * With `--ticket`, the overlay is applied first, so every downstream query answers about the
 * estate as that ticket would leave it. The banner is not decoration: an answer that silently
 * included somebody's uncommitted work would be the most misleading output this tool could
 * produce.
 */
function indexFor(cfg: GraphConfig, ticket: string | undefined, json: boolean): Index {
  const base = loadIndex(cfg);
  if (!ticket) return base;
  const tg = loadTicket(cfg, ticket);
  if (!json) {
    const wt = tg.worktrees.map((w) => `${w.repo}@${w.branch}`).join(", ");
    console.log(`[answering against ${ticket}: ${wt || "no worktrees"}` +
      `${tg.worktrees.some((w) => w.dirty) ? ", including uncommitted work" : ""}]\n`);
    if (tg.baseBuiltAt !== base.builtAt) {
      console.log(`[the base index was rebuilt after this ticket graph was made — ` +
        `re-run \`orggraph ticket ${ticket}\`]\n`);
    }
  }
  return applyTicket(base, tg);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "help" || cmd === "--help") { console.log(HELP); return 0; }

  const configPath = resolve(arg(argv, "config") ?? "graph.yml");
  const json = flag(argv, "json");

  // ------------------------------------------------------------------- init
  if (cmd === "init") {
    const envPath = resolve(arg(argv, "env") ?? join(dirname(configPath), ".env"));
    const st = await runInit({
      configPath, envPath,
      ...(arg(argv, "forge") ? { forge: arg(argv, "forge") as never } : {}),
      ...(arg(argv, "workspace") ? { workspace: arg(argv, "workspace")! } : {}),
      ...(arg(argv, "root") ? { root: arg(argv, "root")! } : {}),
      ...(arg(argv, "organisation") ? { organisation: arg(argv, "organisation")! } : {}),
      ...(arg(argv, "base-url") ? { baseUrl: arg(argv, "base-url")! } : {}),
      ...(args(argv, "select").length ? { select: args(argv, "select") } : {}),
      ...(arg(argv, "since-months") ? { sinceMonths: Number(arg(argv, "since-months")) } : {}),
      ...(arg(argv, "max-refs") ? { maxRefs: Number(arg(argv, "max-refs")) } : {}),
      all: flag(argv, "all"),
      skipCredentials: flag(argv, "skip-credentials"),
      yes: flag(argv, "yes"),
    });
    if (st.phase !== "ready") return 0;

    // Every question is answered — do the work rather than making them run a second command.
    const cfg = loadConfig(configPath);
    console.log(`\nIndexing…`);
    const t0 = Date.now();
    const ix = await build(cfg, { checkRemote: true, fetch: true, onProgress: (l) => console.log(l) });
    saveIndex(cfg, ix);
    console.log(`\n${ix.refs.length} branch(es) across ${new Set(ix.refs.map((r) => r.repo)).size} repo(s) · ` +
      `${ix.usages.length} usages · ${ix.gaps.length} gaps · ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    const root = dirname(configPath);
    const out = emitSkills(cfg, ix, root, configPath);
    console.log(`\nWrote ${out.skills.length} Claude skills:`);
    for (const s of out.skills) console.log(`  ${s}`);
    console.log(`\nWrote ${out.mcpConfig}`);
    console.log(`\nTo use it from Claude Code anywhere:\n\n    ${out.registerCommand}\n`);
    console.log(`Try it:\n\n    orggraph status\n    orggraph blast <table>\n`);
    return 0;
  }

  // Every remaining command needs a config.
  if (!existsSync(configPath)) {
    const st = loadState(configPath);
    console.error(st
      ? `Setup is unfinished (stopped at: ${st.phase}). Run \`orggraph init\` to continue.`
      : `No ${configPath}. Run \`orggraph init\` to create one.`);
    return 2;
  }
  const cfg = loadConfig(configPath);

  // ------------------------------------------------------------------ build
  if (cmd === "build") {
    const only = args(argv, "repo");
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
    // Serves until stdin closes. Nothing but JSON-RPC may reach stdout — progress and errors
    // go to stderr or they corrupt the protocol.
    serve(cfg);
    await new Promise(() => {});
  }

  if (cmd === "skills") {
    const root = dirname(configPath);
    const out = emitSkills(cfg, loadIndex(cfg), root, configPath);
    for (const s of out.skills) console.log(`wrote ${s}`);
    console.log(`wrote ${out.mcpConfig}`);
    console.log(`\n    ${out.registerCommand}`);
    return 0;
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
    const tickets = listTickets(cfg);
    if (tickets.length) console.log(`\n  ticket graphs: ${tickets.join(", ")}`);
    return 0;
  }

  // ----------------------------------------------------------------- ticket
  if (cmd === "ticket") {
    const id = argv[1];
    if (!id || id.startsWith("--")) { console.error("usage: orggraph ticket <id> [--worktree <path>]"); return 2; }
    const base = loadIndex(cfg);
    const all = await findWorktrees(cfg);

    const given = args(argv, "worktree").map((p) => resolve(p));
    let worktrees: Array<{ repo: string; path: string }>;
    if (given.length) {
      worktrees = given.map((path) => {
        // Matched with the same realpath comparison `findWorktrees` uses, so a path typed
        // through a symlink still finds its worktree.
        const hit = all.find((a) => {
          try { return realpathSync(a.path) === realpathSync(path); } catch { return resolve(a.path) === path; }
        });
        if (!hit) throw new Error(`${path} is not a worktree of any repo in ${configPath}`);
        return { repo: hit.repo, path };
      });
    } else {
      // Nothing given: take the worktrees whose branch names this ticket. That is the common
      // case, and it saves typing three paths that are already discoverable.
      const needle = id.toLowerCase();
      worktrees = all.filter((w) => w.branch.toLowerCase().includes(needle))
        .map((w) => ({ repo: w.repo, path: w.path }));
      if (!worktrees.length) {
        console.error(`No worktree has "${id}" in its branch name.`);
        if (all.length) {
          console.error(`\nWorktrees found:`);
          for (const w of all) console.error(`  ${w.repo.padEnd(22)} ${w.branch.padEnd(38)} ${w.path}`);
          console.error(`\nName one explicitly:  orggraph ticket ${id} --worktree <path>`);
        } else {
          console.error(`No worktrees exist under the repos in ${configPath}.`);
        }
        return 2;
      }
    }

    console.error(`building ${id}…`);
    const tg = await buildTicket(cfg, base, id, worktrees, (l) => console.error(l));
    if (!tg.worktrees.length) { console.error(`nothing to overlay`); return 1; }
    const p = saveTicket(cfg, tg);
    console.error(`\n${tg.added.length} fact(s) from ${tg.worktrees.length} worktree(s) · ${p}`);
    console.error(`\n    orggraph impact ${id}`);
    return 0;
  }

  if (cmd === "impact") {
    const id = argv[1];
    if (!id) { console.error("usage: orggraph impact <id>"); return 2; }
    const base = loadIndex(cfg);
    const tg = loadTicket(cfg, id);
    const merged = applyTicket(base, tg);
    const rows = ticketImpact(base, merged, tg);
    if (json) { console.log(JSON.stringify({ ticket: id, worktrees: tg.worktrees, rows }, null, 2)); return 0; }

    console.log(`${id} — ${tg.worktrees.map((w) => `${w.repo}@${w.branch}`).join(", ")}`);
    for (const w of tg.worktrees) {
      if (w.warning) { console.log(`  ${w.repo}: SKIPPED — ${w.warning}`); continue; }
      console.log(`  ${w.repo}: ${w.changed.length} file(s) changed vs ${w.baseRef}` +
        `${w.deleted.length ? `, ${w.deleted.length} deleted` : ""}${w.dirty ? ", uncommitted work included" : ""}`);
    }
    if (!rows.length) {
      console.log(`\nNo change to data dependencies — this branch reads and writes exactly what`);
      console.log(`its base already did. That is a finding, not an error.`);
      return 0;
    }

    const shared = rows.filter((r) => r.alsoTouchedBy.length);
    console.log(`\n${rows.length} change(s) to data dependencies, ` +
      `${shared.length} on columns other services already use:\n`);
    for (const r of rows.slice(0, Number(arg(argv, "limit") ?? 40))) {
      console.log(`  ${r.change === "added" ? "+" : "-"} ${r.kind.padEnd(8)} ${r.table}.${r.column}`);
      console.log(`      ${r.sites.join("  ")}`);
      if (r.alsoTouchedBy.length) {
        console.log(`      also touched by: ${r.alsoTouchedBy.slice(0, 5)
          .map((o) => `${o.repo} (${o.strongest}, ${o.sites})`).join(", ")}`);
      }
    }
    if (shared.length) {
      console.log(`\nThe lines with "also touched by" are the ones to raise before merging —`);
      console.log(`nothing in the pull request diff shows a dependency in another repository.`);
    }
    return 0;
  }

  if (cmd === "tickets") {
    const t = listTickets(cfg);
    if (!t.length) { console.log(`no ticket graphs — make one with \`orggraph ticket <id>\``); return 0; }
    for (const id of t) {
      const tg = loadTicket(cfg, id);
      console.log(`  ${id.padEnd(24)} ${tg.worktrees.map((w) => `${w.repo}@${w.branch}`).join(", ")}` +
        `  (${tg.added.length} facts, built ${tg.builtAt.slice(0, 16).replace("T", " ")})`);
    }
    return 0;
  }

  // --------------------------------------------------------------- questions
  const ix = indexFor(cfg, arg(argv, "ticket"), json);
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

  if (cmd === "check") {
    // Exits non-zero on failure, so a rebuild can be gated on it in CI or a cron.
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

  console.error(`unknown command "${cmd}"\n`);
  console.error(HELP);
  return 2;
}

main().then((c) => process.exit(c)).catch((err) => {
  console.error(String((err as Error)?.message ?? err));
  process.exit(1);
});
