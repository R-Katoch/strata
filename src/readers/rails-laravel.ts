import type { ApiExtract, Endpoint } from "../api.js";
import { normalisePath } from "../api.js";

/**
 * Rails routes.rb and Laravel routes/*.php — the two conventions where an estate's whole
 * HTTP surface is declared in one file, which makes them the cheapest readers per route in
 * the whole registry.
 *
 * Only the declared-literal forms are read. `resources :orders` expands to the seven routes
 * Rails documents for it — that is the framework's contract, not a guess. A route drawn from
 * a variable stays unread, as everywhere else.
 */

const RAILS_SEVEN: Array<[string, string]> = [
  ["GET", ""], ["GET", "/new"], ["POST", ""], ["GET", "/{param}"],
  ["GET", "/{param}/edit"], ["PATCH", "/{param}"], ["DELETE", "/{param}"],
];

export function railsRoutes(repo: string, ref: string, file: string, src: string): Endpoint[] {
  const out: Endpoint[] = [];
  const line = (at: number): number => src.slice(0, at).split("\n").length;
  const rails = (p: string): string => normalisePath(p.replace(/:(\w+)/g, "{param}"));

  for (const m of src.matchAll(/^\s*(get|post|put|patch|delete)\s+["']([^"']+)["'](?:\s*,\s*to:\s*["']([^"']+)["'])?/gm)) {
    out.push({
      repo, ref, method: m[1]!.toUpperCase(), path: rails(m[2] ?? ""),
      framework: "rails", file, line: line(m.index),
      ...(m[3] ? { handler: m[3] } : {}),
    });
  }
  for (const m of src.matchAll(/^\s*resources?\s+:(\w+)/gm)) {
    const name = m[1]!;
    for (const [method, tail] of RAILS_SEVEN) {
      out.push({
        repo, ref, method, path: normalisePath(`/${name}${tail}`),
        framework: "rails", file, line: line(m.index), handler: `${name}_controller`,
      });
    }
  }
  return out;
}

export function laravelRoutes(repo: string, ref: string, file: string, src: string): Endpoint[] {
  const out: Endpoint[] = [];
  const line = (at: number): number => src.slice(0, at).split("\n").length;
  for (const m of src.matchAll(
    /Route::(get|post|put|patch|delete|any)\s*\(\s*['"]([^'"]+)['"]\s*,\s*(?:\[?\s*([\w\\]+)(?:::class)?\s*,?\s*['"]?(\w+)?)?/g)) {
    const handler = m[3] ? `${m[3].split("\\").pop()}${m[4] ? `.${m[4]}` : ""}` : undefined;
    out.push({
      repo, ref, method: m[1] === "any" ? "ALL" : m[1]!.toUpperCase(),
      path: normalisePath((m[2] ?? "").replace(/\{(\w+)\??\}/g, "{param}")),
      framework: "laravel", file, line: line(m.index),
      ...(handler ? { handler } : {}),
    });
  }
  return out;
}

export function railsApi(repo: string, ref: string, path: string, src: string): ApiExtract {
  return { endpoints: railsRoutes(repo, ref, path, src), outbound: [] };
}

export function laravelApi(repo: string, ref: string, path: string, src: string): ApiExtract {
  return { endpoints: laravelRoutes(repo, ref, path, src), outbound: [] };
}
