import { writeFileSync, mkdirSync, readFileSync, existsSync, statSync, renameSync, rmSync, openSync, closeSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { repoPath } from "./config.js";
import { isRepo, resolveRefs, listTree, readBlobs, remoteSha, behindBy, fetchRemote } from "./git.js";
import { extractSql, extractDefinitions, MAX_SOURCE_BYTES } from "./extract.js";
import { extractOrm } from "./orm.js";
import { emptyIndex } from "./index-model.js";
import { readNotes, parseKey } from "./notes.js";
import { ExtractCache } from "./cache.js";
import { detectApps, appOf } from "./apps.js";
import { libManifestPaths, libName, consumedLibs, projectLibFacts } from "./packages.js";
import { extractSymbols, resolveEdges } from "./symbols.js";
import { linkCalls, joinProto, globalPrefix, normalisePath, expandOptionalParams } from "./api.js";
import { readApi } from "./api-registry.js";
import { extractMongo } from "./mongo.js";
import { extractDeploy, isDeployPath } from "./deploy.js";
import { resolveEnvFor, MESSAGING_VAR, serviceUrlHints, appDirsOf } from "./query-deploy.js";
import { extractPipeline } from "./pipeline.js";
import { loadCatalog, columnOwners } from "./catalog.js";
import { redact, findsSecret } from "./redact.js";
/**
 * Building the index.
 *
 * The shape of the work, and why it is cheap: for each repo, read every ref's tree, collect the
 * UNION of blob shas across those refs, read each blob exactly once, parse it once, and tag the
 * result with every ref whose tree contained it. A file identical on `master` and `dev_v2` is
 * parsed once. In practice dev and master differ in tens of files out of thousands, so indexing
 * three refs costs barely more than indexing one — which is what makes per-ref indexing
 * affordable rather than a three-fold tax.
 *
 * No model is involved anywhere in here. This is a parser and some git plumbing: the entire
 * build costs CPU and a handful of subprocesses, not tokens.
 */
import { PARSEABLE_EXTENSIONS, languageOf } from "./languages.js";
/** Kept as this module's name for the set, now sourced from the one language table. */
export const PARSEABLE = PARSEABLE_EXTENSIONS;
/** The version of strata doing the building, stamped into what it produces. */
export function strataVersion() {
    try {
        const pkg = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "package.json");
        return JSON.parse(readFileSync(pkg, "utf8")).version ?? "unknown";
    }
    catch {
        return "unknown";
    }
}
/**
 * The application directory a bootstrap file governs.
 *
 * `apps/redis-hooks/src/main.ts` governs `apps/redis-hooks/`; a `src/main.ts` at the root
 * governs the whole repository. In a monorepo one app may set a prefix and its neighbour not,
 * so a prefix is never applied repo-wide when the bootstrap sits inside an app.
 */
function dirOfApp(path) {
    const m = /^(.*?\/)src\//.exec(path);
    return m?.[1] ?? "";
}
export async function build(cfg, opts = {}) {
    return (await buildAll(cfg, opts)).index;
}
/**
 * Refuse to run two builds against one index at the same time.
 *
 * A cron rebuild overlapping a manual one does not merely waste work: both write the same
 * files, and the loser's partial state can win. The lock is a file created exclusively, which
 * is the one primitive every filesystem agrees on, and it records the pid and start time so a
 * stale lock can be recognised rather than guessed at.
 */
