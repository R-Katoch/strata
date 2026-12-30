import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attributeWorkloads, appDirsOf } from "./query-deploy.js";
/**
 * The schema.
 *
 * One `Symbol` table with a `kind` column rather than a table per kind: a reader asking
 * "which functions call this" writes `WHERE s.kind = 'function'`, which is one more clause
 * than a label and far less than remembering ten table names. `DbTable` and `DbColumn` are
 * spelled that way because `Table` and `Column` collide with the DDL's own words.
 */
export function project(ix, g, dispatch = [], aliases = {}) {
    const dropped = [];
    const { repoOf, unattributed } = attributeWorkloads(ix, appDirsOf(g), aliases);
    const symbols = {
        name: "Symbol", key: "id",
        columns: [["id", "STRING"], ["repo", "STRING"], ["ref", "STRING"], ["path", "STRING"],
            ["name", "STRING"], ["kind", "STRING"], ["line", "INT64"], ["endLine", "INT64"],
            ["exported", "BOOLEAN"]],
        rows: [],
    };
    const services = {
        name: "Service", key: "name",
        columns: [["name", "STRING"]], rows: [],
    };
    const dbTables = {
        name: "DbTable", key: "name", columns: [["name", "STRING"]], rows: [],
    };
    const dbColumns = {
        name: "DbColumn", key: "id",
        columns: [["id", "STRING"], ["tableName", "STRING"], ["name", "STRING"]], rows: [],
    };
    const endpoints = {
        name: "Endpoint", key: "id",
        columns: [["id", "STRING"], ["repo", "STRING"], ["ref", "STRING"], ["method", "STRING"],
            ["path", "STRING"], ["framework", "STRING"]],
        rows: [],
    };
    const topics = {
        name: "Topic", key: "name",
        columns: [["name", "STRING"], ["transport", "STRING"]], rows: [],
    };
    const envs = {
        name: "Environment", key: "id",
        columns: [["id", "STRING"], ["name", "STRING"], ["ref", "STRING"], ["cluster", "STRING"],
            ["runsAs", "STRING"], ["syncsFrom", "STRING"]],
        rows: [],
    };
    const envVars = {
        name: "EnvVar", key: "name", columns: [["name", "STRING"]], rows: [],
    };
    /**
     * What a PERSON wrote down about a thing — queryable beside the thing itself.
     *
     * "A negative tip cancels surge" is nowhere in any code the other tables were built from,
     * and a Cypher reader deserves it as much as a page reader:
     *   MATCH (n:Note)-[:ABOUT]->(t:DbTable) WHERE n.note CONTAINS 'surge' RETURN t.name, n.note
     */
    const noteTable = {
        name: "Note", key: "id",
        columns: [["id", "STRING"], ["key", "STRING"], ["note", "STRING"], ["tags", "STRING"],
            ["source", "STRING"], ["by", "STRING"]],
        rows: [],
    };
    // ── nodes ───────────────────────────────────────────────────────────────────────────────
    const seen = new Set();
    const once = (t, key, row) => {
        const k = `${t.name}\u0000${key}`;
        if (seen.has(k))
            return;
        seen.add(k);
        t.rows.push(row);
    };
    /**
     * The Service table speaks the deployable grain, like every other projection.
     *
     * A repo with apps contributes one Service per app plus the repo itself (its shared code);
     * svcOf answers which of those a file belongs to, spelled repo/app — the same identity the
     * map, the links and the CLI use, so a Cypher reader and a page reader can never disagree
     * about what a service is.
     */
    const svcOf = (repo, ref, file) => {
        for (const a of ix.apps?.[repo]?.[ref] ?? []) {
            if (file.startsWith(a.dir))
                return `${repo}/${a.name}`;
        }
        return repo;
    };
    for (const r of ix.refs) {
        once(services, r.repo, [r.repo]);
        for (const a of ix.apps?.[r.repo]?.[r.ref] ?? []) {
            once(services, `${r.repo}/${a.name}`, [`${r.repo}/${a.name}`]);
        }
    }
    // Keyed by BRANCH and id. A symbol id is `repo:path:name` with no branch in it, so master's
    // and dev's versions of the same function share one — and loading them under one key merges
    // two branches into a graph that can answer about neither. Every edge is qualified the same
    // way, because an edge was extracted on one branch and belongs to it.
    for (const n of g?.nodes ?? []) {
        once(symbols, sym(n.ref, n.id), [sym(n.ref, n.id), n.repo, n.ref, n.path, n.name, n.kind,
            n.line, n.endLine, n.exported ?? false]);
    }
    for (const u of ix.usages) {
        once(dbTables, u.table, [u.table]);
        if (!u.column)
            continue;
        once(dbColumns, colId(u), [colId(u), u.table, u.column]);
    }
    for (const e of g?.endpoints ?? []) {
        once(endpoints, endpointId(e), [endpointId(e), e.repo, e.ref, e.method, e.path,
            e.framework ?? ""]);
    }
    for (const t of g?.topics ?? [])
        once(topics, t.topic, [t.topic, t.transport ?? "kafka"]);
    for (const e of ix.deploy?.environments ?? []) {
        once(envs, envId(e.name, e.ref), [envId(e.name, e.ref), e.name, e.ref, e.cluster ?? "",
            e.runsAs, e.targetRevision ?? ""]);
    }
    for (const r of ix.deploy?.resolved ?? [])
        once(envVars, r.name, [r.name]);
    // ── relationships ───────────────────────────────────────────────────────────────────────
    const calls = {
        name: "CALLS", from: "Symbol", to: "Symbol",
        // `guardedBy` is the condition the call sits behind — `when` is a reserved word here,
        // and the longer name reads better in a query anyway. It is the whole reason a question
        // like "what changes if this config row changes" is answerable at all.
        columns: [["ref", "STRING"], ["guardedBy", "STRING"], ["inferred", "BOOLEAN"]], rows: [],
    };
    const contains = {
        name: "CONTAINS", from: "Symbol", to: "Symbol", columns: [["ref", "STRING"]], rows: [],
    };
    const touches = {
        name: "TOUCHES", from: "Symbol", to: "DbColumn",
        columns: [["kind", "STRING"], ["ref", "STRING"], ["path", "STRING"], ["line", "INT64"]],
        rows: [],
    };
    const usesTable = {
        name: "USES_TABLE", from: "Service", to: "DbTable",
        columns: [["kind", "STRING"], ["ref", "STRING"], ["sites", "INT64"]], rows: [],
    };
    const hasColumn = {
        name: "HAS_COLUMN", from: "DbTable", to: "DbColumn", columns: [], rows: [],
    };
    const declares = {
        name: "DECLARES", from: "Service", to: "Symbol", columns: [["ref", "STRING"]], rows: [],
    };
    const serves = {
        name: "SERVES", from: "Service", to: "Endpoint", columns: [["ref", "STRING"]], rows: [],
    };
    const callsEndpoint = {
        name: "CALLS_ENDPOINT", from: "Service", to: "Endpoint",
        columns: [["ref", "STRING"], ["path", "STRING"], ["line", "INT64"]], rows: [],
    };
    const produces = {
        name: "PRODUCES", from: "Service", to: "Topic",
        columns: [["ref", "STRING"], ["path", "STRING"], ["line", "INT64"]], rows: [],
    };
    const consumes = {
        name: "CONSUMES", from: "Service", to: "Topic",
        columns: [["ref", "STRING"], ["path", "STRING"], ["line", "INT64"]], rows: [],
    };
    const runs = {
        name: "RUNS", from: "Environment", to: "Service", columns: [["app", "STRING"]], rows: [],
    };
    const sets = {
        name: "SETS", from: "Environment", to: "EnvVar",
        columns: [["app", "STRING"], ["value", "STRING"], ["unresolved", "STRING"],
            ["conditional", "STRING"]],
        rows: [],
    };
    // One ABOUT relation per target table, because an edge table binds two node tables. The
    // query side stays one word: MATCH (n:Note)-[:ABOUT_TABLE|ABOUT_COLUMN|…]->(x).
    const aboutTable = { name: "ABOUT_TABLE", from: "Note", to: "DbTable", columns: [], rows: [] };
    const aboutColumn = { name: "ABOUT_COLUMN", from: "Note", to: "DbColumn", columns: [], rows: [] };
    const aboutService = { name: "ABOUT_SERVICE", from: "Note", to: "Service", columns: [], rows: [] };
    const aboutTopic = { name: "ABOUT_TOPIC", from: "Note", to: "Topic", columns: [], rows: [] };
    const routesTo = {
        name: "ROUTES_TO", from: "DbColumn", to: "Endpoint",
        // A config VALUE that names a route: the row in the database becomes an edge in the
        // graph, which is the only way a stored URL joins the services it connects.
        columns: [["value", "STRING"], ["store", "STRING"]], rows: [],
    };
    const symbolIds = new Set(symbols.rows.map((r) => String(r[0])));
    for (const e of g?.edges ?? []) {
        const from = sym(e.ref, e.from), to = e.to ? sym(e.ref, e.to) : "";
        if (!to || !symbolIds.has(to) || !symbolIds.has(from))
            continue;
        if (e.kind === "calls") {
            calls.rows.push([from, to, e.ref, e.when ?? "", e.unknownReceiver ?? false]);
        }
        else if (e.kind === "contains") {
            contains.rows.push([from, to, e.ref]);
        }
    }
    // An import or an unresolved `implements` points at a module or a name, not at a node in
    // this graph. Left out rather than loaded against a dangling key.
    const unresolvedEdges = (g?.edges ?? []).filter((e) => (e.kind === "imports" || e.kind === "implements") && (!e.to || !symbolIds.has(e.to))).length;
    if (unresolvedEdges) {
        dropped.push(`${unresolvedEdges} import/implements edge(s) point outside the graph — a ` +
            `package or a name with no definition here — so they have no node to attach to`);
    }
    const bySvcTable = new Map();
    for (const u of ix.usages) {
        if (u.column) {
            hasColumn.rows.push([u.table, colId(u)]);
            if (u.symbol && symbolIds.has(sym(u.ref, u.symbol))) {
                touches.rows.push([sym(u.ref, u.symbol), colId(u), u.kind, u.ref, u.evidence.path,
                    u.evidence.line]);
            }
        }
        const k = `${svcOf(u.repo, u.ref, u.evidence.path)}\u0000${u.ref}\u0000${u.table}`;
        const cur = bySvcTable.get(k);
        if (cur)
            cur.sites++;
        else
            bySvcTable.set(k, { kind: u.kind, sites: 1 });
    }
    // Deduplicated: one table has one column named `id`, however many statements read it.
    hasColumn.rows = dedupe(hasColumn.rows);
    for (const [k, v] of bySvcTable) {
        const [repo = "", ref = "", table = ""] = k.split("\u0000");
        usesTable.rows.push([repo, table, v.kind, ref, v.sites]);
    }
    if (unattributed.length) {
        dropped.push(`${unattributed.length} deployed app(s) have no indexed repository, so no ` +
            `RUNS edge joins them to a service — they are in the cluster and not in this graph`);
    }
    const attributed = ix.usages.filter((u) => u.symbol).length;
    if (attributed < ix.usages.length) {
        dropped.push(`${ix.usages.length - attributed} data fact(s) sit outside any function — ` +
            `a module-level query, or a file whose language has no symbol extractor — so they join ` +
            `a service and a column but no Symbol`);
    }
    for (const n of g?.nodes ?? []) {
        declares.rows.push([svcOf(n.repo, n.ref, n.path), sym(n.ref, n.id), n.ref]);
    }
    for (const e of g?.endpoints ?? []) {
        serves.rows.push([e.app ? `${e.repo}/${e.app}` : e.repo, endpointId(e), e.ref]);
    }
    for (const l of g?.links ?? []) {
        const id = endpointId(l.to);
        if (!seen.has(`Endpoint\u0000${id}`))
            continue;
        callsEndpoint.rows.push([l.from.app ? `${l.from.repo}/${l.from.app}` : l.from.repo,
            id, l.from.ref, l.from.file, l.from.line]);
    }
    for (const t of g?.topics ?? []) {
        const row = [svcOf(t.repo, t.ref, t.file ?? ""), t.topic, t.ref, t.file, t.line];
        if (t.role === "produces")
            produces.rows.push(row);
        else
            consumes.rows.push(row);
    }
    const envIds = new Set(envs.rows.map((r) => String(r[0])));
    for (const r of ix.deploy?.resolved ?? []) {
        const id = envId(r.environment, r.ref);
        if (!envIds.has(id))
            continue;
        sets.rows.push([id, r.name, r.app, r.value ?? "", r.unresolved ?? "", r.conditional ?? ""]);
    }
    // Which services each environment runs, as far as the attribution is certain. Declared
    // above and left empty would be worse than absent: a query returning nothing reads as
    // "nothing runs anywhere".
    for (const e of ix.deploy?.environments ?? []) {
        const id = envId(e.name, e.ref);
        for (const a of e.apps) {
            if (!a.enabled)
                continue;
            const repo = repoOf.get(a.name);
            if (!repo)
                continue;
            // The cluster names the deployable — sometimes exactly (watchtower), sometimes through
            // the rename the config already declares (fulfillment-pricing-service is the app
            // fulfillment-pricing). Exact name, then alias, then the repo for single-app repos.
            const alias = aliases[a.name];
            const target = seen.has(`Service\u0000${repo}/${a.name}`) ? `${repo}/${a.name}`
                : alias && seen.has(`Service\u0000${repo}/${alias}`) ? `${repo}/${alias}`
                    : repo;
            if (seen.has(`Service\u0000${target}`))
                runs.rows.push([id, target, a.name]);
        }
    }
    for (const d of dispatch) {
        if (!d.repo || !d.path)
            continue;
        const cid = `${d.table}.${d.column}`.toLowerCase();
        once(dbTables, d.table.toLowerCase(), [d.table.toLowerCase()]);
        once(dbColumns, cid, [cid, d.table.toLowerCase(), d.column.toLowerCase()]);
        // One config value can name a route that several verbs serve; each is its own edge.
        for (const method of d.methods ?? []) {
            const eid = `${d.repo} ${method} ${d.path}`;
            if (!seen.has(`Endpoint ${eid}`))
                continue;
            routesTo.rows.push([cid, eid, d.value, d.store]);
        }
    }
    // Notes last, so the targets they point at already exist and a dangling key is visibly
    // dropped here rather than silently failing to load.
    let nid = 0;
    for (const n of ix.knowledge?.notes ?? []) {
        const at = n.key.indexOf(":");
        const kind = n.key.slice(0, at), subject = n.key.slice(at + 1).trim();
        const id = `note:${++nid}`;
        const row = [id, n.key, n.note, (n.tags ?? []).join(","), n.source ?? "", n.by ?? ""];
        // The seen-set separator is \u0000 — collision-proof against any name. A space here
        // looked identical and matched nothing, which is why this uses the same constant.
        if (kind === "table" && seen.has(`DbTable\u0000${subject}`)) {
            noteTable.rows.push(row);
            aboutTable.rows.push([id, subject]);
        }
        else if (kind === "column" && seen.has(`DbColumn\u0000${subject.toLowerCase()}`)) {
            noteTable.rows.push(row);
            aboutColumn.rows.push([id, subject.toLowerCase()]);
        }
        else if ((kind === "repo" || kind === "service") && seen.has(`Service\u0000${subject}`)) {
            noteTable.rows.push(row);
            aboutService.rows.push([id, subject]);
        }
        else if (kind === "topic" && seen.has(`Topic\u0000${subject}`)) {
            noteTable.rows.push(row);
            aboutTopic.rows.push([id, subject]);
        }
        else {
            dropped.push(`note ${n.key}: its subject is not in this projection`);
        }
    }
    return {
        nodes: [services, symbols, dbTables, dbColumns, endpoints, topics, envs, envVars, noteTable],
        edges: [calls, contains, touches, usesTable, hasColumn, declares, serves, callsEndpoint,
            produces, consumes, runs, sets, routesTo, aboutTable, aboutColumn, aboutService, aboutTopic],
        dropped,
    };
}
/**
 * A symbol's key, qualified by the branch it was read on.
 *
 * `repo:path:name` is not unique across branches, and the graph is per-branch for the same
 * reason the rest of strata is: a function live on an integration branch and absent from the
 * default one is a real difference.
 */
