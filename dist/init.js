import { createInterface } from "node:readline/promises";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { checkboxSelect } from "./select-ui.js";
import { listRemoteRepos, listLocalRepos, liveBranches, suspectDefault, compileBranchPattern, DEFAULT_TOKEN_ENV, DEFAULT_USER_ENV, } from "./forge.js";
import { discoverEnv, renderEnv, parseEnv, datastoreEntries } from "./discover.js";
/**
 * Repository names that conventionally hold deployment configuration.
 *
 * Matched on the NAME only, as a prompt — never as a classification. The deployment word
 * has to BE the name, give or take an organisation prefix: a loose suffix match took
 * `platform-api` and `deploy-notifier-service` for deployment repositories, which is how a
 * helpful prompt turns into noise people learn to skip past.
 */
export const DEPLOY_REPO_NAME = /^(?:[\w.]+-)?(?:gitops|infra|infrastructure|deploy|deployment|deployments|k8s|kube|kubernetes|helm|charts|manifests|argocd)(?:-(?:config|configs|charts|manifests|repo))?$/i;
const say = (s = "") => console.log(s);
/**
 * Make sure the credentials this command is about to ask for cannot be committed.
 *
 * `strata init` writes a real `.env` into the project and tells the reader to paste live
 * connection strings into it, and `.strata/` holds the index built from their code. Neither
 * was ever protected: in a repo without a blanket rule already, the next `git add .` commits
 * both. Appended to, never rewritten, and only for entries that are genuinely absent.
 */
function protectSecrets(dir, say) {
    const wanted = [".env", ".env.local", ".strata/"];
    const path = join(dir, ".gitignore");
    const current = existsSync(path) ? readFileSync(path, "utf8") : "";
    const lines = current.split("\n").map((l) => l.trim());
    // A broader rule already covering the file counts; do not add a duplicate beside it.
    const missing = wanted.filter((w) => !lines.includes(w) && !lines.includes(w.replace(/\/$/, "")));
    if (!missing.length)
        return;
    const header = current.includes("# strata") ? "" : "\n# strata — credentials and the index built from your code\n";
    writeFileSync(path, (current && !current.endsWith("\n") ? `${current}\n` : current) +
        header + missing.join("\n") + "\n");
    say(`  .gitignore: added ${missing.join(", ")} so credentials are not committed`);
}
function statePath(configPath) {
    return join(dirname(resolve(configPath)), ".strata", "init.json");
}
export function loadState(configPath) {
    const p = statePath(configPath);
    if (!existsSync(p))
        return null;
    try {
        return JSON.parse(readFileSync(p, "utf8"));
    }
    catch {
        return null;
    }
}
function clearState(configPath) {
    const p = statePath(configPath);
    if (existsSync(p))
        rmSync(p);
}
function saveState(configPath, s) {
    const p = statePath(configPath);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ ...s, updatedAt: new Date().toISOString() }, null, 2));
}
/**
 * Piped answers are ANSWERS, not noise.
 *
 * This used to return the fallback whenever stdin was not a terminal, which silently threw
 * away everything a piped run said — `printf "bitbucket\npidge\n" | strata init` asked
 * nothing and did whatever the defaults did, which reads as "my inputs didn't work".
 * Non-terminal stdin is now consumed line by line; only when it runs OUT of lines does a
 * question fall back to its default (so `strata init < /dev/null` still never hangs). The
 * question and the answer taken are both echoed, so a piped run's log shows the dialogue.
 */
