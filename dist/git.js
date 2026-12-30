import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
function git(dir, args, maxBuffer = 64 << 20) {
    return new Promise((ok) => {
        execFile("git", ["-C", dir, ...args], { maxBuffer, timeout: 600_000 }, (err, stdout, stderr) => {
            ok({ code: err ? (err.code ?? 1) : 0, out: (stdout || stderr || "").toString() });
        });
    });
}
export function isRepo(dir) {
    return existsSync(join(dir, ".git"));
}
/**
 * Which of the wanted refs this clone actually has, and where each points.
 *
 * A ref that is configured but missing is reported rather than skipped silently: "dev_v16 is
 * not in this clone" is a finding — it is how a dead branch, a typo, or a clone that was never
 * fetched gets noticed. Guessing past it is how an index quietly covers less than it claims.
 */
export async function resolveRefs(dir, wanted) {
    const found = [];
    const missing = [];
    for (const ref of wanted) {
        // Prefer the remote-tracking ref: it is what the server has, not what this clone happens
        // to have checked out or left behind months ago.
        let r = await git(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${ref}`]);
        if (r.code !== 0 || !r.out.trim())
            r = await git(dir, ["rev-parse", "--verify", "--quiet", ref]);
        const sha = r.out.trim();
        if (r.code === 0 && sha)
            found.push({ ref, sha });
        else
            missing.push(ref);
    }
    return { found, missing };
}
/**
 * Every file at a COMMIT, with its blob sha.
 *
 * The parameter is a commit sha, never a ref name, and that is load-bearing. `resolveRefs`
 * prefers `refs/remotes/origin/<ref>`; passing the bare name here would make git resolve it a
 * second time, and a bare name resolves to the LOCAL branch when one exists. In this estate
 * the local `dev_v16` sits 1,839 commits behind the remote, so the index read a year-old tree
 * while labelling it with the remote's sha — a confidently wrong per-ref answer, which is the
 * single failure this tool exists to prevent. Resolve once, then read by sha.
 */
export async function listTree(dir, commit) {
    const r = await git(dir, ["ls-tree", "-r", "--full-tree", "-z", commit]);
    if (r.code !== 0)
        return [];
    const out = [];
    for (const rec of r.out.split("\0")) {
        if (!rec)
            continue;
        // "<mode> <type> <sha>\t<path>"
        const tab = rec.indexOf("\t");
        if (tab < 0)
            continue;
        const meta = rec.slice(0, tab).split(/\s+/);
        const mode = meta[0];
        const type = meta[1];
        const sha = meta[2];
        // A symlink is reported as a blob too, and its "contents" are the TARGET PATH — so it
        // would be parsed as if that text were the file's own source, under the link's name.
        // Mode 120000 is the only thing that tells them apart.
        if (type !== "blob" || !sha || mode === "120000")
            continue;
        out.push({ path: rec.slice(tab + 1), blob: sha });
    }
    return out;
}
/** One blob's contents. */
export async function readBlob(dir, blob) {
    const r = await git(dir, ["cat-file", "blob", blob]);
    return r.code === 0 ? r.out : "";
}
/**
 * Many blobs in ONE git process.
 *
 * `cat-file --batch` reads a list of shas on stdin and streams back `<sha> blob <size>\n<bytes>`.
 * The alternative — one `git cat-file` per file — is a process spawn per file, and at 4,231
 * files that is the difference between seconds and minutes.
 */
export function readBlobs(dir, blobs) {
    return new Promise((ok, fail) => {
        const out = new Map();
        if (!blobs.length)
            return ok(out);
        // `spawn`, not `execFile`, for two reasons that both cost correctness:
        //
        //   1. `execFile` invokes ITS callback on close as well, so a promise resolved from both
        //      that callback and a `close` listener races itself — and the loser's data is whatever
        //      had been parsed when the winner fired. That silently truncated one blob per build
        //      here, which showed up as a column appearing on `master` and not on `dev_v16` when
        //      the two files were identical. A wrong per-ref answer is the one failure this tool
        //      must not have.
        //   2. `execFile` buffers the whole output internally in ADDITION to the chunks collected
        //      here, and enforces `maxBuffer` on it — a second full copy of every file read.
        const p = spawn("git", ["-C", dir, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "ignore"] });
        const chunks = [];
        let bytes = 0;
        p.stdout.on("data", (d) => { chunks.push(d); bytes += d.length; });
        p.on("error", fail);
        p.on("close", () => {
            const buf = Buffer.concat(chunks, bytes);
            let at = 0;
            while (at < buf.length) {
                const nl = buf.indexOf(0x0a, at);
                if (nl < 0)
                    break;
                const header = buf.subarray(at, nl).toString("latin1");
                const [sha, type, size] = header.split(" ");
                // "<sha> missing" — git did not have it. Skipping keeps the stream in frame; the
                // caller sees the blob absent from the map rather than getting someone else's bytes.
                if (!sha || type !== "blob" || !size) {
                    at = nl + 1;
                    continue;
                }
                const len = Number(size);
                if (!Number.isFinite(len))
                    break;
                const start = nl + 1;
                // A frame that runs past the end means the stream was cut. Stopping here would hand
                // back a half-read file as if it were whole, so fail loudly instead.
                if (start + len > buf.length) {
                    return fail(new Error(`git cat-file --batch output truncated in ${dir}: frame for ${sha} needs ` +
                        `${len} bytes, ${buf.length - start} remain`));
                }
                out.set(sha, buf.subarray(start, start + len).toString("utf8"));
                at = start + len + 1; // the newline git writes after the contents
            }
            ok(out);
        });
        p.stdin.end(blobs.join("\n") + "\n");
    });
}
/**
 * Update remote-tracking refs. Safe against a clone in use: no working-tree change, no local
 * branch moved, nothing uncommitted touched.
 */
export async function fetchRemote(dir) {
    const r = await git(dir, ["fetch", "--quiet", "--prune", "origin"]);
    return r.code === 0 ? { ok: true, why: "" } : { ok: false, why: r.out.trim().split("\n")[0] ?? "unknown" };
}
/** Where a ref points on the REMOTE — the only honest answer to "is this index behind". */
export async function remoteSha(dir, ref) {
    const r = await git(dir, ["ls-remote", "origin", `refs/heads/${ref}`]);
    if (r.code !== 0)
        return "";
    const line = r.out.split("\n").find((l) => l.endsWith(`refs/heads/${ref}`));
    return line ? (line.split(/\s+/)[0] ?? "") : "";
}
/** How many commits `remote` is ahead of `indexed`. -1 when it cannot be worked out. */
export async function behindBy(dir, indexed, remote) {
    if (!indexed || !remote || indexed === remote)
        return 0;
    const r = await git(dir, ["rev-list", "--count", `${indexed}..${remote}`]);
    const n = Number(r.out.trim());
    return r.code === 0 && Number.isFinite(n) ? n : -1;
}
//# sourceMappingURL=git.js.map