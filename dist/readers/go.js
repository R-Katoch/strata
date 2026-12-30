import { normalisePath, identifying, absoluteUrl } from "../api.js";
/**
 * Go HTTP — net/http, gin, echo, chi, gorilla/mux — and the outbound calls Go services make.
 *
 * Another stack this estate barely runs, which is the point: every reader that lands through
 * the registry without touching the core is the extensibility promise kept. Go routes are
 * method calls with literal strings, as regexable as Spring's annotations; anything computed
 * stays a disclosed gap.
 *
 * Comments are blanked first (string-aware), because // is both Go's comment and half of
 * every URL.
 */
export function blankGoComments(src) {
    const out = src.split("");
    let i = 0;
    while (i < src.length) {
        const c = src[i], d = src[i + 1];
        if (c === '"' || c === "'" || c === "`") {
            const q = c;
            i++;
            while (i < src.length && src[i] !== q)
                i += (src[i] === "\\" && q !== "`") ? 2 : 1;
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
/** `:id` and `{id}` and `*filepath` params all normalise to {param}. */
function goPath(p) {
    return normalisePath(p.replace(/\*[A-Za-z_][\w]*/g, "{param}"));
}
export function goRoutes(repo, ref, file, rawSrc) {
    const src = blankGoComments(rawSrc);
    const out = [];
    const line = (at) => src.slice(0, at).split("\n").length;
    const push = (method, path, at, handler) => {
        out.push({
            repo, ref, method, path: goPath(path), framework: "go-http", file, line: line(at),
            ...(handler ? { handler } : {}),
        });
    };
    // gin/echo/chi/fiber style: r.GET("/path", handler) — the receiver name is anybody's, so
    // the PATH is the discriminator: every Go router takes an absolute path (gin panics on a
    // relative one). Without the leading-slash requirement, cache.Get("user:1", fallback)
    // fabricated the endpoint GET /user:1 — a guess wearing a route's clothes.
    for (const m of src.matchAll(/\.\s*(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|Get|Post|Put|Delete|Patch)\s*\(\s*"(\/[^"]*)"\s*,\s*([\w.]+)?/g)) {
        push(m[1].toUpperCase(), m[2], m.index, m[3]);
    }
    // net/http and gorilla: HandleFunc("/path", handler) — the verb is inside the handler, so
    // the honest method is ALL.
    // Anchored: errorHandleFunc("/weird", logIt) is somebody's helper, not a route. Only a
    // call on a receiver (mux.HandleFunc) or the bare package-level form counts.
    for (const m of src.matchAll(/(?:^|[\s.(])Handle(?:Func)?\s*\(\s*"([^"]*)"\s*,\s*([\w.{]+)?/gm)) {
        const p = m[1] ?? "";
        // Go 1.22 patterns put the verb in the string: "GET /orders/{id}".
        const verbed = /^([A-Z]+)\s+(\/\S*)$/.exec(p);
        if (verbed?.[1] && verbed[2])
            push(verbed[1], verbed[2], m.index, m[2]);
        else if (p.startsWith("/"))
            push("ALL", p, m.index, m[2]);
    }
    return out;
}
export function goCalls(repo, ref, file, rawSrc) {
    const src = blankGoComments(rawSrc);
    const out = [];
    const line = (at) => src.slice(0, at).split("\n").length;
    // http.Get("https://…") / http.Post(url, …) / client.Do with http.NewRequest("GET", "…")
    for (const m of src.matchAll(/http\.(Get|Post|Head|PostForm)\s*\(\s*"([^"]+)"/g)) {
        const text = m[2] ?? "";
        const abs = absoluteUrl(text);
        const norm = text.startsWith("/") ? normalisePath(text) : abs?.path ?? "";
        out.push({
            repo, ref, method: m[1] === "PostForm" ? "POST" : m[1].toUpperCase(),
            file, line: line(m.index), raw: text.slice(0, 200),
            ...(norm && identifying(norm) ? { path: norm } : {}),
            ...(abs?.host ? { host: abs.host } : {}),
        });
    }
    for (const m of src.matchAll(/NewRequest(?:WithContext)?\s*\(\s*(?:\w+\s*,\s*)?(?:"(GET|POST|PUT|DELETE|PATCH)"|http\.Method(\w+))\s*,\s*"([^"]+)"/g)) {
        const method = (m[1] ?? m[2] ?? "GET").toUpperCase();
        const text = m[3] ?? "";
        const abs = absoluteUrl(text);
        const norm = text.startsWith("/") ? normalisePath(text) : abs?.path ?? "";
        out.push({
            repo, ref, method, file, line: line(m.index), raw: text.slice(0, 200),
            ...(norm && identifying(norm) ? { path: norm } : {}),
            ...(abs?.host ? { host: abs.host } : {}),
        });
    }
    return out;
}
export function goApi(repo, ref, path, src) {
    return {
        endpoints: goRoutes(repo, ref, path, src),
        outbound: goCalls(repo, ref, path, src),
    };
}
//# sourceMappingURL=go.js.map