const piped = {
    started: false, done: false,
    lines: [],
    waiters: [],
};
function nextPipedLine() {
    if (!piped.started) {
        piped.started = true;
        const r = createInterface({ input: process.stdin, terminal: false });
        r.on("line", (l) => {
            const w = piped.waiters.shift();
            if (w)
                w(l);
            else
                piped.lines.push(l);
        });
        r.on("close", () => {
            piped.done = true;
            for (const w of piped.waiters.splice(0))
                w(null);
        });
    }
    if (piped.lines.length)
        return Promise.resolve(piped.lines.shift());
    if (piped.done)
        return Promise.resolve(null);
    return new Promise((res) => piped.waiters.push(res));
}
async function ask(q, fallback = "") {
    if (!process.stdin.isTTY) {
        process.stdout.write(q);
        const line = await nextPipedLine();
        const a = (line ?? "").trim();
        process.stdout.write(`${a || fallback}\n`);
        return a || fallback;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const a = (await rl.question(q)).trim();
        return a || fallback;
    }
    finally {
        rl.close();
    }
}
/**
 * A fixed-choice question that refuses a typo instead of casting it.
 *
 * The forge answer used to go straight into `as ForgeKind`, so "bitbucet" became a forge
 * and failed three questions later with an error about something else. Unique prefixes are
 * accepted ("bit" → bitbucket); an answer matching nothing is said back and re-asked.
 */