function takeLock(cfg) {
    const file = resolve(cfg.root, cfg.out, "build.lock");
    mkdirSync(join(file, ".."), { recursive: true });
    try {
        const fd = openSync(file, "wx");
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
        closeSync(fd);
    }
    catch {
        // Held by someone. A lock older than an hour is from a build that died; no build here
        // takes that long, and refusing forever because of a crash would be worse.
        let held = "another process";
        try {
            const st = statSync(file);
            const age = (Date.now() - st.mtimeMs) / 1000;
            const who = JSON.parse(readFileSync(file, "utf8"));
            if (age > 3600) {
                rmSync(file, { force: true });
                return takeLock(cfg);
            }
            held = `pid ${who.pid ?? "?"}, ${Math.round(age)}s ago`;
        }
        catch { /* unreadable lock: treat as held */ }
        throw new Error(`another build is already running (${held}). Wait for it, or remove ${file} if it died.`);
    }
    return () => { try {
        unlinkSync(file);
    }
    catch { /* already gone */ } };
}
export async function buildAll(cfg, opts = {}) {
    const release = takeLock(cfg);
    try {
        return await buildUnlocked(cfg, opts);
    }
    finally {
        release();
    }
}
/** The placeholder branch extractors run under; stamping replaces it with each real ref. */
const REF0 = "\u0000ref";
async function buildUnlocked(cfg, opts = {}) {
    const ix = emptyIndex(cfg.organisation, { tool: "strata", version: strataVersion() });
    const cache = new ExtractCache(resolve(cfg.root, cfg.out, "cache"), `strata ${strataVersion()}`);
    const cacheSeen = new Set();
    let cacheHits = 0;
    const wantSymbols = opts.symbols !== false;
    const nodes = [];
    let edges = [];
    /** Secret shapes seen and removed, counted so a build can report them. */
    const secrets = new Map();
    // Read before anything else so a malformed notes file is a loud failure at the start of a
    // build rather than a surprise at the end of one.
    const notes = readNotes(resolve(cfg.root, "graph.yml"), cfg.notes);
    /** repo -> ref -> apps, accumulated as refs are walked and written into the index. */
    const appsIndex = {};
    /** Estate-internal client libraries, and who depends on them — see packages.ts. */
    const estateLibs = [];
    /** repo|ref|package → the apps whose files import that package (for lib-call re-homing). */
    const pkgImportApps = new Map();
    const libDeps = new Map();
    const rootManifests = new Map();
    let endpoints = [];
    /** Per application directory, the prefix its bootstrap mounts every route under. */
    const prefixes = [];
    let outbound = [];
    const topics = [];
    /**
     * ORM call sites and the model declarations that give them a table.
     *
     * Held until the whole ref is read, because `@Table({ tableName })` is in the model's own
     * file and the call site is in a service somewhere else.
     */
    const ormModels = new Map();
    const ormSites = new Map();
    const sinks = [];
    const sources = [];
    const coverage = {};
    const deploy = { workloads: [], environments: [], resolved: [], gaps: [] };
    /** repo|ref that produced deployment facts, so it is not then reported as empty. */
    const deployed = new Set();
    const say = opts.onProgress ?? (() => { });
    if (!opts.fresh) {
        const n = await cache.load();
        if (n)
            say(`  extraction cache: ${n.toLocaleString()} file(s) remembered from the last build`);
    }
    const wanted = opts.only?.length ? new Set(opts.only) : null;
    for (const repo of cfg.repos) {
        if (wanted && !wanted.has(repo.name))
            continue;
        const dir = repoPath(cfg, repo);
        if (!isRepo(dir)) {
            say(`  ${repo.name}: not a git clone at ${dir} — skipped`);
            // Not silent: a repo in the config that is not on disk is a finding about the config.
            ix.missing.push(...(repo.refs ?? []).map((ref) => ({ repo: repo.name, ref })));
            continue;
        }
        if (opts.fetch) {
            const f = await fetchRemote(dir);
            if (!f.ok)
                say(`  ${repo.name}: fetch failed (${f.why}) — indexing what the clone already has`);
        }
        const { found, missing } = await resolveRefs(dir, repo.refs ?? cfg.refs);
        for (const ref of missing)
            ix.missing.push({ repo: repo.name, ref });
        // One tree per ref, then the union of blobs — each read and parsed exactly once.
        const trees = new Map();
        const rawTrees = new Map();
        const blobRefs = new Map(); // blob -> refs containing it
        const blobPath = new Map(); // blob -> a path (for evidence)
        /** Per ref, the deployable apps of this repo. */
        const appDirs = new Map();
        const perRefFiles = new Map();
        // Read by SHA, not by ref name — see listTree. The sha is the one `resolveRefs` reported,
        // so what is parsed and what the index claims was parsed cannot drift apart.
        for (const { ref, sha } of found) {
            const whole = await listTree(dir, sha);
            // The deploy layer reads what the symbol layer filters OUT — `keep()` admits only
            // extensions with an extractor, and a deploy repo is entirely YAML. Filtering first
            // and then asking for the YAML is how gitops indexed as an empty repo.
            rawTrees.set(ref, whole);
            perRefFiles.set(ref, whole.map((e) => e.path));
            // Library manifests and the root manifest, read from THIS ref like everything else.
            {
                const paths = whole.map((e) => e.path);
                const want = libManifestPaths(paths);
                const rootPkg = whole.find((e) => e.path === "package.json");
                const blobsOf = new Map(whole.map((e) => [e.path, e.blob]));
                const texts = await readBlobs(dir, [...want.map((w) => blobsOf.get(w)), ...(rootPkg ? [rootPkg.blob] : [])]);
                for (const w of want) {
                    const name = libName(texts.get(blobsOf.get(w)) ?? "");
                    if (name)
                        estateLibs.push({ pkg: name, repo: repo.name, ref, dir: w.slice(0, -"package.json".length) });
                }
                if (rootPkg)
                    rootManifests.set(`${repo.name}|${ref}`, texts.get(rootPkg.blob) ?? "");
            }
            const tree = whole.filter((e) => keep(e.path, cfg, repo.exclude ?? []));
            trees.set(ref, tree);
            for (const e of tree) {
                if (!blobRefs.has(e.blob)) {
                    blobRefs.set(e.blob, new Set());
                    blobPath.set(e.blob, e.path);
                }
                blobRefs.get(e.blob).add(ref);
            }
        }
        const blobs = [...blobRefs.keys()];
        /**
         * ONE app set per repository, decided on the union of every ref's files.
         *
         * Detected per ref, the single-app collapse flips independently: master with two apps
         * says repo/appA while dev with one says plain repo — the same code spelled as two
         * different services across branches of one repo. The union makes the identity stable;
         * a ref that lacks an app's directory simply attributes nothing to it.
         */
        {
            const union = [...new Set([...perRefFiles.values()].flat())];
            const theApps = detectApps(union, repo.apps);
            for (const ref of perRefFiles.keys()) {
                appDirs.set(ref, theApps);
                if (theApps.length)
                    (appsIndex[repo.name] ??= {})[ref] = theApps;
            }
        }
        const contents = await readBlobs(dir, blobs);
        let usages = 0;
        for (const blob of blobs) {
            const src = contents.get(blob);
            const path = blobPath.get(blob);
            if (!src)
                continue;
            const refs = [...blobRefs.get(blob)];
            // Binary content and generated files are skipped, and the skip is recorded. A file named
            // `.ts` is not necessarily source: a 2MB blob of random bytes parses to nothing after
            // costing seconds, and a minified bundle yields facts about code no person maintains.
            // Measured in BYTES, which is what the limit is named for. `src` is already decoded
            // from UTF-8, and multi-byte characters collapse several bytes into one unit — so a
            // 2.4 MB file of CJK text measured 800,000 and sailed past a 1,000,000 cap meant to
            // stop exactly that.
            if (Buffer.byteLength(src, "utf8") > MAX_SOURCE_BYTES || src.includes("\u0000")) {
                for (const ref of refs) {
                    ix.gaps.push({
                        repo: repo.name, ref,
                        why: src.includes("\u0000")
                            ? "not read: the file contains binary content despite its extension"
                            : `not read: ${Math.round(src.length / 1000)}kB is larger than any hand-written ` +
                                `source, so it is generated, minified or vendored`,
                        evidence: { repo: repo.name, path, line: 1, text: "" },
                    });
                }
                continue;
            }
            /**
             * Extract ONCE per blob, stamp per ref — and remember the result by content.
             *
             * The ref never changes what an extractor sees; it only labels the facts. Running the
             * TypeScript parse once per ref doubled the cost of every file shared between master
             * and dev, which is most of them, and running it again next build for content git
             * proves unchanged is the rest of the ten minutes. The sentinel ref is replaced at
             * stamping; a clone per ref keeps downstream mutation (joinProto, app stamping) from
             * bleeding between branches.
             */
            const ckey = `${blob}|${repo.name}|${path}`;
            cacheSeen.add(ckey);
            let facts = opts.fresh ? undefined : cache.get(blob, `${repo.name}|${path}`);
            if (!facts) {
                const orm = extractOrm(path, src);
                const sql = extractSql(src, path);
                const defs = extname(path) === ".sql" || /migration|model|entit/i.test(path)
                    ? extractDefinitions(src, path)
                    : [];
                const sym = wantSymbols
                    ? extractSymbols(repo.name, REF0, dir, path, src)
                    : { nodes: [], edges: [], parsed: false, calls: false };
                const api0 = wantSymbols ? readApi(repo.name, REF0, path, src) : { endpoints: [], outbound: [] };
                /**
                 * Redacted BEFORE the cache, because the cache is a file on disk.
                 *
                 * The index redacts raw URL expressions precisely because that is where a hard-coded
                 * credential sits; caching the unredacted text would quietly recreate the exposure in
                 * .strata/cache/. What the secret WAS is counted here, once, while it is still
                 * readable — and the count rides the payload so later cached builds report it too.
                 */
                const secretHits = [];
                for (const o of api0.outbound)
                    secretHits.push(...findsSecret(o.raw));
                const api = {
                    endpoints: api0.endpoints,
                    outbound: api0.outbound.map((o) => ({ ...o, raw: redact(o.raw) })),
                };
                const pipe = wantSymbols
                    ? extractPipeline(repo.name, REF0, path, src, cfg.patterns.cdcTopic ?? "")
                    : { topics: [], sinks: [], sources: [] };
                const prefix = /\bmain\.[jt]s$/.test(path) ? globalPrefix(src) : "";
                facts = { orm, sql, defs, sym, api, pipe, prefix, secretHits,
                    mongo: extractMongo(src, path) };
                cache.set(blob, `${repo.name}|${path}`, facts);
            }
            else {
                cacheHits++;
            }
            if (wantSymbols) {
                const ext = extname(path);
                for (const ref of refs) {
                    const c = coverage[ext] ?? {
                        files: 0, parsed: 0, calls: 0, claimsSymbols: languageOf(path)?.symbols !== "none",
                    };
                    c.files++;
                    if (facts.sym.parsed)
                        c.parsed++;
                    if (facts.sym.calls)
                        c.calls++;
                    coverage[ext] = c;
                    for (const n of facts.sym.nodes)
                        nodes.push({ ...n, ref });
                    for (const e of facts.sym.edges)
                        edges.push({ ...e, ref });
                    if (facts.orm.models.length || facts.orm.sites.length || facts.orm.unresolved.length) {
                        const key = `${repo.name}|${ref}`;
                        if (facts.orm.models.length) {
                            (ormModels.get(key) ?? ormModels.set(key, []).get(key)).push(...facts.orm.models);
                        }
                        if (facts.orm.sites.length) {
                            const list = ormSites.get(key) ?? ormSites.set(key, []).get(key);
                            for (const site of facts.orm.sites)
                                list.push({ ...site, path });
                        }
                        for (const u of facts.orm.unresolved) {
                            ix.gaps.push({
                                repo: repo.name, ref, why: u.why,
                                evidence: { repo: repo.name, path, line: u.line, text: u.evidence },
                            });
                        }
                    }
                    if (facts.prefix) {
                        prefixes.push({ repo: repo.name, ref, dir: dirOfApp(path), prefix: facts.prefix });
                    }
                    const app = appOf(appDirs.get(ref) ?? [], path);
                    if (app) {
                        // Which packages this APP imports — the per-app grain the lib projection needs.
                        for (const e0 of facts.sym.edges) {
                            if (e0.kind !== "imports" || !e0.raw || e0.raw.startsWith(".") || e0.raw.startsWith("/"))
                                continue;
                            const parts = e0.raw.split("/");
                            const pkgName = e0.raw.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
                            const k = `${repo.name}|${ref}|${pkgName}`;
                            (pkgImportApps.get(k) ?? pkgImportApps.set(k, new Set()).get(k)).add(app);
                        }
                    }
                    for (const e0 of facts.api.endpoints) {
                        endpoints.push({ ...e0, ref, ...(app ? { app } : {}) });
                    }
                    for (const o0 of facts.api.outbound) {
                        outbound.push({ ...o0, ref, ...(app ? { app } : {}) });
                    }
                    for (const what of facts.secretHits)
                        secrets.set(what, (secrets.get(what) ?? 0) + 1);
                    // Topic is the one payload with NESTED objects; a shallow stamp would share them
                    // with the cache, and a future in-place enrichment would then corrupt what gets
                    // saved to disk. Copied now, so that bug cannot be written.
                    for (const t of facts.pipe.topics) {
                        topics.push({ ...t, ref,
                            ...(t.source ? { source: { ...t.source } } : {}),
                            ...(t.resolvedFrom ? { resolvedFrom: { ...t.resolvedFrom } } : {}) });
                    }
                    for (const t of facts.pipe.sinks)
                        sinks.push({ ...t, ref });
                    for (const t of facts.pipe.sources)
                        sources.push({ ...t, ref });
                }
            }
            // Mongo joins the data layer rather than forming a layer of its own: a collection is a
            // table for every question anyone asks of it, and splitting them would mean every query
            // had to be asked twice.
            for (const m of facts.mongo) {
                for (const ref of refs) {
                    ix.usages.push({
                        repo: repo.name, ref, table: m.table, column: m.column, kind: m.kind,
                        engine: "mongo",
                        ...(m.connection ? { connection: m.connection } : {}),
                        evidence: { repo: repo.name, path, line: m.line, text: redact(m.evidence) },
                    });
                    usages++;
                }
            }
            for (const h of [...facts.sql.hits, ...facts.defs]) {
                for (const ref of refs) {
                    ix.usages.push({
                        repo: repo.name, ref, table: h.table, column: h.column, kind: h.kind,
                        evidence: { repo: repo.name, path, line: h.line, text: redact(h.evidence) },
                    });
                    usages++;
                }
            }
            for (const g of facts.sql.unsure) {
                for (const ref of refs) {
                    ix.gaps.push({
                        repo: repo.name, ref, why: g.why,
                        ...(g.tables?.length ? { tables: g.tables } : {}),
                        ...(g.column ? { column: g.column } : {}),
                        ...(g.qualifier ? { qualifier: g.qualifier } : {}),
                        evidence: { repo: repo.name, path, line: g.line, text: redact(g.evidence) },
                    });
                }
            }
        }
        // The deploy layer needs the WHOLE tree at once: a workload's environment is a template
        // in one file and its values are in four others, and the join is the fact. It also reads
        // files the symbol layer excludes — YAML carries no symbols and every byte of it here is
        // configuration.
        for (const { ref, sha } of found) {
            const yaml = (rawTrees.get(ref) ?? []).filter((e) => isDeployPath(e.path)
                && !isExcluded(e.path, cfg, repo.exclude ?? []));
            if (!yaml.length)
                continue;
            const texts = await readBlobs(dir, yaml.map((e) => e.blob));
            const files = new Map();
            for (const e of yaml) {
                const t = texts.get(e.blob);
                if (t !== undefined && !t.includes("\u0000"))
                    files.set(e.path, t);
            }
            const d = extractDeploy(repo.name, ref, files);
            if (!d.workloads.length && !d.environments.length)
                continue;
            deploy.workloads.push(...d.workloads);
            deploy.environments.push(...d.environments);
            deploy.resolved.push(...d.resolved);
            deploy.gaps.push(...d.gaps);
            for (const g of d.gaps) {
                ix.gaps.push({
                    repo: repo.name, ref, why: g.why,
                    evidence: { repo: repo.name, path: g.path, line: g.line, text: "" },
                });
            }
            deployed.add(`${repo.name}|${ref}`);
        }
        for (const { ref, sha } of found) {
            const rs = opts.checkRemote ? await remoteSha(dir, ref) : "";
            ix.refs.push({
                repo: repo.name, ref, sha,
                remoteSha: rs,
                remoteChecked: !!opts.checkRemote,
                behind: rs ? await behindBy(dir, sha, rs) : -1,
                files: trees.get(ref)?.length ?? 0,
                indexedAt: new Date().toISOString(),
            });
        }
        if (!blobs.length) {
            for (const { ref } of found) {
                // A deploy repo has no source to parse and is still the most informative repo in the
                // estate. Calling it empty is the one failure that looks exactly like success.
                if (deployed.has(`${repo.name}|${ref}`))
                    continue;
                ix.empty.push({
                    repo: repo.name, ref,
                    why: `no parseable file on this branch — it may be a stub branch, a language with no ` +
                        `extractor, or everything excluded by the patterns`,
                });
            }
            const quiet = found.filter((f) => !deployed.has(`${repo.name}|${f.ref}`));
            if (quiet.length) {
                say(`  ${repo.name}: NOTHING PARSED on ${quiet.map((f) => f.ref).join(", ")} — ` +
                    `this repo will answer every question with silence`);
            }
            else {
                const envs = new Set(deploy.environments.map((e) => e.name));
                say(`  ${repo.name}: deployment only — ${deploy.workloads.length} workload(s), ` +
                    `${envs.size} environment(s), ${deploy.resolved.length} resolved variable(s)`);
            }
        }
        else {
            say(`  ${repo.name}: ${found.length} ref(s), ${blobs.length} unique file(s), ${usages} usage(s)` +
                (missing.length ? ` — missing ref(s): ${missing.join(", ")}` : ""));
        }
    }
    if (deploy.workloads.length || deploy.environments.length)
        ix.deploy = deploy;
    // The schema settles most "which table does this bare column belong to" gaps outright.
    const resolvedGaps = resolveWithCatalog(ix, loadCatalog(cfg));
    if (resolvedGaps)
        say(`  catalog resolved ${resolvedGaps} previously ambiguous column(s)`);
    // One fact per (branch, table, column, kind, file, line). The same column named twice on one
    // line is one fact; counting it twice inflates every "N sites" figure a reader uses to judge
    // how entangled something is.
    const before = ix.usages.length;
    const seenFact = new Set();
    ix.usages = ix.usages.filter((u) => {
        const k = `${u.repo}|${u.ref}|${u.table}|${u.column}|${u.kind}|${u.evidence.path}|${u.evidence.line}`;
        if (seenFact.has(k))
            return false;
        seenFact.add(k);
        return true;
    });
    if (before !== ix.usages.length)
        say(`  removed ${before - ix.usages.length} duplicate fact(s)`);
    // Counted over the facts actually stored, so the number means "removed from the index".
    for (const u of ix.usages)
        for (const w of findsSecret(u.evidence.text))
            secrets.set(w, (secrets.get(w) ?? 0) + 1);
    if (secrets.size) {
        const summary = [...secrets.entries()].map(([w, n]) => `${n} ${w}`).join(", ");
        say(`  redacted from the index: ${summary}`);
    }
    let calls = {
        resolved: 0, ambiguous: 0, external: 0, crossRepo: 0, unknownReceiver: 0, shadowed: 0,
    };
    if (wantSymbols) {
        const r = resolveEdges(nodes, edges, cfg.patterns.internalPackages ?? []);
        edges = r.edges;
        calls = {
            resolved: r.resolved, ambiguous: r.ambiguous, external: r.external,
            crossRepo: r.crossRepo, unknownReceiver: r.unknownReceiver, shadowed: r.shadowed,
        };
        /**
         * Everything the estate itself says a collection is CALLED, pooled as the attestation set.
         *
         * The catalog's word, every collection raw driver code names, and the {table} half of any
         * CDC topic matching the configured template — demand.orderentities says the collection
         * orderentities exists as surely as a SHOW COLLECTIONS would. A derived name is accepted
         * only against this set, so convention proposes and evidence disposes.
         */
        const attested = catalogTables(loadCatalog(cfg));
        for (const u of ix.usages)
            attested.add(u.table);
        const cdcT = (cfg.patterns.cdcTopic ?? "").trim();
        if (cdcT) {
            const rx = new RegExp("^" + cdcT
                .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
                .replace(/\\\{server\\\}/g, "(?:[\\w-]+)")
                .replace(/\\\{schema\\\}/g, "(?:[\\w-]+)")
                .replace(/\\\{table\\\}/g, "([\\w-]+)") + "$");
            for (const t of topics) {
                const m = rx.exec(t.topic);
                if (m?.[1])
                    attested.add(m[1].toLowerCase());
            }
        }
        resolveOrm(ix, ormModels, ormSites, attested);
        // After the ORM facts exist, so they are attributed to their function like any other.
        linkUsages(ix, nodes, topics);
        // The deployment finishes the sentence the code started: a topic the code names only as
        // `process.env.ALERT_QUEUE_URL` becomes the topic that variable actually carries, once
        // per environment. Until this runs, the producer writes `alerts` and the consumer reads
        // `ALERT_QUEUE_URL` and the graph shows no edge between two services that talk constantly.
        topics.push(...resolveTopicVars(ix, topics));
    }
    // The deployment already states which service each `*_URL` variable reaches, so the hints
    // that previously had to be hand-written in graph.yml are derived from it. A hint written
    // by a person still wins: they know something the cluster file does not say.
    const derived = wantSymbols && ix.deploy
        ? serviceUrlHints(ix, appDirsOf({ nodes }), cfg.patterns.deployAliases ?? {})
        : { hints: {}, rejected: [] };
    const hints = { ...derived.hints, ...(cfg.patterns.serviceUrls ?? {}) };
    if (Object.keys(derived.hints).length) {
        say(`  ${Object.keys(derived.hints).length} service URL(s) read from the deployment, so ` +
            `calls through those variables resolve` +
            (derived.rejected.length ? ` — ${derived.rejected.length} more point somewhere this ` +
                `index does not cover` : ``));
    }
    /**
     * Every route of a service that mounts under a prefix actually lives under that prefix.
     *
     * Applied to the endpoints whose file sits inside the same application directory as the
     * bootstrap that declared it — in a monorepo one app may set a prefix and its neighbour
     * not, so this is never applied repo-wide.
     */
    if (prefixes.length) {
        let moved = 0;
        endpoints = endpoints.map((e) => {
            const hit = prefixes.find((p) => p.repo === e.repo && p.ref === e.ref
                && (p.dir === "" || e.file.startsWith(p.dir)));
            if (!hit || e.path.startsWith(`${hit.prefix}/`) || e.path === hit.prefix)
                return e;
            moved++;
            return { ...e, path: normalisePath(hit.prefix + e.path) };
        });
        say(`  ${moved} route(s) carry a service's global prefix, so calls through it resolve`);
    }
    /**
     * A library's calls run in its CONSUMERS' processes — re-home them there.
     *
     * dd-int-backbone depends on @pidge/alert-client; the alert HTTP call is written once, in
     * alerts/libs/alert-client, and until this projection the edge between those two services
     * existed nowhere. Links made this way say so (via: "shared-package").
     */
    if (estateLibs.length) {
        const known = new Set(estateLibs.map((l) => l.pkg));
        for (const [key, text] of rootManifests) {
            const [repoName = "", ref = ""] = key.split("|");
            for (const pkg of consumedLibs(text, known)) {
                const apps = [...(pkgImportApps.get(`${repoName}|${ref}|${pkg}`) ?? [])].sort();
                (libDeps.get(pkg) ?? libDeps.set(pkg, []).get(pkg)).push({ repo: repoName, ref, apps });
            }
        }
        const r = projectLibFacts(outbound, estateLibs, libDeps, (f, pkg, host) => ({ ...f, fromPackage: `${pkg} (source: ${host})` }));
        outbound = [...r.kept, ...r.added];
        const consumedCount = r.added.length;
        if (consumedCount || r.unconsumed) {
            say(`  ${estateLibs.length} internal package(s); ${consumedCount} call(s) re-homed to ` +
                `their consumers` + (r.unconsumed ? `, ${r.unconsumed} stay on their host (nothing ` +
                `in this index consumes that package)` : ``));
        }
    }
    /**
     * An OPTIONAL parameter serves two routes.
     *
     * Nest and Express spell it `:vendor_id?`, and production proves both spellings are real:
     * GET /channel/vendor answered 21,618 times in a day while the index knew only
     * /channel/vendor/{param}. The expansion happens here, once, for every reader — a framework
     * reader's job is to keep the marker, not to know what the core does with it.
     */
    endpoints = expandOptionalParams(endpoints);
    // A gRPC method declared in a proto and implemented in a controller is one endpoint.
    endpoints = joinProto(endpoints);
    const { links, unlinked } = wantSymbols
        ? linkCalls(endpoints, outbound, hints)
        : { links: [], unlinked: [] };
    /**
     * Re-attach what people wrote down, and say loudly what no longer matches.
     *
     * Matching is by what the key names, not by where it sits: a table key matches if the
     * estate has that table, a symbol key if that file still declares that name. A key that
     * matches nothing is kept and reported — a note orphaned by a rename is the one most worth
     * rescuing, and silently dropping it is how this kind of knowledge dies.
     */
    {
        const known = {
            table: new Set(ix.usages.map((u) => u.table)),
            column: new Set(ix.usages.filter((u) => u.column).map((u) => `${u.table}.${u.column}`)),
            repo: new Set(cfg.repos.map((r) => r.name)),
            symbol: new Set(nodes.map((n) => `${n.repo}/${n.path}:${n.name}`)),
            endpoint: new Set(endpoints.map((e) => `${e.method} ${e.path}`)),
            topic: new Set(topics.map((t) => t.topic)),
        };
        const attached = [];
        const orphans = [];
        for (const n of notes.notes) {
            const k = parseKey(n.key);
            if (k && known[k.kind]?.has(k.subject)) {
                attached.push(n);
                continue;
            }
            orphans.push({ key: n.key, note: n.note,
                why: k ? `nothing in this index is ${k.kind} "${k.subject}" — renamed, removed, or `
                    + `in a repository this index does not cover`
                    : `"${n.key}" is not an addressable key` });
        }
        if (notes.notes.length) {
            say(`  ${attached.length} note(s) re-attached from ${notes.path}`
                + (orphans.length ? ` — ${orphans.length} match nothing and are reported, not dropped` : ``));
        }
        if (attached.length || orphans.length) {
            ix.knowledge = { file: notes.path, notes: attached, orphans };
        }
    }
    if (Object.keys(appsIndex).length)
        ix.apps = appsIndex;
    // A fresh build SKIPS reading the cache, never writing it: it computed everything, so what
    // it saves is by definition correct — and the very next build gets to be fast.
    cache.save(cacheSeen);
    if (cacheHits) {
        say(`  ${cacheHits.toLocaleString()} of ${cacheSeen.size.toLocaleString()} file(s) reused ` +
            `from the extraction cache — only what changed was parsed`);
    }
    return {
        index: ix,
        graph: {
            version: 1, builtAt: ix.builtAt, nodes, edges, coverage, calls,
            endpoints, outbound, links, unlinked, topics, sinks, sources,
        },
    };
}
/**
 * Settle ambiguous columns using the database catalog.
 *
 * A gap reading "`rider_id` is not qualified and the statement names 2 tables" is only
 * ambiguous to a parser. If exactly one of those tables HAS a `rider_id`, the answer was never
 * in doubt — it was merely unknowable without the schema. Those gaps become facts.
 *
 * Where the column genuinely exists in several of the named tables, the gap stays a gap. The
 * catalog removes ignorance; it does not license a guess.
 */
