import { gzipSync } from "node:zlib";
import { servicesByEnvironment, appDirsOf } from "./query-deploy.js";
import { projectGraph, nodeId } from "./graph-view.js";
import { findRegions, findFlows } from "./regions.js";
/**
 * The graph, packed small enough to put in a page.
 *
 * `strata find` / `node` / `path` answer a question you already know how to ask. This is the
 * other half: somebody who does not yet know the name of the thing they are looking for, and
 * needs to search, land somewhere, and walk. That is only useful if every symbol in the estate
 * is reachable, so the packing below optimises for keeping NODES complete while making the
 * edge list small.
 *
 * Three decisions do all the work:
 *
 * 1. `contains` edges are NOT stored. Service → symbol and table → column are ~60% of all
 *    edges and every one of them is already implied by the node's own `repo` field, or by a
 *    column label being `table.column`. Storing them would triple the payload to restate
 *    something the page can derive in a loop. They are rebuilt in the browser.
 *
 * 2. Every symbol stays searchable even with no relationships, because "I cannot find it" and
 *    "it has no edges" are different answers and only one of them is true. The exception is a
 *    `const` with no relationships: those are overwhelmingly string literals, they outnumber
 *    everything else, and a search that returns them buries the result that was wanted.
 *
 * 3. Strings are interned. 4,166 distinct file paths carry 68,000 symbols; repeating each path
 *    per symbol is most of the uncompressed size.
 *
 * The result is gzipped and base64'd into the page. That is not premature: it is the difference
 * between a file that can be attached to a message and one that cannot, and the page stays a
 * single self-contained artefact with no fetch, which is the property the whole UI is built on.
 */
/** Node kinds that stay searchable regardless of whether anything links to them. */
const ALWAYS_KEEP = new Set([
    "service", "function", "method", "class", "interface", "type", "enum",
    "table", "column", "endpoint", "topic",
]);
const KIND_RANK = {
    WRITES: 0, DEFINES: 1, FILTERS: 2, JOINS: 3, PROJECTS: 4, STAR: 5,
};
/**
 * The estate as a map: who serves what, who touches which table, and what flows between.
 *
 * Aggregated from the same facts everything else uses, so a service drawn here opens into
 * exactly the functions and columns the detailed graph would show.
 */