async function askChoice(q, options, fallback) {
    for (let tries = 0; tries < 3; tries++) {
        const a = (await ask(q, fallback)).toLowerCase();
        const hits = options.filter((o) => o === a || o.startsWith(a));
        if (a && hits.length === 1)
            return hits[0];
        say(`  "${a}" is not one of: ${options.join(" / ")}${hits.length > 1 ? " (ambiguous)" : ""}`);
    }
    say(`  taking the default: ${fallback}`);
    return fallback;
}
function clone(url, dir) {
    return new Promise((ok) => {
        // `--no-checkout` because nothing here reads a working tree — every fact comes from
        // `cat-file` at a ref. It saves the checkout entirely: faster, and a repo the user never
        // opens does not take disk for a tree nobody looks at.
        execFile("git", ["clone", "--no-checkout", "--quiet", url, dir], { timeout: 900_000 }, (err, _o, stderr) => ok(err ? { ok: false, why: String(stderr || err).split("\n")[0] ?? "clone failed" } : { ok: true, why: "" }));
    });
}
/** `1-4,7,12` / `all` / `none` over a numbered list. */
function parseSelection(answer, total) {
    const a = answer.trim().toLowerCase();
    if (!a || a === "all")
        return [...Array(total).keys()];
    if (a === "none")
        return [];
    const picked = new Set();
    for (const part of a.split(/[,\s]+/)) {
        if (!part)
            continue;
        const range = /^(\d+)\s*-\s*(\d+)$/.exec(part);
        if (range) {
            const lo = Number(range[1]), hi = Number(range[2]);
            for (let i = lo; i <= hi; i++)
                if (i >= 1 && i <= total)
                    picked.add(i - 1);
            continue;
        }
        const n = Number(part);
        if (Number.isInteger(n) && n >= 1 && n <= total)
            picked.add(n - 1);
    }
    return [...picked].sort((x, y) => x - y);
}
function monthsAgo(iso) {
    if (!iso)
        return Infinity;
    return (Date.now() - Date.parse(iso)) / (86_400_000 * 30.44);
}
function ageLabel(iso) {
    if (!iso)
        return "unknown";
    const m = monthsAgo(iso);
    if (m < 1)
        return `${Math.max(1, Math.round(m * 30))}d ago`;
    if (m < 24)
        return `${Math.round(m)}mo ago`;
    return `${(m / 12).toFixed(1)}y ago`;
}
/** The whole flow. Returns the phase it reached, so the CLI can print the right next step. */
export async function runInit(opts) {
    const cfgPath = resolve(opts.configPath);
    const envPath = resolve(opts.envPath);
    let st = loadState(cfgPath);
    /**
     * A resumed setup says what it remembers, and the person can refuse it.
     *
     * The state pinned the first run's answers; rerunning and typing something different did
     * NOTHING, because the questions were never asked again — "I gave pidge and pidge-org and
     * it didn't work". Resume is still the default (it is what makes the token round-trip
     * painless), but it happens out loud, and "restart" actually restarts.
     */
    if (st && !opts.yes) {
        say(`Resuming the setup started here: ${st.forge}` +
            (st.forge === "local" ? ` clones in ${st.root}` : ` workspace "${st.workspace}"`) +
            `, phase: ${st.phase}.`);
        const a = await ask(`Continue with that, or start over? [continue/restart] (continue) `, "continue");
        if (/^r/i.test(a.trim())) {
            st = null;
            clearState(cfgPath);
            say(`Starting over.`);
        }
    }
    // ---------------------------------------------------------------- phase: access
    if (!st) {
        const forge = (opts.forge ?? await askChoice("Where do your repositories live? [bitbucket / github / gitlab / local] (local) ", ["bitbucket", "github", "gitlab", "local"], "local"));
        const isLocal = forge === "local";
        const root = resolve(opts.root ?? await ask(isLocal ? "Directory holding your clones (.) " : "Directory to clone into (.) ", "."));
        let workspace = isLocal ? root : (opts.workspace ?? "");
        if (!isLocal && !workspace) {
            // The one answer with no sensible default — so insist, with the place to find it.
            for (let tries = 0; !workspace && tries < 3; tries++) {
                workspace = await ask(`${forge} workspace / organisation — the slug in ${forge === "bitbucket"
                    ? "bitbucket.org/<slug>" : forge === "github" ? "github.com/<slug>" : "gitlab.com/<slug>"}: `, "");
            }
            if (!workspace)
                throw new Error("a workspace or organisation name is required for a forge");
        }
        const organisation = opts.organisation ?? await ask(`Organisation name, for labelling (${isLocal ? "my-org" : workspace}) `, isLocal ? "my-org" : workspace);
        st = {
            phase: isLocal ? "select" : "access",
            forge, workspace, root, organisation,
            tokenEnv: isLocal ? "" : DEFAULT_TOKEN_ENV[forge],
            ...(DEFAULT_USER_ENV[forge] ? { userEnv: DEFAULT_USER_ENV[forge] } : {}),
            ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
            repos: [], pendingCredentials: [], updatedAt: "",
        };
        saveState(cfgPath, st);
    }
    const env = { ...parseEnv(existsSync(envPath) ? readFileSync(envPath, "utf8") : ""), ...process.env };
    if (st.phase === "access") {
        const token = env[st.tokenEnv];
        // No token is not automatically a blocker. A public organisation can be listed
        // anonymously, and demanding a credential the reader does not need sends them off to
        // create one before discovering it was unnecessary. Try first; ask only if asked to.
        if (!token) {
            try {
                const probe = await listRemoteRepos({
                    kind: st.forge, workspace: st.workspace, token: "",
                    ...(st.baseUrl ? { baseUrl: st.baseUrl } : {}),
                });
                /**
                 * An anonymous 200 with zero repositories is not "readable anonymously" — forges
                 * answer that for a private workspace too, showing only its public repos. Declaring
                 * success here sent the run on to a listing that died with "no repositories found",
                 * which points at everything except the actual fix. Zero visible repos keeps the
                 * run in the token flow, with the reason said out loud.
                 */
                if (probe.length) {
                    say(`\n${st.workspace} is readable without a token — continuing anonymously.`);
                    say(`(a token is only needed for private repositories)`);
                    st.phase = "select";
                    saveState(cfgPath, st);
                }
                else {
                    say(`\n${st.workspace} exists, but no repositories are visible without a token.`);
                    say(`If its repositories are private, that is why — a read-only token will show them.`);
                }
            }
            catch (e) {
                /**
                 * "Doesn't exist" and "needs a login" are different problems with different fixes,
                 * and both used to route to the token file. Typing `pidge` where the slug is
                 * `pidge-org` then dead-ended on credentials that would never have helped. A 404 is
                 * the forge saying the NAME is wrong — so say that, and ask again right here.
                 */
                const msg = e instanceof Error ? e.message : String(e);
                if (/^404\b/.test(msg) && !opts.workspace) {
                    say(`\n"${st.workspace}" does not exist on ${st.forge} — that is the 404 talking, ` +
                        `not a permissions problem.`);
                    say(`The workspace is the slug in the URL: ${st.forge === "bitbucket"
                        ? "bitbucket.org/<slug>" : st.forge === "github" ? "github.com/<slug>" : "gitlab.com/<slug>"}.`);
                    const again = (await ask(`${st.forge} workspace / organisation name: `, "")).trim();
                    if (again && again !== st.workspace) {
                        st.workspace = again;
                        if (st.organisation === "" || st.organisation === st.workspace)
                            st.organisation = again;
                        saveState(cfgPath, st);
                        return runInit(opts);
                    }
                }
                if (/^404\b/.test(msg)) {
                    // A wrong name is not a credentials problem — writing a token file here hands the
                    // reader a remedy for a disease they do not have. Stop on the actual fix instead.
                    say(`\nNothing to set up until the workspace name is right. Re-run \`strata init\` and` +
                        ` answer "restart"${opts.workspace ? `, or correct the --workspace flag` : ""}.`);
                    return st;
                }
                // Genuinely needs credentials (401/403, or a private workspace); fall through.
            }
        }
        if (st.phase === "access" && !token) {
            // Stop and ask, in the file rather than at the prompt — a token is pasted into an editor,
            // not typed into a terminal where it lands in shell history.
            const required = [
                { name: st.tokenEnv, kind: "other", sites: [`${st.forge} API access — read-only is enough`], count: 1 },
            ];
            if (st.userEnv) {
                required.push({ name: st.userEnv, kind: "other",
                    sites: [`${st.forge} username (needed only for an app password, not a token)`], count: 1 });
            }
            const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
            protectSecrets(dirname(envPath), say);
            writeFileSync(envPath, renderEnv(required, existing, required.map((r) => r.name)));
            say();
            say(`Wrote ${envPath}`);
            say(`Fill in ${st.tokenEnv}${st.userEnv ? ` (and ${st.userEnv} if you are using an app password)` : ""}, then run:`);
            say();
            say(`    strata init`);
            say();
            return st;
        }
        if (st.phase === "access") {
            st.phase = "select";
            saveState(cfgPath, st);
        }
    }
    // ---------------------------------------------------------------- phase: select
    if (st.phase === "select") {
        say(`Listing repositories…`);
        let repos;
        if (st.forge === "local") {
            repos = await listLocalRepos(st.root);
        }
        else {
            repos = await listRemoteRepos({
                kind: st.forge, workspace: st.workspace, token: env[st.tokenEnv] ?? "",
                ...(st.userEnv && env[st.userEnv] ? { user: env[st.userEnv] } : {}),
                ...(st.baseUrl ? { baseUrl: st.baseUrl } : {}),
            });
            repos.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
        }
        if (!repos.length) {
            // Say what would change the answer, not just that it is empty.
            if (st.forge === "local") {
                throw new Error(`no git repositories found under ${st.root} — ` +
                    `"root" should be the directory that HOLDS the clones, not a clone itself`);
            }
            throw new Error(env[st.tokenEnv]
                ? `no repositories visible in ${st.workspace} — the token authenticates but sees none; ` +
                    `check it was created in that workspace with repository read scope`
                : `no repositories visible in ${st.workspace} without a token — private repositories ` +
                    `need one; fill ${st.tokenEnv} in ${envPath} and re-run strata init`);
        }
        let chosen;
        if (opts.select?.length) {
            const want = new Set(opts.select);
            chosen = repos.filter((r) => want.has(r.name));
            const missing = opts.select.filter((n) => !repos.some((r) => r.name === n));
            if (missing.length)
                say(`  not found, skipped: ${missing.join(", ")}`);
        }
        else if (opts.all) {
            chosen = repos;
        }
        else if (opts.sinceMonths) {
            say(`${repos.length} repositories found.`);
            chosen = repos.filter((r) => monthsAgo(r.updatedAt) <= opts.sinceMonths);
            say(`  ${chosen.length} active in the last ${opts.sinceMonths} months`);
        }
        else {
            /**
             * A checkbox, not "type 1-12,15".
             *
             * Counting line numbers by eye across fifty repos and retyping the ranges on every slip
             * is the opposite of foolproof. On a real terminal the list is navigable and toggleable,
             * pre-selected to the repos active in the last year; piped and scripted runs keep the
             * text form so automation never changes.
             */
            const picked2 = await checkboxSelect(`Which repositories should strata index?`, repos.map((r) => ({
                label: r.name,
                hint: `${ageLabel(r.updatedAt)}${r.defaultBranch ? `  (${r.defaultBranch})` : ""}`,
                selected: monthsAgo(r.updatedAt) <= 12,
            })));
            if (picked2) {
                chosen = picked2.map((i) => repos[i]);
            }
            else {
                say();
                say(`${repos.length} repositories, most recently active first:`);
                say();
                repos.forEach((r, i) => {
                    say(`  ${String(i + 1).padStart(3)}. ${r.name.padEnd(28)} ${ageLabel(r.updatedAt).padStart(9)}` +
                        `${r.defaultBranch ? `   (${r.defaultBranch})` : ""}`);
                });
                say();
                const def = repos.filter((r) => monthsAgo(r.updatedAt) <= 12);
                const answer = await ask(`Which to index? e.g. 1-12,15  ·  "all"  ·  blank = the ${def.length} active in the last 12 months\n> `, "");
                chosen = answer.trim() ? parseSelection(answer, repos.length).map((i) => repos[i]) : def;
            }
        }
        if (!chosen.length)
            throw new Error("nothing selected");
        // A deployment repo that is not indexed is the quietest gap there is: every
        // `process.env.X` stays a dead end, and nothing in the output explains why. It is also
        // cheap — a few thousand YAML files, no symbols — so it is worth one question.
        const deployish = repos.filter((r) => DEPLOY_REPO_NAME.test(r.name));
        const missingDeploy = deployish.filter((r) => !chosen.some((c) => c.name === r.name));
        if (missingDeploy.length) {
            say();
            say(`  ${missingDeploy.map((r) => r.name).join(", ")} ` +
                `look${missingDeploy.length === 1 ? "s" : ""} like your deployment repository.`);
            say(`  Without it, strata can see that a service reads an environment variable but ` +
                `never what that variable carries — so no config value is traceable.`);
            const yes = await ask(`  Add ${missingDeploy.length === 1 ? "it" : "them"}? [Y/n] `, "y");
            if (!/^n/i.test(yes.trim()))
                chosen = [...chosen, ...missingDeploy];
        }
        // Clone anything chosen that is not on disk. Without this, a forge-driven init can only
        // ever index what somebody happened to clone already — which is the blind spot that makes
        // cross-repo questions wrong in the first place.
        const targets = [];
        const picked = [];
        say();
        // Clone FIRST, every repo, before any branch question is asked. The pattern prompt shows
        // which branch it would pick, and that preview is the whole reason the prompt exists — on
        // a forge run nothing is on disk yet, so asking first makes it preview against nothing.
        const ready = [];
        for (const r of chosen) {
            const dir = r.path ?? join(st.root, r.name);
            if (!existsSync(join(dir, ".git"))) {
                if (!r.cloneUrl) {
                    say(`  ${r.name}: not on disk and no clone URL — skipped`);
                    continue;
                }
                process.stdout.write(`  cloning ${r.name}… `);
                let c = await clone(r.cloneUrl, dir);
                // SSH first because it is what a developer with a key expects; HTTPS second because
                // it is what works without one. Trying both beats guessing which the reader has.
                if (!c.ok && r.httpsUrl && r.httpsUrl !== r.cloneUrl && /publickey|Permission denied|Host key/i.test(c.why)) {
                    c = await clone(r.httpsUrl, dir);
                    if (c.ok)
                        say("done (over https)");
                }
                if (c.ok && !/https/.test(String(c.why)))
                    say("done");
                if (!c.ok) {
                    say(`failed (${c.why}) — skipped`);
                    continue;
                }
            }
            ready.push(r);
        }
        if (!ready.length)
            throw new Error("no repository could be read");
        // Ask how this organisation names its branches, BEFORE resolving any.
        //
        // Asked once for the whole estate rather than per repo, and asked with a preview, because
        // a pattern that matches nothing looks exactly like a repo with no branches. Showing the
        // matches turns a silent misconfiguration into an obvious one, at the only moment it is
        // cheap to fix.
        if (!st.branchPatterns) {
            // Preview against a repo that is already on disk — on a forge run nothing is cloned yet,
            // so the first CLONED repo is the only one whose branches can be read.
            const sample = ready.find((r) => existsSync(join(r.path ?? join(st.root, r.name), ".git")));
            let sampleRefs = [];
            if (sample) {
                const dir = sample.path ?? join(st.root, sample.name);
                sampleRefs = await liveBranches(dir, sample.defaultBranch, { max: 400, withinDays: 0 });
            }
            const askPattern = async (label, fallback) => {
                for (;;) {
                    const answer = await ask(`\n${label} branch name or regex (${fallback}): `, fallback);
                    const re = compileBranchPattern(answer);
                    if (!re) {
                        say(`  "${answer}" is not a valid regular expression — try again.`);
                        continue;
                    }
                    if (sampleRefs.length) {
                        const hits = sampleRefs.filter((b) => re.test(b.ref));
                        if (!hits.length) {
                            say(`  matches NOTHING in ${sample.name}. That is allowed, but check it is what you meant.`);
                        }
                        else {
                            // The CHOSEN branch is stated, not just the matches. Only one is indexed per
                            // line of development, and which one is the decision being confirmed here.
                            const chosenRef = hits[0];
                            say(`  ${sample.name}: will index ${chosenRef.ref} (${chosenRef.updatedAt.slice(0, 10)})` +
                                (hits.length > 1
                                    ? ` — most recent of ${hits.length}; ignoring ${hits.slice(1, 4).map((h) => h.ref).join(", ")}`
                                    : ""));
                        }
                    }
                    return answer;
                }
            };
            say(`\nHow does ${st.organisation} name its long-lived branches?`);
            say(`A plain name works ("master"). So does a regex, for versioned branches ("dev_v\\d+").`);
            const production = opts.production ?? await askPattern("Production", "master");
            const integration = opts.integration ?? await askPattern("Integration / dev", "dev");
            st.branchPatterns = { production, integration };
            saveState(cfgPath, st);
        }
        for (const r of ready) {
            const dir = r.path ?? join(st.root, r.name);
            // The forge's declared default is a claim, not a fact — check it before trusting it.
            const suspect = await suspectDefault(dir, r.defaultBranch);
            const defaultBranch = suspect ? suspect.better : r.defaultBranch;
            if (suspect) {
                say(`  ${r.name}: the forge says the default branch is "${r.defaultBranch}" (${suspect.defaultCommits} ` +
                    `commit(s)), but "${suspect.better}" has ${suspect.betterCommits}. Using "${suspect.better}".`);
            }
            const branches = await liveBranches(dir, defaultBranch, {
                max: opts.maxRefs ?? 3, withinDays: 120,
                ...(st.branchPatterns ? { patterns: st.branchPatterns } : {}),
            });
            const refs = branches.map((b) => b.ref);
            say(`  ${r.name.padEnd(28)} ${refs.join(", ")}`);
            picked.push({ name: r.name, refs });
            targets.push({ repo: r.name, dir, refs: refs.slice(0, 1) });
        }
        if (!picked.length)
            throw new Error("no repository could be read");
        say();
        say(`Reading your code for the accesses it needs…`);
        const vars = await discoverEnv(targets, say);
        // Datastores are written from what the code actually reads, so a connection filled into
        // `.env` is already wired to something that will use it.
        st.datastores = datastoreEntries(vars);
        writeGraphYml(cfgPath, st, picked);
        say();
        say(`Wrote ${cfgPath} — ${picked.length} repos, ` +
            `${picked.reduce((n, r) => n + r.refs.length, 0)} branches, ` +
            `${st.datastores.length} datastore(s).`);
        const required = [st.tokenEnv, ...(st.userEnv ? [st.userEnv] : [])].filter(Boolean);
        const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
        protectSecrets(dirname(cfgPath), say);
        const forgeVars = required.map((name) => ({
            name, kind: "other", sites: [`${st.forge} API access`], count: 1,
        }));
        /**
         * `.env` carries only what a person has to FILL — the forge token and the datastores.
         *
         * Discovery finds every variable the code reads, and all of them used to be written here
         * "so the list is the whole truth". On a thirty-repo estate that is 900+ empty lines
         * burying the twenty that matter, which makes the file unfillable — the opposite of what
         * an env file is for. The whole truth still exists, one directory over, where a person
         * goes to LOOK something up rather than to fill it in.
         */
        const needed = [...forgeVars, ...vars.filter((v) => v.kind === "datastore")];
        writeFileSync(envPath, renderEnv(needed, existing, required));
        const rest = vars.filter((v) => v.kind !== "datastore");
        const invPath = join(dirname(cfgPath), ".strata", "env-inventory.txt");
        mkdirSync(dirname(invPath), { recursive: true });
        writeFileSync(invPath, [
            `# Every environment variable the code reads — the full inventory behind .env.`,
            `# None of these are needed to index; they are recorded so the list is the whole truth.`,
            ``,
            ...rest.map((v) => `${v.name.padEnd(44)} ${v.sites[0] ?? ""}${v.count > 1 ? `  (+${v.count - 1} more)` : ""}`),
            ``,
        ].join("\n"));
        st.repos = picked;
        st.pendingCredentials = vars.filter((v) => v.kind === "datastore" && !env[v.name]).map((v) => v.name);
        st.phase = "credentials";
        saveState(cfgPath, st);
        say();
        say(`Wrote ${envPath} — ${needed.length} variable(s) to fill, ` +
            `${st.datastores.length} of them datastore connections.`);
        say(`(${rest.length} other variables your code reads are listed in ${invPath} — none are needed)`);
    }
    // ------------------------------------------------------------ phase: credentials
    if (st.phase === "credentials") {
        const still = st.pendingCredentials.filter((n) => !env[n]);
        if (still.length && !opts.skipCredentials) {
            say();
            say(`${still.length} datastore connection(s) are not filled in yet:`);
            for (const n of still.slice(0, 12))
                say(`    ${n}`);
            if (still.length > 12)
                say(`    … and ${still.length - 12} more`);
            say();
            say(`Fill in the ones you want schema-aware answers for (read-only is enough — only the`);
            say(`catalog is read, never row data), then run:`);
            say();
            say(`    strata init          # continues from here`);
            say();
            say(`Or skip them entirely and index code alone:`);
            say();
            say(`    strata init --skip-credentials`);
            say();
            return st;
        }
        st.phase = "ready";
        st.pendingCredentials = still;
        saveState(cfgPath, st);
    }
    return st;
}
/**
 * Write `graph.yml`.
 *
 * Generated with its reasoning in it, because this file is edited by hand afterwards and an
 * unexplained setting gets "tidied up". The branch list in particular looks redundant until
 * you know that dropping it makes every answer silently about one branch.
 */
