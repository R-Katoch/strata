import { createInterface } from "node:readline";
import { loadIndex, loadGraph } from "./build.js";
import { existsOn, whereUsed, blastRadius, refDiff, callers, symbolsTouching } from "./query.js";
import { endpoints as apiEndpoints, serviceGraph, endpointCallers, didYouMean, lineage, streamGraph, branches, pipelineSummary } from "./query-api.js";
import { loadTicket, applyTicket, ticketImpact, listTickets } from "./overlay.js";
import { staleness } from "./index-model.js";
import { affects } from "./affects.js";
import { environmentLabel } from "./query-deploy.js";
import { ask as askGraphDb } from "./graphdb.js";
import { loadDispatch } from "./dispatch.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { deployOf, envValue, environments, envDiff } from "./query-deploy.js";
const TOOLS = [
    {
        name: "strata_exists_on",
        description: "Which repos and branches touch a table or column, across the whole organisation. " +
            "Use this before concluding something is unused — it answers per BRANCH, so a symbol " +
            "absent from master may still be live on dev.",
        inputSchema: {
            type: "object",
            properties: {
                table: { type: "string", description: "Table name, e.g. rider_attendances" },
                column: { type: "string", description: "Optional column, e.g. login_time_real" },
            },
            required: ["table"],
        },
    },
    {
        name: "strata_where_used",
        description: "Every site that uses a table or column, strongest first (WRITES > DEFINES > FILTERS > " +
            "JOINS > PROJECTS), each with repo/path:line and the SQL. Use it to read the actual call " +
            "sites before changing a column.",
        inputSchema: {
            type: "object",
            properties: {
                table: { type: "string" },
                column: { type: "string" },
                ref: { type: "string", description: "Restrict to one branch, e.g. master" },
                limit: { type: "number", description: "Default 40" },
            },
            required: ["table"],
        },
    },
    {
        name: "strata_blast_radius",
        description: "Which services would feel a change to this table or column, and how strongly. Ask this " +
            "FIRST when planning a schema change or deprecating a column — it is the question a " +
            "single-repo code graph cannot answer.",
        inputSchema: {
            type: "object",
            properties: { table: { type: "string" }, column: { type: "string" }, ref: { type: "string" } },
            required: ["table"],
        },
    },
    {
        name: "strata_ref_diff",
        description: "What one branch has that another does not, for one repo — 'what does dev touch that " +
            "master does not'. Use it before assuming master's code is the whole story.",
        inputSchema: {
            type: "object",
            properties: { repo: { type: "string" }, refA: { type: "string" }, refB: { type: "string" } },
            required: ["repo", "refA", "refB"],
        },
    },
    {
        name: "strata_callers",
        description: "Who calls a function or method, transitively, across every repository and branch. Use " +
            "before changing or deleting a function, and when a search for callers in one repository " +
            "found none.",
        inputSchema: {
            type: "object",
            properties: {
                symbol: { type: "string", description: "Function or method name, e.g. getTotalLoginTime or Foo.bar" },
                ref: { type: "string", description: "Restrict to one branch" },
                depth: { type: "number", description: "Hops to follow. Default 2." },
                cap: { type: "number", description: "Stop after this many callers. Default 500; the cap is reported when hit." },
            },
            required: ["symbol"],
        },
    },
    {
        name: "strata_touches",
        description: "Which FUNCTIONS read or write a table or column, not just which services. Use after " +
            "strata_blast_radius to turn 'this service is affected' into the exact places to look.",
        inputSchema: {
            type: "object",
            properties: { table: { type: "string" }, column: { type: "string" }, ref: { type: "string" } },
            required: ["table"],
        },
    },
    {
        name: "strata_service_graph",
        description: "Which services call which over HTTP, and on which routes. Ask this to understand how " +
            "services connect, before changing or removing an API endpoint, and when tracing a flow " +
            "that crosses services. No single repository can answer it.",
        inputSchema: {
            type: "object",
            properties: { repo: { type: "string", description: "Only edges touching this service" } },
        },
    },
    {
        name: "strata_endpoints",
        description: "The HTTP routes a service serves, with file and line. Use to find which service owns a " +
            "route, or to list a service's API surface.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string" },
                match: { type: "string", description: "Path fragment, e.g. /v2.0-internal" },
                ref: { type: "string" },
            },
        },
    },
    {
        name: "strata_endpoint_callers",
        description: "Who calls one route, and which handler serves it. Ask BEFORE changing or deleting an " +
            "endpoint — the callers are in other repositories and no diff will show them.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "e.g. /v2.0-internal/address" },
                method: { type: "string" },
            },
            required: ["path"],
        },
    },
    {
        name: "strata_lineage",
        description: "How data reaches a table: the source table, the Kafka topic that mirrors it, the " +
            "consumer, and the warehouse table it lands in. Ask this for any question about how " +
            "data gets into the warehouse, where a table's rows come from, or what feeds a report.",
        inputSchema: {
            type: "object",
            properties: { table: { type: "string", description: "Table name, with or without its database prefix" } },
            required: ["table"],
        },
    },
    {
        name: "strata_affects",
        description: "What changes if a STORED VALUE changes. Use before editing a configuration row, a " +
            "feature flag, or any column whose value decides behaviour. Joins four things no " +
            "single other tool has: the code that reads the column, the conditions that mention " +
            "it, everything those conditions gate transitively, and any endpoint or environment " +
            "variable the value itself names. Conditions are quoted, never evaluated — it says " +
            "WHAT changes, never which way.",
        inputSchema: {
            type: "object",
            properties: {
                subject: { type: "string", description: "table or table.column, e.g. allocation_configs.constraints" },
                ref: { type: "string", description: "limit to one branch" },
                hops: { type: "number", description: "how far past a guard to follow calls (default 2)" },
            },
            required: ["subject"],
        },
    },
    {
        name: "strata_cypher",
        description: "Run a Cypher query over the whole graph. Use for a question the other tools do not " +
            "have a shape for — any multi-hop join across code, data, routes, topics and " +
            "deployment. Node tables: Symbol(id, repo, ref, path, name, kind, line, endLine, " +
            "exported) where kind is function|method|class|const|param|binding|field|interface|" +
            "type|enum; Service(name); DbTable(name); DbColumn(id, tableName, name); " +
            "Endpoint(id, repo, ref, method, path, framework); Topic(name, transport); " +
            "Environment(id, name, ref, cluster, runsAs, syncsFrom); EnvVar(name). " +
            "Relationships: CALLS(ref, guardedBy, inferred), CONTAINS(ref), " +
            "TOUCHES(kind, ref, path, line) from Symbol to DbColumn, USES_TABLE(kind, ref, sites), " +
            "HAS_COLUMN, DECLARES(ref), SERVES(ref), CALLS_ENDPOINT(ref, path, line), " +
            "PRODUCES/CONSUMES(ref, path, line), RUNS(app), SETS(app, value, unresolved, " +
            "conditional), ROUTES_TO(value, store). A Symbol id is prefixed with its branch, so " +
            "filter on s.ref rather than parsing the id. ALWAYS put a LIMIT on the query.",
        inputSchema: {
            type: "object",
            properties: { query: { type: "string", description: "one Cypher query, with a LIMIT" } },
            required: ["query"],
        },
    },
    {
        name: "strata_deploy",
        description: "What one service is actually deployed with — every environment variable, side by side " +
            "across environments, plus its image and the secrets it mounts. Use when asked what a " +
            "service's configuration IS, or why it behaves differently in production than in dev.",
        inputSchema: {
            type: "object",
            properties: {
                app: { type: "string", description: "the app name as the deployment calls it" },
                environment: { type: "string", description: "limit to one environment" },
            },
            required: ["app"],
        },
    },
    {
        name: "strata_env",
        description: "What an environment variable is SET TO, wherever it is set. The join between code and " +
            "cluster: code reads process.env.X and stops, and only the deploy repository says X " +
            "carries a particular Kafka topic, database host or sibling URL in each environment.",
        inputSchema: {
            type: "object",
            properties: { name: { type: "string", description: "the variable name, e.g. KAFKA_BROKERS" } },
            required: ["name"],
        },
    },
    {
        name: "strata_environments",
        description: "Every environment the deployment describes, which cluster each runs on, and how many " +
            "apps are enabled in it. Use to learn what environments exist before asking about one.",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "strata_env_diff",
        description: "Which apps are enabled in one environment and not another. The question behind every " +
            "\"it works in dev\" — answered from the overlay flags a person wrote, not inferred.",
        inputSchema: {
            type: "object",
            properties: {
                envA: { type: "string", description: "an environment name, e.g. gcp-dev" },
                envB: { type: "string", description: "the environment to compare it with" },
            },
            required: ["envA", "envB"],
        },
    },
    {
        name: "strata_streams",
        description: "Which services are joined by a Kafka topic — who produces it and who consumes it. Use " +
            "for asynchronous dependencies, which no call graph or HTTP link can see, and before " +
            "changing a message payload.",
        inputSchema: { type: "object", properties: { repo: { type: "string" } } },
    },
    {
        name: "strata_branches",
        description: "What runs only when a configuration value is set — the paths a feature flag or config " +
            "column selects between. Use when a workflow behaves differently per business, per " +
            "environment, or per flag, and you need to know which code each case reaches.",
        inputSchema: {
            type: "object",
            properties: {
                field: { type: "string", description: "Config field or flag name, e.g. smart_allocation" },
                repo: { type: "string" },
            },
            required: ["field"],
        },
    },
    {
        name: "strata_ticket_impact",
        description: "What an in-flight ticket ADDS to or REMOVES from the organisation's data dependencies, " +
            "and who already stands on them. Use while working on a branch that touches database " +
            "access, and before raising a pull request. Build the ticket graph first with " +
            "`strata ticket <id>` on the command line.",
        inputSchema: {
            type: "object",
            properties: { ticket: { type: "string", description: "Ticket id, e.g. PIDGE-14358" } },
            required: ["ticket"],
        },
    },
    {
        name: "strata_pipeline",
        description: "Every Kafka topic, warehouse sink and batch source found. Use for an overview of how " +
            "data moves, or when a specific lineage query returns nothing and you need to see what " +
            "the index does know.",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "strata_status",
        description: "What is indexed and how far behind each branch is. Check this when an answer looks " +
            "wrong, or before relying on an empty result.",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "strata_notes",
        description: "What PEOPLE wrote down about tables, columns, services and functions — decisions the " +
            "code cannot show, like 'a negative tip cancels surge'. Read these before changing " +
            "anything pricing- or domain-rule-shaped: acting without them produces a correct-looking " +
            "change that breaks a rule nobody wrote in code. Pass `about` to filter by substring.",
        inputSchema: {
            type: "object",
            properties: {
                about: { type: "string", description: "Optional substring matched against key and text" },
            },
        },
    },
];
/** Freshness and blind spots, appended to every answer so they cannot be skipped. */
function footer(a) {
    const out = [];
    if (a.truncated) {
        const t = a.truncated;
        out.push(t.total !== undefined
            ? `\n[${t.total - t.shown} further site(s) not shown, of ${t.total}. Raise "limit" to see them.]`
            : `\n[The search stopped at ${t.shown}. How many more there are was never counted, so treat ` +
                `this as a sample${t.more ? ` — raise "${t.more.replace(/^--/, "")}" to go further` : ""}.]`);
    }
    if (a.blindSpots.length) {
        out.push(`\n[The index could NOT read these, so the answer above may be incomplete:`);
        for (const b of a.blindSpots)
            out.push(`  - ${b}`);
        out.push(`]`);
    }
    const stale = [...new Set(a.freshness.filter((f) => !f.includes("is current")))];
    if (stale.length) {
        out.push(`\n[Currency — an answer is only as current as the branch it came from:`);
        for (const f of stale.slice(0, 10))
            out.push(`  - ${f}`);
        if (stale.length > 10)
            out.push(`  - [and ${stale.length - 10} more]`);
        out.push(`]`);
    }
    return out.join("\n");
}
/** Required arguments a call did not supply. An absent one must never become an empty query. */
function missingArgs(name, args) {
    const tool = TOOLS.find((t) => t.name === name);
    const required = tool?.inputSchema?.required ?? [];
    return required.filter((k) => {
        const v = args[k];
        return v === undefined || v === null || (typeof v === "string" && !v.trim());
    });
}
/** Every argument a tool accepts, for the error message. */
function acceptedArgs(name) {
    const tool = TOOLS.find((t) => t.name === name);
    const props = tool?.inputSchema?.properties ?? {};
    return Object.keys(props);
}
/**
 * One list, cut short, with a line saying so.
 *
 * Every list here was sliced under a heading giving the TRUE total — "577 endpoint(s):"
 * followed by 120 of them. An agent reading that has no reason to ask for more, and will
 * answer a question about the missing 457 as though they do not exist.
 */
