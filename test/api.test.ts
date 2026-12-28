import { test } from "node:test";
import assert from "node:assert/strict";
import { extractApi, linkCalls, normalisePath, globalPrefix, expandOptionalParams, type Endpoint, type Outbound , joinProto } from "../src/api.js";
import { extractSymbols } from "../src/symbols.js";

/** Framework shapes here were read off a real estate, not invented. */

test("paths from different frameworks compare equal", () => {
  // Hapi writes {id}, Express and Nest write :id. Without one spelling, no call ever matches
  // the route it reaches.
  assert.equal(normalisePath("/v2/orders/{order_id}/items"), normalisePath("/v2/orders/:orderId/items"));
  assert.equal(normalisePath("orders/"), "/orders");
  assert.equal(normalisePath("//a//b/"), "/a/b");
});

test("a Nest controller's routes carry the class prefix and the handler", () => {
  const src = `
    @Controller('attribute-executor')
    export class AttributeExecutorController {
      @Post('/execute')
      async execute() {}
      @Get('/test')
      test() {}
    }`;
  const { endpoints } = extractApi("payout", "master", "src/x.controller.ts", src);
  const got = endpoints.map((e) => `${e.method} ${e.path}`).sort();
  assert.deepEqual(got, ["GET /attribute-executor/test", "POST /attribute-executor/execute"]);
  assert.ok(endpoints[0]!.handler?.includes("AttributeExecutorController."), "handler not linked to the symbol layer");
});

test("a Hapi route array is read, including the handler", () => {
  const src = `
    module.exports = [
      {
        method: 'GET',
        path: '/v2.0/admin/accounts/{owner_type}/list',
        options: { handler: admin_controller.getOwnerByType, tags: ['api'] }
      },
      { method: ['POST','PUT'], path: '/v2.0/admin/x', options: { handler: c.save } }
    ]`;
  const { endpoints } = extractApi("pidge_backend", "master", "routes/admin/account.js", src);
  const got = endpoints.map((e) => `${e.method} ${e.path}`).sort();
  assert.deepEqual(got, ["GET /v2.0/admin/accounts/{param}/list", "POST /v2.0/admin/x", "PUT /v2.0/admin/x"]);
  assert.equal(endpoints.find((e) => e.method === "GET")!.handler, "admin_controller.getOwnerByType");
});

test("an object literal that is not a route is not mistaken for one", () => {
  const src = `const config = { method: 'GET', timeout: 50 }; const other = { path: '/tmp/x' };`;
  const { endpoints } = extractApi("r", "master", "a.js", src);
  assert.equal(endpoints.length, 0, "a route was invented from an unrelated object");
});

test("an outbound call recovers the env var and the path from a template URL", () => {
  const src = "async function go(){ return axios.get(`${process.env.ALLOCATION_SERVICE_URL}/v1/allocate`); }";
  const { outbound } = extractApi("caller", "master", "a.ts", src);
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0]!.envVar, "ALLOCATION_SERVICE_URL");
  assert.equal(outbound[0]!.path, "/v1/allocate");
  assert.equal(outbound[0]!.method, "GET");
  assert.ok(outbound[0]!.caller?.includes("go"), "the call was not attributed to its function");
});

test("a URL built in two steps is still recovered", () => {
  // Service URLs are routinely assembled as a const, then used. Without following that, most
  // outbound calls recover nothing at all.
  const src = "const base = `${process.env.DISTANCE_MS_URL}/v1/distance`;\nexport function f(){ return axios.post(base); }";
  const { outbound } = extractApi("caller", "master", "a.ts", src);
  assert.equal(outbound[0]!.envVar, "DISTANCE_MS_URL");
  assert.equal(outbound[0]!.path, "/v1/distance");
});

test("a route definition is never counted as an outbound call", () => {
  const src = "app.get('/health', handler);";
  const { endpoints, outbound } = extractApi("r", "master", "a.js", src);
  assert.equal(endpoints.length, 1);
  assert.equal(outbound.length, 0, "serving a route was recorded as calling one");
});

test("an unresolvable URL keeps its raw text rather than being dropped", () => {
  const src = "export function f(){ return axios.get(buildUrl(a, b)); }";
  const { outbound } = extractApi("r", "master", "a.ts", src);
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0]!.path, undefined);
  assert.match(outbound[0]!.raw, /buildUrl/, "the raw expression was lost, so a human cannot read it either");
});

