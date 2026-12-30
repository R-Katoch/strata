/**
 * The deployable units inside one repository.
 *
 * A repository is where code lives; an app is what RUNS. Treating them as the same thing made
 * misc-services — six deployables with six different jobs — one node called "misc-services",
 * and a change to the payout worker looked like a change to the tax service. The deployment
 * already knows the difference: workloads are named manual-rider-payout-worker, watchtower,
 * wrench — never the repo.
 *
 * Detection reads the FILE LIST of the ref being indexed, never the working tree: the index
 * is per-branch and a clone's checkout is whatever somebody left it on — this estate's
 * misc-services checkout is missing an app that master has, and a detector that looked at
 * disk would have quietly indexed the wrong estate.
 *
 * The detectors are a table of conventions, extensible the same way the language table is.
 * The config can override them for an estate whose layout fits none (`repos[].apps` in
 * graph.yml), and an override is total — a half-applied convention is worse than either side
 * of it. A repo no detector claims is one app, which is what most repos are.
 */
const SHARED_NAMES = new Set(["shared", "common", "lib", "libs", "core", "utils", "types",
    "config", "testing", "e2e", "tools"]);
const DETECTORS = [
    {
        // Nx / turborepo / plain workspaces: apps/<name>/ with a manifest per app.
        name: "apps-dir",
        detect(files) {
            // An app is an apps/<name>/ that HOLDS SOURCE, at any depth. The first rule here
            // required a project.json or package.json, and newer Nx infers projects — eight of
            // misc-services' fourteen apps carry neither, so the manifest rule silently halved the
            // estate; demand's repeat-order then nests its source another level down
            // (apps/repeat-order/worker/src/), so "a direct src/" missed it too. Scaffolding
            // directories hold no source, which is exactly what separates them.
            const names = new Set();
            for (const f of files) {
                const m = /^apps\/([^/]+)\/.+\.(ts|tsx|js|jsx|mjs|cjs|py|java|kt|go|cs|rb|php)$/.exec(f);
                // apps/shared and friends hold code every real app imports — a shared-code folder
                // that merely sits under apps/ is not a deployable, and making it one pollutes the
                // attribution of exactly the code it exists to share. An estate whose folder really
                // IS a deployable named "common" says so in repos[].apps, which skips detection.
                if (m?.[1] && !SHARED_NAMES.has(m[1]))
                    names.add(m[1]);
            }
            return [...names].sort().map((n) => ({ name: n, dir: `apps/${n}/` }));
        },
    },
    {
        // Go: cmd/<name>/ is the standard layout for several binaries in one module.
        name: "cmd-dir",
        detect(files) {
            const names = new Set();
            for (const f of files) {
                const m = /^cmd\/([^/]+)\//.exec(f);
                if (m?.[1])
                    names.add(m[1]);
            }
            return [...names].sort().map((n) => ({ name: n, dir: `cmd/${n}/` }));
        },
    },
    {
        // Gradle/Maven multi-project: <module>/src/main/ at the root, one per module.
        name: "jvm-modules",
        detect(files) {
            const hasBuild = files.some((f) => /^(settings\.gradle(\.kts)?|pom\.xml)$/.test(f));
            if (!hasBuild)
                return [];
            const names = new Set();
            for (const f of files) {
                const m = /^([^/]+)\/src\/main\//.exec(f);
                if (m?.[1])
                    names.add(m[1]);
            }
            // One module is not a monorepo — it is the repo.
            return names.size > 1
                ? [...names].sort().map((n) => ({ name: n, dir: `${n}/` }))
                : [];
        },
    },
];
/** The apps of one ref of one repository: the config's word first, then the detector table. */
export function detectApps(files, override) {
    if (override?.length) {
        return override.map((a) => ({
            name: a.name,
            dir: a.dir.endsWith("/") ? a.dir : `${a.dir}/`,
        }));
    }
    for (const d of DETECTORS) {
        const got = d.detect(files);
        // One app IS the repo: cash-management/apps/cash is not two services, and drawing
        // "cash-management" beside "cash-management/cash" says the estate is bigger than it is.
        // An explicit config override with one entry is still honoured — they chose the name.
        if (got.length === 1)
            return [];
        if (got.length)
            return got;
    }
    return [];
}
/**
 * Which app a file belongs to — or "" for code outside every app directory.
 *
 * "" is an answer, not a failure: libs/ and shared config genuinely belong to the repository,
 * and attributing them to whichever app imports them first would be a guess.
 */
export function appOf(apps, file) {
    for (const a of apps) {
        if (file.startsWith(a.dir))
            return a.name;
    }
    return "";
}
/**
 * One service identity, everywhere: "repo/app" when the file sits in an app, plain "repo"
 * otherwise. Both sides of every join — calls, deploy workloads, env hints, UI labels — spell
 * it with this function, so they can never drift apart.
 */
export function serviceId(repo, app) {
    return app ? `${repo}/${app}` : repo;
}
//# sourceMappingURL=apps.js.map