export function resolveWithCatalog(ix, cat) {
    /**
     * Two schemas, one resolver: the catalog read from live datastores, and the schema the code
     * itself DECLARES — migrations and model definitions, already indexed as DEFINES facts.
     * The declared schema is what makes this work offline, and for Mongo it is often more
     * complete than the catalog, whose field list is sampled from documents.
     */
    const owners = cat ? columnOwners(cat) : new Map();
    const catColumns = new Set(owners.keys());
    for (const u of ix.usages) {
        if (u.kind !== "DEFINES" || !u.column)
            continue;
        const key = u.column.toLowerCase();
        const set = owners.get(key) ?? new Set();
        set.add(u.table.toLowerCase());
        owners.set(key, set);
    }
    if (!owners.size)
        return 0;
    const allTables = new Set();
    for (const set of owners.values())
        for (const t of set)
            allTables.add(t);
    const kept = [];
    let resolved = 0;
    const attribute = (g, table, column, how) => {
        ix.usages.push({
            repo: g.repo, ref: g.ref, table, column, kind: "FILTERS",
            evidence: { ...g.evidence, text: `${g.evidence.text}  [${how}]` },
        });
        resolved++;
    };
    const sourceOf = (column) => catColumns.has(column) ? "attributed by catalog" : "attributed by the schema the code declares";
    for (const g of ix.gaps) {
        const column = (g.column ?? /^`([a-z0-9_]+)` is not qualified/i.exec(g.why)?.[1] ?? "").toLowerCase();
        if (!column) {
            kept.push(g);
            continue;
        }
        // An undeclared qualifier is usually the table itself, written out instead of aliased:
        // `orders.status` inside a fragment that never captured the FROM. If the qualifier names
        // a known table and that table has the column, that IS the attribution — exact, no guess.
        const q = (g.qualifier ?? "").toLowerCase();
        if (q && allTables.has(q) && owners.get(column)?.has(q)) {
            attribute(g, q, column, `the qualifier is the table — ${sourceOf(column)}`);
            continue;
        }
        const owns = owners.get(column);
        if (!owns) {
            kept.push(g);
            continue;
        }
        // Which of the tables THIS STATEMENT named actually has the column? Falls back to the
        // clause text for gaps recorded before the candidates were carried.
        const candidates = g.tables?.length
            ? g.tables.map((t) => t.toLowerCase())
            : (g.evidence.text.toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) ?? []);
        const named = [...new Set(candidates.filter((t) => owns.has(t)))];
        if (named.length === 1) {
            attribute(g, named[0], column, sourceOf(column));
            continue;
        }
        // The statement named no table at all (a query-builder fragment), but across every schema
        // this estate has, exactly ONE table declares the column — then that is the table, and
        // saying so is reading the schema, not guessing. Two owners anywhere keeps it a gap.
        if ((g.tables ?? []).length === 0 && owns.size === 1) {
            attribute(g, [...owns][0], column, `the only table declaring this column — ${sourceOf(column)}`);
            continue;
        }
        kept.push(g);
    }
    ix.gaps = kept;
    return resolved;
}
/**
 * Attach each data fact to the function containing it.
 *
 * Done by line range rather than by re-parsing: the symbol layer already knows where every
 * declaration starts and ends, and a SQL fact already knows its line. The innermost enclosing
 * symbol wins, so a query inside a method is attributed to the method and not to its class.
 */