test("a call is linked only when exactly one service serves the route", () => {
  const serving = extractApi("pidge_backend", "master", "routes/a.js",
    `module.exports = [{ method: 'GET', path: '/v2.0-internal/address', options: { handler: c.get } }]`);
  const calling = extractApi("dd-int", "master", "svc.ts",
    "export function f(){ return axios.get('/v2.0-internal/address'); }");

  const { links, unlinked } = linkCalls(serving.endpoints, calling.outbound);
  assert.equal(links.length, 1, `expected one link, got ${links.length} (${unlinked.map((u) => u.why).join("; ")})`);
  assert.equal(links[0]!.to.repo, "pidge_backend");
  assert.equal(links[0]!.from.repo, "dd-int");
});

test("a route served by several services produces NO link, and says why", () => {
  // `/health` exists everywhere. Picking one manufactures a dependency that does not exist.
  const a = extractApi("svc-a", "master", "r.js", `module.exports = [{ method: 'GET', path: '/health', options: { handler: h } }]`);
  const b = extractApi("svc-b", "master", "r.js", `module.exports = [{ method: 'GET', path: '/health', options: { handler: h } }]`);
  const caller = extractApi("caller", "master", "c.ts", "export function f(){ return axios.get('/health'); }");

  const { links, unlinked } = linkCalls([...a.endpoints, ...b.endpoints], caller.outbound);
  assert.equal(links.length, 0, "it guessed which service answers /health");
  assert.match(unlinked[0]!.why, /served by 2 services/);
});

test("an env-var hint disambiguates, and is labelled as the stronger match", () => {
  const a = extractApi("svc-a", "master", "r.js", `module.exports = [{ method: 'GET', path: '/health', options: { handler: h } }]`);
  const b = extractApi("svc-b", "master", "r.js", `module.exports = [{ method: 'GET', path: '/health', options: { handler: h } }]`);
  const caller = extractApi("caller", "master", "c.ts",
    "export function f(){ return axios.get(`${process.env.SVC_B_URL}/health`); }");

  const { links } = linkCalls([...a.endpoints, ...b.endpoints], caller.outbound, { SVC_B_URL: "svc-b" });
  assert.equal(links.length, 1);
  assert.equal(links[0]!.to.repo, "svc-b");
  assert.equal(links[0]!.via, "env-var-and-path");
});

test("a service calling its own route is not a service dependency", () => {
  const own = extractApi("svc", "master", "r.js", `module.exports = [{ method: 'GET', path: '/x', options: { handler: h } }]`);
  const call = extractApi("svc", "master", "c.ts", "export function f(){ return axios.get('/x'); }");
  const { links } = linkCalls(own.endpoints, call.outbound);
  assert.equal(links.length, 0, "an in-process call was reported as a cross-service edge");
});

test("FastAPI and Flask routes are read, with Flask's methods= list", () => {
  const fast = extractApi("py", "master", "main.py",
    'from fastapi import APIRouter\nrouter = APIRouter()\n\n@router.post("/search")\nasync def search():\n    pass\n');
  assert.deepEqual(fast.endpoints.map((e) => `${e.method} ${e.path}`), ["POST /search"]);
  assert.ok(fast.endpoints[0]!.handler?.endsWith(":search"));

  const flask = extractApi("py", "master", "app.py",
    '@app.route("/orders", methods=["GET", "POST"])\ndef orders():\n    pass\n');
  assert.deepEqual(flask.endpoints.map((e) => e.method).sort(), ["GET", "POST"]);
});

test("a python requests call is recovered", () => {
  const { outbound } = extractApi("py", "master", "c.py",
    'import os\nr = requests.post(os.environ["BILLING_URL"] + "/v1/charge")\n');
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0]!.envVar, "BILLING_URL");
  assert.equal(outbound[0]!.path, "/v1/charge");
});

