import type { ApiExtract, Endpoint, Outbound } from "../api.js";
import { normalisePath, identifying, absoluteUrl } from "../api.js";
import { blankComments } from "./spring.js";

/**
 * ASP.NET Core attribute routing and minimal APIs, plus HttpClient calls.
 *
 * C# shares Java's comment grammar, so the same string-aware blanking guards against prose
 * reading as code. `[controller]` tokens in a route template resolve the way the framework
 * resolves them — from the class name — because leaving them unresolved would index a route
 * nobody can call.
 */

const CLASS_RE = /\bclass\s+(\w+?)(Controller)?\b/;
const ROUTE_ATTR = /\[Route\s*\(\s*"([^"]*)"\s*\)\]/;
const METHOD_ATTR = /\[Http(Get|Post|Put|Delete|Patch|Head|Options)\s*(?:\(\s*"([^"]*)"\s*\))?\]/g;

export function dotnetRoutes(repo: string, ref: string, file: string, rawSrc: string): Endpoint[] {
  const src = blankComments(rawSrc);
  const out: Endpoint[] = [];
  const line = (at: number): number => src.slice(0, at).split("\n").length;

  /**
   * Per CLASS, not per file.
   *
   * One [Route] base taken from the file's first class attached itself to every [HttpGet] in
   * the file — a second controller's routes were recorded under the first one's base, a wrong
   * path stated as fact. Each class's span runs to the next class declaration; its base and
   * its [controller] token resolve from its own name.
   */
  const classes = [...src.matchAll(/\bclass\s+(\w+?)(Controller)?\b/g)];
  const spans = classes.map((c, i) => ({
    ctrl: c[1] ?? "",
    // The attribute block ABOVE the class belongs to it, so the span starts at the previous
    // class's end, and the attributes are searched backwards from the declaration.
    attrFrom: i === 0 ? 0 : classes[i - 1]!.index + classes[i - 1]![0].length,
    bodyFrom: c.index,
    to: i + 1 < classes.length ? classes[i + 1]!.index : src.length,
  }));

  for (const span of spans) {
    const expand = (tpl: string): string => tpl
      .replace(/\[controller\]/gi, span.ctrl.toLowerCase())
      .replace(/\[action\]/gi, "{param}");
    const head = src.slice(span.attrFrom, span.bodyFrom);
    const baseTpl = ROUTE_ATTR.exec(head)?.[1] ?? "";
    const base = baseTpl ? expand(baseTpl) : "";
    const body = src.slice(span.bodyFrom, span.to);
    METHOD_ATTR.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = METHOD_ATTR.exec(body))) {
      const method = m[1]!.toUpperCase();
      const sub = expand(m[2] ?? "");
      const after = body.slice(m.index, m.index + 400).replace(/\[[^\]]*\]/g, "");
      const handler = /\b(?:public|private|protected)?\s*(?:async\s+)?[\w<>,.?[\]\s]+?\s+(\w+)\s*\(/
        .exec(after)?.[1];
      out.push({
        repo, ref, method, path: normalisePath(`${base}/${sub}`), framework: "aspnet",
        file, line: line(span.bodyFrom + m.index), ...(handler ? { handler } : {}),
      });
    }
  }

  // Minimal APIs: app.MapGet("/path", …)
  for (const m2 of src.matchAll(/\.Map(Get|Post|Put|Delete|Patch)\s*\(\s*"([^"]*)"/g)) {
    out.push({
      repo, ref, method: m2[1]!.toUpperCase(), path: normalisePath(m2[2] ?? ""),
      framework: "aspnet", file, line: line(m2.index),
    });
  }
  return out;
}

export function dotnetCalls(repo: string, ref: string, file: string, rawSrc: string): Outbound[] {
  const src = blankComments(rawSrc);
  const out: Outbound[] = [];
  const line = (at: number): number => src.slice(0, at).split("\n").length;
  for (const m of src.matchAll(
    /\.\s*(GetAsync|PostAsync|PutAsync|DeleteAsync|PatchAsync|GetStringAsync|GetFromJsonAsync|PostAsJsonAsync)\s*(?:<[^>]*>)?\s*\(\s*(?:\$?)"([^"]+)"/g)) {
    const verb = /^(Get|Post|Put|Delete|Patch)/.exec(m[1]!)![1]!.toUpperCase();
    // A $"…{var}…" interpolation keeps its literal runs; the holes become params.
    const text = (m[2] ?? "").replace(/\{[^}]*\}/g, "{param}");
    const abs = absoluteUrl(text);
    const norm = text.startsWith("/") ? normalisePath(text) : abs?.path ?? "";
    out.push({
      repo, ref, method: verb, file, line: line(m.index), raw: (m[2] ?? "").slice(0, 200),
      ...(norm && identifying(norm) ? { path: norm } : {}),
      ...(abs?.host ? { host: abs.host } : {}),
    });
  }
  return out;
}

export function dotnetApi(repo: string, ref: string, path: string, src: string): ApiExtract {
  return {
    endpoints: dotnetRoutes(repo, ref, path, src),
    outbound: dotnetCalls(repo, ref, path, src),
  };
}
