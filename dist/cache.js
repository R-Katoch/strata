import { createReadStream, existsSync, mkdirSync, renameSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { join } from "node:path";
/**
 * Extraction results, remembered by what git already guarantees: the blob sha.
 *
 * A full build spends nearly all of its ten minutes parsing source that has not changed since
 * the last build — git names every blob by its content, so "has this changed" is a key lookup,
 * not a question. The cache maps (blob sha, path) to the extractors' REF-AGNOSTIC output; the
 * build stamps repo and ref on afterwards, which is cheap. Same content, same path, same
 * extractor version → same facts, so reuse is not an approximation of a build, it IS the
 * build, minus the parsing.
 *
 * Two honesty rules:
 *   - the key includes EXTRACT_VERSION, bumped whenever any extractor's behaviour changes, so
 *     an upgraded strata never serves facts an older reader produced;
 *   - `--fresh` bypasses it entirely, and the determinism check in CI diffs a fresh build
 *     against a cached one — identical or the cache is wrong, loudly.
 */
/**
 * Format version — bump on cache SHAPE changes (new payload fields). Behaviour changes in the
 * extractors are caught mechanically by the fingerprint below, so nobody has to remember.
 */
export const EXTRACT_VERSION = 2;
/**
 * The extractors, fingerprinted.
 *
 * Cache correctness used to depend on a human remembering to bump a constant whenever any
 * extractor changed behaviour — the exact kind of convention that holds until the one time it
 * matters. The running code is hashed instead: edit an extractor, ship it, and every cache it
 * did not write is invalid, with no one needing to remember anything.
 */
export function extractorFingerprint() {
    const here = dirname(fileURLToPath(import.meta.url));
    const files = [
        "extract", "symbols", "api", "api-registry", "orm", "pipeline", "declarations", "mongo",
    ].flatMap((n) => [join(here, `${n}.js`), join(here, `${n}.ts`)])
        .concat([join(here, "readers")]);
    const h = createHash("sha256");
    for (const f of files.sort()) {
        try {
            const st = statSync(f);
            if (st.isDirectory()) {
                for (const e of readdirSync(f).sort()) {
                    try {
                        h.update(readFileSync(join(f, e)));
                    }
                    catch { /* partial reads invalidate anyway */ }
                }
            }
            else {
                h.update(readFileSync(f));
            }
        }
        catch { /* a missing variant (ts vs js) is expected, not an error */ }
    }
    return h.digest("hex").slice(0, 16);
}
export class ExtractCache {
    dir;
    map = new Map();
    dirty = false;
    loadedFrom = null;
    constructor(dir, generator) {
        this.dir = dir;
        this.generator = `${generator} ${extractorFingerprint()}`;
    }
    generator;
    file() {
        return join(this.dir, `extract-v${EXTRACT_VERSION}.jsonl`);
    }
    /** Load is tolerant: a corrupt or wrong-version cache is an empty one, never an error. */
    async load() {
        const f = this.file();
        if (!existsSync(f))
            return 0;
        try {
            const rl = createInterface({ input: createReadStream(f, "utf8"), crlfDelay: Infinity });
            let header = true;
            for await (const line of rl) {
                if (!line)
                    continue;
                if (header) {
                    header = false;
                    const h = JSON.parse(line);
                    // A different strata built this cache. Its extractors may differ in ways
                    // EXTRACT_VERSION did not capture — the version constant is the contract, but the
                    // generator stamp is the backstop when someone forgets to bump it.
                    if (h.generator !== this.generator)
                        return 0;
                    continue;
                }
                const e = JSON.parse(line);
                this.map.set(e.k, e.v);
            }
            this.loadedFrom = f;
            return this.map.size;
        }
        catch {
            this.map.clear();
            return 0;
        }
    }
    get(blob, path) {
        return this.map.get(`${blob}|${path}`);
    }
    set(blob, path, v) {
        this.map.set(`${blob}|${path}`, v);
        this.dirty = true;
    }
    /**
     * Atomic write — a build killed mid-save leaves the previous cache, not half a file.
     * Entries for blobs no longer referenced are dropped by rewriting only what this build saw,
     * so the cache cannot grow without bound across branch churn.
     */
    save(seen) {
        if (!this.dirty && this.loadedFrom)
            return;
        mkdirSync(this.dir, { recursive: true });
        const lines = [JSON.stringify({ generator: this.generator, v: EXTRACT_VERSION })];
        for (const [k, v] of this.map) {
            if (!seen.has(k))
                continue;
            lines.push(JSON.stringify({ k, v }));
        }
        const tmp = `${this.file()}.tmp`;
        writeFileSync(tmp, lines.join("\n") + "\n");
        renameSync(tmp, this.file());
    }
    size() { return this.map.size; }
}
//# sourceMappingURL=cache.js.map