/** The first `limit` of a list of objects; the caller discloses what it cut. */
function trimRows(rows, limit) {
    return rows.slice(0, limit);
}
function trim(rows, limit, what) {
    if (rows.length <= limit)
        return rows;
    return [...rows.slice(0, limit),
        `  [${rows.length - limit} further ${what} not shown, of ${rows.length}. ` +
            `Narrow the question, or raise "limit" where the tool takes one.]`];
}
function text(s) { return { content: [{ type: "text", text: s }] }; }
async function call(cfg, name, args) {
    const ix = loadIndex(cfg);
    const table = String(args.table ?? "");
    const column = args.column ? String(args.column) : undefined;
    const ref = args.ref ? String(args.ref) : undefined;
    const label = column ? `${table}.${column}` : table;
    if (name === "strata_exists_on") {
        const a = existsOn(ix, table, column);
        const body = a.result.length
            ? [`${label} is touched by:`,
                ...a.result.map((r) => `  ${r.repo} @ ${r.ref} — ${r.kinds.join(", ")} (${r.count} site(s))`)].join("\n")
            : `${label}: no usage found on any indexed branch.\n` +
                `This is NOT proof it is unused. Read the blind spots and currency below before saying so.`;
        return text(body + footer(a));
    }
    if (name === "strata_where_used") {
        const a = whereUsed(ix, table, column, {
            ...(ref ? { ref } : {}),
            limit: Number(args.limit ?? 40),
        });
        const body = a.result.length
            ? [`${label} — ${a.truncated?.total ?? a.result.length} site(s), strongest first:`,
                ...a.result.map((s) => `  [${s.kind}] ${s.repo}@${s.ref} ${s.where}\n      ${s.column}  ${s.text}`)].join("\n")
            : `${label}: no site found${ref ? ` on ${ref}` : ""}.`;
        return text(body + footer(a));
    }
    if (name === "strata_blast_radius") {
        const a = blastRadius(ix, table, column, ref ? { ref } : {});
        if (!a.result.length) {
            const g = loadGraph(cfg);
            if (g)
                a.blindSpots.unshift(...didYouMean(g, column ?? table));
        }
        const body = a.result.length
            ? [`Changing ${label} would be felt by ${a.result.length} service(s):`,
                ...a.result.map((r) => `  ${r.repo} — strongest ${r.strongest}, ${r.sites} site(s), on ${r.refs.join(", ")}`)].join("\n")
            : `${label}: nothing indexed touches it. That is not the same as nothing using it — ` +
                `it may live in a repo or a branch this index does not cover.`;
        return text(body + footer(a));
    }
    if (name === "strata_ref_diff") {
        const repo = String(args.repo ?? ""), A = String(args.refA ?? ""), B = String(args.refB ?? "");
        const a = refDiff(ix, repo, A, B);
        const body = [
            `${repo}: only on ${A} (${a.result.onlyOnA.length}):`,
            ...trim(a.result.onlyOnA.map((x) => `  ${x}`), 60, "column(s)"),
            ``,
            `${repo}: only on ${B} (${a.result.onlyOnB.length}):`,
            ...trim(a.result.onlyOnB.map((x) => `  ${x}`), 60, "column(s)"),
        ].join("\n");
        return text(body + footer(a));
    }
    if (name === "strata_callers" || name === "strata_touches") {
        const g = loadGraph(cfg);
        if (!g)
            return text(`No symbol layer in this index. Run \`strata build\` without --no-symbols.`);
        if (name === "strata_callers") {
            const a = callers(g, String(args.symbol ?? ""), {
                ...(ref ? { ref } : {}),
                ...(args.depth !== undefined ? { maxDepth: Number(args.depth) } : {}),
                ...(args.cap !== undefined ? { cap: Number(args.cap) } : {}),
            });
            const body = a.result.length
                ? [`${a.result.length} caller(s) of ${args.symbol}, nearest first:`,
                    ...trim(a.result.map((r) => `  ${r.depth === 1 ? "direct" : `${r.depth} hops`}: ${r.symbol.name} ` +
                        `(${r.symbol.kind}) ${r.symbol.repo}/${r.symbol.path}:${r.symbol.line} @${r.symbol.ref}`), 60, "caller(s)")].join("\n")
                : `${args.symbol}: nothing in any indexed branch calls it.\n` +
                    `This is NOT proof it is dead. Read the blind spots below before removing anything.`;
            return text(body + footer(a));
        }
        const a = symbolsTouching(ix, g, table, column, ref ? { ref } : {});
        const body = a.result.length
            ? [`${label} is touched by ${a.result.length} function(s):`,
                ...trim(a.result.map((r) => `  [${r.kinds.join(",")}] ${r.symbol.name} — ${r.symbol.repo}/${r.symbol.path}:${r.symbol.line} ` +
                    `(${r.sites} site(s)) @${r.symbol.ref}`), 60, "function(s)")].join("\n")
            : `${label}: no function found touching it.`;
        return text(body + footer(a));
    }
    if (name === "strata_service_graph" || name === "strata_endpoints" || name === "strata_endpoint_callers") {
        const g = loadGraph(cfg);
        if (!g)
            return text(`No API layer in this index. Run \`strata build\` without --no-symbols.`);
        if (name === "strata_service_graph") {
            const a = serviceGraph(g, args.repo ? { repo: String(args.repo) } : {});
            const body = a.result.length
                ? [`${a.result.length} service-to-service HTTP edge(s), most traffic first:`,
                    ...a.result.map((e) => `  ${e.from} -> ${e.to}  (${e.calls} call(s), match: ${e.strongest})\n` +
                        `      ${e.routes.slice(0, 5).join("  ")}` +
                        `${e.routes.length > 5 ? `  (and ${e.routes.length - 5} more route(s))` : ""}`)].join("\n")
                : `No HTTP edges found between indexed services.`;
            return text(body + footer(a));
        }
        if (name === "strata_endpoints") {
            const a = apiEndpoints(g, {
                ...(args.repo ? { repo: String(args.repo) } : {}),
                ...(args.match ? { match: String(args.match) } : {}),
                ...(ref ? { ref } : {}),
            });
            const body = a.result.length
                ? [`${a.result.length} endpoint(s):`,
                    ...trim(a.result.map((e) => `  ${e.method} ${e.path} @${e.ref} — ${e.repo}/${e.file}:${e.line} (${e.framework})`), 120, "endpoint(s)")].join("\n")
                : `No endpoint matched.`;
            return text(body + footer(a));
        }
        const a = endpointCallers(g, String(args.path ?? ""), {
            ...(args.method ? { method: String(args.method) } : {}),
        });
        const lines = [];
        if (a.result.endpoint.length) {
            lines.push(`Served by:`);
            for (const e of a.result.endpoint) {
                // The ref is printed, not optional: the same route on two branches is two facts, and
                // without the branch the repetition reads as a bug in the index rather than as the
                // route existing on both.
                lines.push(`  ${e.method} ${e.path} @${e.ref} — ${e.repo}/${e.file}:${e.line} (${e.framework})` +
                    (e.handler ? `  handler: ${e.handler}` : ""));
            }
        }
        if (a.result.callers.length) {
            lines.push(``, `Called by ${a.result.callers.length} site(s) in other services:`);
            if (a.result.callers.length > 60) {
                lines.push(`  [showing 60 of ${a.result.callers.length} caller(s)]`);
            }
            for (const l of a.result.callers.slice(0, 60)) {
                lines.push(`  ${l.from.repo}@${l.from.ref}/${l.from.file}:${l.from.line} (match: ${l.via})`);
            }
        }
        return text((lines.join("\n") || `Nothing found for ${args.path}.`) + footer(a));
    }
    if (name === "strata_affects") {
        const ix = loadIndex(cfg);
        const a = affects(ix, loadGraph(cfg), String(args.subject ?? ""), loadDispatch(cfg), {
            ...(args.ref ? { ref: String(args.ref) } : {}),
            ...(typeof args.hops === "number" ? { hops: args.hops } : {}),
        });
        const r = a.result;
        if (!r.rows.length)
            return text(`Nothing indexed changes when ${args.subject} changes.` + footer(a));
        const part = (how, label) => {
            const list = r.rows.filter((x) => x.how === how);
            return list.length
                ? [``, `${label} (${list.length}):`,
                    ...trim(list.map((x) => `  ${x.repo}  ${x.what}` +
                        `${x.when ? `\n      only when ${x.when}` : ""}` +
                        `${x.hops ? `  [${x.hops} hop(s) past the guard]` : ""}\n      ${x.where}`), 40, `${label} row(s)`)]
                : [];
        };
        return text([
            `changing ${r.subject} reaches ${r.services.length} service(s): ${r.services.join(", ")}`,
            ...part("read", "read or written here"),
            ...part("guard", "decides whether these calls happen"),
            ...part("gated call", "and everything those calls reach"),
            ...part("route", "the value itself names an endpoint"),
            ...part("environment", "named by a deployment variable"),
        ].join("\n") + footer(a));
    }
    if (name === "strata_cypher") {
        const dir = resolve(cfg.root, cfg.out, "cypher");
        if (!existsSync(dir)) {
            return text(`No Cypher database yet. Run \`strata graphdb\` once — it projects the ` +
                `index into an embedded property graph and is rebuilt from the same files, so it ` +
                `cannot hold a fact the index does not.`);
        }
        try {
            const rows = await askGraphDb(dir, String(args.query ?? ""));
            if (!rows.length) {
                return text(`No rows. That is an answer: nothing in the graph matches the pattern. ` +
                    `Check the branch — a Symbol id is prefixed with its ref, so an unfiltered query ` +
                    `spans every indexed branch at once.`);
            }
            const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
            return text([
                `${rows.length} row(s):`,
                cols.join("  |  "),
                ...trim(rows.map((r) => cols.map((c) => String(r[c] ?? "")).join("  |  ")), 100, "row(s)"),
            ].join("\n"));
        }
        catch (err) {
            // The query's own error, verbatim: an agent correcting its Cypher needs the parser's
            // message, not a summary of it.
            return text(`That query did not run:\n  ${err.message.split("\n")[0]}`);
        }
    }
    if (name === "strata_deploy" || name === "strata_env"
        || name === "strata_environments" || name === "strata_env_diff") {
        const ix = loadIndex(cfg);
        if (name === "strata_environments") {
            const a = environments(ix);
            return text((a.result.length
                ? [`${a.result.length} environment(s):`,
                    ...a.result.map((e) => `  ${e.name} — runs as ${e.runsAs}` +
                        `${e.cluster ? ` on ${e.cluster}` : ""}, ${e.apps} app(s) on, ${e.disabled} off` +
                        `${e.enabled ? "" : " [this overlay is itself switched OFF]"}`)]
                : [`No environment is described by any indexed repo.`]).join("\n") + footer(a));
        }
        if (name === "strata_env_diff") {
            const a = envDiff(ix, String(args.envA ?? ""), String(args.envB ?? ""));
            return text([
                `${a.result.both} app(s) enabled in both, as ${a.result.ref || "the deploy branch"} sees them.`,
                ``, `only in ${args.envA}:`,
                ...(a.result.onlyOnA.length ? a.result.onlyOnA.map((x) => `  + ${x}`) : [`  (none)`]),
                ``, `only in ${args.envB}:`,
                ...(a.result.onlyOnB.length ? a.result.onlyOnB.map((x) => `  + ${x}`) : [`  (none)`]),
            ].join("\n") + footer(a));
        }
        if (name === "strata_env") {
            const a = envValue(ix, String(args.name ?? ""));
            const label = environmentLabel(ix);
            const body = a.result.length
                ? [`${args.name} is set in ${a.result.length} place(s):`,
                    ...trim(a.result.map((r) => `  ${label(r.environment, r.ref)}  ${r.app}  ` +
                        `${r.value !== undefined ? `= ${r.value}` : `-- ${r.unresolved}`}` +
                        `${r.conditional ? `  [only when ${r.conditional}]` : ""}  (${r.where})`), 120, "setting(s)")].join("\n")
                : `${args.name} is not set by any indexed deployment.`;
            return text(body + footer(a));
        }
        const a = deployOf(ix, String(args.app ?? ""), args.environment ? { environment: String(args.environment) } : {});
        const r = a.result;
        const lines = [`${r.app} — deployed to ${r.environments.join(", ") || "nothing indexed"}`];
        if (r.images.length) {
            lines.push(``, `image:`, ...r.images.map((i) => `  ${i.environment}  ${i.image}`));
        }
        lines.push(``, `${r.vars.length} environment variable(s):`);
        for (const v of trimRows(r.vars, 120)) {
            const vals = r.environments.map((e) => v.byEnv[e] ?? (v.unresolvedIn.includes(e) ? "?" : "-"));
            const same = new Set(vals.filter((x) => x !== "-")).size <= 1;
            lines.push(same
                ? `  ${v.name} = ${vals.find((x) => x !== "-") ?? "-"}`
                : `  ${v.name}\n` + r.environments.map((e, i) => `      ${e}  ${vals[i]}`).join("\n"));
        }
        if (r.vars.length > 120)
            lines.push(`  [and ${r.vars.length - 120} more variable(s)]`);
        if (r.secrets.length) {
            lines.push(``, `${r.secrets.length} secret(s) mounted as environment:`, ...trim(r.secrets.map((x) => `  ${x.key}  ${x.remote ?? ""}` +
                `${x.property ? ` . ${x.property}` : ""}`), 60, "secret(s)"));
        }
        return text(lines.join("\n") + footer(a));
    }
    if (name === "strata_streams" || name === "strata_branches") {
        const g = loadGraph(cfg);
        if (!g)
            return text(`No pipeline layer in this index. Run \`strata build\`.`);
        if (name === "strata_streams") {
            const a = streamGraph(g, args.repo ? { repo: String(args.repo) } : {});
            const body = a.result.length
                ? [`${a.result.length} service-to-service stream edge(s):`,
                    ...a.result.map((e) => `  ${e.from} -> ${e.to} via ${e.transport} "${e.topic}"\n` +
                        `      produced ${e.producedAt}\n      consumed ${e.consumedAt}`)].join("\n")
                : `No topic is both produced and consumed by indexed services.`;
            return text(body + footer(a));
        }
        const a = branches(g, String(args.field ?? ""), args.repo ? { repo: String(args.repo) } : {});
        const body = a.result.length
            ? [`${a.result.length} call(s) guarded by a condition mentioning "${args.field}":`,
                ...trim(a.result.map((r) => `  when ${r.when}\n      calls ${r.calls}${r.resolved ? "" : " (target unresolved)"} — ${r.repo}@${r.ref}`), 60, "guarded call(s)")].join("\n")
            : `Nothing is guarded by a condition mentioning "${args.field}".`;
        return text(body + footer(a));
    }
    if (name === "strata_lineage") {
        const g = loadGraph(cfg);
        if (!g)
            return text(`No pipeline layer in this index. Run \`strata build\` without --no-symbols.`);
        const a = lineage(g, String(args.table ?? ""));
        const body = a.result.length
            ? [`How data reaches ${args.table}:`, ``,
                ...a.result.map((h) => `  ${h.stage}: ${h.what}` +
                    `${h.detail ? ` (${h.detail})` : ""}${h.where ? `\n      ${h.where}` : ""}`)].join("\n")
            : `No pipeline path found for ${args.table}.`;
        return text(body + footer(a));
    }
    if (name === "strata_ticket_impact") {
        const id = String(args.ticket ?? "");
        let tg;
        try {
            tg = loadTicket(cfg, id);
        }
        catch {
            const have = listTickets(cfg);
            return text(`No graph for "${id}". Build it first:  strata ticket ${id}\n` +
                (have.length ? `Ticket graphs that exist: ${have.join(", ")}` : `No ticket graphs exist yet.`));
        }
        const merged = applyTicket(ix, tg);
        const rows = ticketImpact(ix, merged, tg);
        const lines = [`${id} — ${tg.worktrees.map((w) => `${w.repo}@${w.branch}`).join(", ")}`];
        for (const w of tg.worktrees) {
            lines.push(w.warning
                ? `  ${w.repo}: SKIPPED — ${w.warning}`
                : `  ${w.repo}: ${w.changed.length} file(s) changed vs ${w.baseRef}` +
                    `${w.dirty ? ", including uncommitted work" : ""}`);
        }
        if (tg.baseBuiltAt !== ix.builtAt) {
            lines.push(`  [the base index was rebuilt after this ticket graph — re-run \`strata ticket ${id}\`]`);
        }
        if (!rows.length) {
            lines.push(``, `No change to data dependencies: this branch reads and writes exactly what`, `its base already did. That is a finding, not an error.`);
            return text(lines.join("\n"));
        }
        const shared = rows.filter((r) => r.alsoTouchedBy.length);
        lines.push(``, `${rows.length} change(s), ${shared.length} on columns other services already use:`);
        if (rows.length > 60) {
            lines.push(`  [showing the first 60 of ${rows.length} change(s)]`);
        }
        for (const r of rows.slice(0, 60)) {
            lines.push(`  ${r.change === "added" ? "+" : "-"} ${r.kind} ${r.table}.${r.column}  (${r.sites.join(" ")})`);
            if (r.alsoTouchedBy.length) {
                lines.push(`      also touched by: ${r.alsoTouchedBy.slice(0, 5)
                    .map((o) => `${o.repo} (${o.strongest}, ${o.sites})`).join(", ")}` +
                    `${r.alsoTouchedBy.length > 5 ? `, and ${r.alsoTouchedBy.length - 5} more` : ""}`);
            }
        }
        if (shared.length) {
            lines.push(``, `The "also touched by" lines are the ones to raise before merging — nothing`, `in the pull request diff shows a dependency in another repository.`);
        }
        return text(lines.join("\n"));
    }
    if (name === "strata_pipeline") {
        const g = loadGraph(cfg);
        if (!g)
            return text(`No pipeline layer in this index. Run \`strata build\`.`);
        const a = pipelineSummary(g);
        const t = a.result.topics, sk = a.result.sinks;
        const body = [
            `${t.length} topic reference(s), ${sk.length} warehouse sink(s), ${g.sources.length} batch source(s):`,
            ``,
            ...[...new Set(t.map((x) => `  ${x.role === "consumes" ? "<-" : "->"} ${x.topic}` +
                    `${x.source ? `   (mirrors ${x.source.schema}.${x.source.table})` : ""}   ${x.repo}`))].sort(),
            ``,
            ...[...new Set(sk.map((x) => `  => ${x.target}  [${x.engine}]  ${x.repo}/${x.file}:${x.line}`))].sort(),
        ].join("\n");
        return text(body + footer(a));
    }
    if (name === "strata_status") {
        const lines = [`${ix.organisation} — index built ${ix.builtAt}`,
            `${ix.usages.length} usages, ${ix.gaps.length} known gaps, ${ix.refs.length} branch(es)`, ``];
        for (const r of ix.refs)
            lines.push(`  ${staleness(ix, r.repo, r.ref)} (${r.files} files)`);
        if (ix.missing.length) {
            lines.push(``, `Configured but absent from the clone — NOT indexed, so never reported on:`);
            for (const m of ix.missing)
                lines.push(`  ${m.repo}@${m.ref}`);
        }
        return text(lines.join("\n"));
    }
    if (name === "strata_notes") {
        const about = typeof args["about"] === "string" ? args["about"].toLowerCase() : "";
        const k = ix.knowledge;
        if (!k || (!k.notes.length && !k.orphans.length)) {
            return text("No notes recorded yet. A person writes one with: "
                + "strata note <key> \"<what the next person needs to know>\"");
        }
        const hit = (key, note) => !about || key.toLowerCase().includes(about) || note.toLowerCase().includes(about);
        const lines = [];
        for (const n of k.notes.filter((n) => hit(n.key, n.note))) {
            lines.push(`${n.key}`, `  ${n.note}`);
            const tail = [n.tags?.join(", ") ?? "", n.by ?? "", n.source ?? ""].filter(Boolean).join(" · ");
            if (tail)
                lines.push(`  ${tail}`);
            lines.push("");
        }
        for (const o of k.orphans.filter((o) => hit(o.key, o.note))) {
            lines.push(`${o.key}  [ORPHAN — ${o.why}]`, `  ${o.note}`, "");
        }
        return text(lines.length ? lines.join("\n")
            : `No note matches "${about}". ${k.notes.length} note(s) exist — call without a filter.`);
    }
    throw new Error(`unknown tool ${name}`);
}
export function serve(cfg) {
    const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
        if (!line.trim())
            return;
        let req;
        try {
            req = JSON.parse(line);
        }
        catch {
            return;
        }
        // A notification has no id and takes no reply.
        const reply = (result) => { if (req.id !== undefined)
            send({ jsonrpc: "2.0", id: req.id, result }); };
        try {
            if (req.method === "initialize") {
                reply({
                    protocolVersion: "2024-11-05",
                    capabilities: { tools: {} },
                    serverInfo: { name: "strata", version: "0.1.0" },
                });
            }
            else if (req.method === "tools/list") {
                reply({ tools: TOOLS });
            }
            else if (req.method === "tools/call") {
                const p = (req.params ?? {});
                const args = p.arguments ?? {};
                const missing = missingArgs(String(p.name), args);
                if (missing.length) {
                    // A missing required argument used to fall through as an empty string, and the tool
                    // then answered a question about nothing — "no service found touching it" for a
                    // table nobody named. An agent reads that as a finding. It is a usage error.
                    reply({ ...text(`strata ${p.name}: missing required argument(s) ${missing.join(", ")}. ` +
                            `This tool takes: ${acceptedArgs(String(p.name)).join(", ")}.`), isError: true });
                }
                else {
                    void call(cfg, String(p.name), args).then(reply, (err) => reply({
                        ...text(`strata error: ${err.message}`), isError: true,
                    }));
                }
            }
            else if (req.id !== undefined) {
                send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `unknown method ${req.method}` } });
            }
        }
        catch (err) {
            // Reported as a tool RESULT rather than a protocol error: the agent should see "the
            // index is missing, run a build" as an answer it can act on, not a transport failure.
            if (req.id !== undefined) {
                send({ jsonrpc: "2.0", id: req.id, result: { ...text(`strata error: ${err.message}`), isError: true } });
            }
        }
    });
}
//# sourceMappingURL=mcp.js.map