test("an empty table lookup points at the layer that does have the name", async () => {
  // A person asking about `titan_timeout_alert` does not know whether it is a table, a
  // function or a route. An empty answer that stops there sends them to grep.
  const { didYouMean } = await import("../src/query-api.js");
  const { extractSymbols, resolveEdges } = await import("../src/symbols.js");
  const sym = extractSymbols("svc", "master", "/r", "a.ts",
    "export class S { async sendTitanTimeoutAlert(id: string) {} }\n");
  const api = extractApi("svc", "master", "r.js",
    `module.exports = [{ method: 'GET', path: '/titan/timeout', options: { handler: h } }]`);
  const r = resolveEdges(sym.nodes, sym.edges);
  const g = {
    version: 1 as const, builtAt: "now", nodes: sym.nodes, edges: r.edges, coverage: {},
    calls: { resolved: r.resolved, ambiguous: r.ambiguous, external: r.external, crossRepo: r.crossRepo },
    endpoints: api.endpoints, outbound: [], links: [], unlinked: [],
    topics: [], sinks: [], sources: [],
  };

  const hints = didYouMean(g, "titan_timeout_alert");
  assert.ok(hints.some((h) => h.includes("sendTitanTimeoutAlert")), `symbol hint missing: ${hints.join(" | ")}`);
  assert.ok(hints.some((h) => h.includes("strata callers")), "did not say which command to run");

  // A short or unrelated term must not produce noise.
  assert.deepEqual(didYouMean(g, "id"), []);
  assert.deepEqual(didYouMean(g, "completely_unrelated_name"), []);
});

test("a route declared twice on ONE branch is refused, not picked by array order", () => {
  // The ambiguity check looked only at how many REPOS served the route. Two declarations in
  // one repo left repos.length === 1, and pool[0] then picked whichever came first.
  const endpoints: Endpoint[] = [
    { repo: "svc", ref: "master", method: "GET", path: "/v1/thing", framework: "hapi", file: "a.js", line: 10 },
    { repo: "svc", ref: "master", method: "GET", path: "/v1/thing", framework: "hapi", file: "b.js", line: 55 },
  ];
  const calls: Outbound[] = [
    { repo: "caller", ref: "master", method: "GET", path: "/v1/thing", file: "c.js", line: 2, raw: "/v1/thing" },
  ];
  const { links, unlinked } = linkCalls(endpoints, calls, {});
  assert.equal(links.length, 0, "a guess was recorded");
  assert.match(unlinked[0]!.why, /declared in 2 places/);
});

test("the same route on two branches is one route, even at different lines", () => {
  // Judging "two places" across branches made every route that had shifted by a single line
  // look doubly declared. That refused 25 real links on the live estate, including ones the
  // service map is built from.
  const endpoints: Endpoint[] = [
    { repo: "svc", ref: "dev_v3", method: "POST", path: "/v1/thing", framework: "hapi", file: "a.js", line: 303 },
    { repo: "svc", ref: "master", method: "POST", path: "/v1/thing", framework: "hapi", file: "a.js", line: 302 },
  ];
  const calls: Outbound[] = [
    { repo: "caller", ref: "master", method: "POST", path: "/v1/thing", file: "c.js", line: 2, raw: "/v1/thing" },
  ];
  const { links } = linkCalls(endpoints, calls, {});
  assert.equal(links.length, 1, "a real link was refused as ambiguous");
  // The caller's own branch wins, so a cross-branch answer is not invented.
  assert.equal(links[0]!.to.ref, "master");
  assert.equal(links[0]!.to.line, 302);
});

test("an object that is not an HTTP route is not published as one", () => {
  // Any object with a string `method` and a "/..." `path` became an endpoint, so an ordinary
  // batch-job config appeared in the service graph as a route.
  const src = `const exportJob = { method: 'full', path: '/exports/full.csv', handler: processExport };`;
  const { endpoints } = extractApi("svc", "main", "jobs.js", src);
  assert.equal(endpoints.length, 0, `a non-route was published: ${JSON.stringify(endpoints)}`);
});

test("a real Hapi route is still found", () => {
  const src = `module.exports = [{ method: 'GET', path: '/v1/riders', handler: ctl.list }];`;
  const { endpoints } = extractApi("svc", "main", "routes.js", src);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0]!.method, "GET");
  assert.equal(endpoints[0]!.path, "/v1/riders");
});

