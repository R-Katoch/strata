import { test } from "node:test";
import assert from "node:assert/strict";
import { extractApi, linkCalls, normalisePath, type Endpoint, type Outbound , joinProto } from "../src/api.js";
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