/** The ref the most repos have in common — the only sane default for a repo that names none. */
function commonRef(repos) {
    const counts = new Map();
    for (const r of repos)
        for (const ref of r.refs)
            counts.set(ref, (counts.get(ref) ?? 0) + 1);
    let best = "master", bestN = 0;
    for (const [ref, n] of counts) {
        // Ties go to the shorter name, which in practice is the production line (`master` over
        // `dev_v16`) rather than an arbitrary pick.
        if (n > bestN || (n === bestN && ref.length < best.length)) {
            best = ref;
            bestN = n;
        }
    }
    return best;
}
function writeGraphYml(cfgPath, st, repos) {
    const rel = resolve(st.root) === dirname(resolve(cfgPath)) ? "." : st.root;
    const lines = [
        `# Written by \`strata init\` on ${new Date().toISOString().slice(0, 10)}. Safe to edit by hand.`,
        ``,
        `organisation: ${st.organisation}`,
        `root: ${rel}                     # the directory holding the clones`,
        `out: .strata                   # where the index is written, relative to root`,
        ``,
        `# Branches to index when a repo names none of its own.`,
        `#`,
        `# The branch most repos share, not whichever repo happened to sort first — a fallback of`,
        `# one repo's integration branch would silently mis-index every repo that lacks it.`,
        `refs: [${commonRef(repos)}]`,
        ``,
        `# How this organisation names its long-lived branches, as regular expressions.`,
        `# Used when re-running \`strata init\` to pick branches for a repo; the per-repo \`refs\``,
        `# below always win. Asked rather than guessed: one estate's integration branch is`,
        `# \`develop\`, another's is \`dev_v16\`, and in a third the higher version number is dead.`,
        `branchPatterns:`,
        `  production: ${st.branchPatterns?.production ?? "master"}`,
        `  integration: ${st.branchPatterns?.integration ?? "dev"}`,
        ``,
        `# Each repo lists the branches that are ALIVE for it, newest first.`,
        `#`,
        `# The list is per-repo and explicit on purpose. Branch naming is not consistent across an`,
        `# estate — one repo's integration branch is \`develop\`, another's is \`dev_v2\`, and a`,
        `# higher version number is not reliably the live one. More importantly, an index built`,
        `# from one branch answers confidently about that branch while the reader assumes it`,
        `# covers the system; code live on an integration branch for weeks is simply invisible.`,
        `repos:`,
    ];
    for (const r of repos) {
        lines.push(`  - name: ${r.name}`);
        lines.push(`    refs: [${r.refs.join(", ")}]`);
    }
    lines.push(``, `# Datastores to read schema from, derived from the variables your code reads.`, `#`, `# \`urlEnv\` names the variable in .env — never the value. Only the catalog is read`, `# (table and column names), never a row, and \`strata catalog\` uses it to settle columns`, `# a query did not qualify. \`strata dispatch\` is the one command that reads VALUES, and`, `# only from columns whose name says they hold a route — to link a config row to the`, `# endpoint it names. Both are read-only and refuse a production datastore by default.`, `# a parser cannot attribute. Add \`userEnv\`/\`passwordEnv\` when credentials are kept`, `# apart from the URL, and correct any engine marked unknown.`, ...(st.datastores?.length
        ? ["datastores:", ...st.datastores.flatMap((d) => [
                `  - name: ${d.name}`,
                `    engine: ${d.engine}`,
                `    env: ${d.env}`,
                `    urlEnv: ${d.urlEnv}`,
            ])]
        : ["datastores: []"]), ``, `patterns:`, `  internalPackages: []           # e.g. "@acme/" — tells internal deps from third-party`, `  exclude: []                    # extra path fragments never parsed`, ``, `# Golden queries: facts you already know, re-checked on every build.`, `#`, `# An index degrades quietly. A parser change or a repo that stopped being fetched makes`, `# answers emptier, not obviously wrong, and "nothing found" always looks like a valid`, `# result. Add a few things you know to be true and \`strata check\` will tell you when`, `# the index stops knowing them.`, `checks: []`, ``);
    writeFileSync(cfgPath, lines.join("\n"));
}
//# sourceMappingURL=init.js.map