test("an inline route handler is a symbol, and the route points at it", () => {
  // `app.post("/x", async (req, res) => {…})` declares a function with no name at module
  // level. It had no enclosing symbol, so every call inside it was dropped - on an Express
  // service that is the whole request path - and the route pointed at a string of source.
  const src = [
    'const express = require("express");',
    'const { createHold } = require("./holds");',
    "const app = express();",
    'app.post("/v1/holds", async (req, res) => { res.json(await createHold(req.body.sku, 1)); });',
  ].join("\n");
  const { endpoints } = extractApi("svc", "main", "server.js", src);
  const { nodes, edges } = extractSymbols("svc", "main", "", "server.js", src);

  const handler = nodes.find((n) => n.name === "POST /v1/holds handler");
  assert.ok(handler, `the inline handler was not recorded: ${nodes.map((n) => n.name).join(", ")}`);
  assert.equal(endpoints[0]!.handler, handler.id, "the route does not point at its handler");
  assert.ok(edges.some((e) => e.kind === "calls" && e.from === handler.id && e.raw === "createHold"),
    "the call inside the handler was dropped");
});

test("a callback inside a named function is not given a name of its own", () => {
  // Those already attribute to the function around them. Naming every .map() body would add
  // tens of thousands of nodes that answer nothing.
  const src = `function go(rows) { return rows.map(function (r) { return compute(r); }); }`;
  const { nodes } = extractSymbols("svc", "main", "", "a.js", src);
  // The parameters ARE recorded — they are variables somebody reads. What must not appear is
  // a node for the callback itself.
  assert.deepEqual(nodes.filter((n) => n.kind === "function").map((n) => n.name), ["go"]);
  assert.deepEqual(nodes.map((n) => `${n.kind}:${n.name}`).sort(),
    ["function:go", "param:r", "param:rows"]);
});

test("a gRPC service's methods are its API, from the proto and the controller together", () => {
  // A service that speaks gRPC has no HTTP routes, so it was indexed as having no interface
  // at all — and the proto file is the only place its methods are written down.
  const proto = `syntax = "proto3";
package user.session;
message Void {}
service SessionService {
  rpc Create(Session) returns (Token);
  // rpc Retired(Old) returns (Void);
  rpc Validate(ValidateSession) returns (Void);
}`;
  const fromProto = extractApi("iam", "main", "proto/session.proto", proto).endpoints;
  assert.deepEqual(fromProto.map((e) => e.path),
    ["user.session.SessionService/Create", "user.session.SessionService/Validate"],
    "a commented-out rpc is not a method anyone can call");
  assert.equal(fromProto[0]?.method, "RPC");
  assert.equal(fromProto[0]?.framework, "grpc");

  const ctrl = `import { Controller } from "@nestjs/common";
@Controller()
@SessionServiceControllerMethods()
export class SessionController {
  async create(r: Session) { return 1; }
  async validate(r: ValidateSession) { return 2; }
}`;
  const fromCode = extractApi("iam", "main", "src/session.controller.ts", ctrl).endpoints;
  assert.equal(fromCode.length, 2);

  // One endpoint per method: the proto's canonical name, the controller's line.
  const joined = joinProto([...fromProto, ...fromCode]);
  assert.deepEqual(joined.map((e) => e.path).sort(),
    ["user.session.SessionService/Create", "user.session.SessionService/Validate"]);
  const create = joined.find((e) => e.path.endsWith("/Create"));
  assert.match(create?.file ?? "", /session\.controller\.ts$/, "the handler's file is the one to open");
  assert.ok(create?.handler?.includes("SessionController.create"));
});

test("a one-argument @GrpcMethod is settled by the proto, not guessed", () => {
  // `@GrpcMethod(x)` is ambiguous in NestJS itself: documented as the SERVICE, written by
  // plenty of code as the METHOD. Both readings are emitted and the proto keeps the true one.
  const proto = `package grpc.health.v1;
service Health { rpc Check(Req) returns (Res); }`;
  const ctrl = `@Controller("Health")
export class HealthController {
  @GrpcMethod("Check")
  async check(r: Req) { return 1; }
}`;
  const joined = joinProto([
    ...extractApi("iam", "main", "proto/health.proto", proto).endpoints,
    ...extractApi("iam", "main", "src/health.controller.ts", ctrl).endpoints,
  ]);
  assert.deepEqual(joined.map((e) => e.path), ["grpc.health.v1.Health/Check"],
    "the reading no proto confirms must not survive beside the one it does");
});