function sym(ref, id) {
    return `${ref}|${id}`;
}
function colId(u) {
    return `${u.table}.${u.column}`.toLowerCase();
}
function endpointId(e) {
    return `${e.repo}\u0000${e.method} ${e.path}`;
}
function envId(name, ref) {
    return `${name}@${ref}`;
}
function dedupe(rows) {
    const out = new Map();
    for (const r of rows)
        out.set(r.join("\u0000"), r);
    return [...out.values()];
}
/** The DDL for one table, as the database's own `CREATE` statement. */
export function ddl(t) {
    if (t.key) {
        const cols = t.columns.map(([n, ty]) => `${n} ${ty}`).join(", ");
        return `CREATE NODE TABLE ${t.name}(${cols}, PRIMARY KEY(${t.key}))`;
    }
    const extra = t.columns.map(([n, ty]) => `, ${n} ${ty}`).join("");
    return `CREATE REL TABLE ${t.name}(FROM ${t.from} TO ${t.to}${extra})`;
}
/** One table's rows as CSV, which is how a bulk load gets to be fast. */
export function csv(t) {
    const cell = (v) => {
        if (typeof v === "boolean")
            return v ? "true" : "false";
        if (typeof v === "number")
            return String(v);
        // A newline inside a quoted CSV field is legal, but a value carrying one makes the file
        // unreadable to anyone debugging it — and a SQL fragment is full of them.
        const s = v.replace(/[\r\n]+/g, " ");
        return `"${s.replace(/"/g, '""')}"`;
    };
    return t.rows.map((r) => r.map(cell).join(",")).join("\n");
}
/**
 * Build the database on disk from a projection.
 *
 * The directory is REPLACED, not updated. A graph database that accumulates two builds of the
 * same estate answers with both, and no query can tell which rows came from which — the whole
 * point of this being a projection is that throwing it away costs nothing.
 */
