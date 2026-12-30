import { normalisePath, identifying, absoluteUrl } from "../api.js";
/**
 * Spring and JAX-RS routes, and the outbound calls Java services make.
 *
 * This estate has no Spring service — and that is exactly why this reader exists: it is the
 * proof that a framework strata has never seen lands as ONE registered module, with the core
 * untouched. Another organisation's estate is mostly this.
 *
 * Read with regexes over the source rather than a Java parser, the same trade the other
 * declaration readers make: routes are annotations with literal strings, and the annotation
 * grammar is stable. Anything built at runtime stays a disclosed gap, never a guess.
 */
// The guard after each name matters: @PathVariable begins with @Path and @ControllerAdvice
// with @Controller, and without it a Feign interface's parameter annotations made the whole
// interface read as a controller serving routes it only CALLS.
const CLASS_ANN = /@(?:RestController|Controller|Path)(?![A-Za-z])\s*(?:\(\s*(?:value\s*=\s*)?"([^"]*)"\s*\))?/;
/** `@RequestMapping("/base")` on the class — the prefix every method route mounts under. */
const CLASS_BASE = /@RequestMapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]*)"/;
const METHOD_MAPPING = new RegExp("@(Get|Post|Put|Delete|Patch)Mapping\\s*(?:\\(\\s*(?:value\\s*=\\s*|path\\s*=\\s*)?\\{?\\s*\"([^\"]*)\")?"
    + "|@RequestMapping\\s*\\(([^)]*)\\)"
    // JAX-RS: @GET plus @Path("/x"), in either order.
    + "|@(GET|POST|PUT|DELETE|PATCH)\\b", "g");
/** The java method name an annotation block precedes — for the handler field. */
const METHOD_NAME = /(?:public|protected|private)?\s*(?:static\s+)?[\w<>,.?[\]\s]+?\s+(\w+)\s*\(/;
/**
 * Comment bodies blanked to spaces, every offset and newline preserved.
 *
 * Regexes over raw Java read prose as code: a Javadoc saying "A REST controller class
 * handling billing" put the word "class" before the annotations and silently dropped every
 * route's base path — twice, because the first fix anchored on the same prose. Comments are
 * not code; after this, nothing downstream can be fooled by one, and line numbers still
 * point at the real text because lengths never change.
 */
export function blankComments(src) {
    // A scanner, not a regex: "https://payout.internal" inside a string LOOKS like a line
    // comment to a regex and the Feign URLs vanished with it. Strings win over comments, the
    // way the compiler reads them.
    const out = src.split("");
    let i = 0;
    while (i < src.length) {
        const c = src[i], d = src[i + 1];
        if (c === '"' || c === "'") {
            const q = c;
            i++;
            while (i < src.length && src[i] !== q)
                i += src[i] === "\\" ? 2 : 1;
            i++;
            continue;
        }
        if (c === "/" && d === "/") {
            while (i < src.length && src[i] !== "\n") {
                out[i] = " ";
                i++;
            }
            continue;
        }
        if (c === "/" && d === "*") {
            out[i] = " ";
            out[i + 1] = " ";
            i += 2;
            while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
                if (src[i] !== "\n")
                    out[i] = " ";
                i++;
            }
            if (i < src.length) {
                out[i] = " ";
                out[i + 1] = " ";
                i += 2;
            }
            continue;
        }
        i++;
    }
    return out.join("");
}
export function springRoutes(repo, ref, file, rawSrc) {
    const out = [];
    const src = blankComments(rawSrc);
    // A Feign interface is a CLIENT: its mappings are the routes it dials, not routes served.
    if (/@FeignClient\s*\(/.test(src))
        return out;
    const cls = CLASS_ANN.exec(src);
    if (!cls)
        return out;
    const jaxBase = cls[1] ?? "";
    const kw = /\bclass\s+\w/.exec(src);
    const springBase = CLASS_BASE.exec(src.slice(0, kw ? kw.index : src.length))?.[1] ?? "";
    const base = springBase || jaxBase;
    const line = (at) => src.slice(0, at).split("\n").length;
    METHOD_MAPPING.lastIndex = 0;
    let m;
    while ((m = METHOD_MAPPING.exec(src))) {
        let method = "", path = "";
        if (m[1]) { // @GetMapping("/x")
            method = m[1].toUpperCase();
            path = m[2] ?? "";
        }
        else if (m[3] !== undefined) { // @RequestMapping(value="/x", method=GET)
            const args = m[3];
            const p = /(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]*)"/.exec(args);
            const verb = /RequestMethod\.(\w+)/.exec(args);
            // A class-level @RequestMapping has no method and is the base, not a route.
            if (!verb)
                continue;
            method = verb[1].toUpperCase();
            path = p?.[1] ?? "";
        }
        else if (m[4]) { // JAX-RS @GET … @Path("/x") nearby
            method = m[4].toUpperCase();
            const near = src.slice(m.index, m.index + 300);
            path = /@Path\s*\(\s*"([^"]*)"\s*\)/.exec(near)?.[1] ?? "";
        }
        if (!method)
            continue;
        const after = src.slice(m.index, m.index + 400);
        const handler = METHOD_NAME.exec(after.replace(/@[\w.]+(\([^)]*\))?/g, ""))?.[1];
        const full = normalisePath(`${base}/${path}`);
        out.push({
            repo, ref, method, path: full, framework: "spring", file, line: line(m.index),
            ...(handler ? { handler } : {}),
        });
    }
    return out;
}
/**
 * RestTemplate, WebClient and Feign — the three ways a Spring service calls another.
 *
 * Feign is the interesting one: the interface IS the client, `@FeignClient(name = "billing")`
 * names the dependency the way this estate's config constants do, and each method mapping on
 * the interface is the route it dials.
 */