test("a proto endpoint is not deleted by the join that fills it in", () => {
  // The join rewrites a proto entry's `file` to the controller that implements it. Testing
  // membership by that path afterwards made the entry delete itself, and a whole service
  // vanished from the index.
  const proto = `package p;\nservice S { rpc M(A) returns (B); }`;
  const ctrl = `@Controller()\n@SControllerMethods()\nexport class C { async m(a: A) { return 1; } }`;
  // Controller FIRST, so the proto entry is mutated before the loop reaches it.
  const joined = joinProto([
    ...extractApi("r", "main", "src/c.controller.ts", ctrl).endpoints,
    ...extractApi("r", "main", "p.proto", proto).endpoints,
  ]);
  assert.deepEqual(joined.map((e) => e.path), ["p.S/M"]);
});

test("a URL assigned a few lines above the call is still read", () => {
  // All three were filed as "built at runtime", which was the opposite of true: each writes
  // its address down in plain sight, just not at the position the patterns were anchored to.
  const src = `
    const config = require('./config')
    async function a () {
      const apiUrl = process.env.RAZORPAY_URL || 'https://api.razorpay.com/v2/accounts'
      await fetch(apiUrl, { method: 'POST' })
    }
    async function b () {
      const url = new URL('/alerts', config.ALERT_MS.URL)
      await fetch(url, { method: 'POST' })
    }
    async function c () {
      const url = 'https://maps.google.com/maps/api/geocode/json?lat=' + x + '&key=' + k
      await fetch(url, { method: 'get' })
    }`;
  const out = extractApi("r", "main", "src/a.js", src).outbound;
  assert.deepEqual(out.map((o) => o.path),
    ["/v2/accounts", "/alerts", "/maps/api/geocode/json"]);
  assert.deepEqual(out.map((o) => o.host ?? ""),
    ["api.razorpay.com", "", "maps.google.com"]);
  // The fallback after `||` is the address when the variable is unset, and the variable is
  // still the name the deployment knows the dependency by — both are kept.
  assert.equal(out[0]?.envVar, "RAZORPAY_URL");
  assert.equal(out[1]?.envVar, "ALERT_MS.URL");
});

test("a URL that genuinely comes from outside stays a disclosed gap", () => {
  // The whole point of the rule above is that it reads what is written. Where nothing is
  // written, nothing may be invented — a parameter and a queue payload are not addresses.
  const src = `
    async function send (endpoint, job) {
      await fetch(endpoint, { method: 'POST' })
      const apiConfig = { url: job.data }
      await fetch(apiConfig.url, { method: 'POST' })
    }`;
  const out = extractApi("r", "main", "src/b.js", src).outbound;
  assert.deepEqual(out.map((o) => o.path ?? null), [null, null]);
  assert.deepEqual(out.map((o) => o.raw), ["endpoint", "apiConfig.url"]);
});

test("a template path is read whole, not just its first literal run", () => {
  // `${ROUTE_BASE_PATH}/${routeId}/orders` used to yield a path of "/" — the first literal
  // run — and a path of "/" matched nine services at once. That is a guess wearing the
  // clothes of an answer, which is the one thing this index must never produce.
  const src = `
    const config = require('./config')
    const ROUTE_BASE_PATH = '/v2.0-internal/route'
    async function a (routeId, owner) {
      await axios.get(\`\${ROUTE_BASE_PATH}/\${routeId}/orders\`)
      const url = new URL(\`/account/\${owner.type}/\${owner.id}/balance\`, config.CASH_MGMT_MS.URL)
      await fetch(url, { method: 'GET' })
    }`;
  const out = extractApi("r", "main", "src/a.js", src).outbound;
  assert.deepEqual(out.map((o) => o.path), [
    "/v2.0-internal/route/{param}/orders",
    "/account/{param}/{param}/balance",
  ]);
  // The interpolations become the same placeholder a declared route gets, so the two sides
  // can actually meet.
  assert.equal(normalisePath("/v2.0-internal/route/:routeId/orders"),
    "/v2.0-internal/route/{param}/orders");
  assert.equal(out[1]?.envVar, "CASH_MGMT_MS.URL");
});

test("a path made only of parameters is not treated as a path", () => {
  // `${TRACE.URL}/${id}` reads as "/{param}" once the base fails to resolve, and that
  // matches any one-segment route in the estate. No literal segment, no identification.
  const src = `async function a (id) { await axios.post(\`\${TRACE.URL}/\${id}\`, body) }`;
  const out = extractApi("r", "main", "src/a.js", src).outbound;
  assert.equal(out.length, 1);
  assert.equal(out[0]?.path, undefined);
  assert.equal(out[0]?.envVar, "TRACE.URL", "the variable is still the only name it has");
});

