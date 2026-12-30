#!/usr/bin/env node
import { resolve, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { existsSync, realpathSync, readFileSync, writeFileSync, statSync, readdirSync, mkdirSync, rmSync } from "node:fs";
import { loadConfig, findConfigWithSource, rememberConfig } from "./config.js";
import { buildAll, saveIndex, saveGraph, loadIndex, loadGraph, strataVersion } from "./build.js";
import { existsOn, whereUsed, blastRadius, refDiff, callers, symbolsTouching } from "./query.js";
import { staleness } from "./index-model.js";
import { serve } from "./mcp.js";
import { project, build as buildGraphDb, ask as askGraphDb } from "./graphdb.js";
import { affects } from "./affects.js";
import { coverage } from "./coverage.js";
import { addNote, parseKey } from "./notes.js";
import { fetchObserved, compareObserved } from "./observed.js";
import { deployOf, envValue, environments, envDiff, servicesByEnvironment, appDirsOf, syncWarnings, } from "./query-deploy.js";
import { runInit, loadState } from "./init.js";
import { findWorktrees, buildTicket, applyTicket, ticketImpact, saveTicket, loadTicket, listTickets, applyTicketGraph, } from "./overlay.js";
import { emitSkills, emitWorkspace } from "./emit.js";
import { looksLikeCdc, DEBEZIUM_TEMPLATE } from "./pipeline.js";
import { buildUiData } from "./ui.js";
import { projectGraph, neighbours, path as graphPath, findNodes, nodeId } from "./graph-view.js";
import { renderPage } from "./ui-page.js";
import { packExplorer } from "./explorer.js";
import { writeSampleOrg, removeSampleOrg, sampleRepoCount } from "./demo.js";
import { languageOf } from "./languages.js";
import { readDispatch, dispatchFile, loadDispatch } from "./dispatch.js";
import { readCatalog, saveCatalog, loadCatalog, keepPriorTables, envFor, envFile, LIMITS, } from "./catalog.js";
import { endpoints, serviceGraph, endpointCallers, didYouMean, lineage, pipelineSummary, streamGraph, branches } from "./query-api.js";
/**
 * The command line.
 *
 * Verbs are the questions people ask out loud, not the data model. Someone who has never read
 * this file should be able to guess `strata blast <table>` and be right; nobody guesses
 * `strata query --node table --edge writes`.
 */
const HELP = `strata — one index of an organisation's code and data, per branch, with evidence

  Getting started
    strata demo [--dir <path>]      try it on a sample estate — no repos, no credentials
    strata init                     set up from scratch; resumable — run it again to continue

  Keeping it current
    strata build [--fetch] [--fresh]  index the repos in graph.yml (--fresh ignores the cache)
    strata status                   what is indexed, and how far behind each branch is
    strata coverage                 how much of the estate actually mapped, and what did not
    strata notes                    what people know about these things, and what no longer matches
    strata observed [--range 24h]   compare the graph with production's own span metrics
    strata note <key> "<text>"      write one down — survives every rebuild
    strata check                    re-run the golden queries in graph.yml
    strata dispatch [--allow-prod]  read config VALUES that name a route, so a row becomes an edge

  Asking
    strata blast <table[.col]>      which services would feel a change
    strata where-used <table[.col]> every site, ranked by how much a change matters
    strata exists-on <table[.col]>  which repos and branches touch it at all
    strata diff <repo> <refA> <refB>  what one branch has that the other does not
    strata callers <symbol>           who calls a function, transitively
    strata endpoints [--repo R]       every route a service serves
    strata services [--repo R]        which services call which, over HTTP
    strata streams [--repo R]         which services are joined by a Kafka topic
    strata branches <field>           what runs only when a config value is set
    strata affects <table[.column]>   what changes if this stored VALUE changes
    strata endpoint <path>            who calls one route, and what serves it
    strata touches <table[.col]>      which FUNCTIONS touch a column, not just which services
    strata lineage <table>            how data reaches a table — source, topic, consumer, sink
    strata pipeline                   every Kafka topic and warehouse sink found

  Deployment — what each service actually runs with
    strata environments [--all-branches]  every environment, and how many apps each runs
    strata deploy <app> [--env E]     one app's variables, side by side across environments
    strata env <VAR_NAME>             what a variable is set to, wherever it is set
    strata env-diff <envA> <envB>     which apps are on in one environment and not the other

  In-flight work
    strata ticket <id> [--worktree <path>]   build this ticket's version of the graph
    strata impact <id>              what the ticket adds to or removes from the estate
    strata tickets                  ticket graphs that exist
    (every question above also takes --ticket <id>)

  For agents
    strata mcp                      serve the index over MCP stdio
    strata skills                   regenerate the Claude skill files and .mcp.json

  Options
    --config <path>   default: graph.yml here or in a parent, else the last one built
    --ticket <id>     answer against a ticket's version of the graph
    --ref <ref>       restrict to one branch
    --limit <n>       cap a list (default 40)
    --env <path>      dotenv file holding datastore credentials (catalog and dispatch)
    --store <name>    read only this datastore (catalog only, repeatable)
    --allow-prod      permit datastores marked env: prod (catalog only)
    --fetch           update remote-tracking refs first (build only)
    --offline         do not ask the remote where refs point (build only)
    --no-symbols      skip the symbol layer (faster; data facts only)
    --json            machine-readable output
`;
/**
 * A flag given without a value takes the NEXT FLAG'S NAME as its value otherwise.
 *
 * `strata callers foo --depth --ref dev_v1` read `depth` as the string "--ref", which became
 * NaN, which disabled the traversal and answered "nothing calls it" — a confident, wrong
 * answer from a typo. A value that starts with `--` is a missing value, and that is a usage
 * error rather than something to guess at.
 */
class UsageError extends Error {
}
function arg(argv, name) {
    const i = argv.indexOf(`--${name}`);
    if (i < 0)
        return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) {
        throw new UsageError(`--${name} needs a value`);
    }
    return v;
}
function args(argv, name) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] !== `--${name}`)
            continue;
        const v = argv[i + 1];
        if (v === undefined || v.startsWith("--")) {
            throw new UsageError(`--${name} needs a value`);
        }
        out.push(v);
    }
    return out;
}
/**
 * A numeric flag, refused rather than coerced.
 *
 * `Number("all")` is NaN, and every comparison against NaN is false — so a NaN depth silently
 * skipped the whole traversal and a NaN cap silently removed the safety valve. Neither failed
 * loudly; both produced an empty answer that read as a finding.
 */
function num(argv, name) {
    const raw = arg(argv, name);
    if (raw === undefined)
        return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
        throw new UsageError(`--${name} must be a number, not "${raw}"`);
    }
    return n;
}
function flag(argv, name) {
    return argv.includes(`--${name}`);
}
/**
 * The subject a command was given, or a usage error.
 *
 * A missing argument used to fall through as an empty string and answer "nothing found" with
 * exit 0 — so `strata endpoint "$ROUTE"` with an unset variable passed in CI while checking
 * nothing. An empty subject is a usage error, not an empty result.
 */
function requireArg(argv, command, what) {
    const v = argv[1];
    if (v && !v.startsWith("--"))
        return v;
    console.error(`usage: strata ${command} <${what}>`);
    return null;
}
/**
 * Turn what a person typed into a node id.
 *
 * Nobody types `sym:master:repo/path/file.ts:Class.method`. They type `Class.method`, or a
 * column name, or a route. An exact id is used as given; anything else is searched, and an
 * ambiguous match lists the candidates rather than picking one.
 */
