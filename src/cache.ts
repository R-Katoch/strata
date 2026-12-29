import { createReadStream, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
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
 * Bump when ANY extractor's output can differ for the same input: extract.ts, symbols.ts,
 * api.ts, readers/*, orm.ts, pipeline.ts, declarations.ts. The review checklist includes it.
 */
export const EXTRACT_VERSION = 2;

export interface CacheEntry {
  /** `${blobSha}|${path}` — the path matters because extension and filename drive dispatch. */
  k: string;
  v: unknown;
}

export class ExtractCache {
  private map = new Map<string, unknown>();
  private dirty = false;
  private loadedFrom: string | null = null;

  constructor(private dir: string, private generator: string) {}

  private file(): string {
    return join(this.dir, `extract-v${EXTRACT_VERSION}.jsonl`);
  }

  /** Load is tolerant: a corrupt or wrong-version cache is an empty one, never an error. */
  async load(): Promise<number> {
    const f = this.file();
    if (!existsSync(f)) return 0;
    try {
      const rl = createInterface({ input: createReadStream(f, "utf8"), crlfDelay: Infinity });
      let header = true;
      for await (const line of rl) {
        if (!line) continue;
        if (header) {
          header = false;
          const h = JSON.parse(line) as { generator?: string };
          // A different strata built this cache. Its extractors may differ in ways
          // EXTRACT_VERSION did not capture — the version constant is the contract, but the
          // generator stamp is the backstop when someone forgets to bump it.
          if (h.generator !== this.generator) return 0;
          continue;
        }
        const e = JSON.parse(line) as CacheEntry;
        this.map.set(e.k, e.v);
      }
      this.loadedFrom = f;
      return this.map.size;
    } catch {
      this.map.clear();
      return 0;
    }
  }

  get(blob: string, path: string): unknown {
    return this.map.get(`${blob}|${path}`);
  }

  set(blob: string, path: string, v: unknown): void {
    this.map.set(`${blob}|${path}`, v);
    this.dirty = true;
  }

  /**
   * Atomic write — a build killed mid-save leaves the previous cache, not half a file.
   * Entries for blobs no longer referenced are dropped by rewriting only what this build saw,
   * so the cache cannot grow without bound across branch churn.
   */
  save(seen: Set<string>): void {
    if (!this.dirty && this.loadedFrom) return;
    mkdirSync(this.dir, { recursive: true });
    const lines: string[] = [JSON.stringify({ generator: this.generator, v: EXTRACT_VERSION })];
    for (const [k, v] of this.map) {
      if (!seen.has(k)) continue;
      lines.push(JSON.stringify({ k, v }));
    }
    const tmp = `${this.file()}.tmp`;
    writeFileSync(tmp, lines.join("\n") + "\n");
    renameSync(tmp, this.file());
  }

  size(): number { return this.map.size; }
}