test("a call through an unresolved variable is not called third-party", () => {
  // Only a named host proves a call leaves the estate. CASH_MGMT_MS names a repository that
  // IS indexed; the index simply found no route matching the path.
  const ep: Endpoint[] = [];
  const out: Outbound[] = [{
    repo: "pidge_backend", ref: "master", file: "a.js", line: 1, method: "POST",
    path: "/offline-settlement/{param}", envVar: "CASH_MGMT_MS.URL", raw: "url",
  }];
  const { unlinked } = linkCalls(ep, out, {});
  assert.match(unlinked[0]!.why, /no indexed service serves POST \/offline-settlement/);
  assert.match(unlinked[0]!.why, /cannot resolve to a service/);
  assert.doesNotMatch(unlinked[0]!.why, /is not one of this organisation/);
});

test("a URL chosen by a ternary is two addresses, so neither is claimed", () => {
  // Picking an arm is a guess; picking the one written first is a guess that reads like an
  // answer. Found by review before this shipped.
  const src = `
    async function a (isProd) {
      const url = isProd ? 'https://prod.api.com/v1/go' : 'https://dev.api.com/v2/stop'
      await fetch(url, { method: 'POST' })
    }`;
  const out = extractApi("r", "main", "src/a.js", src).outbound;
  assert.equal(out[0]?.path, undefined);
  assert.equal(out[0]?.host, undefined);

  // Where the arms agree, the address is not in doubt and is kept.
  const same = `
    async function a (f) {
      const url = f ? 'https://api.x.com/v1/go' : 'https://api.x.com/v1/go'
      await fetch(url, { method: 'POST' })
    }`;
  assert.equal(extractApi("r", "main", "src/b.js", same).outbound[0]?.host, "api.x.com");
});

test("an absolute first argument makes new URL's base irrelevant", () => {
  // It is what `new URL` does at runtime. Overwriting with the base produced the WRONG host
  // beside the right path — a confident answer that was simply false.
  const src = `async function a () {
    const u = new URL('https://real-target.com/path', 'https://base.com')
    await fetch(u, { method: 'POST' })
  }`;
  const out = extractApi("r", "main", "src/a.js", src).outbound;
  assert.equal(out[0]?.host, "real-target.com");
  assert.equal(out[0]?.path, "/path");
});

test("a literal merely passing through an expression is not the call's path", () => {
  // `buildUrl(base, { fallback: '/safe-page' })` does not call /safe-page.
  const src = `async function a (base) {
    await fetch(buildUrl(base, { fallback: '/safe-page' }), { method: 'POST' })
  }`;
  assert.equal(extractApi("r", "main", "src/a.js", src).outbound[0]?.path, undefined);
});

test("the Python reader applies the same identifying-path rule", () => {
  // The guard lived only in the TypeScript reader, so a Python call could still manufacture
  // a dependency on whichever service declares a bare "/" route.
  const py = `
import requests
def a(self):
    requests.get(self.base_url + "/")
    requests.post("https://api.x.com/v1/orders", json=b)
`;
  const out = extractApi("r", "main", "svc/a.py", py).outbound;
  assert.equal(out[0]?.path, undefined, "a bare / identifies nothing");
  assert.equal(out[1]?.path, "/v1/orders");
});

test("a nested ternary's disagreement is not read as an absence", () => {
  // The inner ternary disagrees and so resolves to nothing. Read as "this arm says nothing",
  // the outer level returned the other arm as the one answer — wrong whenever c1 is false.
  const src = `async function a (c1, c2) {
    const n = c1 ? 'https://a.com/x' : (c2 ? 'https://b.com/y' : 'https://c.com/z')
    await fetch(n, { method: 'POST' })
  }`;
  const out = extractApi("r", "main", "src/a.js", src).outbound;
  assert.equal(out[0]?.host, undefined);
  assert.equal(out[0]?.path, undefined);
});