function resolveNode(view, text) {
    if (view.nodes.has(text))
        return text;
    for (const prefix of [nodeId.table(text), nodeId.column(text.split(".")[0] ?? "", text.split(".").slice(1).join(".")), nodeId.topic(text), nodeId.service(text)]) {
        if (view.nodes.has(prefix))
            return prefix;
    }
    const found = findNodes(view, text, 12);
    const hits = found.nodes;
    if (!hits.length) {
        console.error(`nothing in the graph matches "${text}".`);
        return null;
    }
    if (hits.length === 1)
        return hits[0].id;
    const exact = hits.filter((h) => h.label.toLowerCase() === text.toLowerCase());
    if (exact.length === 1)
        return exact[0].id;
    // The TRUE total, not the capped list: "matches 12 nodes" when it matches four hundred
    // sends the reader looking for a twelfth that does not distinguish anything.
    console.error(`"${text}" matches ${found.total} node(s) — name one:`);
    for (const h of hits.slice(0, 8))
        console.error(`    ${h.id}   (${h.kind} ${h.label})`);
    if (found.total > 8)
        console.error(`    … and ${found.total - 8} more`);
    return null;
}
/** `rider_attendances.login_time_real` -> table + column. */
function split(spec) {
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
function show(a, lines, json) {
    if (json) {
        console.log(JSON.stringify(a, null, 2));
        return;
    }
    for (const l of lines)
        console.log(l);
    if (a.truncated) {
        const t = a.truncated;
        console.log(t.total !== undefined
            ? `\n  … ${t.total - t.shown} more not shown (of ${t.total})`
            : `\n  … the search stopped at ${t.shown}; how many more there are was never counted` +
                `${t.more ? ` — raise ${t.more} to go further` : ""}`);
    }
    if (a.blindSpots.length) {
        console.log(`\n  not visible to the index:`);
        for (const b of a.blindSpots)
            console.log(`    · ${b}`);
    }
    const stale = a.freshness.filter((f) => !f.includes("is current"));
    if (stale.length) {
        console.log(`\n  currency:`);
        for (const f of [...new Set(stale)].slice(0, 8))
            console.log(`    · ${f}`);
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
function indexFor(cfg, ticket, json) {
    const base = loadIndex(cfg);
    if (!ticket)
        return base;
    const tg = loadTicket(cfg, ticket);
    if (!json) {
        const wt = tg.worktrees.map((w) => `${w.repo}@${w.branch}`).join(", ");
        console.log(`[answering against ${ticket}: ${wt || "no worktrees"}` +
            `${tg.worktrees.some((w) => w.dirty) ? ", including uncommitted work" : ""}]\n`);
        if (tg.baseBuiltAt !== base.builtAt) {
            console.log(`[the base index was rebuilt after this ticket graph was made — ` +
                `re-run \`strata ticket ${ticket}\`]\n`);
        }
    }
    return applyTicket(base, tg);
}
/**
 * Warn when the compiled binary is older than the source it was built from.
 *
 * Every command runs `dist/cli.js`, so an uncompiled edit means the index is built by the
 * PREVIOUS version of the code — silently, with no error and a plausible-looking result. It
 * cost a verification round here: line numbers that had been fixed were still wrong in the
 * index because the fix had never been compiled.
 *
 * A warning rather than a refusal: someone running the dev entry point directly is not stale,
 * and blocking a working command over a timestamp would be worse than the bug.
 */
function warnIfStaleBuild() {
    try {
        const here = fileURLToPath(new URL(".", import.meta.url));
        // Only meaningful when running the COMPILED entry point from a checkout that has src/.
        if (!here.includes("dist"))
            return;
        const srcDir = resolve(here, "..", "src");
        if (!existsSync(srcDir))
            return;
        const builtAt = statSync(resolve(here, "cli.js")).mtimeMs;
        let newest = 0;
        for (const f of readdirSync(srcDir)) {
            if (!f.endsWith(".ts"))
                continue;
            newest = Math.max(newest, statSync(join(srcDir, f)).mtimeMs);
        }
        if (newest > builtAt + 1000) {
            console.error(`[warning: src/ is newer than dist/ — run \`npm run build\`. ` +
                `Until then every command, including \`build\`, runs the previous version of the code.]`);
        }
    }
    catch { /* a missing checkout is not an error; this is a convenience. */ }
}
async function main() {
    warnIfStaleBuild();
    const argv = process.argv.slice(2);
    const cmd = argv[0];
    if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
        console.log(HELP);
        return 0;
    }
    // The first thing anyone types about a tool they have just installed, and it answered
    // "unknown command".
    if (cmd === "--version" || cmd === "-v" || cmd === "version") {
        console.log(strataVersion());
        return 0;
    }
    // `init` is the one command that may CREATE a config, so it falls back to the current
    // directory; everything else searches (see findConfig) and fails with guidance.
    const found = findConfigWithSource(arg(argv, "config"));
    /**
     * init anchors to the directory the person is STANDING IN.
     *
     * The remembered-config fallback and the upward search are right for questions — "blast
     * orders" should hit the estate you built last — and exactly wrong for setup: running init
     * in an empty directory silently resumed whichever estate this machine touched last, asked
     * nothing, and threw the person's answers away. Only an explicit --config overrides cwd.
     */
    const configPath = cmd === "init"
        ? (arg(argv, "config") ? resolve(arg(argv, "config")) : resolve("graph.yml"))
        : found.path;
    const json = flag(argv, "json");
    // ------------------------------------------------------------------- init
    if (cmd === "init") {
        const envPath = resolve(arg(argv, "env") ?? join(dirname(configPath), ".env"));
        const st = await runInit({
            configPath, envPath,
            ...(arg(argv, "forge") ? { forge: arg(argv, "forge") } : {}),
            ...(arg(argv, "workspace") ? { workspace: arg(argv, "workspace") } : {}),
            ...(arg(argv, "root") ? { root: arg(argv, "root") } : {}),
            ...(arg(argv, "organisation") ? { organisation: arg(argv, "organisation") } : {}),
            ...(arg(argv, "base-url") ? { baseUrl: arg(argv, "base-url") } : {}),
            ...(args(argv, "select").length ? { select: args(argv, "select") } : {}),
            ...(num(argv, "since-months") !== undefined ? { sinceMonths: num(argv, "since-months") } : {}),
            ...(num(argv, "max-refs") !== undefined ? { maxRefs: num(argv, "max-refs") } : {}),
            ...(arg(argv, "production") ? { production: arg(argv, "production") } : {}),
            ...(arg(argv, "integration") ? { integration: arg(argv, "integration") } : {}),
            all: flag(argv, "all"),
            skipCredentials: flag(argv, "skip-credentials"),
            yes: flag(argv, "yes"),
        });
        if (st.phase !== "ready")
            return 0;
        // Every question is answered — do the work rather than making them run a second command.
        const cfg = loadConfig(configPath);
        console.log(`\nIndexing…`);
        const t0 = Date.now();
        const { index: ix, graph } = await buildAll(cfg, {
            checkRemote: true, fetch: true, onProgress: (l) => console.log(l),
        });
        saveIndex(cfg, ix);
        saveGraph(cfg, graph);
        rememberConfig(configPath);
        console.log(`\n${ix.refs.length} branch(es) across ${new Set(ix.refs.map((r) => r.repo)).size} repo(s) · ` +
            `${ix.usages.length} usages · ${ix.gaps.length} gaps · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        // The lineage layer needs to know how topics are named, and a new organisation has no
        // reason to know that. Detected from the topics actually found rather than asked about,
        // and stated plainly so it can be corrected.
        if (!cfg.patterns.cdcTopic && looksLikeCdc(graph.topics)) {
            const text = readFileSync(configPath, "utf8");
            writeFileSync(configPath, text.replace(/^patterns:$/m, `patterns:\n  # Detected: most topic names have three dot-separated parts, which is the\n` +
                `  # change-data-capture shape. This is what links a warehouse table back to the source\n` +
                `  # table it mirrors — the connection exists in no codebase, only in the topic name.\n` +
                `  cdcTopic: "${DEBEZIUM_TEMPLATE}"`));
            console.log(`\nTopic names look like change-data-capture — set cdcTopic in ${configPath}.`);
            console.log(`Re-indexing so warehouse tables trace back to their source…`);
            const again = await buildAll(loadConfig(configPath), { checkRemote: false });
            saveIndex(loadConfig(configPath), again.index);
            saveGraph(loadConfig(configPath), again.graph);
            console.log(`  ${again.graph.topics.filter((t) => t.source).length} topic(s) now decode to a source table.`);
        }
        const root = dirname(configPath);
        const workspace = emitWorkspace(root, cfg.organisation, configPath);
        if (workspace.length) {
            console.log(`\nWrote ${workspace.length} file(s) so this graph can be maintained without me:`);
            for (const f of workspace)
                console.log(`  ${f}`);
        }
        const out = emitSkills(cfg, ix, root, configPath);
        console.log(`\nWrote ${out.skills.length} Claude skills:`);
        for (const s of out.skills)
            console.log(`  ${s}`);
        if (out.kept?.length) {
            console.log(`\nLeft alone — these carry your edits, so they were not overwritten:`);
            for (const k of out.kept)
                console.log(`  ${k}`);
        }
        console.log(`\nWrote ${out.mcpConfig}`);
        console.log(`\nTo use it from Claude Code anywhere:\n\n    ${out.registerCommand}\n`);
        console.log(`Try it:\n\n    strata status\n    strata blast <table>\n`);
        return 0;
    }
    if (cmd === "demo") {
        /**
         * Prove the whole tool works, on something that is not the reader's own code.
         *
         * The first honest answer to "does this do anything?" used to be "clone thirty
         * repositories and find out". This writes a small estate, indexes it, asks it the
         * questions the tool exists for, and CHECKS the answers — so a silent install failure
         * cannot pass for a successful demo.
         */
        const root = resolve(arg(argv, "dir") ?? join(tmpdir(), "strata-demo"));
        if (flag(argv, "clean")) {
            removeSampleOrg(root);
            rmSync(join(root, ".strata"), { recursive: true, force: true });
            rmSync(join(root, "graph.yml"), { force: true });
            console.log(`removed the sample estate under ${root}`);
            return 0;
        }
        mkdirSync(root, { recursive: true });
        // Counted, not written down: the estate has grown twice and the sentence said "three"
        // both times. A tour that misdescribes the thing in front of you is worse than no tour.
        console.log(`A sample estate — ${sampleRepoCount()} repositories, no credentials, ` +
            `nothing to configure.\n`);
        const repos = writeSampleOrg(root);
        for (const r of repos)
            console.log(`  wrote ${r}`);
        const cfgPath = join(root, "graph.yml");
        await runInit({
            configPath: cfgPath, envPath: join(root, ".env"),
            forge: "local", root, organisation: "Sample",
            production: "master|main", integration: "develop|dev",
            all: true, yes: true, skipCredentials: true,
        });
        const cfg2 = loadConfig(cfgPath);
        // Offline and without asking a remote: the sample estate has no remote, and a demo that
        // needs the network is not a demo of this tool.
        const built = await buildAll(cfg2, { checkRemote: false, fetch: false });
        saveIndex(cfg2, built.index);
        saveGraph(cfg2, built.graph);
        const ix2 = built.index, g2 = built.graph;
        console.log(`\nIndexed ${ix2.usages.length} data fact(s) across ${ix2.refs.length} branch(es).\n`);
        // Each of these is a different layer: SQL, an ORM, a .sql file, HTTP between services.
        const tour = [
            ["Which services would feel a change to `stock`?",
                blastRadius(ix2, "stock").result.map((r) => `  ${r.repo.padEnd(16)} ${r.strongest}  ${r.sites} site(s)`)],
            ["Who writes `holds.sku`, and from which function?",
                whereUsed(ix2, "holds", "sku", { limit: 4 }).result.map((u) => `  ${u.kind.padEnd(9)} ${u.where}${u.symbol ? `  in ${u.symbol.slice(u.symbol.lastIndexOf(":") + 1)}` : ""}`)],
            ["Which columns does the ORM touch, with no SQL string anywhere?",
                whereUsed(ix2, "stock", undefined, { limit: 60 }).result
                    .filter((u) => /replenish\.service/.test(u.where))
                    .map((u) => `  ${u.kind.padEnd(9)} ${u.column.padEnd(14)} ${u.where}` +
                    `${u.symbol ? `  in ${u.symbol.slice(u.symbol.lastIndexOf(":") + 1)}` : ""}`)],
            ["Which service calls which, over HTTP?",
                serviceGraph(g2).result.map((e) => `  ${e.from} → ${e.to}   ${e.routes.length} route(s)`)],
            // The deployment layer last, because it is the one nothing else can do: it answers a
            // question about the CLUSTER from the repositories, and it is what turns
            // `process.env.HOLD_TOPIC` from a dead end into a topic name per environment.
            ["The code says `process.env.HOLD_TOPIC`. What does it actually carry?",
                envValue(ix2, "HOLD_TOPIC").result.map((r) => `  ${r.environment.padEnd(10)} ${r.name} = ${r.value ?? `? ${r.unresolved}`}`)],
            ["Which apps run in prod but not dev, or the other way round?",
                (() => {
                    const d = envDiff(ix2, "dev", "prod").result;
                    return [
                        ...d.onlyOnA.map((x) => `  only in dev    ${x}`),
                        ...d.onlyOnB.map((x) => `  only in prod   ${x}`),
                        `  in both        ${d.both} app(s)`,
                    ];
                })()],
            ["Which languages did it read, and what did each contribute?",
                (() => {
                    // Grouped by LANGUAGE, not by extension: .ts and .js are one language, and
                    // listing it twice reads as a bug in the thing that is meant to be authoritative.
                    const by = new Map();
                    for (const u of ix2.usages) {
                        const ext = u.evidence.path.slice(u.evidence.path.lastIndexOf("."));
                        const name = languageOf(`x${ext}`)?.name ?? ext;
                        const e = by.get(name) ?? { files: new Set(), facts: 0 };
                        e.files.add(u.evidence.path);
                        e.facts++;
                        by.set(name, e);
                    }
                    return [...by.entries()]
                        .sort((a, b) => b[1].facts - a[1].facts)
                        .map(([name, e]) => `  ${name.padEnd(22)} ${String(e.facts).padStart(3)} fact(s) in ${e.files.size} file(s)`);
                })()],
        ];
        for (const [question, lines] of tour) {
            console.log(question);
            console.log(lines.length ? lines.join("\n") : "  (nothing — see the gaps below)");
            console.log();
        }
        // A demo that cannot tell success from failure is a screenshot, not a test.
        const failures = [];
        if (!blastRadius(ix2, "stock").result.some((r) => r.repo === "replenishment")) {
            failures.push("the ORM layer found nothing — `stock` should be touched by replenishment");
        }
        if (!whereUsed(ix2, "holds", "sku").result.some((u) => (u.symbol ?? "").includes("createHold"))) {
            failures.push("facts were not attributed to a function — `holds.sku` should be inside createHold");
        }
        if (!serviceGraph(g2).result.some((e) => e.from === "checkout-api" && e.to === "inventory-svc")) {
            failures.push("the HTTP link between the two services was not found");
        }
        if (!ix2.usages.some((u) => u.evidence.path.endsWith(".sql"))) {
            failures.push("the .sql report file contributed nothing");
        }
        // A second and third language, read without a compiler. An organisation whose code is
        // not TypeScript needs to see that before it trusts any of this.
        for (const [lang, table, ext] of [["Java", "payouts", ".java"], ["Go", "ledger_entries", ".go"]]) {
            const hit = ix2.usages.some((u) => u.table === table && u.evidence.path.endsWith(ext));
            if (!hit)
                failures.push(`${lang} was not read — ${table} should be touched from a ${ext} file`);
            const named = ix2.usages.some((u) => u.table === table && u.symbol);
            if (hit && !named)
                failures.push(`${lang} facts were not attributed to the method that holds them`);
        }
        if (failures.length) {
            console.log(`This install is NOT working correctly:`);
            for (const f of failures)
                console.log(`  · ${f}`);
            return 1;
        }
        const page = resolve(root, ".strata", "graph.html");
        mkdirSync(dirname(page), { recursive: true });
        writeFileSync(page, renderPage(buildUiData(ix2, g2, strataVersion()), packExplorer(ix2, g2, [], cfg2.patterns.deployAliases ?? {})));
        console.log(`Every layer answered: SQL, an ORM, a .sql file, a call between services, ` +
            `three languages — one read without a compiler — and the deployment that says what ` +
            `the configuration IS in each environment.\n`);
        console.log(`Open the graph:   ${page}`);
        console.log(`Ask it yourself:  strata blast stock --config ${cfgPath}`);
        console.log(`Point it at YOUR code:\n    cd <your repos> && strata init\n`);
        console.log(`Tidy up:          strata demo --clean${arg(argv, "dir") ? ` --dir ${root}` : ""}`);
        return 0;
    }
    // Every remaining command needs a config.
    if (!configPath || !existsSync(configPath)) {
        const st = loadState(configPath);
        console.error(st
            ? `Setup is unfinished (stopped at: ${st.phase}). Run \`strata init\` to continue.`
            : `No graph.yml found here, in any parent directory, or remembered from a previous run.\n` +
                `Run \`strata init\` to create one, or point at an existing one with --config.`);
        return 2;
    }
    const cfg = loadConfig(configPath);
    // Say WHICH organisation is answering when the config was not found from here.
    //
    // The remembered config is a convenience that becomes a hazard the moment someone works on
    // more than one estate: standing in an unrelated directory, every question is silently
    // answered about whichever organisation was indexed last. Naming it costs one line and
    // makes a wrong answer impossible to mistake for a right one.
    if (found.source === "remembered" && !json && cmd !== "mcp") {
        console.error(`[${cfg.organisation} — using the last config built on this machine: ${configPath}]`);
    }
    // ------------------------------------------------------------------ build
    if (cmd === "build") {
        if (!cfg.repos.length) {
            console.error(`${configPath} lists no repos — nothing to index. Run \`strata init\`, or add`);
            console.error(`a \`repos:\` entry with the branches to index.`);
            return 2;
        }
        const only = args(argv, "repo");
        console.error(`building ${cfg.organisation}…`);
        const t0 = Date.now();
        const { index: ix, graph } = await buildAll(cfg, {
            only, checkRemote: !flag(argv, "offline"), fetch: flag(argv, "fetch"),
            fresh: flag(argv, "fresh"),
            symbols: !flag(argv, "no-symbols"),
            onProgress: (l) => console.error(l),
        });
        const file = saveIndex(cfg, ix);
        rememberConfig(configPath);
        if (!flag(argv, "no-symbols")) {
            saveGraph(cfg, graph);
            const cov = Object.entries(graph.coverage)
                .sort((a, b) => b[1].files - a[1].files).slice(0, 5)
                // An extension with no symbol extractor is not a failure to parse — saying "0/310"
                // for SQL reads as 310 unread files when every one of them was read for its tables.
                .map(([ext, c]) => c.claimsSymbols
                ? `${ext} ${c.parsed}/${c.files}`
                : `${ext} ${c.files} read for data only`).join(", ");
            const c = graph.calls;
            console.error(`${graph.nodes.length} symbols · ${graph.edges.length} edges · parsed ${cov}`);
            console.error(`calls: ${c.resolved} resolved (${c.crossRepo} across repos), ` +
                `${c.ambiguous} ambiguous (a real blind spot), ` +
                `${c.unknownReceiver ?? 0} with a receiver nothing identified (usually a logger or a ` +
                `framework object), ${c.shadowed ?? 0} to a name the calling file binds itself, ` +
                `${c.external} external (libraries and builtins — expected)`);
        }
        console.error(`\n${ix.refs.length} ref(s) across ${new Set(ix.refs.map((r) => r.repo)).size} repo(s) · ` +
            `${ix.usages.length} usages · ${ix.gaps.length} gaps · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        if (ix.missing.length) {
            console.error(`\nconfigured but not found (${ix.missing.length}):`);
            for (const m of ix.missing.slice(0, 10))
                console.error(`  · ${m.repo}@${m.ref}`);
        }
        if (ix.empty.length) {
            console.error(`\nindexed but EMPTY (${ix.empty.length}) — these answer every question with nothing:`);
            for (const e of ix.empty.slice(0, 10))
                console.error(`  · ${e.repo}@${e.ref}: ${e.why}`);
        }
        console.error(`\nindex: ${file}`);
        return 0;
    }
    if (cmd === "mcp") {
        // Serves until stdin closes. Nothing but JSON-RPC may reach stdout — progress and errors
        // go to stderr or they corrupt the protocol.
        serve(cfg);
        await new Promise(() => { });
    }
    if (cmd === "skills") {
        const root = dirname(configPath);
        const out = emitSkills(cfg, loadIndex(cfg), root, configPath);
        for (const s of out.skills)
            console.log(`wrote ${s}`);
        for (const k of out.kept ?? [])
            console.log(`kept  ${k}  (your edits — not overwritten)`);
        console.log(`wrote ${out.mcpConfig}`);
        console.log(`\n    ${out.registerCommand}`);
        return 0;
    }
    if (cmd === "catalog") {
        if (!cfg.datastores.length) {
            console.error(`No datastores in ${configPath}. Add them under \`datastores:\` with a`);
            console.error(`\`urlEnv\` naming the variable in .env that holds each connection string.`);
            return 2;
        }
        console.error(`reading catalogs… (read-only sessions, ${LIMITS.statementMs / 1000}s statement ` +
            `timeout, production skipped unless --allow-prod)`);
        // `--env` names the file to read credentials from, because the one that holds them is
        // often not beside graph.yml — and relying on the shell to source it means one unquoted
        // character aborts the load silently, taking every variable after it.
        const cat = await readCatalog(cfg, {
            env: {
                ...envFor(configPath, cfg.envFile),
                ...(arg(argv, "env") ? envFile(resolve(arg(argv, "env"))) : {}),
                ...process.env,
            },
            only: args(argv, "store"),
            allowProd: flag(argv, "allow-prod"),
            onProgress: (l) => console.error(l),
        });
        // A store this run could not reach keeps what the last good read learned, marked stale.
        // Deleting it would silently drop every column attribution the schema was settling.
        const attempted = new Set(Object.keys(cat.stores));
        const merged = keepPriorTables(cat, loadCatalog(cfg));
        const f = saveCatalog(cfg, merged);
        const ok = Object.values(merged.stores).filter((s) => !s.error).length;
        const stale = Object.entries(merged.stores).filter((e) => e[1].staleSince);
        console.error(`\n${ok}/${Object.keys(merged.stores).length} datastore(s) read · ${f}`);
        // Not asked for and could not be reached are different facts, and only one of them is a
        // problem. Reporting a `--store` run's untouched stores as unreachable reads as breakage.
        const unread = stale.filter((e) => !attempted.has(e[0]));
        const failed = stale.filter((e) => attempted.has(e[0]));
        if (failed.length) {
            console.error(`${failed.length} kept the schema from an earlier read because this run ` +
                `could not reach them: ` +
                failed.map((e) => `${e[0]} (${e[1].staleSince.slice(0, 10)})`).join(", "));
        }
        if (unread.length) {
            console.error(`${unread.length} were not read this run and keep the schema they had: ` +
                unread.map((e) => e[0]).join(", "));
        }
        console.error(`\nRe-run \`strata build\` to apply it — the schema settles column ambiguity.`);
        return 0;
    }
    if (cmd === "find" || cmd === "node" || cmd === "path") {
        const limit = num(argv, "limit") ?? 20;
        const ix = loadIndex(cfg);
        const view = projectGraph(ix, loadGraph(cfg), loadDispatch(cfg));
        if (cmd === "find") {
            if (!requireArg(argv, "find", "text"))
                return 2;
            const found = findNodes(view, argv[1], limit);
            const hits = found.nodes;
            if (json) {
                console.log(JSON.stringify(found, null, 2));
                return 0;
            }
            if (!hits.length) {
                console.log(`nothing in the graph matches "${argv[1]}".`);
                return 0;
            }
            console.log(found.total > hits.length
                ? `${found.total} node(s) match, showing ${hits.length} — raise --limit or narrow the text:`
                : `${hits.length} node(s):`);
            for (const n of hits) {
                console.log(`  ${n.kind.padEnd(10)} ${n.label}`);
                console.log(`             ${n.id}${n.file ? `   ${n.repo}/${n.file}:${n.line}` : ""}`);
            }
            return 0;
        }
        if (cmd === "node") {
            if (!requireArg(argv, "node", "node-id"))
                return 2;
            const id = resolveNode(view, argv[1]);
            if (!id)
                return 2;
            const n = view.nodes.get(id);
            const { outgoing, incoming } = neighbours(view, id);
            if (json) {
                console.log(JSON.stringify({ node: n, outgoing, incoming }, null, 2));
                return 0;
            }
            console.log(`${n.kind}  ${n.label}`);
            if (n.file)
                console.log(`  ${n.repo}/${n.file}:${n.line}  @${n.ref}`);
            console.log(`  ${n.id}`);
            const show = (title, edges, other) => {
                if (!edges.length)
                    return;
                console.log(`\n${title} (${edges.length}):`);
                const by = new Map();
                for (const e of edges) {
                    const list = by.get(e.kind) ?? [];
                    const o = view.nodes.get(other(e));
                    if (o)
                        list.push(`${o.label}${o.repo && o.repo !== n.repo ? `  [${o.repo}]` : ""}`);
                    by.set(e.kind, list);
                }
                for (const [kind, labels] of [...by.entries()].sort()) {
                    const uniq = [...new Set(labels)];
                    console.log(`  ${kind.padEnd(11)} ${uniq.slice(0, limit).join(", ")}` +
                        (uniq.length > limit ? `  … +${uniq.length - limit}` : ""));
                }
            };
            show("reaches", outgoing, (e) => e.to);
            show("reached by", incoming, (e) => e.from);
            return 0;
        }
        const [, a, b] = argv;
        if (!a || !b) {
            console.error("usage: strata path <from> <to>");
            return 2;
        }
        const fromId = resolveNode(view, a), toId = resolveNode(view, b);
        if (!fromId || !toId)
            return 2;
        const chain = graphPath(view, fromId, toId, num(argv, "hops") ?? 6, flag(argv, "through-services"));
        if (json) {
            console.log(JSON.stringify(chain, null, 2));
            return 0;
        }
        if (!chain) {
            console.log(`no path of ${arg(argv, "hops") ?? 6} hops or fewer connects them.`);
            console.log(`That is not proof they are unrelated — an unresolved call or a runtime-built`);
            console.log(`URL breaks a chain, and both are counted in \`strata status\`.`);
            console.log(`\nPaths through the repository they share are excluded, because every pair in`);
            console.log(`one repo is connected that way. Add --through-services to allow them.`);
            return 0;
        }
        console.log(`${view.nodes.get(fromId).label} → ${view.nodes.get(toId).label}  (${chain.length} hop(s))`);
        let cur = fromId;
        for (const e of chain) {
            const next = e.from === cur ? e.to : e.from;
            const backwards = e.from !== cur;
            const node = view.nodes.get(next);
            console.log(`  ${backwards ? "←" : "→"} ${e.kind.padEnd(10)} ${node.label}` +
                `${node.repo ? `  [${node.repo}]` : ""}${e.where ? `\n       ${e.where}` : ""}`);
            cur = next;
        }
        return 0;
    }
    if (cmd === "ui") {
        const ix = loadIndex(cfg);
        const g = loadGraph(cfg);
        const version = (() => {
            try {
                const pkg = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "package.json");
                return JSON.parse(readFileSync(pkg, "utf8")).version ?? "unknown";
            }
            catch {
                return "unknown";
            }
        })();
        const out = resolve(arg(argv, "out") ?? join(resolve(cfg.root, cfg.out), "graph.html"));
        // Dispatch edges when they have been read; the page is the same without them.
        const pack = g ? packExplorer(ix, g, loadDispatch(cfg), cfg.patterns.deployAliases ?? {}) : null;
        const html = renderPage(buildUiData(ix, g, version), pack);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, html);
        console.log(`${out}  (${Math.round(html.length / 1024)}kB)`);
        if (pack) {
            console.log(`  explorer: ${pack.nodes.toLocaleString()} nodes, ` +
                `${pack.edges.toLocaleString()} edges ` +
                `(${Math.round(pack.rawBytes / 1024)}kB packed to ${Math.round(pack.packedBytes / 1024)}kB)`);
            console.log(`  ${pack.regions} named region(s) and ${pack.flows} flow(s), so the graph ` +
                `opens on something rather than an empty canvas`);
            if (pack.dropped) {
                console.log(`  ${pack.dropped.toLocaleString()} unreferenced constants left out of the page ` +
                    `so search stays usable; the index still has them.`);
            }
        }
        console.log(`\nOne file, no server and no network — open it, send it, or put it behind a link.`);
        if (!g)
            console.log(`No symbol layer in this index, so the service map is empty. Run \`strata build\`.`);
        return 0;
    }
    if (cmd === "dispatch") {
        /**
         * The one link the code alone cannot make.
         *
         * A dispatcher calls whatever its configuration says — `axios.request({ url: options.url })`
         * — so the target is a value in a row, not a name in a file. Reading those values turns
         * each row into a real edge, and "which config calls this endpoint" becomes answerable.
         */
        const cfgD = loadConfig(configPath);
        const cat = loadCatalog(cfgD);
        if (!cat) {
            console.error(`no catalog yet — run \`strata catalog\` first, which reads the schema.`);
            return 1;
        }
        const gD = loadGraph(cfgD);
        if (!gD) {
            console.error(`no symbol layer — run \`strata build\` first.`);
            return 1;
        }
        const res = await readDispatch(cfgD, cat, gD, {
            // The same places the schema reader looks, in the same order — a command that cannot
            // find the credentials its sibling just used is a confusing kind of broken.
            env: {
                ...envFor(configPath, cfg.envFile),
                ...(arg(argv, "env") ? envFile(resolve(arg(argv, "env"))) : {}),
                ...process.env,
            },
            allowProd: flag(argv, "allow-prod"),
            ...(args(argv, "store").length ? { only: args(argv, "store") } : {}),
            onProgress: (l) => console.log(l),
        });
        writeFileSync(dispatchFile(cfgD), JSON.stringify(res, null, 2));
        const byEndpoint = new Map();
        for (const e of res.edges) {
            const k = `${(e.methods ?? []).join("/")} ${e.path}  [${e.repo}]`;
            (byEndpoint.get(k) ?? byEndpoint.set(k, []).get(k)).push(e);
        }
        console.log();
        if (!byEndpoint.size) {
            console.log(`No configuration value named a route this index serves.`);
        }
        else {
            console.log(`${res.edges.length} configuration value(s) name a route this index serves:\n`);
            for (const [route, rows] of byEndpoint) {
                console.log(`  ${route}`);
                for (const r of rows.slice(0, 4)) {
                    console.log(`      called from ${r.table}.${r.column} = ${JSON.stringify(r.value).slice(0, 70)}`);
                }
                if (rows.length > 4)
                    console.log(`      and ${rows.length - 4} more row(s)`);
            }
        }
        // What was LOOKED at matters as much as what was found: an empty answer from a column
        // nobody asked about is a different thing from one that was read and held nothing.
        const asked = res.looked.length, withValues = res.looked.filter((l) => l.values > 0).length;
        console.log(`\n  ${asked} column(s) asked, ${withValues} held values, ` +
            `${res.looked.filter((l) => l.error).length} could not be read`);
        for (const s2 of res.skipped)
            console.log(`  · ${s2}`);
        console.log(`\n  ${dispatchFile(cfgD)}`);
        return 0;
    }
    if (cmd === "status") {
        const ix = loadIndex(cfg);
        if (json) {
            console.log(JSON.stringify(ix.refs, null, 2));
            return 0;
        }
        console.log(`${ix.organisation} · built ${ix.builtAt}`);
        console.log(`${ix.usages.length} usages · ${ix.gaps.length} known gaps\n`);
        for (const r of ix.refs)
            console.log(`  ${staleness(ix, r.repo, r.ref)}  (${r.files} files)`);
        if (ix.missing.length) {
            console.log(`\n  configured but absent:`);
            for (const m of ix.missing)
                console.log(`    · ${m.repo}@${m.ref}`);
        }
        if (ix.empty?.length) {
            console.log(`\n  indexed but EMPTY — answers every question with nothing:`);
            for (const e of ix.empty)
                console.log(`    · ${e.repo}@${e.ref}`);
        }
        // The tool and the graph have different owners and therefore drift. A graph built by an
        // older strata can be missing a whole layer while looking complete, so say so rather than
        // letting someone wonder why a query returns nothing.
        const built = ix.generator?.version;
        const running = strataVersion();
        if (built && running !== "unknown" && built !== running) {
            console.log(`\n  built by strata ${built}; you are running ${running}` +
                `\n  — rebuild with \`strata build\` so the index has everything this version can read`);
        }
        // The deployment layer is reported whether or not it exists. An estate with a deploy
        // repo it never indexed looks identical to one with no deploy repo at all, and that is
        // the difference between "configuration is not traceable here" and "you missed a repo".
        if (ix.deploy) {
            const d = ix.deploy;
            const envs = [...new Set(d.environments.map((e) => e.name))];
            const unresolved = d.resolved.filter((r) => r.value === undefined).length;
            console.log(`\n  deployment: ${d.workloads.length} workload(s) across ` +
                `${envs.length} environment(s) — ${envs.join(", ")}`);
            console.log(`    ${d.resolved.length} variable setting(s) read` +
                (unresolved ? `, ${unresolved} that the templates do not resolve` : ``));
            // The deployment knows what the cluster runs. Anything it runs from a repository that
            // is not indexed is a hole in the graph that nothing else can measure.
            const covered = servicesByEnvironment(ix, appDirsOf(loadGraph(cfg)), cfg.patterns.deployAliases ?? {});
            for (const b of covered.blindSpots)
                console.log(`    ${b}`);
            // One line here, not one per environment: `status` is a summary, and the per-answer
            // warning is where the detail belongs.
            const sync = syncWarnings(ix);
            if (sync.length) {
                const names = [...new Set(ix.deploy.environments
                        .filter((e) => e.targetRevision && e.targetRevision !== e.ref)
                        .map((e) => `${e.name} -> ${e.targetRevision}`))];
                console.log(`    ${sync.length} environment(s) sync from a branch this index did not ` +
                    `read, so their values are another branch's: ${names.slice(0, 6).join(", ")}` +
                    `${names.length > 6 ? `, and ${names.length - 6} more` : ""}`);
            }
        }
        else {
            console.log(`\n  no deployment layer — nothing indexed describes what a service runs ` +
                `with, so every \`process.env.X\` is a dead end. Add the repo that holds the Helm ` +
                `charts, Kustomize overlays or Compose files to graph.yml.`);
        }
        const cat = loadCatalog(cfg);
        if (cat) {
            console.log(`\n  catalog read ${cat.readAt.slice(0, 16).replace("T", " ")}:`);
            for (const [name, st] of Object.entries(cat.stores)) {
                console.log(`    ${name} (${st.engine}/${st.env}): ` +
                    (st.error && !st.tables.length ? `UNREADABLE — ${st.error}`
                        : st.staleSince
                            ? `${st.tables.length} tables, LAST READ ${st.staleSince.slice(0, 10)} — the ` +
                                `latest attempt failed (${st.error ?? "unknown"}), so this schema is old`
                            : `${st.tables.length} tables`));
            }
        }
        else {
            console.log(`\n  no catalog read — \`strata catalog\` resolves ambiguous columns`);
        }
        const tickets = listTickets(cfg);
        if (tickets.length)
            console.log(`\n  ticket graphs: ${tickets.join(", ")}`);
        return 0;
    }
    // ----------------------------------------------------------------- ticket
    if (cmd === "ticket") {
        const id = argv[1];
        if (!id || id.startsWith("--")) {
            console.error("usage: strata ticket <id> [--worktree <path>]");
            return 2;
        }
        const base = loadIndex(cfg);
        const all = await findWorktrees(cfg);
        const given = args(argv, "worktree").map((p) => resolve(p));
        let worktrees;
        if (given.length) {
            worktrees = given.map((path) => {
                // Matched with the same realpath comparison `findWorktrees` uses, so a path typed
                // through a symlink still finds its worktree.
                const hit = all.find((a) => {
                    try {
                        return realpathSync(a.path) === realpathSync(path);
                    }
                    catch {
                        return resolve(a.path) === path;
                    }
                });
                if (!hit)
                    throw new Error(`${path} is not a worktree of any repo in ${configPath}`);
                return { repo: hit.repo, path };
            });
        }
        else {
            // Nothing given: take the worktrees whose branch names this ticket. That is the common
            // case, and it saves typing three paths that are already discoverable.
            const needle = id.toLowerCase();
            worktrees = all.filter((w) => w.branch.toLowerCase().includes(needle))
                .map((w) => ({ repo: w.repo, path: w.path }));
            if (!worktrees.length) {
                console.error(`No worktree has "${id}" in its branch name.`);
                if (all.length) {
                    console.error(`\nWorktrees found:`);
                    for (const w of all)
                        console.error(`  ${w.repo.padEnd(22)} ${w.branch.padEnd(38)} ${w.path}`);
                    console.error(`\nName one explicitly:  strata ticket ${id} --worktree <path>`);
                }
                else {
                    console.error(`No worktrees exist under the repos in ${configPath}.`);
                }
                return 2;
            }
        }
        console.error(`building ${id}…`);
        const tg = await buildTicket(cfg, base, id, worktrees, (l) => console.error(l));
        if (!tg.worktrees.length) {
            console.error(`nothing to overlay`);
            return 1;
        }
        const p = saveTicket(cfg, tg);
        console.error(`\n${tg.added.length} fact(s) from ${tg.worktrees.length} worktree(s) · ${p}`);
        console.error(`\n    strata impact ${id}`);
        return 0;
    }
    if (cmd === "impact") {
        const id = argv[1];
        if (!id) {
            console.error("usage: strata impact <id>");
            return 2;
        }
        const base = loadIndex(cfg);
        const tg = loadTicket(cfg, id);
        const merged = applyTicket(base, tg);
        const rows = ticketImpact(base, merged, tg);
        if (json) {
            console.log(JSON.stringify({ ticket: id, worktrees: tg.worktrees, rows }, null, 2));
            return 0;
        }
        console.log(`${id} — ${tg.worktrees.map((w) => `${w.repo}@${w.branch}`).join(", ")}`);
        for (const w of tg.worktrees) {
            if (w.warning) {
                console.log(`  ${w.repo}: SKIPPED — ${w.warning}`);
                continue;
            }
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
        for (const r of rows.slice(0, num(argv, "limit") ?? 40)) {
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
        if (!t.length) {
            console.log(`no ticket graphs — make one with \`strata ticket <id>\``);
            return 0;
        }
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
    const limit = num(argv, "limit") ?? 40;
    if (cmd === "exists-on") {
        const subject = requireArg(argv, "exists-on", "table[.column]");
        if (!subject)
            return 2;
        const { table, column } = split(subject);
        const a = existsOn(ix, table, column);
        const lines = a.result.length
            ? [`${argv[1]} is touched by:`, ...a.result.map((r) => `  ${r.repo} @ ${r.ref}  [${r.kinds.join(", ")}]  ${r.count} site(s)`)]
            : [`${argv[1]}: no usage found in any indexed ref.`,
                `  This is NOT proof it is unused — check the currency and blind spots below.`];
        if (!a.result.length) {
            const g = loadGraph(cfg);
            if (g)
                a.blindSpots.unshift(...didYouMean(g, column ?? table));
        }
        show(a, lines, json);
        return 0;
    }
    if (cmd === "where-used") {
        const subject = requireArg(argv, "where-used", "table[.column]");
        if (!subject)
            return 2;
        const { table, column } = split(subject);
        const a = whereUsed(ix, table, column, { ...(ref ? { ref } : {}), limit });
        show(a, [
            `${argv[1]} — ${a.truncated?.total ?? a.result.length} site(s), strongest first:`,
            ...a.result.map((s) => `  ${s.kind.padEnd(8)} ${s.column.padEnd(22)} ${s.where}` +
                `${s.symbol ? `  in ${s.symbol.slice(s.symbol.lastIndexOf(":") + 1)}` : ""}  @${s.ref}`),
        ], json);
        return 0;
    }
    if (cmd === "blast") {
        const subject = requireArg(argv, "blast", "table[.column]");
        if (!subject)
            return 2;
        const { table, column } = split(subject);
        const a = blastRadius(ix, table, column, ref ? { ref } : {});
        // An empty data answer is the moment to check the other layers: the term may be a
        // function or a route, and the asker had no way to know which.
        if (!a.result.length) {
            const g = loadGraph(cfg);
            if (g)
                a.blindSpots.unshift(...didYouMean(g, column ?? table));
        }
        show(a, a.result.length
            ? [
                `changing ${argv[1]} would be felt by:`,
                ...a.result.map((r) => `  ${r.repo.padEnd(22)} ${r.strongest.padEnd(8)} ${r.sites} site(s)  [${r.refs.join(", ")}]`),
            ]
            // A header with nothing under it reads as "nothing depends on this", which is a
            // different claim from "nothing indexed mentions it" — and only one of them is true.
            : [`Nothing indexed touches ${argv[1]}. That is not the same as nothing using it: ` +
                    `it may live in a repo or a branch this index does not cover.`], json);
        return 0;
    }
    if (cmd === "diff") {
        const [, repo, a1, b1] = argv;
        if (!repo || !a1 || !b1) {
            console.error("usage: strata diff <repo> <refA> <refB>");
            return 2;
        }
        const a = refDiff(ix, repo, a1, b1);
        show(a, [
            `${repo}: only on ${a1} (${a.result.onlyOnA.length}):`,
            ...cut(a.result.onlyOnA.map((x) => `  ${x}`), limit, "column(s)"),
            ``,
            `${repo}: only on ${b1} (${a.result.onlyOnB.length}):`,
            ...cut(a.result.onlyOnB.map((x) => `  ${x}`), limit, "column(s)"),
        ], json);
        return 0;
    }
    if (cmd === "callers" || cmd === "touches") {
        const baseGraph = loadGraph(cfg);
        const tkt = arg(argv, "ticket");
        const g = baseGraph && tkt ? applyTicketGraph(baseGraph, loadTicket(cfg, tkt)) : baseGraph;
        if (!g) {
            console.error(`No symbol layer. Run \`strata build\` without --no-symbols.`);
            return 2;
        }
        if (cmd === "callers") {
            if (!requireArg(argv, "callers", "symbol"))
                return 2;
            const a = callers(g, argv[1], {
                ...(ref ? { ref } : {}), maxDepth: num(argv, "depth") ?? 2,
                ...(num(argv, "cap") !== undefined ? { cap: num(argv, "cap") } : {}),
            });
            show(a, a.result.length
                ? [`${a.result.length} caller(s) of ${argv[1]}:`,
                    ...capped(a, limit).map((r) => `  ${"·".repeat(r.depth)} ${r.symbol.repo}/${r.symbol.path}:${r.symbol.line}  ` +
                        `${r.symbol.name} [${r.symbol.kind}] @${r.symbol.ref}`)]
                : [`${argv[1]}: nothing calls it in any indexed branch.`,
                    `  That is NOT proof it is dead — read the blind spots below.`], json);
            return 0;
        }
        const subject = requireArg(argv, "touches", "table[.column]");
        if (!subject)
            return 2;
        const { table, column } = split(subject);
        const a = symbolsTouching(ix, g, table, column, ref ? { ref } : {});
        show(a, a.result.length
            ? [`${argv[1]} is touched by ${a.result.length} function(s):`,
                ...capped(a, limit).map((r) => `  ${r.kinds.join(",").padEnd(16)} ${r.symbol.repo}/${r.symbol.path}:${r.symbol.line}  ` +
                    `${r.symbol.name}  (${r.sites} site(s)) @${r.symbol.ref}`)]
            : [`${argv[1]}: no function found touching it.`], json);
        return 0;
    }
    if (cmd === "branches") {
        const g = loadGraph(cfg);
        if (!g) {
            console.error(`No symbol layer. Run \`strata build\`.`);
            return 2;
        }
        if (!requireArg(argv, "branches", "config-field"))
            return 2;
        const a = branches(g, argv[1], arg(argv, "repo") ? { repo: arg(argv, "repo") } : {});
        show(a, a.result.length
            ? [`${a.result.length} call(s) guarded by a condition mentioning "${argv[1]}":`,
                ...capped(a, limit).map((r) => `  when ${r.when}\n       -> ${r.calls}${r.resolved ? "" : "  (target unresolved)"}   ${r.repo}@${r.ref}`)]
            : [`nothing is guarded by "${argv[1]}".`], json);
        return 0;
    }
    if (cmd === "streams") {
        const g = loadGraph(cfg);
        if (!g) {
            console.error(`No pipeline layer. Run \`strata build\`.`);
            return 2;
        }
        const a = streamGraph(g, arg(argv, "repo") ? { repo: arg(argv, "repo") } : {});
        show(a, a.result.length
            ? [`${a.result.length} service-to-service stream edge(s):`,
                ...a.result.map((e) => `  ${e.from} ~> ${e.to}   ${e.transport} ${e.topic}\n` +
                    `      produced ${e.producedAt}\n      consumed ${e.consumedAt}`)]
            : [`no topic is both produced and consumed by indexed services.`], json);
        return 0;
    }
    /**
     * What people know, kept beside the graph rather than inside it.
     *
     * `strata notes` reads them back with whatever each is attached to; `strata note <key>
     * "<text>"` writes one down. Orphans are printed first and loudly: a note whose key no
     * longer matches is the one most worth rescuing.
     */
    if (cmd === "notes") {
        const k = ix.knowledge;
        if (json) {
            console.log(JSON.stringify(k ?? { notes: [], orphans: [] }, null, 2));
            return 0;
        }
        if (!k || (!k.notes.length && !k.orphans.length)) {
            console.log(`No notes yet. Write one with:\n`
                + `  strata note table:<name> "what a person needs to know"\n`
                + `They live in strata-notes.yml beside graph.yml, and are re-attached on every build.`);
            return 0;
        }
        if (k.orphans.length) {
            console.log(`${k.orphans.length} note(s) match NOTHING in this index:\n`);
            for (const o of k.orphans) {
                console.log(`  ${o.key}`);
                console.log(`    ${o.note}`);
                console.log(`    ${o.why}\n`);
            }
        }
        console.log(`${k.notes.length} note(s) attached, from ${k.file}:\n`);
        for (const n of k.notes) {
            console.log(`  ${n.key}`);
            console.log(`    ${n.note}`);
            const tail = [n.tags?.length ? n.tags.join(", ") : "", n.source ?? "", n.by ?? ""]
                .filter(Boolean).join("  ·  ");
            if (tail)
                console.log(`    ${tail}`);
            console.log("");
        }
        return 0;
    }
    if (cmd === "note") {
        const key = argv[1] ?? "";
        const text = argv[2] ?? "";
        if (!parseKey(key) || !text) {
            console.error(`Usage: strata note <key> "<what a person needs to know>" `
                + `[--tags a,b] [--source <url>] [--by <name>]\n`
                + `  key is one of: table:<name>  column:<table>.<col>  repo:<name>  topic:<name>\n`
                + `                 symbol:<repo>/<path>:<name>  endpoint:<METHOD> <path>`);
            return 2;
        }
        const where = resolve(cfg.root, cfg.notes ?? "strata-notes.yml");
        const tags = arg(argv, "tags");
        addNote(where, {
            key, note: text,
            ...(tags ? { tags: tags.split(",").map((t) => t.trim()).filter(Boolean) } : {}),
            ...(arg(argv, "source") ? { source: arg(argv, "source") } : {}),
            ...(arg(argv, "by") ? { by: arg(argv, "by") } : {}),
        });
        console.log(`Written to ${where}.`);
        console.log(`It attaches on the next build — run: strata build`);
        return 0;
    }
    if (cmd === "observed") {
        if (!cfg.telemetry?.prometheus) {
            console.error(`No telemetry configured. Add to graph.yml:\n`
                + `  telemetry:\n    prometheus: https://<your-prometheus-or-grafana-proxy>\n`
                + `    headers:\n      Authorization: "Bearer $TOKEN_ENV_VAR"`);
            return 2;
        }
        const range = arg(argv, "range") ?? "24h";
        const rows = await fetchObserved(cfg.telemetry.prometheus, cfg.telemetry.headers ?? {}, range);
        const rep = compareObserved(ix, loadGraph(cfg), rows, range, cfg.patterns.deployAliases ?? {});
        if (json) {
            console.log(JSON.stringify(rep, null, 2));
            return 0;
        }
        console.log(`Production's last ${range}, compared with this graph:\n`);
        console.log(`  services emitting traffic   ${rep.observedServices}`
            + `   (${rep.matchedServices} matched to the index)`);
        console.log(`  routes observed             ${rep.observedRoutes}`
            + `   (${rep.matchedRoutes} the index already knew)`);
        if (rep.unknownServices.length) {
            console.log(`\n  running in production, UNKNOWN to this index:`);
            for (const u of rep.unknownServices) {
                console.log(`    ${u.service.padEnd(36)} ${u.calls.toLocaleString()} call(s), `
                    + `${u.routes} route(s) — a repo nobody configured, or a rename for `
                    + `patterns.deployAliases`);
            }
        }
        if (rep.missingRoutes.length) {
            console.log(`\n  served in production, NOT in the index — reader blind spots, `
                + `busiest first:`);
            for (const m of rep.missingRoutes.slice(0, 20)) {
                console.log(`    ${m.service.padEnd(28)} ${m.route.padEnd(52)} `
                    + `${m.calls.toLocaleString()} call(s)`);
            }
            if (rep.missingRoutes.length > 20) {
                console.log(`    … ${rep.missingRoutes.length - 20} more — use --json for all`);
            }
        }
        else {
            console.log(`\n  every observed route is in the index.`);
        }
        return 0;
    }
    if (cmd === "coverage") {
        const rows = coverage(cfg, ix, loadGraph(cfg));
        if (json) {
            console.log(JSON.stringify(rows, null, 2));
            return 0;
        }
        let group = "";
        for (const r of rows) {
            if (r.group !== group) {
                group = r.group;
                console.log(`\n${group.toUpperCase()}`);
            }
            const share = r.of ? `${Math.round((r.value / r.of) * 100)}%`.padStart(5) : "     ";
            console.log(`  ${r.label.padEnd(48)} ${r.value.toLocaleString().padStart(10)}  ${share}` +
                `${r.note ? `   ${r.note}` : ""}`);
        }
        console.log("");
        return 0;
    }
    if (cmd === "affects") {
        if (!requireArg(argv, "affects", "table[.column]"))
            return 2;
        const g = loadGraph(cfg);
        const a = affects(ix, g, argv[1], loadDispatch(cfg), {
            ...(ref ? { ref } : {}),
            ...(num(argv, "hops") !== undefined ? { hops: num(argv, "hops") } : {}),
            limit,
        });
        const r = a.result;
        const group = (how) => r.rows.filter((x) => x.how === how);
        const show4 = (list, label) => list.length
            ? [``, `${label} (${list.length}):`,
                ...list.map((x) => `  ${x.repo.padEnd(20)} ${x.what}` +
                    `${x.when ? `\n      only when ${x.when}` : ""}` +
                    `${x.hops ? `   [${x.hops} hop(s) past the guard]` : ""}` +
                    `\n      ${x.where}`)]
            : [];
        show(a, r.rows.length
            ? [
                `changing ${argv[1]} reaches ${r.services.length} service(s): ${r.services.join(", ")}`,
                ...show4(group("read"), "read or written here"),
                ...show4(group("guard"), "decides whether these calls happen"),
                ...show4(group("gated call"), "and everything those calls reach"),
                ...show4(group("route"), "the value itself names an endpoint"),
                ...show4(group("environment"), "named by a deployment variable"),
            ]
            : [`Nothing indexed changes when ${argv[1]} changes.`], json);
        return 0;
    }
    if (cmd === "graphdb" || cmd === "cypher") {
        const dir = resolve(cfg.root, cfg.out, "cypher");
        if (cmd === "graphdb") {
            const g = loadGraph(cfg);
            const p = project(ix, g, loadDispatch(cfg), cfg.patterns.deployAliases ?? {});
            console.error(`Projecting the index into a property graph…\n`);
            const { nodes, edges } = await buildGraphDb(p, dir, (l) => console.error(l));
            console.error(`\n${nodes.toLocaleString()} node(s), ${edges.toLocaleString()} ` +
                `relationship(s) · ${dir}`);
            for (const d of p.dropped)
                console.error(`  not in the graph: ${d}`);
            console.error(`\nAsk it:  strata cypher "MATCH (s:Symbol)-[t:TOUCHES]->(c:DbColumn) ` +
                `WHERE c.id = 'orders.status' RETURN s.name, t.kind LIMIT 10"`);
            return 0;
        }
        if (!requireArg(argv, "cypher", "query"))
            return 2;
        if (!existsSync(dir)) {
            console.error(`No Cypher database yet. Run \`strata graphdb\` to project one from the ` +
                `index — it is rebuilt from the same files, so it costs nothing to throw away.`);
            return 2;
        }
        // The query is ONE argument. Joining every non-flag word appended the VALUE of
        // `--config /path/graph.yml` to the query, and the parser then failed on a file path.
        const rows = await askGraphDb(dir, argv[1]);
        if (json) {
            console.log(JSON.stringify(rows, null, 2));
            return 0;
        }
        if (!rows.length) {
            console.log(`No rows.`);
            return 0;
        }
        // Printed as a table: a property graph answers with records, and a list of JSON blobs is
        // not something a person reads.
        const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        const width = cols.map((c) => Math.min(60, Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length))));
        const line = (cells) => cells.map((v, i) => v.slice(0, width[i]).padEnd(width[i])).join("  ");
        console.log(line(cols));
        console.log(line(width.map((w) => "─".repeat(w))));
        for (const l of cut(rows.map((r) => line(cols.map((c) => String(r[c] ?? "")))), limit, "row(s) — raise --limit, or put a LIMIT in the query")) {
            console.log(l);
        }
        return 0;
    }
    if (cmd === "deploy" || cmd === "env" || cmd === "environments" || cmd === "env-diff") {
        if (cmd === "environments") {
            const a = environments(ix, flag(argv, "all-branches") ? { allBranches: true } : {});
            show(a, a.result.length
                ? [`${a.result.length} environment(s):`, ``,
                    ...a.result.map((e) => `  ${e.name.padEnd(18)} runs as ${e.runsAs.padEnd(12)}` +
                        `${e.cluster ? ` on ${e.cluster.padEnd(16)}` : ""}` +
                        `${e.apps} app(s) on, ${e.disabled} off` +
                        `${e.enabled ? "" : "   [this overlay is itself switched OFF]"}`)]
                : [`No environment is described by any indexed repo.`], json);
            return 0;
        }
        if (cmd === "env-diff") {
            if (!requireArg(argv, "env-diff", "environment") || !argv[2]) {
                console.error(`usage: strata env-diff <environmentA> <environmentB>`);
                return 2;
            }
            const a = envDiff(ix, argv[1], argv[2]);
            show(a, [
                `${a.result.both} app(s) enabled in both, as ${a.result.ref || "the deploy branch"} sees them.`,
                ``,
                `only in ${argv[1]}:`,
                ...(a.result.onlyOnA.length ? a.result.onlyOnA.map((x) => `  + ${x}`) : [`  (none)`]),
                ``,
                `only in ${argv[2]}:`,
                ...(a.result.onlyOnB.length ? a.result.onlyOnB.map((x) => `  + ${x}`) : [`  (none)`]),
            ], json);
            return 0;
        }
        if (cmd === "env") {
            if (!requireArg(argv, "env", "variable"))
                return 2;
            const a = envValue(ix, argv[1]);
            const seen = new Map();
            for (const r of a.result)
                seen.set(r.environment, (seen.get(r.environment) ?? 0) + 1);
            // The branch only where it earns its place: where two of them disagree about a value.
            const label = (r) => (seen.get(r.environment) ?? 1) > 1 ? `${r.environment}@${r.ref}` : r.environment;
            show(a, a.result.length
                ? [`${argv[1]} is set in ${a.result.length} place(s):`, ``,
                    ...cut(a.result.map((r) => `  ${label(r).padEnd(26)} ${r.app.padEnd(28)} ` +
                        `${r.value !== undefined ? `= ${r.value}` : `-- ${r.unresolved}`}` +
                        `${r.conditional ? `   [only when ${r.conditional}]` : ""}`), limit, "setting(s)")]
                : [`${argv[1]} is not set by any indexed deployment.`], json);
            return 0;
        }
        if (!requireArg(argv, "deploy", "app"))
            return 2;
        const a = deployOf(ix, argv[1], arg(argv, "env") ? { environment: arg(argv, "env") } : {});
        const r = a.result;
        const envs = r.environments;
        show(a, r.vars.length || r.secrets.length
            ? [
                `${r.app} — deployed to ${envs.length ? envs.join(", ") : "nothing indexed"}`,
                ...(r.images.length
                    ? [``, `image:`, ...r.images.map((i) => `  ${i.environment.padEnd(16)} ${i.image}`)]
                    : []),
                ``,
                `${r.vars.length} environment variable(s):`,
                // One row per variable with a column per environment, because the question is almost
                // always "is this the same in production" and a per-environment list cannot answer it.
                ...cut(r.vars.map((v) => {
                    const vals = envs.map((e) => v.byEnv[e] ?? (v.unresolvedIn.includes(e) ? "?" : "-"));
                    const same = new Set(vals.filter((x) => x !== "-")).size <= 1;
                    return `  ${v.name.padEnd(30)} ${same ? `= ${vals.find((x) => x !== "-") ?? "-"}` : ""}` +
                        (same ? "" : envs.map((e, i) => `\n      ${e.padEnd(16)} ${vals[i]}`).join(""));
                }), limit, "variable(s)"),
                ...(r.secrets.length
                    ? [``, `${r.secrets.length} secret(s) mounted as environment:`,
                        ...cut(r.secrets.map((x) => `  ${x.key.padEnd(30)} ${x.remote ?? ""}` +
                            `${x.property ? ` . ${x.property}` : ""}`), limit, "secret(s)")]
                    : []),
            ]
            : [`Nothing indexed deploys an app named "${argv[1]}".`], json);
        return 0;
    }
    if (cmd === "lineage" || cmd === "pipeline") {
        const g = loadGraph(cfg);
        if (!g) {
            console.error(`No pipeline layer. Run \`strata build\` without --no-symbols.`);
            return 2;
        }
        if (cmd === "pipeline") {
            const a = pipelineSummary(g);
            const t = a.result.topics, sk = a.result.sinks;
            show(a, [
                `${t.length} topic reference(s), ${sk.length} warehouse sink(s):`,
                ``,
                ...cut([...new Set(t.map((x) => `  ${x.role === "consumes" ? "<-" : "->"} ${x.topic}` +
                        `${x.source ? `   (mirrors ${x.source.schema}.${x.source.table})` : ""}   ${x.repo}`))].sort(), limit, "topic reference(s)"),
                ``,
                ...cut([...new Set(sk.map((x) => `  => ${x.target}   [${x.engine}]   ${x.repo}/${x.file}:${x.line}`))].sort(), limit, "sink(s)"),
            ], json);
            return 0;
        }
        if (!requireArg(argv, "lineage", "table"))
            return 2;
        const a = lineage(g, argv[1]);
        show(a, a.result.length
            ? [`how data reaches ${argv[1]}:`, ``,
                ...a.result.map((h) => `  ${h.stage.padEnd(16)} ${h.what}` +
                    `${h.detail ? `   (${h.detail})` : ""}${h.where ? `\n                   ${h.where}` : ""}`)]
            : [`no pipeline path found for ${argv[1]}.`], json);
        return 0;
    }
    if (cmd === "endpoints" || cmd === "services" || cmd === "endpoint") {
        const baseG = loadGraph(cfg);
        const tk = arg(argv, "ticket");
        const g = baseG && tk ? applyTicketGraph(baseG, loadTicket(cfg, tk)) : baseG;
        if (!g) {
            console.error(`No API layer. Run \`strata build\` without --no-symbols.`);
            return 2;
        }
        const repo = arg(argv, "repo");
        if (cmd === "endpoints") {
            const a = endpoints(g, { ...(repo ? { repo } : {}), ...(ref ? { ref } : {}), ...(argv[1] && !argv[1].startsWith("--") ? { match: argv[1] } : {}) });
            show(a, [
                `${a.result.length} endpoint(s):`,
                ...capped(a, limit).map((e) => `  ${e.method.padEnd(6)} ${e.path.padEnd(48)} ${e.repo}@${e.ref}  ${e.file}:${e.line}`),
            ], json);
            return 0;
        }
        if (cmd === "services") {
            const a = serviceGraph(g, repo ? { repo } : {});
            show(a, [
                a.result.length ? `${a.result.length} service-to-service edge(s), most traffic first:` : `no HTTP edges found.`,
                ...capped(a, limit).flatMap((e) => [
                    `  ${e.from} → ${e.to}   ${e.calls} call(s)  [${e.strongest}]`,
                    `      ${e.routes.slice(0, 4).join("   ")}`,
                ]),
            ], json);
            return 0;
        }
        if (!requireArg(argv, "endpoint", "path"))
            return 2;
        /**
         * `strata endpoint "POST /v1/thing"` is how this tool PRINTS a route, so it has to be a
         * way to ask about one. Read as a path it became "/POST /v1/thing", which matched
         * nothing and reported the estate serves no such route — a wrong answer to a reasonable
         * question.
         */
        const subject = argv[1];
        const verb = /^([A-Za-z]+)\s+(\/.*)$/.exec(subject.trim());
        const path = verb ? verb[2] : subject;
        const method = arg(argv, "method") ?? (verb ? verb[1].toUpperCase() : undefined);
        const a = endpointCallers(g, path, { ...(method ? { method } : {}) });
        show(a, [
            ...(a.result.endpoint.length
                ? [`served by:`, ...a.result.endpoint.map((e) => `  ${e.method.padEnd(6)} ${e.path}  ${e.repo}@${e.ref}/${e.file}:${e.line} (${e.framework})` +
                        `${e.handler ? `  handler ${e.handler.slice(e.handler.lastIndexOf(":") + 1)}` : ""}`)]
                : []),
            ...(a.result.callers.length
                ? [``, `called by:`, ...cut(a.result.callers.map((l) => `  ${l.from.repo}@${l.from.ref}/${l.from.file}:${l.from.line}  [${l.via}]`), limit, "caller(s)")]
                : []),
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
            const bad = [];
            for (const want of c.expectRepos ?? [])
                if (!repos.includes(want))
                    bad.push(`missing repo ${want}`);
            for (const no of c.rejectRepos ?? [])
                if (repos.includes(no))
                    bad.push(`should not appear in ${no}`);
            if (c.expectNowhere && repos.length)
                bad.push(`resolved as a table in ${repos.join(", ")} — it is not one`);
            if (c.expectKind && !a.result.some((r) => r.strongest === c.expectKind)) {
                bad.push(`no repo has ${c.expectKind} (strongest seen: ${repos.length ? a.result[0].strongest : "none"})`);
            }
            if (c.minSites !== undefined && sites < c.minSites)
                bad.push(`${sites} site(s), expected at least ${c.minSites}`);
            if (bad.length) {
                failed++;
                console.log(`FAIL  ${c.name}`);
                console.log(`      subject: ${c.subject}`);
                for (const b of bad)
                    console.log(`      ${b}`);
                console.log(`      found: ${repos.length ? repos.join(", ") : "nothing"}`);
            }
            else {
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
/**
 * Report a failure in the form its reader can act on.
 *
 * Two kinds of error reach here and they deserve different treatment. One is operational —
 * no index yet, a lock held, a datastore unreachable — and its message IS the answer; a stack
 * trace on top of it is noise that buries the instruction. The other is a defect in this tool,
 * where the message alone ("Cannot read properties of undefined") tells nobody anything and
 * the stack is the only useful part.
 *
 * Printing the stack for everything trains people to ignore it. Printing it for nothing makes
 * a bug report worthless.
 */
/**
 * Mark a list as cut short, so `show` says so.
 *
 * Every list here was sliced to `--limit` and printed under a heading giving the TRUE total:
 * "4021 endpoint(s):" followed by forty of them and no word about the rest. A reader greps
 * that output, finds nothing, and concludes the estate has no such route. A truncated answer
 * that does not say it is truncated is the one failure this tool exists to prevent.
 */
/** One list, cut short with a line saying so. Used where a command prints several lists. */
function cut(rows, limit, what) {
    if (rows.length <= limit)
        return rows;
    return [...rows.slice(0, limit),
        `  … ${rows.length - limit} more ${what} not shown (of ${rows.length}) — raise --limit`];
}
function capped(a, limit) {
    if (a.result.length > limit) {
        a.truncated = { shown: limit, total: a.result.length, more: "--limit" };
    }
    return a.result.slice(0, limit);
}
function report(err) {
    const e = err;
    // A mistyped flag is the user's to fix in one second; it gets the message and nothing else.
    if (e instanceof UsageError) {
        console.error(`${e.message}\n\nRun \`strata\` with no arguments for the full usage.`);
        return;
    }
    const programmingError = e instanceof TypeError || e instanceof RangeError ||
        e instanceof ReferenceError || e instanceof SyntaxError || !(err instanceof Error);
    console.error(String(e?.message ?? err));
    if (programmingError || process.env.STRATA_DEBUG) {
        console.error(e?.stack ?? "(no stack)");
        if (!process.env.STRATA_DEBUG) {
            console.error(`\nThis looks like a defect in strata rather than a problem with your setup.`);
        }
    }
    else {
        console.error(`(set STRATA_DEBUG=1 for the stack trace)`);
    }
}
// A promise nobody awaited, or a throw outside the command, would otherwise print a bare
// warning and exit zero on some versions of Node — a build that "succeeded" having written
// nothing is the worst possible outcome.
process.on("unhandledRejection", (reason) => {
    console.error("strata failed on an unhandled promise rejection:");
    report(reason);
    process.exit(1);
});
process.on("uncaughtException", (err) => {
    console.error("strata failed on an uncaught exception:");
    report(err);
    process.exit(1);
});
/**
 * Exit only once stdout has actually been written.
 *
 * `process.exit` discards whatever is still queued, and a pipe is written asynchronously —
 * so `strata pipeline --json | jq` was being cut off at exactly 64kB, the pipe buffer, and
 * the JSON it produced was invalid without a word of warning. Anything consuming strata from
 * a script hit this and could not have known why.
 */
async function exitWhenFlushed(code) {
    for (const stream of [process.stdout, process.stderr]) {
        if (stream.writableLength === 0)
            continue;
        await new Promise((done) => {
            // `drain` fires when the buffer empties; the write callback covers an already-empty one.
            stream.write("", () => done());
        });
    }
    process.exit(code);
}
main().then(exitWhenFlushed).catch((err) => {
    report(err);
    void exitWhenFlushed(1);
});
//# sourceMappingURL=cli.js.map