export function enclosing(nodes) {
    const byFile = new Map();
    for (const n of nodes) {
        const k = `${n.repo}|${n.ref}|${n.path}`;
        const list = byFile.get(k);
        if (list)
            list.push(n);
        else
            byFile.set(k, [n]);
    }
    /**
     * The CALLABLE that owns a line, falling back to whatever declaration is innermost.
     *
     * Strictly innermost-wins answered "which function reads this column" with the name of a
     * local variable: a query assigned to `const hold = await db.query(...)` was attributed to
     * `hold`, not to `createHold` around it. On this estate that was 81% of all attributed
     * facts — so the graph's read and write edges mostly hung off variable names, which is not
     * what anyone is asking.
     *
     * A module-level `const sql = ...` has no enclosing function, and there the declaration
     * really is the best available owner — so the fallback keeps it rather than dropping the
     * attribution entirely.
     */
    const CALLABLE = new Set(["function", "method"]);
    return (repo, ref, path, line) => {
        const here = byFile.get(`${repo}|${ref}|${path}`);
        if (!here)
            return undefined;
        let callable;
        let any;
        for (const n of here) {
            if (line < n.line || line > n.endLine)
                continue;
            const span = n.endLine - n.line;
            // Innermost of its sort: the shortest range that still contains the line.
            if (!any || span < (any.endLine - any.line))
                any = n;
            if (CALLABLE.has(n.kind) && (!callable || span < (callable.endLine - callable.line)))
                callable = n;
        }
        return (callable ?? any)?.id;
    };
}
/**
 * Join ORM call sites to the tables their models declare.
 *
 * Split in two because the halves live in different files: `@Table({ tableName })` sits on
 * the model class, and the call that uses it sits in a service. A site whose model never
 * declared a table becomes a GAP rather than a fact — Sequelize would infer the name from
 * the class, and an inferred table is a fact about a table that may not exist.
 */
