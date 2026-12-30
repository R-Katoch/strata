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

  const cls = CLASS_RE.exec(src);
  const ctrl = cls?.[1] ?? "";
  const expand = (tpl: string): string => tpl
    .replace(/\[controller\]/gi, ctrl.toLowerCase())
    .replace(/\[action\]/gi, "{param}");

  // Attribute-routed controllers.
  const baseTpl = ROUTE_ATTR.exec(src.slice(0, cls ? cls.index : src.length))?.[1] ?? "";
  const base = baseTpl ? expand(baseTpl) : "";
  METHOD_ATTR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = METHOD_ATTR.exec(src))) {
    const method = m[1]!.toUpperCase();
    const sub = expand(m[2] ?? "");
    const after = src.slice(m.index, m.index + 400).replace(/\[[^\]]*\]/g, "");
    const handler = /\b(?:public|private|protected)?\s*(?:async\s+)?[\w<>,.?[\]\s]+?\s+(\w+)\s*\(/
      .exec(after)?.[1];
    out.push({
      repo, ref, method, path: normalisePath(`${base}/${sub}`), framework: "aspnet",
      file, line: line(m.index), ...(handler ? { handler } : {}),
    });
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