export async function build(p, dir, say = () => { }) {
    const kuzu = await loadKuzu();
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const staging = join(dir, "_csv");
    mkdirSync(staging, { recursive: true });
    const db = new kuzu.Database(join(dir, "graph"));
    const conn = new kuzu.Connection(db);
    let nodes = 0, edges = 0;
    for (const t of [...p.nodes, ...p.edges]) {
        await conn.query(ddl(t));
        if (!t.rows.length)
            continue;
        const file = join(staging, `${t.name}.csv`);
        writeFileSync(file, csv(t));
        // Plain RFC-4180: a quote inside a field is written twice, and a backslash means
        // nothing. The default dialect treats `\` as an escape, which mangled every regular
        // expression and Windows path in the evidence text — and the guard conditions below are
        // full of both quotes and backslashes.
        await conn.query(`COPY ${t.name} FROM '${file.replace(/'/g, "''")}' ` +
            `(HEADER=false, DELIM=',', QUOTE='"', ESCAPE='"')`);
        if (t.key)
            nodes += t.rows.length;
        else
            edges += t.rows.length;
        say(`  ${t.name}: ${t.rows.length.toLocaleString()} row(s)`);
    }
    rmSync(staging, { recursive: true, force: true });
    return { nodes, edges };
}
/** Run one Cypher query against a built database. */
export async function ask(dir, query) {
    const kuzu = await loadKuzu();
    const db = new kuzu.Database(join(dir, "graph"), 0, true, true);
    const conn = new kuzu.Connection(db);
    const res = await conn.query(query);
    return await res.getAll();
}
/**
 * The driver, loaded only when it is actually used.
 *
 * Optional for the same reason `pg` and `mongodb` are: most people index code and never open
 * a Cypher prompt, and making everyone compile a native module for that is rude.
 */
async function loadKuzu() {
    try {
        return await import("kuzu");
    }
    catch {
        throw new Error(`the Cypher layer needs the embedded graph database, which is not installed. ` +
            `Run \`npm i kuzu\` in strata, or \`npm i -g kuzu\` if strata is installed globally. ` +
            `Everything else works without it — this is the only command that needs it.`);
    }
}
//# sourceMappingURL=graphdb.js.map