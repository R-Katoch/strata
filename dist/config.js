import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, isAbsolute, join } from "node:path";
import { parse } from "yaml";
/** Warned once per process, not once per loadConfig — tests and CLIs call this repeatedly. */
const warnedExcludes = new Set();
const DEFAULT_EXCLUDE = [
    "node_modules/", "dist/", "build/", ".next/", "coverage/",
    // Root-anchored (the leading slash): Go and PHP vendor their dependencies into a top-level
    // vendor/, and Rust/Maven build into a top-level target/ — but "vendor" is also an ordinary
    // DOMAIN word, and matching it anywhere deleted dd-int-backbone's src/vendor/ controllers:
    // every /channel/vendor route production serves read as a blind spot because the reader had
    // silently never seen the file.
    "/vendor/", "__pycache__/", ".venv/", "/target/",
    // Minified and generated output parses slowly and tells you nothing.
    ".min.js", ".bundle.js", ".d.ts", ".pb.go",
];
/** Read and normalise `graph.yml`. Throws with a usable message rather than a stack. */
export function loadConfig(file) {
    const path = resolve(file);
    if (!existsSync(path))
        throw new Error(`no config at ${path} — write a graph.yml, or pass --config`);
    let raw;
    try {
        raw = (parse(readFileSync(path, "utf8")) ?? {});
    }
    catch (err) {
        throw new Error(`${path} is not valid YAML: ${String(err.message).slice(0, 200)}`);
    }
    const root = typeof raw.root === "string"
        ? (isAbsolute(raw.root) ? raw.root : resolve(dirname(path), raw.root))
        : dirname(path);
    const refs = asStrings(raw.refs);
    if (!refs.length) {
        throw new Error(`${path} lists no \`refs\`. Name the branches to index — at least the production one and ` +
            `each live integration branch. A single-ref index reports code on other branches as absent.`);
    }
    const repos = asArray(raw.repos).map((r, i) => {
        const o = typeof r === "string" ? { name: r } : r;
        const name = typeof o.name === "string" ? o.name : "";
        if (!name)
            throw new Error(`${path}: repos[${i}] has no name`);
        const own = asStrings(o.refs);
        return {
            name,
            ...(typeof o.path === "string" ? { path: o.path } : {}),
            refs: own.length ? own : refs,
            exclude: asStrings(o.exclude),
        };
    });
    // An empty repo list is not fatal here. `strata catalog` reads databases and needs no repos
    // at all, and refusing to load the config would make the schema unreadable until the code
    // index exists — an ordering nobody asked for. Commands that genuinely need repos say so.
    if (!repos.length && !process.env.STRATA_ALLOW_EMPTY_REPOS) {
        // Deliberately a warning, not a throw: see above.
    }
    const datastores = asArray(raw.datastores).map((d, i) => {
        const o = (d ?? {});
        const name = typeof o.name === "string" ? o.name : "";
        const engine = typeof o.engine === "string" ? o.engine : "";
        if (!name || !engine)
            throw new Error(`${path}: datastores[${i}] needs a name and an engine`);
        return {
            name, engine,
            env: typeof o.env === "string" ? o.env : "unknown",
            ...(typeof o.urlEnv === "string" ? { urlEnv: o.urlEnv } : {}),
            ...(typeof o.userEnv === "string" ? { userEnv: o.userEnv } : {}),
            ...(typeof o.passwordEnv === "string" ? { passwordEnv: o.passwordEnv } : {}),
            ...(typeof o.sample === "number" ? { sample: o.sample } : {}),
        };
    });
    const p = (raw.patterns ?? {});
    return {
        organisation: typeof raw.organisation === "string" ? raw.organisation : "unnamed",
        root,
        refs,
        repos,
        datastores,
        patterns: {
            ...(typeof p.cdcTopic === "string" ? { cdcTopic: p.cdcTopic } : {}),
            internalPackages: asStrings(p.internalPackages),
            ...(p.serviceUrls && typeof p.serviceUrls === "object"
                ? { serviceUrls: Object.fromEntries(Object.entries(p.serviceUrls).map(([k, v]) => [k, String(v)])) }
                : {}),
            ...(p.deployAliases && typeof p.deployAliases === "object"
                ? { deployAliases: Object.fromEntries(Object.entries(p.deployAliases).map(([k, v]) => [k, String(v)])) }
                : {}),
            exclude: [...DEFAULT_EXCLUDE, ...asStrings(p.exclude).map((ex) => {
                    // A bare vendor/ or target/ matches ANYWHERE, which is how src/vendor/ application
                    // code got silently deleted. Configs written before the root-anchor rule keep
                    // working, loudly.
                    if ((ex === "vendor/" || ex === "target/") && !warnedExcludes.has(ex)) {
                        warnedExcludes.add(ex);
                        console.error(`graph.yml: exclude "${ex}" matches anywhere — src/${ex} application `
                            + `code would be silently skipped. Use "/${ex}" to anchor it to the repo root; `
                            + `treating it as "/${ex}".`);
                        return `/${ex}`;
                    }
                    if (ex === "vendor/" || ex === "target/")
                        return `/${ex}`;
                    return ex;
                })],
        },
        ...(typeof raw.envFile === "string" ? { envFile: raw.envFile } : {}),
        ...(typeof raw.notes === "string" ? { notes: raw.notes } : {}),
        ...(raw.telemetry && typeof raw.telemetry === "object"
            && typeof raw.telemetry.prometheus === "string"
            ? { telemetry: {
                    prometheus: String(raw.telemetry.prometheus),
                    ...((raw.telemetry.headers
                        && typeof raw.telemetry.headers === "object")
                        ? { headers: Object.fromEntries(Object.entries(raw.telemetry.headers)
                                .map(([k, v]) => [k, String(v)])) }
                        : {}),
                } }
            : {}),
        out: typeof raw.out === "string" ? raw.out : ".strata",
        ...(raw.branchPatterns && typeof raw.branchPatterns === "object"
            ? { branchPatterns: {
                    ...(typeof raw.branchPatterns.production === "string"
                        ? { production: String(raw.branchPatterns.production) } : {}),
                    ...(typeof raw.branchPatterns.integration === "string"
                        ? { integration: String(raw.branchPatterns.integration) } : {}),
                } }
            : {}),
        checks: asArray(raw.checks).map((c) => {
            const o = (c ?? {});
            return {
                name: String(o.name ?? o.subject ?? "unnamed"),
                subject: String(o.subject ?? ""),
                ...(o.expectRepos ? { expectRepos: asStrings(o.expectRepos) } : {}),
                ...(o.rejectRepos ? { rejectRepos: asStrings(o.rejectRepos) } : {}),
                ...(o.expectNowhere === true ? { expectNowhere: true } : {}),
                ...(typeof o.expectKind === "string" ? { expectKind: o.expectKind } : {}),
                ...(typeof o.minSites === "number" ? { minSites: o.minSites } : {}),
            };
        }),
    };
}
/**
 * Where this machine remembers its graph lives.
 *
 * A cross-repo index is used from OTHER repositories by definition, so a config path resolved
 * against the current directory is wrong almost every time it matters: `strata blast` run from
 * a service repo would say "no graph.yml here, run init" when a perfectly good index exists.
 */