export function springCalls(repo, ref, file, rawSrc) {
    const out = [];
    const src = blankComments(rawSrc);
    const line = (at) => src.slice(0, at).split("\n").length;
    const feign = /@FeignClient\s*\(([^)]*)\)/.exec(src);
    if (feign?.[1]) {
        const name = /name\s*=\s*"([^"]+)"/.exec(feign[1])?.[1]
            ?? /^\s*"([^"]+)"/.exec(feign[1])?.[1];
        const url = /url\s*=\s*"([^"]+)"/.exec(feign[1])?.[1];
        const host = url ? absoluteUrl(url) : null;
        METHOD_MAPPING.lastIndex = 0;
        let m;
        while ((m = METHOD_MAPPING.exec(src))) {
            if (!m[1] && m[3] === undefined)
                continue;
            const verb = m[1]?.toUpperCase()
                ?? /RequestMethod\.(\w+)/.exec(m[3] ?? "")?.[1]?.toUpperCase();
            const p = m[2] ?? /(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]*)"/.exec(m[3] ?? "")?.[1] ?? "";
            if (!verb)
                continue;
            const norm = normalisePath(p);
            out.push({
                repo, ref, method: verb, file, line: line(m.index),
                raw: `@FeignClient(${name ?? url ?? ""}) ${p}`.slice(0, 200),
                ...(identifying(norm) ? { path: norm } : {}),
                ...(name ? { envVar: name } : {}),
                ...(host?.host ? { host: host.host } : {}),
            });
        }
        return out;
    }
    // restTemplate.getForObject("https://…/x", …) / exchange("…", HttpMethod.POST, …)
    for (const m of src.matchAll(/\.(getForObject|getForEntity|postForObject|postForEntity|put|delete|exchange)\s*\(\s*"([^"]+)"([^)]*)/g)) {
        const verb = m[1].startsWith("get") ? "GET" : m[1].startsWith("post") ? "POST"
            : m[1] === "put" ? "PUT" : m[1] === "delete" ? "DELETE"
                : /HttpMethod\.(\w+)/.exec(m[3] ?? "")?.[1]?.toUpperCase() ?? "GET";
        const text = m[2] ?? "";
        const abs = absoluteUrl(text);
        const norm = text.startsWith("/") ? normalisePath(text) : abs?.path ?? "";
        out.push({
            repo, ref, method: verb, file, line: line(m.index), raw: text.slice(0, 200),
            ...(norm && identifying(norm) ? { path: norm } : {}),
            ...(abs?.host ? { host: abs.host } : {}),
        });
    }
    // WebClient: .get().uri("/x")
    for (const m of src.matchAll(/\.(get|post|put|delete|patch)\s*\(\s*\)\s*[\s\S]{0,80}?\.uri\s*\(\s*"([^"]+)"/g)) {
        const text = m[2] ?? "";
        const abs = absoluteUrl(text);
        const norm = text.startsWith("/") ? normalisePath(text) : abs?.path ?? "";
        out.push({
            repo, ref, method: m[1].toUpperCase(), file, line: line(m.index), raw: text.slice(0, 200),
            ...(norm && identifying(norm) ? { path: norm } : {}),
            ...(abs?.host ? { host: abs.host } : {}),
        });
    }
    return out;
}
export function springApi(repo, ref, path, src) {
    return {
        endpoints: springRoutes(repo, ref, path, src),
        outbound: springCalls(repo, ref, path, src),
    };
}
//# sourceMappingURL=spring.js.map