/**
 * The table a Sequelize model maps to when it never says.
 *
 * `sequelize.define("RiderShift")` with no `tableName` means `rider_shifts` — snake_cased and
 * pluralised. That is a documented rule, not a convention to guess at, but the rule alone is
 * not evidence the table EXISTS. So the candidate is CONFIRMED against the catalog and
 * accepted only on an exact match; with no catalog, or no match, the gap stands.
 */
/** Every table name the catalog knows, lower-cased, across every store. */
function catalogTables(cat) {
    const out = new Set();
    for (const st of Object.values(cat?.stores ?? {})) {
        for (const t of st.tables)
            out.add(t.table.toLowerCase());
    }
    return out;
}
export function impliedTables(model) {
    const snake = model
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
        .toLowerCase();
    const pluralize = (w) => /(s|x|z|ch|sh)$/.test(w) ? `${w}es`
        : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies`
            : `${w}s`;
    // Mongoose's own default is lowercase-then-pluralise with NO underscores: the model
    // OrderEntity stores in `orderentities`. The snake forms cover Sequelize conventions.
    const lower = model.toLowerCase();
    return [...new Set([pluralize(snake), snake, pluralize(lower), lower])];
}
function resolveOrm(ix, models, sites, 
/** Every table name the catalog knows, used to CONFIRM an implied name — never to invent one. */
known = new Set()) {
    /** repo|ref|model for every table name the catalog confirmed, so the gap can be dropped. */
    const confirmed = new Set();
    for (const [key, list] of sites) {
        const [repo = "", ref = ""] = key.split("|");
        const byName = new Map();
        const clashes = new Set();
        for (const m of models.get(key) ?? []) {
            const seen = byName.get(m.name);
            // Two models of one name mapping to different tables is not something to pick between.
            if (seen && seen !== m.table)
                clashes.add(m.name);
            byName.set(m.name, m.table);
        }
        // Models that never declared a table. The convention names a candidate; the catalog says
        // whether that candidate is real. Only an exact, single match is accepted.
        if (known.size) {
            for (const g of ix.gaps) {
                if (g.repo !== repo || g.ref !== ref)
                    continue;
                const m = /^sequelize\.define\("([^"]+)"\) declares no tableName/.exec(g.why);
                if (!m || byName.has(m[1]))
                    continue;
                const hits = impliedTables(m[1]).filter((t) => known.has(t));
                if (hits.length === 1) {
                    byName.set(m[1], hits[0]);
                    confirmed.add(`${repo}|${ref}|${m[1]}`);
                }
            }
        }
        for (const site of list) {
            /**
             * An uncertain receiver produces NOTHING, whether or not its name happens to match.
             *
             * This check used to sit inside the failure branch, so a site was dropped only when
             * the table lookup also failed. If an ordinary local variable happened to share a name
             * with a real model declared anywhere else in the repository — `AlertModel` as a cache,
             * a DTO, an array — then `rows.find(...)` on it resolved to the real table and was
             * recorded as a confirmed read of it. A fabricated fact, indistinguishable from a
             * verified one, which is the exact failure the flag exists to prevent.
             */
            if (!site.certain)
                continue;
            let table = byName.get(site.model);
            if (!table && !clashes.has(site.model)) {
                // The model never declared a collection anywhere — the framework's documented default
                // names one, and it is accepted only when the estate independently attests that exact
                // name. One attested candidate is a fact; zero or several stay a gap.
                const hits = impliedTables(site.model).filter((t) => known.has(t));
                if (hits.length === 1)
                    table = hits[0];
            }
            if (!table || clashes.has(site.model)) {
                ix.gaps.push({
                    repo, ref,
                    why: clashes.has(site.model)
                        ? `the model ${site.model} maps to more than one table in this repository, so ` +
                            `this ${site.op}() was not attributed to either`
                        : `${site.op}() on the model ${site.model}, whose table could not be found in ` +
                            `this repository — the columns it touches are not in the index`,
                    evidence: { repo, path: site.path, line: site.line, text: site.evidence },
                });
                continue;
            }
            const evidence = { repo, path: site.path, line: site.line, text: site.evidence };
            for (const c of site.columns) {
                ix.usages.push({
                    repo, ref, table, column: c.column.toLowerCase(), kind: c.kind, evidence,
                });
            }
            if (site.tableLevel) {
                ix.usages.push({ repo, ref, table, column: "", kind: site.tableLevel, evidence });
            }
        }
    }
    // A model whose table the catalog confirmed is no longer a gap. The gap said the table was
    // "not guessed from the model name", and it still was not — it was looked up.
    if (confirmed.size) {
        ix.gaps = ix.gaps.filter((g) => {
            const m = /^sequelize\.define\("([^"]+)"\) declares no tableName/.exec(g.why);
            return !m || !confirmed.has(`${g.repo}|${g.ref}|${m[1]}`);
        });
    }
}
function linkUsages(ix, nodes, topics) {
    const owner = enclosing(nodes);
    for (const u of ix.usages) {
        const id = owner(u.repo, u.ref, u.evidence.path, u.evidence.line);
        if (id)
            u.symbol = id;
    }
    // Topics get the same treatment. Without it a queue is something a REPOSITORY produces,
    // so an asynchronous flow can only ever be traced service-to-service — the producing and
    // consuming functions are there in the index and were simply not joined up.
    for (const t of topics) {
        const id = owner(t.repo, t.ref, t.file, t.line);
        if (id)
            t.symbol = id;
    }
}
/** Is this file worth parsing? */
/**
 * Topic references the code could only name by an environment variable, resolved.
 *
 * Returns ADDITIONAL references rather than replacing the originals: the original is still
 * the truth about the code, and dropping it would hide the fact that this service's topic is
 * configured rather than written down.
 */
function resolveTopicVars(ix, topics) {
    if (!ix.deploy)
        return [];
    const out = [];
    const seen = new Set();
    for (const t of topics) {
        // An environment variable, not a topic: topics are lowercase and dotted in every estate
        // seen so far, and a SHOUTING_NAME is how the extractors record "the code did not say".
        if (!/^[A-Z][A-Z0-9_]{2,}$/.test(t.topic))
            continue;
        const r = resolveEnvFor(ix, t.repo, t.file, t.topic);
        if (r.how !== "app" && r.how !== "unambiguous")
            continue;
        // The file's OWN deployment is evidence enough. A value that merely happens to agree
        // across every other app is weaker, so it additionally has to come from a variable whose
        // name is about messaging — otherwise an unrelated setting could join two services that
        // never speak.
        if (r.how === "unambiguous" && !MESSAGING_VAR.test(t.topic))
            continue;
        for (const [envRef, value] of Object.entries(r.byEnv)) {
            const environment = envRef.slice(0, envRef.indexOf("@"));
            const key = `${t.repo}|${t.file}|${t.line}|${t.role}|${value}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push({ ...t, topic: value, resolvedFrom: { variable: t.topic, environment, how: r.how } });
        }
    }
    return out;
}
export function keep(path, cfg, repoExclude) {
    if (!PARSEABLE.has(extname(path)))
        return false;
    return !isExcluded(path, cfg, repoExclude);
}
/** The configured exclusions alone, without the extension test. */
export function isExcluded(path, cfg, repoExclude) {
    for (const ex of [...cfg.patterns.exclude, ...repoExclude]) {
        // A leading slash anchors the rule to the repository root: "/vendor/" is Go's dependency
        // directory, while src/vendor/ is somebody's application code about vendors.
        if (ex.startsWith("/")) {
            if (path.startsWith(ex.slice(1)))
                return true;
            continue;
        }
        if (ex.endsWith("/") ? path.includes(ex) : path.endsWith(ex) || path.includes(`/${ex}`))
            return true;
    }
    return false;
}
export function indexFile(cfg) {
    return resolve(cfg.root, cfg.out, "index.json");
}
/**
 * The symbol layer lives in its own file.
 *
 * It is an order of magnitude larger than the data layer and most questions never need it, so
 * keeping them together would make every `blast` pay for a graph it does not read.
 */
