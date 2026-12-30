import ts from "typescript";
import { serviceId } from "./apps.js";
import { symbolId, callbackName } from "./symbols.js";
import { resolve, dirname, join, relative } from "node:path";
import { languageOf, supports } from "./languages.js";
/** HTTP verbs, as they appear in decorators and method names. */
/**
 * The symbol an Express route's handler resolves to.
 *
 * A named handler (`app.post("/x", createHold)`) resolves to that name. An inline one has no
 * name, so the symbol layer invents the same one this does — otherwise the endpoint points at
 * a string of source text, and no path can cross from a route into the code that serves it.
 */
function handlerSymbol(repo, file, call, verb, first, line) {
    const last = call.arguments[call.arguments.length - 1];
    if (!last || call.arguments.length < 2)
        return undefined;
    if (ts.isIdentifier(last))
        return { handler: symbolId(repo, file, last.text) };
    if (ts.isPropertyAccessExpression(last))
        return { handler: symbolId(repo, file, last.name.text) };
    if (ts.isArrowFunction(last) || ts.isFunctionExpression(last)) {
        return { handler: symbolId(repo, file, callbackName(verb, first ? first.getText() : "", line)) };
    }
    return undefined;
}
/** `{ baseURL: … }` in a request's options, which is where the service is named. */
function baseUrlOf(args, readUrl) {
    for (const a of args) {
        if (!ts.isObjectLiteralExpression(a))
            continue;
        for (const p of a.properties) {
            if (!ts.isPropertyAssignment(p) || !p.name)
                continue;
            const key = p.name.getText().replace(/['"]/g, "");
            if (key !== "baseURL" && key !== "baseUrl")
                continue;
            const u = readUrl(p.initializer);
            return { ...(u.host ? { host: u.host } : {}), ...(u.envVar ? { envVar: u.envVar } : {}) };
        }
    }
    return {};
}
const VERBS = ["get", "post", "put", "patch", "delete", "head", "options", "all"];
/** Hapi's "any method" wildcard. A real route, and it is not spelled like a verb. */
const ANY_METHOD = "*";
/**
 * Path parameters, normalised.
 *
 * Hapi writes `{id}`, Express and Nest write `:id`, FastAPI writes `{id}`. Comparing an
 * outbound call to an endpoint means comparing across frameworks, so everything becomes
 * `{param}` first. The NAME is dropped deliberately — `/orders/{id}` and `/orders/{orderId}`
 * are the same route, and treating them as different would hide every real link.
 */
/**
 * Does this path identify anything?
 *
 * "/" and "/{param}" match any route of that shape, so they cannot pick one service out of
 * nine. A path has to contain at least one segment that was actually written down.
 */
/**
 * What an absolute URL says outright: its host, and its path when it has one.
 *
 * Shared by both readers. The Python reader looked only for a quoted string STARTING with
 * "/", so `requests.post("https://api.x.com/v1/orders")` — a fully written-down call — was
 * filed as having no path at all, and every third-party dependency a Python service has was
 * invisible. There is one answer to "what does this URL say", so there is one function.
 */
export function absoluteUrl(text) {
    const m = /^(https?:\/\/[^/\s'"`$]+)(\/[^\s'"`$]*)?/.exec(text);
    if (!m?.[1])
        return null;
    try {
        const u = new URL(m[2] ? m[1] + m[2] : m[1]);
        // `new URL` percent-encodes the braces of our own parameter placeholder, so
        // `https://api.x.com/${seg}/items` came back as "/%7Bparam%7D/items" and matched no
        // declared route. The placeholder is ours; it is put back as written.
        const path = u.pathname.replace(/%7B/gi, "{").replace(/%7D/gi, "}");
        return { host: u.host, ...(path && path !== "/" ? { path: normalisePath(path) } : {}) };
    }
    catch {
        return null;
    }
}
export function identifying(path) {
    return path.split("/").some((seg) => seg !== "" && seg !== "{param}");
}
/**
 * The prefix a service mounts ALL of its routes under.
 *
 * `app.setGlobalPrefix("api")` in a NestJS bootstrap means a controller declaring
 * `/manual-rider-payouts/:id/trigger` actually serves `/api/manual-rider-payouts/:id/trigger`.
 * Reading the controller alone gives the wrong address, so a caller's perfectly literal
 * `POST /api/manual-rider-payouts/…` matched nothing and the dependency between those two
 * services was simply absent from the graph. The prefix is written down once, in the file
 * that starts the service, and it is part of every route that service serves.
 *
 * Returns "" when the file does not set one, or sets one this reader cannot resolve to a
 * literal — a prefix taken from config is not guessed at.
 */
/**
 * The string a node IS, when it is plainly one — following a name to its constant.
 *
 * Deliberately narrow: a string literal, or an identifier declared equal to one. An
 * environment read or anything computed returns "" and is left as a parameter, because the
 * value is not written down.
 */
function literalOf(node, consts, depth) {
    if (depth > 4)
        return "";
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        return node.text;
    if (ts.isIdentifier(node)) {
        const seen = consts.get(node.text);
        return seen ? literalOf(seen, consts, depth + 1) : "";
    }
    return "";
}
export function globalPrefix(src) {
    const m = /setGlobalPrefix\s*\(\s*(?:["'`]([^"'`]+)["'`]|([A-Za-z_$][\w$]*))/.exec(src);
    if (!m)
        return "";
    if (m[1])
        return normalisePath(m[1]);
    // `const globalPrefix = "api"; app.setGlobalPrefix(globalPrefix)` — the common Nx template.
    const name = m[2];
    const decl = new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=\\s*["'\`]([^"'\`]+)["'\`]`).exec(src);
    return decl?.[1] ? normalisePath(decl[1]) : "";
}
/**
 * An OPTIONAL parameter serves two routes.
 *
 * Nest and Express spell it `:vendor_id?`; production proves both spellings are real — GET
 * /channel/vendor answered 21,618 times in a day while the index knew only
 * /channel/vendor/{param}. Readers keep the marker; this expands it once for all of them.
 */
export function expandOptionalParams(endpoints) {
    return endpoints.flatMap((e) => {
        if (!e.path.includes("{param}?"))
            return [e];
        /**
         * Every subset of the optional segments, because routers treat them independently:
         * /a/:b?/c/:d? matches /a/c/d with b absent and d present. The earlier right-to-left
         * walk silently lost exactly that combination. Segments are enumerated, so the count is
         * bounded by 2^optionals — and a path with more than four is generated code, kept as its
         * all-present form plus the honest truth that the rest were not enumerated.
         */
        const segs = e.path.split("/").filter(Boolean);
        const optional = segs.map((x, i) => ({ x, i })).filter((p2) => p2.x === "{param}?");
        const all = { ...e, path: normalisePath(e.path.replace(/\{param\}\?/g, "{param}")) };
        if (optional.length > 4)
            return [all];
        const out = [];
        for (let mask = (1 << optional.length) - 1; mask >= 0; mask--) {
            const absent = new Set(optional.filter((_, k) => !(mask & (1 << k))).map((p2) => p2.i));
            const kept = segs.filter((_, i) => !absent.has(i))
                .map((x) => x === "{param}?" ? "{param}" : x);
            out.push({ ...e, path: normalisePath("/" + kept.join("/")) });
        }
        return out.filter((x, i) => out.findIndex((y) => y.path === x.path) === i);
    });
}
export function normalisePath(p) {
    let out = p.trim();
    if (!out.startsWith("/"))
        out = `/${out}`;
    out = out.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{param}");
    out = out.replace(/\{[^}]*\}/g, "{param}");
    // A trailing slash is not a different route.
    if (out.length > 1 && out.endsWith("/"))
        out = out.slice(0, -1);
    return out.replace(/\/{2,}/g, "/");
}
function joinPath(base, sub) {
    const b = base.replace(/\/+$/, "");
    const s = sub.replace(/^\/+/, "");
    return normalisePath(`${b}/${s}`);
}
/**
 * A spec file's HTTP calls are not the service's dependencies.
 *
 * `request(app.getHttpServer()).post(…)` is supertest driving the application under test.
 * 103 of those were being reported as outbound calls whose URL could not be read — which is
 * true and completely beside the point. They are not calls the service makes in production.
 */
const IS_TEST = /(^|\/)(__tests__|__mocks__|test|tests|e2e)\/|\.(spec|test|e2e-spec)\.[jt]sx?$/;
/**
 * The services and methods a `.proto` file declares.
 *
 * `service SessionService { rpc Create(Session) returns (Token); }` in package `user.session`
 * becomes the route `user.session.SessionService/Create` — which is exactly the string a
 * client dials and a server registers, so the two sides can still be matched to each other.
 *
 * Read by line rather than parsed: a proto file is small, its service block is unambiguous,
 * and a parser for the whole language would be a dependency for one shape.
 */
function protoRoutes(repo, ref, file, src) {
    const out = [];
    // Comments stripped first: a commented-out rpc is not a method anyone can call, and a
    // block comment can hold a whole service definition.
    const clean = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
        .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
    const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(clean)?.[1] ?? "";
    const lineAt = (offset) => {
        let n = 1;
        for (let i = 0; i < offset && i < clean.length; i++)
            if (clean[i] === "\n")
                n++;
        return n;
    };
    // Found by BRACE, not by line: a service is routinely written on one line, and reading
    // line by line meant the rpcs beside the opening brace were never seen.
    for (const m of clean.matchAll(/\bservice\s+(\w+)\s*\{/g)) {
        const open = m.index + m[0].length - 1;
        let depth = 0, close = clean.length;
        for (let i = open; i < clean.length; i++) {
            if (clean[i] === "{")
                depth++;
            else if (clean[i] === "}") {
                depth--;
                if (depth === 0) {
                    close = i;
                    break;
                }
            }
        }
        const body = clean.slice(open + 1, close);
        for (const r of body.matchAll(/\brpc\s+(\w+)\s*\(/g)) {
            out.push({
                repo, ref, method: "RPC",
                path: `${pkg ? `${pkg}.` : ""}${m[1]}/${r[1]}`,
                framework: "grpc", file, line: lineAt(open + 1 + r.index),
            });
        }
    }
    return out;
}
/**
 * Does this expression's text name an address?
 *
 * A quoted path, an absolute URL, or a dotted upper-case config key. Deliberately a test of
 * the TEXT, not of the expression's type: the point is to decide what is worth remembering,
 * and the reading of it happens later and separately.
 */
const NAMES_AN_ADDRESS = /['"`]\/|https?:\/\/|\b[A-Z][A-Z0-9_]{2,}(?:\.[A-Z][A-Z0-9_]*)*\.(?:URL|BASE_URL|HOST|ENDPOINT)\b/;
/**
 * The literal text a `+` chain starts with.
 *
 * `'https://maps.googleapis.com/geocode/json?latlng=' + lat + ',' + lng` begins with
 * everything that identifies the call; what follows is data. Returns "" when the chain does
 * not start with a literal, because then nothing about it is known.
 */
function literalPrefix(node, sf) {
    // The leftmost leaf of a left-associative `+` chain is where the string starts.
    let cur = node;
    while (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        cur = cur.left;
    }
    if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur))
        return cur.text;
    if (ts.isTemplateExpression(cur))
        return cur.head.text;
    void sf;
    return "";
}
export function extractApi(repo, ref, path, src, root = "") {
    // A `.proto` file IS the API of a gRPC service — it is the only place the service's
    // methods are written down, and a service that speaks gRPC rather than HTTP was otherwise
    // indexed as having no interface at all.
    if (/\.proto$/i.test(path))
        return { endpoints: protoRoutes(repo, ref, path, src), outbound: [] };
    if (!supports(path, "api"))
        return { endpoints: [], outbound: [] };
    if (languageOf(path)?.name === "Python") {
        return { endpoints: pythonRoutes(repo, ref, path, src), outbound: pythonCalls(repo, ref, path, src) };
    }
    return tsApi(repo, ref, path, src, root);
}
function tsApi(repo, ref, file, src, root = "") {
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const endpoints = [];
    const outbound = [];
    const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    /** Enclosing declarations, so a call can be attributed to the function making it. */
    const scope = [];
    const here = () => scope[scope.length - 1];
    /**
     * `const c = require('../../controllers/x')` — the CommonJS import, by local name.
     *
     * A Hapi route names its handler as `controller.fn`, which is a variable in THIS file, not a
     * symbol anywhere. Without resolving it, 2,713 of 3,932 routes have a handler nobody can
     * follow — the endpoint and the function that serves it are two unconnected facts.
     */
    const required = new Map();
    /**
     * `const X = '...'` seen earlier in this file.
     *
     * Service URLs are routinely built in two steps — a const holding the base, then the call —
     * so without this most outbound calls recover nothing at all.
     */
    const consts = new Map();
    /** The same assignments as `consts`, kept as expressions so a URL can be read
     *  structurally rather than by regexing its text. */
    const constNodes = new Map();
    const decoratorsOf = (n) => (ts.canHaveDecorators(n) ? ts.getDecorators(n) : undefined) ?? [];
    /** `@Controller('x')` / `@Get('/y')` → the string argument, or "" when there is none. */
    const decoratorArg = (d) => {
        const e = d.expression;
        if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
            const first = e.arguments[0];
            const arg = first && ts.isStringLiteral(first) ? first.text
                : first && ts.isNoSubstitutionTemplateLiteral(first) ? first.text : "";
            // Every string argument, in order: `@GrpcMethod('Service', 'Method')` needs the
            // second one, and nothing else here did until gRPC arrived.
            const args = e.arguments
                .filter((a) => ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))
                .map((a) => a.text);
            return { name: e.expression.text, arg, args };
        }
        if (ts.isIdentifier(e))
            return { name: e.text, arg: "", args: [] };
        return { name: "", arg: "", args: [] };
    };
    /**
     * Recover what can be recovered from a URL expression.
     *
     * Returns the env var and the literal path when the shape allows, and ALWAYS the raw text, so
     * a call nobody could resolve is still readable by a person. Nothing is invented: a URL built
     * from a value this file never saw yields raw text and nothing else.
     */
    const readUrl = (node) => {
        const raw = node.getText(sf).slice(0, 200);
        /**
         * An ABSOLUTE url is not a mystery — it names its host and its path outright.
         *
         * Treating one as unreadable reported `https://api.ravenapp.dev/v1/apps/…/events/send`
         * as "built at runtime", which is the opposite of true: it is the most completely known
         * call in the file. It also hid every third-party dependency the estate has.
         */
        const absolute = absoluteUrl;
        const fromText = (text) => {
            const env = /(?:process\.env\.|process\.env\[['"`]|configService\.get(?:<[^>]*>)?\(['"`]|ENV\[['"`])([A-Z][A-Z0-9_]{2,})/.exec(text);
            // The literal path is whatever follows the interpolation, or a bare quoted path.
            const after = /\}([/][^`'"${\s]*)/.exec(text) ?? /^['"`](\/[^'"`${\s]*)/.exec(text);
            const out = {};
            if (env?.[1])
                out.envVar = env[1];
            if (after?.[1])
                out.path = normalisePath(after[1]);
            // A template that begins with a real host: `https://api.x.com/v1/${id}`.
            const lead = /^['"`](https?:\/\/[^\s'"`$]+)/.exec(text);
            if (lead?.[1])
                Object.assign(out, absolute(lead[1]) ?? {});
            /**
             * No scan for a literal ANYWHERE in the text.
             *
             * `process.env.X || '…'` and `new URL('/alerts', base)` do state their address away
             * from position 0, and a general scan does find it — along with every literal that is
             * merely passing through. `buildUrl(base, { fallback: '/safe-page' })` would be
             * reported as a call to /safe-page, and `isProd ? prodUrl : devUrl` as a call to
             * whichever branch came first in the source, stated with full confidence. Both are
             * guesses, which is the one thing this index may never produce. The shapes that
             * genuinely hold an address are read structurally by `fromNode` instead, where the
             * position of each part is known rather than searched for.
             */
            /**
             * `config.ALERT_MS.URL` is this estate's own way of naming a dependency, and it is the
             * only identification such a call carries. It is not a `process.env` read, so the rule
             * above never saw it — but it is the same kind of fact, and the deployment names its
             * variables in exactly this dotted shape.
             */
            if (!out.envVar) {
                const key = /\b([A-Z][A-Z0-9_]{2,}(?:\.[A-Z][A-Z0-9_]*)*\.(?:URL|BASE_URL|HOST|ENDPOINT))\b/
                    .exec(text);
                if (key?.[1])
                    out.envVar = key[1];
            }
            return out;
        };
        const literalText = (n, d) => literalOf(n, constNodes, d);
        const fromNode = (node, depth) => {
            if (depth > 4)
                return {};
            if (ts.isParenthesizedExpression(node))
                return fromNode(node.expression, depth);
            if (ts.isAsExpression(node) || ts.isNonNullExpression(node))
                return fromNode(node.expression, depth);
            if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
                const t = node.text;
                if (t.startsWith("/"))
                    return { path: normalisePath(t) };
                const abs = absolute(t);
                if (abs)
                    return abs;
                if (/^[a-z0-9][\w.-]*(\/[\w.{}$:-]*)+$/i.test(t) && !t.includes(" ")) {
                    return { path: normalisePath("/" + t) };
                }
                return {};
            }
            if (ts.isTemplateExpression(node)) {
                const out = {};
                let text = node.head.text;
                for (const span of node.templateSpans) {
                    if (text === "") {
                        // Nothing literal yet, so this hole is the base. Follow it; take its path if it
                        // has one, and keep its host or variable name either way.
                        const base = fromNode(span.expression, depth + 1);
                        if (base.host && !out.host)
                            out.host = base.host;
                        if (base.envVar && !out.envVar)
                            out.envVar = base.envVar;
                        text = base.path ?? "";
                    }
                    else {
                        /**
                         * A hole that names a plain string constant is a LITERAL, wherever it sits.
                         *
                         * Only the leading hole was followed through the file's constants, so
                         * `${BASE}/${INTERNAL_PREFIX}/${path}` — where INTERNAL_PREFIX is the string
                         * "v1.0/payout/internal" — read as "/{param}/{param}", which identifies nothing.
                         * Every one of payout-service's 79 routes lives under that prefix, so the whole
                         * dependency between the monolith and it was invisible. A constant that resolves
                         * to an actual string literal is substituted; anything else stays a parameter,
                         * because anything else is genuinely chosen at runtime.
                         */
                        const lit = literalText(span.expression, depth + 1);
                        text += lit || "{param}";
                    }
                    text += span.literal.text;
                }
                if (text.startsWith("/")) {
                    /**
                     * A path of nothing but parameters is not a path.
                     *
                     * `${TRACE.URL}/${id}` reads as "/{param}", which matches any single-segment route
                     * in the estate — the same near-guess as the bare "/" it replaced. Where the base
                     * was never resolved there is no literal segment left to identify anything, and the
                     * honest answer is that the address was not recovered.
                     */
                    out.path = normalisePath(text);
                }
                else {
                    const abs = absolute(text);
                    if (abs)
                        Object.assign(out, abs);
                }
                return out;
            }
            if (ts.isIdentifier(node)) {
                const seen = constNodes.get(node.text);
                return seen ? fromNode(seen, depth + 1) : {};
            }
            // `new URL('/alerts', config.ALERT_MS.URL)` — the arguments ARE the two halves of the
            // address, so read them as such rather than hunting the constructor call for literals.
            if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)
                && node.expression.text === "URL") {
                const args = node.arguments ?? [];
                const first = args[0] ? fromNode(args[0], depth + 1) : {};
                const base = args[1] ? fromNode(args[1], depth + 1) : {};
                /**
                 * The base applies only when the first argument is known to be RELATIVE.
                 *
                 * An absolute first argument makes the base irrelevant — that is what `new URL` does
                 * at runtime — so overwriting its host with the base's produced the wrong host beside
                 * the right path. And when the first argument did not resolve at all (a parameter, a
                 * value from elsewhere), it is not known to be relative either: `new URL(urlOrPath,
                 * DEFAULT_BASE)` reaches DEFAULT_BASE's host only on the calls that passed a path.
                 * The variable name is still kept — that is a name, not a claim about where the call
                 * goes — but the host is not asserted.
                 */
                const relative = !!first.path && !first.host;
                return {
                    ...first,
                    ...(relative && base.host ? { host: base.host } : {}),
                    ...(!first.envVar && base.envVar ? { envVar: base.envVar } : {}),
                };
            }
            // `process.env.X || 'https://…'` and `x ?? y` — the fallback is the address when the
            // variable is unset, and the variable is still what the deployment calls it. Both sides
            // are read and merged; neither is preferred over the other on principle.
            if (ts.isBinaryExpression(node)
                && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken
                    || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
                const l = fromNode(node.left, depth + 1), r = fromNode(node.right, depth + 1);
                return { ...r, ...l, ...(r.path && !l.path ? { path: r.path } : {}),
                    ...(r.host && !l.host ? { host: r.host } : {}) };
            }
            if (ts.isBinaryExpression(node)
                && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
                /**
                 * A + chain is a template spelled with operators.
                 *
                 * "https://billing.internal/api/invoices/" + id names everything but the id — and
                 * reading only the left edge dropped the {param} tail, so GET /api/invoices matched
                 * nothing while GET /api/invoices/{param} sat in the index unclaimed. Operands
                 * flatten left to right: literals keep their text, everything else is a hole.
                 */
                const parts = [];
                const flatten = (n) => {
                    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
                        flatten(n.left);
                        flatten(n.right);
                    }
                    else
                        parts.push(n);
                };
                flatten(node);
                const head = fromNode(parts[0], depth + 1);
                let text = "";
                for (let i = 0; i < parts.length; i++) {
                    const p2 = parts[i];
                    if (ts.isStringLiteral(p2) || ts.isNoSubstitutionTemplateLiteral(p2))
                        text += p2.text;
                    // A head that resolved to a HOST with no path contributes nothing to the path —
                    // exactly like the template branch above. Writing "{param}" for it produced
                    // "{param}/orders/{param}", which starts with neither "/" nor a scheme, so the
                    // real /orders/{param} was lost and only the host survived.
                    else if (i === 0)
                        text += head.path ?? "";
                    else
                        text += "{param}";
                }
                const out2 = {};
                if (head.host)
                    out2.host = head.host;
                if (head.envVar)
                    out2.envVar = head.envVar;
                const abs2 = absolute(text);
                if (abs2)
                    Object.assign(out2, abs2);
                else if (text.startsWith("/"))
                    out2.path = normalisePath(text);
                return out2;
            }
            /**
             * `isProd ? 'https://prod…' : 'https://dev…'` names TWO addresses.
             *
             * Picking either one is a guess, and picking the one that comes first in the source is
             * a guess that looks like a reading. Keep only what both arms agree on — which for two
             * genuinely different environments is nothing, and that is the honest answer.
             */
            if (ts.isConditionalExpression(node)) {
                const a = fromNode(node.whenTrue, depth + 1), b = fromNode(node.whenFalse, depth + 1);
                /**
                 * A disagreement is not an absence, and the difference matters one level up.
                 *
                 * `c1 ? A : (c2 ? B : C)` — the inner ternary disagrees and so resolves to nothing.
                 * Read as "the false arm carries no information", the outer level then returns A as
                 * the single answer, which is wrong whenever c1 is false. The conflict has to travel,
                 * so it is carried as a flag rather than as an empty object that means something else.
                 */
                if (a.conflict || b.conflict)
                    return { conflict: true };
                const agreed = {};
                if (a.path && a.path === b.path)
                    agreed.path = a.path;
                if (a.host && a.host === b.host)
                    agreed.host = a.host;
                if (a.envVar && a.envVar === b.envVar)
                    agreed.envVar = a.envVar;
                // One arm resolving and the other saying nothing is not disagreement — a bare
                // `?? undefined` or an empty string arm leaves the resolved side as the only address.
                const empty = (x) => !x.path && !x.host && !x.envVar;
                if (empty(b))
                    return a;
                if (empty(a))
                    return b;
                if (empty(agreed))
                    return { conflict: true };
                return agreed;
            }
            return fromText(node.getText(sf));
        };
        const got = fromNode(node, 0);
        // A conflict means the expression names more than one address. Nothing is claimed, and
        // the raw text is still handed over so a person can read it.
        if (got.conflict)
            return { raw };
        const read = got;
        // The text rules still run, and only fill what the structural read left empty — they
        // reach shapes the AST walk deliberately does not, and never overwrite what it found.
        const merged = { ...fromText(raw), ...read };
        // Whatever produced it, a path with no literal segment identifies nothing: "/" and
        // "/{param}" match any route of that shape in the estate, so a link through one would be
        // a guess. Drop it and let the call be reported as unrecovered, which is the truth.
        if (merged.path && !identifying(merged.path))
            delete merged.path;
        return { ...merged, raw };
    };
    const walk = (n) => {
        // ── Nest controllers ────────────────────────────────────────────────────────────────
        if (ts.isClassDeclaration(n) && n.name) {
            const decs = decoratorsOf(n).map(decoratorArg);
            const ctrl = decs.find((d) => d.name === "Controller");
            /**
             * A gRPC controller, by either of the two shapes NestJS offers.
             *
             * `@GrpcMethod('SessionService', 'Create')` names the service and method outright.
             * The generated-interface shape — `@SessionServiceControllerMethods()` — names the
             * service in the DECORATOR and leaves the methods to match the proto's rpcs by name,
             * which is what `linkProto` below does. A service that speaks gRPC had no interface
             * in this index at all; these two shapes are how it gets one.
             */
            const grpcIface = decs.find((d) => /ControllerMethods$/.test(d.name));
            if (grpcIface) {
                const svc = grpcIface.name.replace(/ControllerMethods$/, "");
                for (const m of n.members) {
                    if (!ts.isMethodDeclaration(m) || !m.name)
                        continue;
                    endpoints.push({
                        repo, ref, method: "RPC",
                        path: `${svc}/${m.name.getText(sf)}`, framework: "grpc",
                        file, line: lineOf(m.getStart(sf)),
                        handler: symbolId(repo, file, `${n.name.text}.${m.name.getText(sf)}`),
                    });
                }
            }
            if (ctrl || grpcIface) {
                for (const m of n.members) {
                    if (!ts.isMethodDeclaration(m) || !m.name)
                        continue;
                    for (const d of decoratorsOf(m)) {
                        const { name, arg, args } = decoratorArg(d);
                        if (name === "GrpcMethod" || name === "GrpcStreamMethod") {
                            // `@GrpcMethod('SessionService', 'Create')`, or just the service with the
                            // method taken from the handler's own name, which is Nest's default.
                            // `@GrpcMethod(service, method)` is unambiguous. `@GrpcMethod(x)` is not —
                            // Nest documents the single argument as the SERVICE, and plenty of code
                            // writes the METHOD there with `@Controller('Service')` naming the service.
                            // Both readings are emitted; `joinProto` keeps whichever the proto confirms,
                            // and when there is no proto the documented reading is the one that survives.
                            const handler = symbolId(repo, file, `${n.name.text}.${m.name.getText(sf)}`);
                            const at = { repo, ref, method: "RPC", framework: "grpc",
                                file, line: lineOf(m.getStart(sf)), handler };
                            if (args.length >= 2) {
                                endpoints.push({ ...at, path: `${args[0]}/${args[1]}` });
                            }
                            else {
                                const one = args[0] ?? "";
                                endpoints.push({ ...at, path: `${one}/${m.name.getText(sf)}` });
                                if (ctrl?.arg)
                                    endpoints.push({ ...at, path: `${ctrl.arg}/${one}` });
                            }
                            continue;
                        }
                        if (!ctrl || !VERBS.includes(name.toLowerCase()))
                            continue;
                        endpoints.push({
                            repo, ref, method: name.toUpperCase(),
                            path: joinPath(ctrl.arg, arg), framework: "nestjs",
                            file, line: lineOf(m.getStart(sf)),
                            handler: symbolId(repo, file, `${n.name.text}.${m.name.getText(sf)}`),
                        });
                    }
                }
            }
            const id = symbolId(repo, file, n.name.text);
            scope.push(id);
            for (const m of n.members) {
                if (ts.isMethodDeclaration(m) && m.name) {
                    scope.push(symbolId(repo, file, `${n.name.text}.${m.name.getText(sf)}`));
                    m.forEachChild(walk);
                    scope.pop();
                }
                else
                    walk(m);
            }
            scope.pop();
            return;
        }
        // ── Hapi: `{ method: 'GET', path: '/x', options: { handler } }` ──────────────────────
        if (ts.isObjectLiteralExpression(n)) {
            let method = "", routePath = "", handler = "";
            const readProps = (obj, depth) => {
                for (const p of obj.properties) {
                    if (!ts.isPropertyAssignment(p) || !p.name)
                        continue;
                    const key = p.name.getText(sf).replace(/['"]/g, "");
                    const v = p.initializer;
                    if (key === "method" && (ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)))
                        method = v.text;
                    else if (key === "method" && ts.isArrayLiteralExpression(v)) {
                        method = v.elements.filter(ts.isStringLiteral).map((e) => e.text).join(",");
                    }
                    else if (key === "path" && (ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)))
                        routePath = v.text;
                    else if (key === "handler")
                        handler = v.getText(sf);
                    else if (key === "options" && ts.isObjectLiteralExpression(v) && depth < 2)
                        readProps(v, depth + 1);
                }
            };
            readProps(n, 0);
            // `method` has to be an HTTP verb. Without that, any object with a string `method` and
            // a `path` beginning with "/" was published as a route — so an ordinary batch-job
            // config, `{ method: "full", path: "/exports/full.csv", handler: processExport }`,
            // became an endpoint in the service graph and could absorb an unrelated outbound call.
            const verbs = method.split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
            const isHttp = verbs.length > 0 && routePath.startsWith("/")
                && verbs.every((v) => v === ANY_METHOD || VERBS.includes(v));
            if (isHttp) {
                // `admin_controller.getOwner` → `repo:controllers/admin/account.js:getOwner`, by
                // resolving the local name through the require that introduced it. Only rewritten
                // when the name IS a known import; anything else keeps its raw text.
                const dot = handler.indexOf(".");
                if (dot > 0) {
                    const local = handler.slice(0, dot), fn = handler.slice(dot + 1);
                    const spec = required.get(local);
                    if (spec && spec.startsWith(".")) {
                        const abs = resolve(dirname(join(root, file)), spec);
                        let rel = relative(root, abs);
                        if (!/\.[jt]sx?$/.test(rel))
                            rel = `${rel}.js`;
                        handler = symbolId(repo, rel, fn);
                    }
                }
            }
            if (isHttp) {
                for (const m of method.split(",")) {
                    endpoints.push({
                        repo, ref, method: m.trim().toUpperCase(), path: normalisePath(routePath),
                        framework: "hapi", file, line: lineOf(n.getStart(sf)),
                        // `controller.fn` — the name is kept whole; resolving it to a file is the symbol
                        // layer's job, and guessing here would invent a target.
                        ...(handler ? { handler } : {}),
                    });
                }
            }
        }
        // ── const bindings, for URLs assembled in two steps ──────────────────────────────────
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
            const init = n.initializer;
            // `require('./x')` — remember where the name came from.
            if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) &&
                init.expression.text === "require" && init.arguments[0] &&
                ts.isStringLiteral(init.arguments[0])) {
                required.set(n.name.text, init.arguments[0].text);
            }
            if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init) || ts.isTemplateExpression(init)) {
                consts.set(n.name.text, init.getText(sf));
                constNodes.set(n.name.text, init);
            }
            else if (NAMES_AN_ADDRESS.test(init.getText(sf))) {
                /**
                 * `const url = new URL('/alerts', config.ALERT_MS.URL)` is not a literal and not an
                 * environment read, so neither rule above kept it — and the call two lines later then
                 * had nothing but the name `url` to go on and was filed as built at runtime. It is
                 * not: the path is written right there.
                 *
                 * The test is the honest one — remember the assignment when the text written at it
                 * NAMES AN ADDRESS: a quoted path, an absolute URL, or a dotted config key. Anything
                 * else is still forgotten, and `readUrl` remains free to find nothing in what is
                 * remembered, because it reads the text rather than trusting it.
                 */
                consts.set(n.name.text, init.getText(sf).slice(0, 200));
                constNodes.set(n.name.text, init);
            }
            else if (ts.isBinaryExpression(init) && init.operatorToken.kind === ts.SyntaxKind.PlusToken) {
                // `const url = 'https://host/path?x=' + a + '&y=' + b` — the LITERAL PREFIX is
                // written down and the rest is runtime. The prefix carries the host and usually the
                // whole path, which is the entire question being asked of an outbound call: does it
                // leave this estate, and if not, which service does it reach.
                const prefix = literalPrefix(init, sf);
                if (prefix)
                    consts.set(n.name.text, JSON.stringify(prefix));
            }
            else if (/process\.env\.|configService\.get|ENV\[/.test(init.getText(sf))) {
                // `const base_url = process.env.PAYTM_API_URL` is not a literal, but it names the
                // variable that configures the dependency — which is what the deployment calls it,
                // and the only identification such a call will ever have.
                consts.set(n.name.text, init.getText(sf).slice(0, 200));
                constNodes.set(n.name.text, init);
            }
        }
        // ── function scopes ─────────────────────────────────────────────────────────────────
        if (ts.isFunctionDeclaration(n) && n.name) {
            scope.push(symbolId(repo, file, n.name.text));
            n.forEachChild(walk);
            scope.pop();
            return;
        }
        if (ts.isCallExpression(n)) {
            const e = n.expression;
            // ── Express / Hapi server.route / outbound HTTP ───────────────────────────────────
            if (ts.isPropertyAccessExpression(e)) {
                const fn = e.name.text.toLowerCase();
                const recv = e.expression.getText(sf);
                const first = n.arguments[0];
                // `app.get('/x', handler)` / `router.post(...)`. A receiver named like a router is
                // required: without it every `.get()` on every object becomes a route.
                if (VERBS.includes(fn) && first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) &&
                    first.text.startsWith("/") && /\b(app|router|server|api)\b/i.test(recv)) {
                    endpoints.push({
                        repo, ref, method: fn.toUpperCase(), path: normalisePath(first.text),
                        framework: "express", file, line: lineOf(n.getStart(sf)),
                        // An inline handler is a real function with no name of its own. The symbol layer
                        // now gives it one, derived from this same route, so the endpoint joins up to the
                        // body that serves it — and to everything that body calls.
                        ...(handlerSymbol(repo, file, n, fn, first, lineOf(n.getStart(sf))) ?? {}),
                    });
                }
                // Outbound: axios / httpService / got / request, by verb.
                if (VERBS.includes(fn) && !IS_TEST.test(file) &&
                    /\b(axios|httpservice|http|got|client|api|request|fetch)\b/i.test(recv) &&
                    !/\b(app|router|server)\b/i.test(recv) && first) {
                    const u = readUrl(first);
                    // `axios.post("/oauth2/v2/token", data, { baseURL: base_url })` — the path is in
                    // the first argument and the SERVICE is in the options. Read on its own, the path
                    // looks like a route this estate should serve; together they name a third party.
                    const base = baseUrlOf(n.arguments, readUrl);
                    outbound.push({
                        repo, ref, method: fn.toUpperCase(), ...u,
                        ...(u.host || u.envVar ? {} : base),
                        file, line: lineOf(n.getStart(sf)), ...(here() ? { caller: here() } : {}),
                    });
                }
            }
            // `fetch(url, { method })` and `axios({ url, method })`.
            // `request(app.getHttpServer())` lands here too, which is supertest driving the
            // application under test — not a call the service makes.
            if (ts.isIdentifier(e) && !IS_TEST.test(file) &&
                /^(fetch|axios|request|got)$/i.test(e.text) && n.arguments[0]) {
                const first = n.arguments[0];
                let method = "GET";
                let target = first;
                if (ts.isObjectLiteralExpression(first)) {
                    for (const p of first.properties) {
                        if (!ts.isPropertyAssignment(p) || !p.name)
                            continue;
                        const key = p.name.getText(sf).replace(/['"]/g, "");
                        if (key === "method" && ts.isStringLiteral(p.initializer))
                            method = p.initializer.text.toUpperCase();
                        if ((key === "url" || key === "uri"))
                            target = p.initializer;
                    }
                }
                else if (n.arguments[1] && ts.isObjectLiteralExpression(n.arguments[1])) {
                    for (const p of n.arguments[1].properties) {
                        if (ts.isPropertyAssignment(p) && p.name?.getText(sf).replace(/['"]/g, "") === "method" &&
                            ts.isStringLiteral(p.initializer))
                            method = p.initializer.text.toUpperCase();
                    }
                }
                const u = readUrl(target);
                outbound.push({
                    repo, ref, method, ...u, file, line: lineOf(n.getStart(sf)),
                    ...(here() ? { caller: here() } : {}),
                });
            }
        }
        n.forEachChild(walk);
    };
    sf.forEachChild(walk);
    return { endpoints, outbound };
}
/** FastAPI and Flask decorators: `@app.get("/x")`, `@router.post("/x")`, `@app.route("/x")`. */
function pythonRoutes(repo, ref, file, src) {
    const out = [];
    const lines = src.split("\n");
    lines.forEach((line, i) => {
        const m = /^\s*@(\w+)\.(get|post|put|patch|delete|route)\s*\(\s*["']([^"']+)["']([^)]*)\)/i.exec(line);
        if (!m)
            return;
        const [, recv, verb, path, rest] = m;
        if (!/\b(app|router|api|bp|blueprint)\b/i.test(recv ?? ""))
            return;
        // Flask's `@app.route` carries its verbs in a `methods=[...]` argument.
        let methods = [String(verb).toUpperCase()];
        if (String(verb).toLowerCase() === "route") {
            const mm = /methods\s*=\s*\[([^\]]*)\]/i.exec(rest ?? "");
            methods = mm?.[1] ? mm[1].split(",").map((s) => s.replace(/["'\s]/g, "").toUpperCase()).filter(Boolean) : ["GET"];
        }
        // The decorated function is the handler — the next `def` below the decorator stack.
        let handler = "";
        for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
            const d = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(lines[j] ?? "");
            if (d?.[1]) {
                handler = d[1];
                break;
            }
        }
        for (const method of methods) {
            out.push({
                repo, ref, method, path: normalisePath(String(path)), framework: /fastapi|router/i.test(src.slice(0, 2000)) ? "fastapi" : "flask",
                file, line: i + 1, ...(handler ? { handler: symbolId(repo, file, handler) } : {}),
            });
        }
    });
    return out;
}
/** `requests.get(url)`, `httpx.post(...)`, `session.get(...)`. */
function pythonCalls(repo, ref, file, src) {
    const out = [];
    src.split("\n").forEach((line, i) => {
        const m = /\b(requests|httpx|session|client|http)\.(get|post|put|patch|delete)\s*\(\s*([^,)]+)/i.exec(line);
        if (!m)
            return;
        const raw = String(m[3]).trim().slice(0, 200);
        const env = /os\.environ(?:\.get)?\s*[[(]\s*["']([A-Z][A-Z0-9_]{2,})["']|os\.getenv\s*\(\s*["']([A-Z][A-Z0-9_]{2,})["']/.exec(line);
        const abs = /["'](https?:\/\/[^"'\s]+)/.exec(raw);
        const fromAbs = abs?.[1] ? absoluteUrl(abs[1]) : null;
        const path = /["'](\/[^"'\s{]*)/.exec(raw);
        // The same rule the TypeScript reader applies: a path with no literal segment identifies
        // nothing, and `session.get(self.base_url + "/")` would otherwise manufacture a
        // dependency on whichever service happens to declare a bare "/" route.
        const norm = fromAbs?.path ?? (path?.[1] ? normalisePath(path[1]) : "");
        out.push({
            repo, ref, method: String(m[2]).toUpperCase(), raw, file, line: i + 1,
            ...(env?.[1] || env?.[2] ? { envVar: (env[1] ?? env[2]) } : {}),
            ...(fromAbs?.host ? { host: fromAbs.host } : {}),
            ...(norm && identifying(norm) ? { path: norm } : {}),
        });
    });
    return out;
}
/**
 * Match outbound calls to the endpoints they reach.
 *
 * Two routes to a match, and they are recorded separately because they are not equally strong:
 *
 *   `env-var-and-path`  the call names an environment variable whose name identifies a service,
 *                       AND a path that service serves. The strong case.
 *   `path-only`         no usable variable, but the path matches exactly ONE endpoint in the
 *                       whole estate. Unique enough to be worth reporting, weak enough to label.
 *
 * A path matching several endpoints produces NO link. `/health` exists in a dozen services and
 * picking one would manufacture a dependency that does not exist — which is exactly the kind of
 * error that gets repeated in a design document for a year.
 *
 * `envHints` maps an environment variable to a repository (`ALLOCATION_SERVICE_URL` →
 * `allocation`). It is configuration rather than inference because the mapping is an
 * organisational fact: the variable name is chosen by whoever wrote the deployment, and no
 * amount of reading the caller's code reveals which service answers it.
 */
/**
 * One endpoint per gRPC method, with its handler.
 *
 * A proto file declares `user.session.SessionService/Create`; the controller that implements
 * it declares `SessionService/create`. They are the same method — the proto has the
 * canonical name and the package, the controller has the code — and listing both made every
 * gRPC service look twice its size with half its methods unimplemented.
 */
export function joinProto(endpoints) {
    const protos = endpoints.filter((e) => e.framework === "grpc" && /\.proto$/i.test(e.file));
    if (!protos.length)
        return endpoints;
    // Membership is decided ONCE, by identity. The loop below rewrites a proto endpoint's
    // `file` to the controller that implements it, so a second test against the path would
    // then say it is not a proto — and the entry would delete itself.
    const isProto = new Set(protos);
    /** repo -> "service/method" lower-cased -> the proto's own endpoint. */
    const byKey = new Map();
    for (const p of protos) {
        const [svc = "", method = ""] = p.path.split("/");
        byKey.set(`${p.repo}|${svc.split(".").pop().toLowerCase()}|${method.toLowerCase()}`, p);
    }
    // A reading that no proto confirms is dropped when another reading of the SAME handler
    // was confirmed — otherwise one method appears under two names.
    const confirmed = new Set();
    for (const e of endpoints) {
        if (e.framework !== "grpc" || isProto.has(e) || !e.handler)
            continue;
        const [svc = "", method = ""] = e.path.split("/");
        if (byKey.has(`${e.repo}|${svc.toLowerCase()}|${method.toLowerCase()}`))
            confirmed.add(e.handler);
    }
    const out = [];
    for (const e of endpoints) {
        if (e.framework !== "grpc" || isProto.has(e)) {
            out.push(e);
            continue;
        }
        const [svc = "", method = ""] = e.path.split("/");
        const hit = byKey.get(`${e.repo}|${svc.toLowerCase()}|${method.toLowerCase()}`);
        if (!hit) {
            if (!e.handler || !confirmed.has(e.handler))
                out.push(e);
            continue;
        }
        // The proto keeps the canonical path; the controller contributes the handler and the
        // line somebody would actually open.
        if (!hit.handler && e.handler) {
            hit.handler = e.handler;
            hit.file = e.file;
            hit.line = e.line;
        }
    }
    return out;
}
export function linkCalls(endpoints, outbound, envHints = {}) {
    const byPath = new Map();
    for (const e of endpoints) {
        const k = `${e.method} ${e.path}`;
        const list = byPath.get(k);
        if (list)
            list.push(e);
        else
            byPath.set(k, [e]);
    }
    const links = [];
    const unlinked = [];
    for (const call of outbound) {
        if (!call.path) {
            unlinked.push({ call, why: "no literal path survived in the URL — it is built at runtime" });
            continue;
        }
        const keys = [`${call.method} ${call.path}`, `ALL ${call.path}`];
        let candidates = keys.flatMap((k) => byPath.get(k) ?? []);
        // Never match a service to itself: an in-process call is not a service dependency. The
        // SERVICE is the deployable — two apps in one monorepo calling each other over HTTP is a
        // real dependency, and excluding by repo alone erased every such edge.
        const self = serviceId(call.repo, call.app ?? "");
        candidates = candidates.filter((e) => serviceId(e.repo, e.app ?? "") !== self);
        /**
         * A client wrapper calls a LITERAL PREFIX with the rest chosen by its caller.
         *
         * `${BASE}/v1.0/payout/internal/${path}` is how the monolith reaches every one of
         * payout-service's 79 routes, through one generic `post(path, body)`. The exact route is
         * genuinely runtime, so no single route matches — but the prefix is written down, and if
         * exactly one indexed service serves anything under it then the DEPENDENCY is certain
         * even though the route is not. Recording that is not a guess; recording which route
         * would be.
         *
         * Only when the prefix has real segments of its own, and only when one service owns it.
         */
        if (!candidates.length && call.path.includes("{param}")) {
            const prefix = call.path.slice(0, call.path.indexOf("{param}")).replace(/\/$/, "");
            if (identifying(prefix)) {
                const under = endpoints.filter((e) => e.repo !== call.repo
                    && (e.path === prefix || e.path.startsWith(`${prefix}/`)));
                const repos = [...new Set(under.map((e) => e.repo))];
                if (repos.length === 1 && under[0]) {
                    const to = under.find((e) => e.ref === call.ref) ?? under[0];
                    links.push({
                        from: { repo: call.repo, ...(call.app ? { app: call.app } : {}),
                            ref: call.ref, file: call.file, line: call.line },
                        to: { repo: to.repo, ...(to.app ? { app: to.app } : {}),
                            ref: to.ref, method: call.method, path: `${prefix}/…`,
                            file: to.file, line: to.line },
                        via: "literal-prefix",
                    });
                    continue;
                }
                if (repos.length > 1) {
                    unlinked.push({
                        call,
                        why: `${call.method} ${call.path} names the prefix ${prefix}, which ` +
                            `${repos.length} services serve (${repos.join(", ")}) — no link recorded ` +
                            `rather than a guess`,
                    });
                    continue;
                }
            }
        }
        if (!candidates.length) {
            // A call to a named third-party host is fully understood — it simply does not go to
            // anything in this estate. Filing it under "no indexed service serves it" put 400
            // perfectly-known dependencies in the same bucket as genuine blind spots.
            /**
             * Three different things used to share one message.
             *
             * A named host, and a base URL read from an environment variable that maps to no
             * indexed service, are both DEPENDENCIES — fully understood calls that leave the
             * estate. Only the third case, where nothing identifies the other end, is a gap. Saying
             * "no indexed service serves it" about all three put 400 known third parties in the
             * same bucket as genuine blind spots, and made the index look far less complete than
             * it was.
             */
            /**
             * A named host is proof the call leaves the estate. A variable name is not.
             *
             * `CASH_MGMT_MS.URL` and `TRACE.URL` were both reported as "not one of this
             * organisation's indexed services" when both name repositories that ARE indexed — the
             * index simply never found a route matching the path. Saying the stronger thing is a
             * claim the index cannot support, and it sends a reader looking for a third party that
             * does not exist. State what is known: nothing here serves this path, and here is the
             * variable the call goes through.
             */
            const through = call.envVar && !envHints[call.envVar] ? call.envVar : "";
            unlinked.push({
                call,
                why: call.host
                    ? `goes to ${call.host}, which is not one of this organisation's indexed services`
                    : `no indexed service serves ${call.method} ${call.path}`
                        + (through ? ` — the call goes through ${through}, which this index cannot `
                            + `resolve to a service` : ``),
            });
            continue;
        }
        const hinted = call.envVar ? envHints[call.envVar] : undefined;
        const narrowed = hinted ? candidates.filter((e) => e.repo === hinted) : candidates;
        const pool = narrowed.length ? narrowed : candidates;
        const repos = [...new Set(pool.map((e) => e.repo))];
        if (repos.length > 1) {
            unlinked.push({
                call,
                why: `${call.method} ${call.path} is served by ${repos.length} services (${repos.join(", ")}) ` +
                    `and nothing in the call says which — no link recorded rather than a guess`,
            });
            continue;
        }
        /**
         * One repository is not yet one answer — but "two places" has to be judged WITHIN a
         * branch, not across them.
         *
         * A route declared twice in one branch is real ambiguity: nothing says which, and
         * `pool[0]` used to pick whichever came first, so the same index built twice could link
         * to different lines with full confidence either way.
         *
         * The same route on master and dev_v16 is NOT that, even though its line number differs —
         * a single edit above it shifts the declaration by a line. Comparing file:line across
         * refs made every such route look doubly declared and refused 25 real links on this
         * estate, including ones the service map is built from.
         */
        const perRef = new Map();
        for (const e of pool) {
            const at = perRef.get(e.ref) ?? new Set();
            at.add(`${e.file}:${e.line}`);
            perRef.set(e.ref, at);
        }
        const doubled = [...perRef.entries()].find(([, at]) => at.size > 1);
        if (doubled) {
            const [branch, at] = doubled;
            unlinked.push({
                call,
                why: `${call.method} ${call.path} is declared in ${at.size} places in ${repos[0]} ` +
                    `on ${branch} (${[...at].sort().join(", ")}) and nothing in the call says which — ` +
                    `no link recorded rather than a guess`,
            });
            continue;
        }
        // One place, possibly on several branches: prefer the caller's own branch, and otherwise
        // choose by name so the same index always produces the same link.
        const to = pool.find((e) => e.ref === call.ref)
            ?? [...pool].sort((a, b) => a.ref.localeCompare(b.ref))[0];
        links.push({
            from: {
                repo: call.repo, ...(call.app ? { app: call.app } : {}),
                ref: call.ref, file: call.file, line: call.line,
                ...(call.caller ? { caller: call.caller } : {}),
            },
            to: { repo: to.repo, ...(to.app ? { app: to.app } : {}),
                ref: to.ref, method: to.method, path: to.path, file: to.file, line: to.line },
            via: call.fromPackage ? "shared-package"
                : hinted && narrowed.length ? "env-var-and-path" : "path-only",
        });
    }
    return { links, unlinked };
}
//# sourceMappingURL=api.js.map