test("new URL only takes the base when the first argument is known to be relative", () => {
  // `new URL(urlOrPath, DEFAULT_BASE)` reaches DEFAULT_BASE only on the calls that passed a
  // path. The variable name is a name; the host would be a claim.
  const src = `const config = require('./config')
  async function a (urlOrPath, owner) {
    const g = new URL(urlOrPath, config.DEFAULT_MS.URL)
    await fetch(g, { method: 'POST' })
    const ok = new URL(\`/account/\${owner.id}/balance\`, config.CASH_MGMT_MS.URL)
    await fetch(ok, { method: 'GET' })
  }`;
  const out = extractApi("r", "main", "src/a.js", src).outbound;
  assert.equal(out[0]?.host, undefined, "nothing says this call is relative");
  assert.equal(out[0]?.envVar, "DEFAULT_MS.URL", "the name it goes through is still known");
  assert.equal(out[1]?.path, "/account/{param}/balance");
});

test("a service's global prefix is part of every route it serves", () => {
  // `app.setGlobalPrefix("api")` means a controller declaring /manual-rider-payouts/:id
  // actually serves /api/manual-rider-payouts/:id. Reading the controller alone gave the
  // wrong address, so a caller's perfectly literal POST matched nothing and the dependency
  // was absent from the graph — 876 routes on this estate were at the wrong address.
  assert.equal(globalPrefix(`const app = await NestFactory.create(AppModule);
    app.setGlobalPrefix('api');`), "/api");
  // The Nx template puts it in a variable first.
  assert.equal(globalPrefix(`const globalPrefix = 'api';
    app.setGlobalPrefix(globalPrefix);`), "/api");
  assert.equal(globalPrefix("app.setGlobalPrefix('api/v2')"), "/api/v2");
  // A prefix this reader cannot resolve to a literal is NOT guessed at.
  assert.equal(globalPrefix("app.setGlobalPrefix(cfg.prefix)"), "");
  assert.equal(globalPrefix("const app = 1"), "");
});

test("a constant inside a template is a literal wherever it sits", () => {
  // `${BASE}/${INTERNAL_PREFIX}/${path}` read as "/{param}/{param}" because only the LEADING
  // hole was followed to its constant. Every one of payout-service's 79 routes lives under
  // that prefix, so the monolith's whole dependency on it was invisible.
  const src = `const config = require('./config')
    const BASE_PATH = config.PAYOUT_SERVICE.URL
    const INTERNAL_PREFIX = 'v1.0/payout/internal'
    async function post (path, body) {
      const cleanPath = path.replace(/^\\//, '')
      const url = \`\${BASE_PATH}/\${INTERNAL_PREFIX}/\${cleanPath}\`
      return await fetch(url, { method: 'POST' })
    }`;
  const out = extractApi("pidge_backend", "master", "helper/x/index.js", src).outbound;
  assert.equal(out[0]?.path, "/v1.0/payout/internal/{param}");
  assert.equal(out[0]?.envVar, "PAYOUT_SERVICE.URL");

  // A hole whose value is NOT written down stays a parameter — nothing is invented.
  const runtime = `async function go (seg) {
      await fetch(\`https://api.x.com/\${seg}/items\`, { method: 'GET' })
    }`;
  assert.equal(extractApi("r", "master", "a.js", runtime).outbound[0]?.path, "/{param}/items");
});

test("an optional parameter serves two routes", () => {
  // @Get('/:vendor_id?') answers /channel/vendor AND /channel/vendor/{param} — production
  // served the bare one 21,618 times in a day while the index knew only the long one.
  assert.deepEqual(
    expandOptionalParams([{ path: "/channel/vendor/{param}?" }]).map((e) => e.path),
    ["/channel/vendor/{param}", "/channel/vendor"]);
  // A REQUIRED parameter stays one route, and an inner optional keeps a sane shape.
  assert.deepEqual(expandOptionalParams([{ path: "/a/{param}" }]).map((e) => e.path), ["/a/{param}"]);
  assert.deepEqual(
    expandOptionalParams([{ path: "/a/{param}?/c" }]).map((e) => e.path),
    ["/a/{param}/c", "/a/c"]);
});

test("two trailing optionals expand cumulatively, right to left", () => {
  // /a/:b?/:c? serves /a, /a/b and /a/b/c. Dropping b while keeping c is not a route any
  // router matches, so it is never emitted.
  assert.deepEqual(
    expandOptionalParams([{ path: "/a/{param}?/{param}?" }]).map((e) => e.path),
    ["/a/{param}/{param}", "/a/{param}", "/a"]);
});
