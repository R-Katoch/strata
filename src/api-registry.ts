import type { ApiExtract } from "./api.js";
import { extractApi, normalisePath } from "./api.js";
import { springApi } from "./readers/spring.js";
import { goApi } from "./readers/go.js";
import { dotnetApi } from "./readers/dotnet.js";
import { railsApi, laravelApi } from "./readers/rails-laravel.js";

/**
 * The seam a new framework lands in.
 *
 * The core — build, link, attribute, project — asks one question of a file: what routes does
 * it serve and what calls does it make. WHICH framework answers is this table's business and
 * nobody else's. Before it existed, api.ts carried fifty-five framework names as if-branches,
 * and supporting another organisation's stack meant editing the middle of a thousand-line
 * file; now it means one module and one row here.
 *
 * A reader's contract, which the conformance tests enforce:
 *   - return facts with evidence (file, line) — a fact nobody can check is not a fact;
 *   - disclose, never guess — an address built at runtime is a gap, not a best effort;
 *   - own your files via applies(); the first reader that applies wins, so order is part of
 *     the contract and the specific goes before the general.
 */
export interface ApiReader {
  name: string;
  /** What it understands — printed by coverage, so "we do not read X" is visible. */
  frameworks: string[];
  applies(path: string): boolean;
  extract(repo: string, ref: string, path: string, src: string, root?: string): ApiExtract;
}

export const API_READERS: ApiReader[] = [
  {
    // The original extractor. It dispatches .proto and .py internally and carries the
    // TypeScript AST walk; splitting it would re-parse every file once per framework for no
    // gain. The registry still owns WHO is asked — this entry simply answers for several.
    name: "ts-js",
    frameworks: ["NestJS", "Hapi", "Express", "Fastify", "axios/fetch", "gRPC (.proto)",
      "FastAPI", "Flask (python)"],
    applies: (path) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|proto)$/i.test(path),
    extract: extractApi,
  },
  {
    name: "spring",
    frameworks: ["Spring MVC", "JAX-RS", "Feign", "RestTemplate", "WebClient"],
    applies: (path) => /\.(java|kt)$/i.test(path),
    extract: springApi,
  },
  {
    name: "go-http",
    frameworks: ["net/http", "gin", "echo", "chi", "gorilla/mux", "Go 1.22 patterns"],
    applies: (path) => /\.go$/i.test(path),
    extract: goApi,
  },
  {
    name: "aspnet",
    frameworks: ["ASP.NET Core attributes", "minimal APIs", "HttpClient"],
    applies: (path) => /\.cs$/i.test(path),
    extract: dotnetApi,
  },
  {
    // The whole HTTP surface of a Rails app is one file; reading anything else as routes
    // would invent them.
    name: "rails",
    frameworks: ["Rails routes.rb", "resources expansion"],
    applies: (path) => /(^|\/)config\/routes(\.\w+)?\.rb$/i.test(path),
    extract: railsApi,
  },
  {
    name: "laravel",
    frameworks: ["Laravel Route:: declarations"],
    applies: (path) => /(^|\/)routes\/\w+\.php$/i.test(path),
    extract: laravelApi,
  },
];

/** The one entry point the core calls. It never names a framework. */
export function readApi(
  repo: string, ref: string, path: string, src: string, root = "",
): ApiExtract {
  for (const r of API_READERS) {
    if (r.applies(path)) return r.extract(repo, ref, path, src, root);
  }
  return { endpoints: [], outbound: [] };
}

/**
 * Conformance checks a reader's output must pass, run by the test suite over every reader.
 *
 * Exported so the tests exercise the same rules the docs promise, rather than a copy of them.
 */
export function conforms(x: ApiExtract): string[] {
  const faults: string[] = [];
  for (const e of x.endpoints) {
    if (!e.file || !e.line) faults.push(`endpoint ${e.method} ${e.path} carries no evidence`);
    if (e.path !== normalisePath(e.path)) faults.push(`endpoint path ${e.path} is not normalised`);
    if (!e.method) faults.push(`endpoint ${e.path} has no method`);
  }
  for (const o of x.outbound) {
    if (!o.file || !o.line) faults.push(`outbound ${o.raw ?? o.path} carries no evidence`);
    if (o.path && o.path !== normalisePath(o.path)) faults.push(`outbound path ${o.path} is not normalised`);
  }
  return faults;
}
