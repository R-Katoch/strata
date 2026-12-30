/**
 * Internal client libraries — the calls that run inside SOMEONE ELSE'S process.
 *
 * `@pidge/alert-client` lives in alerts/libs/alert-client and is imported by half the estate.
 * The HTTP call it makes is written down exactly once, in the library — so reading each repo
 * alone shows dd-int-backbone importing a package and alerts serving a route, with nothing
 * joining them. The dependency is real and invisible, which is the worst combination.
 *
 * The join is mechanical: a library's calls belong to every service that DEPENDS on it,
 * because that is whose process they run in. The projection is disclosed on the link
 * (`via: "shared-package"`) and on the call (`fromPackage`), so a reader always sees that the
 * evidence line sits in the library's source, not the consumer's.
 *
 * This file is pure functions over file lists and package.json text, so it works per ref and
 * tests without a filesystem. The convention it reads — a named package.json under libs/ or
 * packages/, consumed via dependencies — is npm's, not this estate's.
 */
/** Paths that can DECLARE an estate library: a manifest one level under libs/ or packages/. */
export function libManifestPaths(files) {
    return files.filter((f) => /^(libs|packages)\/[^/]+\/package\.json$/.test(f));
}
/** The name a manifest publishes, or "" when it is private scaffolding. */
export function libName(manifestJson) {
    try {
        const p = JSON.parse(manifestJson);
        return typeof p.name === "string" && p.name ? p.name : "";
    }
    catch {
        return "";
    }
}
/** The estate packages a repo's root manifest depends on, out of the known set. */
export function consumedLibs(rootManifestJson, known) {
    try {
        const p = JSON.parse(rootManifestJson);
        // Runtime dependencies only: a devDependency never runs in the consumer's process, and
        // projecting its calls would invent production edges out of test tooling.
        return Object.keys(p.dependencies ?? {}).filter((d) => known.has(d)).sort();
    }
    catch {
        return [];
    }
}
/**
 * Re-home a library's facts to its consumers.
 *
 * The host repo's copy is dropped when consumers exist — the library's own repo does not RUN
 * this code, its importers do — and kept when nothing consumes it, because then the library's
 * repo is the only home the fact has and dropping it would silently erase a real call.
 */
export function projectLibFacts(facts, libs, consumers, mark) {
    const kept = [];
    const added = [];
    let unconsumed = 0;
    for (const f of facts) {
        const lib = libs.find((l) => l.repo === f.repo && l.ref === f.ref && f.file.startsWith(l.dir));
        if (!lib) {
            kept.push(f);
            continue;
        }
        const who = consumers.get(lib.pkg) ?? [];
        if (!who.length) {
            unconsumed++;
            kept.push(f);
            continue;
        }
        const libRefs = new Set(libs.filter((l) => l.pkg === lib.pkg).map((l) => l.ref));
        const primary = libs.find((l) => l.pkg === lib.pkg).ref;
        for (const c of who) {
            /**
             * Refs pair up, or the projection double-counts.
             *
             * A library on master AND dev_v2 extracts its call twice — once per ref — and each
             * consumer must receive exactly ONE copy: the same-ref one when the library has that
             * ref, else the primary ref's. Projecting every lib-ref copy to every consumer ref
             * handed each consumer the identical call once per library branch.
             */
            const want = libRefs.has(c.ref) ? c.ref : primary;
            if (f.ref !== want)
                continue;
            /**
             * Land on the APPS that import the package, not the repo.
             *
             * In a monorepo the repo is not a service — fulfillment deploys as fulfillment/<app> —
             * so a fact homed to `app: ""` carries a service id nothing else has, and the edge it
             * makes dangles: real, indexed, and invisible in every per-service view. When the
             * consumer's import sites say which apps use the package, each of those apps gets the
             * call (each one's process really makes it); a consumer with no app-level import site
             * stays at repo grain, which is exact for single-app repos.
             */
            for (const app of c.apps?.length ? c.apps : [""]) {
                added.push(mark({ ...f, repo: c.repo, ref: c.ref, app }, lib.pkg, f.repo));
            }
        }
    }
    return { kept, added, unconsumed };
}
//# sourceMappingURL=packages.js.map