export function pointerPath() {
    return resolve(homedir(), ".strata", "config-path");
}
/** Remember this config as the default, so later commands work from anywhere. */
export function rememberConfig(configPath) {
    const p = pointerPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, resolve(configPath));
}
export function findConfigWithSource(explicit) {
    if (explicit)
        return { path: resolve(explicit), source: "flag" };
    const fromEnv = process.env.STRATA_CONFIG;
    if (fromEnv && existsSync(fromEnv))
        return { path: resolve(fromEnv), source: "env" };
    let dir = process.cwd();
    for (;;) {
        const candidate = join(dir, "graph.yml");
        if (existsSync(candidate))
            return { path: candidate, source: "search" };
        const up = dirname(dir);
        if (up === dir)
            break;
        dir = up;
    }
    const pointer = pointerPath();
    if (existsSync(pointer)) {
        const remembered = readFileSync(pointer, "utf8").trim();
        if (remembered && existsSync(remembered))
            return { path: remembered, source: "remembered" };
    }
    return { path: "", source: "none" };
}
export function findConfig(explicit) {
    return findConfigWithSource(explicit).path;
}
/** Absolute path to a repo's clone. */
export function repoPath(cfg, repo) {
    const p = repo.path ?? repo.name;
    return isAbsolute(p) ? p : resolve(cfg.root, p);
}
function asArray(v) {
    return Array.isArray(v) ? v : [];
}
function asStrings(v) {
    return asArray(v).filter((x) => typeof x === "string" && x.trim() !== "");
}
//# sourceMappingURL=config.js.map