export function graphFile(cfg) {
    return resolve(cfg.root, cfg.out, "symbols.json");
}
/**
 * Write a file so a reader never sees a half-written one.
 *
 * `writeFileSync` truncates the target and then fills it. A reader arriving in between gets a
 * partial JSON document, and a process killed in between leaves one permanently — which for an
 * index that a cron rebuilds while an MCP server answers from it is not a rare case. Writing
 * to a temporary file in the same directory and renaming is atomic on every POSIX filesystem:
 * a reader sees either the old file or the new one.
 */
/**
 * Write a large object as JSON without building the whole string first.
 *
 * `JSON.stringify` on the symbol graph costs about 3.8x the size of its output — 92MB of JSON
 * took 353MB of memory, and the two serialisations together were 60% of the build's peak. That
 * is what decides how large an estate this tool can index on an ordinary machine, so it is
 * worth not doing.
 *
 * Arrays are written element by element, so the transient cost is one element rather than the
 * whole file. Everything else is stringified normally, being small.
 *
 * Still atomic: the stream goes to a temporary file which is renamed on completion.
 */
function writeJsonAtomic(file, value) {
    mkdirSync(join(file, ".."), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w");
    try {
        let first = true;
        writeSync(fd, "{");
        for (const [key, v] of Object.entries(value)) {
            if (v === undefined)
                continue;
            writeSync(fd, `${first ? "" : ","}${JSON.stringify(key)}:`);
            first = false;
            if (Array.isArray(v)) {
                writeSync(fd, "[");
                // Batched: one write syscall per element would dominate the time saved on memory.
                let batch = "";
                for (let i = 0; i < v.length; i++) {
                    batch += `${i ? "," : ""}${JSON.stringify(v[i])}`;
                    if (batch.length > 1 << 20) {
                        writeSync(fd, batch);
                        batch = "";
                    }
                }
                if (batch)
                    writeSync(fd, batch);
                writeSync(fd, "]");
            }
            else {
                writeSync(fd, JSON.stringify(v));
            }
        }
        writeSync(fd, "}");
        closeSync(fd);
        renameSync(tmp, file);
    }
    catch (e) {
        try {
            closeSync(fd);
        }
        catch { /* already closed */ }
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* the original error is the one that matters */ }
        throw e;
    }
}
function writeAtomic(file, data) {
    mkdirSync(join(file, ".."), { recursive: true });
    // Same directory, because rename is only atomic within a filesystem.
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        writeFileSync(tmp, data);
        renameSync(tmp, file);
    }
    catch (e) {
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* the original error is the one that matters */ }
        throw e;
    }
}
export function saveGraph(cfg, g) {
    const file = graphFile(cfg);
    writeJsonAtomic(file, g);
    cache.delete(file);
    return file;
}
export function loadGraph(cfg) {
    const file = graphFile(cfg);
    if (!existsSync(file))
        return null;
    return loadCached(file, "symbol layer");
}
export function saveIndex(cfg, ix) {
    const file = indexFile(cfg);
    writeJsonAtomic(file, ix);
    cache.delete(file);
    return file;
}
/**
 * Parsed indexes, keyed by file and modification time.
 *
 * The MCP server is a long-lived process answering many questions, and it was re-reading and
 * re-parsing up to 120MB of JSON for EVERY tool call. An agent asking four questions paid for
 * four full parses and the garbage collection that follows.
 *
 * Keyed on mtime rather than held forever, so a rebuild in another terminal is picked up on
 * the next question instead of serving a stale answer until the server restarts — which would
 * trade one bug for a worse one.
 */
const cache = new Map();
function loadCached(file, what) {
    if (!existsSync(file))
        throw new Error(`no ${what} at ${file} — run \`strata build\` first`);
    // Nanosecond mtime, size AND inode.
    //
    // Millisecond mtime plus size is not enough to notice a rebuild: filesystem timestamp
    // resolution is coarse on some systems, and an index rebuilt from the same repositories is
    // very often the same length. The MCP server is long-lived and answers many calls from this
    // cache, so a miss there means serving yesterday's answer with today's confidence.
    //
    // The inode closes it: every write here goes through writeJsonAtomic, which renames a new
    // file into place, so a rebuilt index is a DIFFERENT inode even if its timestamp and size
    // are identical.
    const st = statSync(file, { bigint: true });
    const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
    const hit = cache.get(file);
    if (hit && hit.stamp === stamp)
        return hit.value;
    const value = JSON.parse(readFileSync(file, "utf8"));
    cache.set(file, { stamp, value });
    return value;
}
export function loadIndex(cfg) {
    return loadCached(indexFile(cfg), "index");
}
//# sourceMappingURL=build.js.map