function buildMap(ix, g, slot, aliases = {}) {
    /**
     * A row per DEPLOYABLE, not per repository.
     *
     * The deployment runs watchtower and wrench; nothing anywhere runs "alerts". A repo with
     * apps appears as its apps; code outside every app (libs/, shared config) stays on the repo
     * row, which is then only drawn when it has something of its own to say.
     */
    const svcOf = (repo, ref, file) => {
        for (const a of ix.apps?.[repo]?.[ref] ?? []) {
            if (file.startsWith(a.dir))
                return `${repo}/${a.name}`;
        }
        return repo;
    };
    const names = new Set(ix.refs.map((r) => r.repo));
    for (const [repo, perRef] of Object.entries(ix.apps ?? {})) {
        for (const apps of Object.values(perRef)) {
            for (const a of apps)
                names.add(`${repo}/${a.name}`);
        }
    }
    const facts = new Map();
    for (const u of ix.usages) {
        const k = svcOf(u.repo, u.ref, u.evidence.path);
        facts.set(k, (facts.get(k) ?? 0) + 1);
    }
    const routes = new Map();
    for (const e of g?.endpoints ?? []) {
        const k = svcOf(e.repo, e.ref, e.file);
        routes.set(k, (routes.get(k) ?? 0) + 1);
    }
    const svcOfLinkEnd = (end) => end.app ? `${end.repo}/${end.app}` : end.repo;
    const linkEnds = new Set();
    for (const l of g?.links ?? []) {
        linkEnds.add(svcOfLinkEnd(l.from));
        linkEnds.add(svcOfLinkEnd(l.to));
    }
    /**
     * A repo-with-apps whose shared code contributed nothing is scaffolding, not a service —
     * UNLESS a call edge lands on the bare repo. Shared code (libs/, re-homed package calls at
     * repo grain) owns real edges while owning no routes; filtering its row out silently
     * removed every one of them from the map, which is how fulfillment → alerts went unseen.
     */
    const repos = [...names].sort().filter((n) => {
        const hasApps = ix.apps?.[n] && Object.keys(ix.apps[n]).length;
        return !hasApps || (facts.get(n) ?? 0) + (routes.get(n) ?? 0) > 0 || linkEnds.has(n);
    });
    const svIndex = new Map(repos.map((r, i) => [r, i]));
    const sv = repos.map((n) => ({
        // A repo row that coexists with its own apps is the SHARED code — libs/, config — and
        // drawn under the bare repo name it reads as a duplicate service. Say what it is.
        n: ix.apps?.[n] && Object.keys(ix.apps[n]).length ? `${n} (shared)` : n,
        f: facts.get(n) ?? 0, e: routes.get(n) ?? 0,
        node: slot.get(`service:${n}`) ?? -1,
    }));
    // service -> service, counted by distinct route rather than by call site: two services are
    // joined by what they ask of each other, not by how often.
    const svcOfLink = svcOfLinkEnd;
    const pairRoutes = new Map();
    for (const l of g?.links ?? []) {
        const from = svcOfLink(l.from), to = svcOfLink(l.to);
        if (from === to)
            continue;
        const k = `${from}|${to}`;
        (pairRoutes.get(k) ?? pairRoutes.set(k, new Set()).get(k)).add(`${l.to.method} ${l.to.path}`);
    }
    const ca = [];
    // An edge that cannot land on a drawn service is DISCLOSED, never dropped: a silent drop
    // reads as "nobody calls this", which is worse than wrong — it is wrong with confidence.
    const caOrphans = [];
    for (const [k, set] of pairRoutes) {
        const [from = "", to = ""] = k.split("|");
        const a = svIndex.get(from), b = svIndex.get(to);
        if (a === undefined || b === undefined) {
            caOrphans.push(`${from} \u2192 ${to} (${set.size} route(s))`);
            continue;
        }
        ca.push([a, b, set.size]);
    }
    // Tables, and which services touch them. A table only one service touches is that
    // service's business; the map is for the ones that are everyone's.
    const cols = new Map();
    const touch = new Map();
    for (const u of ix.usages) {
        if (u.column)
            (cols.get(u.table) ?? cols.set(u.table, new Set()).get(u.table)).add(u.column);
        const k = `${svcOf(u.repo, u.ref, u.evidence.path)}|${u.table}`;
        const cur = touch.get(k);
        if (!cur)
            touch.set(k, { kind: u.kind, sites: 1 });
        else {
            cur.sites++;
            if ((KIND_RANK[u.kind] ?? 9) < (KIND_RANK[cur.kind] ?? 9))
                cur.kind = u.kind;
        }
    }
    const tableNames = [...new Set(ix.usages.map((u) => u.table))].sort();
    const tbIndex = new Map(tableNames.map((t, i) => [t, i]));
    const tb = tableNames.map((n) => {
        const names = [...(cols.get(n) ?? [])].sort();
        const cn = [];
        for (const c of names) {
            const at = slot.get(`column:${n}.${c}`);
            if (at !== undefined)
                cn.push(at);
            if (cn.length >= 10)
                break;
        }
        return { n, c: names.length, node: slot.get(`table:${n}`) ?? -1, cn };
    });
    const tc = [];
    for (const [k, v] of touch) {
        const [repo = "", table = ""] = k.split("|");
        const a = svIndex.get(repo), b = tbIndex.get(table);
        if (a === undefined || b === undefined)
            continue;
        tc.push([a, b, v.kind, v.sites]);
    }
    const tp = [];
    const seenTopic = new Set();
    for (const t of g?.topics ?? []) {
        const a = svIndex.get(t.repo);
        if (a === undefined)
            continue;
        const k = `${a}|${t.topic}|${t.role}`;
        if (seenTopic.has(k))
            continue;
        seenTopic.add(k);
        tp.push([a, t.topic, t.role]);
    }
    // Environments. Only services whose attribution is certain are listed; the rest are
    // counted, so a thin environment is readably "not covered" rather than "not running".
    const envs = servicesByEnvironment(ix, appDirsOf(g), aliases);
    const unmatched = Number(/^(\d+) app/.exec(envs.blindSpots[0] ?? "")?.[1] ?? 0);
    /**
     * Which branch's description of an environment is the one to show.
     *
     * Several branches of a deploy repository each describe every environment, so the rows
     * come as a cross product — "gcp-dev @ argo-master", "gcp-dev @ argo-dev" — which reads as
     * though those were different environments. They are not: they are one environment, written
     * down twice. The reader's first-declared branch wins, the same rule `strata environments`
     * follows, and the others stay in the data so the detail panel can still show where they
     * disagree.
     */
    const refOrder = ix.refs.map((r) => r.ref);
    const rank = (ref) => {
        const i = refOrder.indexOf(ref);
        return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const primary = new Map();
    for (const e of envs.result) {
        const held = primary.get(e.environment);
        if (held === undefined || rank(e.ref) < rank(held))
            primary.set(e.environment, e.ref);
    }
    /**
     * Which SERVICES an environment runs — at the deployable grain the map now draws.
     *
     * servicesByEnvironment answers in repos, and once services became apps that marked
     * forty-two of fifty-six deployables "not deployed to production" — the join missed, not
     * the cluster. The deployment's own per-workload rows carry the real names; each matches a
     * service the same way everything else does: exact app name, the configured alias, then the
     * repo. A repo-level match also lights that repo's apps — the workload IS one of them under
     * a name the cluster chose, and claiming none ran would be the greater lie.
     */
    const svcForWorkload = (w) => {
        const alias = aliases[w];
        const want = (alias ?? w).toLowerCase();
        for (const [repoName, perRef] of Object.entries(ix.apps ?? {})) {
            for (const apps of Object.values(perRef)) {
                for (const a of apps) {
                    if (a.name.toLowerCase() === want)
                        return [`${repoName}/${a.name}`];
                }
            }
        }
        const repoHit = [...names].find((n) => !n.includes("/") && n.toLowerCase() === want);
        if (repoHit) {
            return [repoHit, ...[...names].filter((n) => n.startsWith(`${repoHit}/`))];
        }
        return [];
    };
    const perEnv = new Map();
    for (const e of ix.deploy?.environments ?? []) {
        const key = `${e.name}@${e.ref}`;
        const set = perEnv.get(key) ?? perEnv.set(key, new Set()).get(key);
        for (const a of e.apps) {
            if (!a.enabled)
                continue;
            for (const svc2 of svcForWorkload(a.name)) {
                const i = svIndex.get(svc2);
                if (i !== undefined)
                    set.add(i);
            }
        }
    }
    const ev = envs.result.map((e) => ({
        n: e.environment, ref: e.ref,
        ...(primary.get(e.environment) === e.ref ? { p: 1 } : {}),
        ...(e.cluster ? { cluster: e.cluster } : {}),
        sv: [...new Set([
                ...e.repos.map((r) => svIndex.get(r)).filter((i) => i !== undefined),
                ...(perEnv.get(`${e.environment}@${e.ref}`) ?? []),
            ])].sort((a, b) => a - b),
        u: unmatched,
    }));
    return { sv, ca, tb, tc, tp, ev, ...(caOrphans.length ? { co: caOrphans.sort() } : {}) };
}
/** The endpoint node id, which graph-view keys by repo as well as method and path. */
const nodeIdOf = (repo, method, path) => `endpoint:${repo}:${method} ${path}`;
export function packExplorer(ix, g, dispatch = [], aliases = {}) {
    const v = projectGraph(ix, g, dispatch);
    // Degree over real relationships only — `contains` says nothing about a node being
    // interesting, and counting it would keep every string literal in the estate.
    const deg = new Map();
    for (const list of v.out.values()) {
        for (const e of list) {
            if (e.kind === "contains")
                continue;
            deg.set(e.from, (deg.get(e.from) ?? 0) + 1);
            deg.set(e.to, (deg.get(e.to) ?? 0) + 1);
        }
    }
    const keep = [];
    const slot = new Map();
    const drop = {};
    for (const n of v.nodes.values()) {
        if (!ALWAYS_KEEP.has(n.kind) && !(deg.get(n.id) ?? 0)) {
            const r = n.repo ?? "";
            drop[r] = (drop[r] ?? 0) + 1;
            continue;
        }
        slot.set(n.id, keep.length);
        keep.push(n.id);
    }
    const table = () => [new Map(), []];
    const [km, kt] = table(), [rm, rt] = table(), [fm, ft] = table();
    const [xm, xt] = table(), [em, et] = table(), [wm, wt] = table();
    const id = (m, t, s) => {
        const hit = m.get(s);
        if (hit !== undefined)
            return hit;
        m.set(s, t.length);
        t.push(s);
        return t.length - 1;
    };
    // Slot 0 of the evidence table is "no evidence", so the common case packs as a zero.
    id(wm, wt, "");
    const p = {
        kt, rt, ft, xt, et, wt, drop,
        L: [], K: [], R: [], F: [], N: [], X: [], E: [], W: [], rg: [], fl: [], nt: [],
        mp: { sv: [], ca: [], tb: [], tc: [], tp: [], ev: [] },
    };
    for (const nid of keep) {
        const n = v.nodes.get(nid);
        p.L.push(n.label);
        p.K.push(id(km, kt, n.kind));
        p.R.push(id(rm, rt, n.repo ?? ""));
        p.F.push(id(fm, ft, n.file ?? ""));
        p.N.push(n.line ?? 0);
        p.X.push(id(xm, xt, n.ref ?? ""));
    }
    /**
     * Resolve each note's key to the node it is about.
     *
     * A key that resolves to nothing is NOT reported here — the build already did that, loudly,
     * and saying it twice in two places invites the two to disagree.
     */
    for (const n of ix.knowledge?.notes ?? []) {
        const at = n.key.indexOf(":");
        const kind = n.key.slice(0, at).toLowerCase();
        const subject = n.key.slice(at + 1).trim();
        let nid = "";
        if (kind === "table")
            nid = nodeId.table(subject);
        else if (kind === "column") {
            const dot = subject.lastIndexOf(".");
            nid = dot > 0 ? nodeId.column(subject.slice(0, dot), subject.slice(dot + 1)) : "";
        }
        else if (kind === "repo" || kind === "service")
            nid = nodeId.service(subject);
        else if (kind === "topic")
            nid = nodeId.topic(subject);
        else if (kind === "symbol") {
            // `repo/path:name` is how a person writes it; the view keys symbols per ref, so the
            // note lands on every branch that still declares it.
            const slash = subject.indexOf("/"), colon = subject.lastIndexOf(":");
            if (slash > 0 && colon > slash) {
                const want = `${subject.slice(0, slash)}:${subject.slice(slash + 1, colon)}:${subject.slice(colon + 1)}`;
                for (const [id2, i2] of slot) {
                    if (id2.startsWith("sym:") && id2.endsWith(`:${want}`)) {
                        p.nt.push({ i: i2, note: n.note, ...(n.tags ? { tags: n.tags } : {}),
                            ...(n.by ? { by: n.by } : {}), ...(n.source ? { source: n.source } : {}) });
                    }
                }
                continue;
            }
        }
        const i3 = nid ? slot.get(nid) : undefined;
        if (i3 !== undefined) {
            p.nt.push({ i: i3, note: n.note, ...(n.tags ? { tags: n.tags } : {}),
                ...(n.by ? { by: n.by } : {}), ...(n.source ? { source: n.source } : {}) });
        }
    }
    for (const list of v.out.values()) {
        for (const e of list) {
            if (e.kind === "contains")
                continue;
            const a = slot.get(e.from), b = slot.get(e.to);
            if (a === undefined || b === undefined)
                continue;
            p.E.push(a, b, id(em, et, e.kind));
            p.W.push(e.where ? id(wm, wt, e.where) : 0);
        }
    }
    // ── regions and flows ─────────────────────────────────────────────────────────────
    // Computed here, once, rather than in the browser: label propagation over 66,000 nodes is
    // not something to do on page load, and the result has to be identical for everyone.
    const N = keep.length;
    const callsOut = new Array(N);
    const callsBoth = new Array(N);
    const dataOut = new Array(N);
    {
        const co = [], cb = [], dd = [];
        for (let i = 0; i < N; i++) {
            co[i] = [];
            cb[i] = [];
            dd[i] = [];
        }
        for (const list of v.out.values()) {
            for (const e of list) {
                const a = slot.get(e.from), b = slot.get(e.to);
                if (a === undefined || b === undefined)
                    continue;
                if (e.kind === "calls") {
                    co[a].push(b);
                    cb[a].push(b);
                    cb[b].push(a);
                }
                else if (e.kind === "reads" || e.kind === "writes")
                    dd[a].push(b);
            }
        }
        for (let i = 0; i < N; i++) {
            callsOut[i] = Int32Array.from(co[i]);
            callsBoth[i] = Int32Array.from(cb[i]);
            dataOut[i] = Int32Array.from(dd[i]);
        }
    }
    const nodeAt = (i) => v.nodes.get(keep[i]);
    const regions = findRegions(N, callsBoth, (i) => nodeAt(i).repo ?? "", (i) => nodeAt(i).file ?? "", (i) => nodeAt(i).label, (i) => callsOut[i]?.length ?? 0);
    const endpointsFor = (g?.endpoints ?? []).map((e) => ({
        node: slot.get(nodeIdOf(e.repo, e.method, e.path)) ?? -1,
        handler: e.handler ? slot.get(`sym:${e.ref}:${e.handler}`) : undefined,
        label: `${e.method} ${e.path}`,
    })).filter((e) => e.node >= 0);
    const flows = findFlows(endpointsFor, callsOut, dataOut, (i) => nodeAt(i).label, (i) => nodeAt(i).kind);
    p.rg = regions.map((r) => ({ l: r.label, r: r.repo, c: Math.round(r.cohesion * 100) / 100, m: r.members }));
    p.fl = flows.map((f) => ({ l: f.label, e: f.ends, s: f.steps }));
    p.mp = buildMap(ix, g, slot, aliases);
    const raw = JSON.stringify(p);
    const b64 = gzipSync(raw, { level: 9 }).toString("base64");
    return {
        b64,
        nodes: keep.length,
        edges: p.W.length,
        regions: p.rg.length,
        flows: p.fl.length,
        dropped: Object.values(drop).reduce((a, b) => a + b, 0),
        rawBytes: raw.length,
        packedBytes: b64.length,
    };
}
//# sourceMappingURL=explorer.js.map