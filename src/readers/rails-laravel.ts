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

// Rails' resourceful contract registers BOTH verbs for update — a caller issuing PUT must
// still link. Eight rows, seven paths.
const RAILS_SEVEN: Array<[string, string]> = [
  ["GET", ""], ["GET", "/new"], ["POST", ""], ["GET", "/{param}"],
  ["GET", "/{param}/edit"], ["PATCH", "/{param}"], ["PUT", "/{param}"], ["DELETE", "/{param}"],
];

/**
 * The namespace prefix in force at each offset of a routes.rb.
 *
 * `namespace :admin do … end` mounts everything inside under /admin, and reading the bare
 * path would state a route nobody serves — a wrong fact, not a gap. Ruby blocks close with
 * `end`, so the walk counts every block opener (do / if / def / case …) and pops a prefix
 * when ITS depth closes. A prefix this cannot resolve (a variable) marks the file's routes
 * as unresolved rather than wrong.
 */
export function railsPrefixAt(src: string): (at: number) => string {
  const events: Array<{ at: number; prefix: string | null; opens: boolean; closes: boolean }> = [];
  const re = /^[ \t]*(?:(namespace|scope)[ \t]+([^\n]*?)[ \t]+do\b|(\w[\w.:]*[ \t]+[^\n]*?[ \t]+do\b|do\b)|(end)\b)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m[4]) { events.push({ at: m.index, prefix: null, opens: false, closes: true }); continue; }
    let prefix: string | null = null;
    if (m[1]) {
      const arg = m[2] ?? "";
      const sym = /^:(\w+)/.exec(arg)?.[1];
      const str = /^["']([^"']+)["']/.exec(arg)?.[1];
      // `scope module:` and `scope as:` change nothing about the PATH.
      const pathless = m[1] === "scope" && /^(module|as|shallow)\b/.test(arg);
      prefix = pathless ? "" : (sym ? `/${sym}` : str ? (str.startsWith("/") ? str : `/${str}`) : null);
    } else {
      prefix = "";
    }
    events.push({ at: m.index, prefix, opens: true, closes: false });
  }
  const stack: Array<string | null> = [];
  const marks: Array<{ at: number; prefix: string | null }> = [{ at: 0, prefix: "" }];
  const current = (): string | null =>
    stack.some((x) => x === null) ? null : stack.join("");
  for (const e of events) {
    if (e.opens) stack.push(e.prefix === "" ? "" : e.prefix);
    else if (e.closes) stack.pop();
    marks.push({ at: e.at, prefix: current() });
  }
  return (at) => {
    let p: string | null = "";
    for (const mk of marks) {
      if (mk.at > at) break;
      p = mk.prefix;
    }
    return p ?? "\u0000unresolved";
  };
}

export function railsRoutes(repo: string, ref: string, file: string, src: string): Endpoint[] {
  const out: Endpoint[] = [];
  const line = (at: number): number => src.slice(0, at).split("\n").length;
  const rails = (p: string): string => normalisePath(p.replace(/:(\w+)/g, "{param}"));
  const prefixAt = railsPrefixAt(src);
  const withPrefix = (at: number, path: string): string | null => {
    const pre = prefixAt(at);
    return pre.includes("\u0000") ? null : normalisePath(`${pre}${path}`);
  };

  for (const m of src.matchAll(/^[ \t]*(get|post|put|patch|delete)\s+["']([^"']+)["'](?:\s*,\s*to:\s*["']([^"']+)["'])?/gm)) {
    const full = withPrefix(m.index, rails(m[2] ?? ""));
    if (!full) continue;
    out.push({
      repo, ref, method: m[1]!.toUpperCase(), path: full,
      framework: "rails", file, line: line(m.index),
      ...(m[3] ? { handler: m[3] } : {}),
    });
  }
  for (const m of src.matchAll(/^[ \t]*resources?\s+:(\w+)/gm)) {
    const name = m[1]!;
    for (const [method, tail] of RAILS_SEVEN) {
      const full = withPrefix(m.index, `/${name}${tail}`);
      if (!full) continue;
      out.push({
        repo, ref, method, path: full,
        framework: "rails", file, line: line(m.index), handler: `${name}_controller`,
      });
    }
  }
  return out;
}

/** Laravel prefixes: Route::prefix('x')->group(…) and Route::group(['prefix' => 'x'], …). */
export function laravelPrefixAt(src: string): (at: number) => string {
  const marks: Array<{ at: number; end: number; prefix: string }> = [];
  for (const m of src.matchAll(
    /Route::prefix\s*\(\s*['"]([^'"]+)['"]\s*\)(?:->[\w()'",\s[\]]*?)*->group\s*\(|Route::group\s*\(\s*\[[^\]]*['"]prefix['"]\s*=>\s*['"]([^'"]+)['"][^\]]*\]\s*,/g)) {
    const prefix = m[1] ?? m[2] ?? "";
    // The group body runs to its MATCHING close paren; counted, not guessed.
    let depth = 0, i = m.index + m[0].length - 1, end = src.length;
    for (; i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") { depth--; if (depth === 0) { end = i; break; } }
    }
    marks.push({ at: m.index, end, prefix: prefix.startsWith("/") ? prefix : `/${prefix}` });
  }
  return (at) => marks.filter((x) => at > x.at && at < x.end).map((x) => x.prefix).join("");
}

export function laravelRoutes(repo: string, ref: string, file: string, src: string): Endpoint[] {
  const out: Endpoint[] = [];
  const line = (at: number): number => src.slice(0, at).split("\n").length;
  const prefixAt = laravelPrefixAt(src);
  for (const m of src.matchAll(
    /Route::(get|post|put|patch|delete|any)\s*\(\s*['"]([^'"]+)['"]\s*,\s*(?:\[?\s*([\w\\]+)(?:::class)?\s*,?\s*['"]?(\w+)?)?/g)) {
    const handler = m[3] ? `${m[3].split("\\").pop()}${m[4] ? `.${m[4]}` : ""}` : undefined;
    out.push({
      repo, ref, method: m[1] === "any" ? "ALL" : m[1]!.toUpperCase(),
      path: normalisePath(`${prefixAt(m.index)}/${(m[2] ?? "").replace(/\{(\w+)\??\}/g, "{param}")}`),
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
