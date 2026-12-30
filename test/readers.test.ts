import { test } from "node:test";
import assert from "node:assert/strict";
import { API_READERS, readApi, conforms } from "../src/api-registry.js";
import { springApi } from "../src/readers/spring.js";

/**
 * The reader contract, enforced rather than promised.
 *
 * Every reader — current and future — runs through the same conformance checks over realistic
 * input. A reader that returns a fact with no evidence, or an unnormalised path, fails here
 * before it ever mis-answers a question.
 */

const SPRING = `package in.acme.billing;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/v1/billing")
public class BillingController {

  @GetMapping("/invoices/{id}")
  public Invoice one(@PathVariable Long id) { return svc.find(id); }

  @PostMapping("/invoices")
  public Invoice create(@RequestBody InvoiceDto dto) { return svc.create(dto); }

  @RequestMapping(value = "/invoices/{id}", method = RequestMethod.DELETE)
  public void remove(@PathVariable Long id) { svc.remove(id); }
}
`;

test("a Spring controller's routes are read, mounted under the class base", () => {
  const got = springApi("billing", "main", "src/main/java/BillingController.java", SPRING);
  assert.deepEqual(got.endpoints.map((e) => `${e.method} ${e.path}`), [
    "GET /v1/billing/invoices/{param}",
    "POST /v1/billing/invoices",
    "DELETE /v1/billing/invoices/{param}",
  ]);
  assert.equal(got.endpoints[0]?.handler, "one", "the handler is the java method");
  assert.ok(got.endpoints.every((e) => e.line > 0), "every route carries its line");
});

test("a JAX-RS resource reads the same way", () => {
  const src = `@Path("/riders")
public class RiderResource {
  @GET
  @Path("/{id}")
  public Rider byId(@PathParam("id") String id) { return dao.get(id); }
  @POST
  public Rider create(Rider r) { return dao.save(r); }
}`;
  const got = springApi("r", "main", "RiderResource.java", src);
  assert.deepEqual(got.endpoints.map((e) => `${e.method} ${e.path}`),
    ["GET /riders/{param}", "POST /riders"]);
});

test("a Feign client is outbound calls with the dependency named", () => {
  const src = `@FeignClient(name = "payout-service", url = "https://payout.internal")
public interface PayoutClient {
  @GetMapping("/v1.0/payout/internal/scheme-cards/{id}")
  SchemeCard one(@PathVariable String id);
  @PostMapping("/v1.0/payout/internal/evaluate")
  Result evaluate(@RequestBody Usage u);
}`;
  const got = springApi("caller", "main", "PayoutClient.java", src);
  assert.equal(got.endpoints.length, 0, "a client interface serves nothing");
  assert.deepEqual(got.outbound.map((o) => `${o.method} ${o.path}`), [
    "GET /v1.0/payout/internal/scheme-cards/{param}",
    "POST /v1.0/payout/internal/evaluate",
  ]);
  assert.equal(got.outbound[0]?.envVar, "payout-service",
    "the name is the dependency, exactly like a config constant");
  assert.equal(got.outbound[0]?.host, "payout.internal");
});

test("RestTemplate and WebClient calls are read; runtime URLs stay gaps", () => {
  const src = `public class Svc {
  void go() {
    restTemplate.postForEntity("https://api.ext.com/v2/charge", body, R.class);
    webClient.get().uri("/internal/rates").retrieve();
    restTemplate.getForObject(dynamicUrl, R.class);
  }
}`;
  const got = springApi("r", "main", "Svc.java", src);
  assert.deepEqual(got.outbound.map((o) => `${o.method} ${o.path ?? "?"} @${o.host ?? "-"}`), [
    "POST /v2/charge @api.ext.com",
    "GET /internal/rates @-",
  ]);
  // `dynamicUrl` never appears: a variable is not an address, and inventing one would be the
  // one sin this tool is built to never commit. (It is not a disclosed gap either — only
  // string-literal calls are claimed by this regex-level reader, and that is its contract.)
});

test("every registered reader conforms on its own fixture", () => {
  const FIXTURES: Record<string, { path: string; src: string }> = {
    "ts-js": {
      path: "src/a.controller.ts",
      src: `@Controller("x")\nexport class C { @Get("/y") y() { return 1; } }\n`
        + `async function go(){ await fetch("https://api.x.com/v1/z", {method:"POST"}) }`,
    },
    "spring": { path: "A.java", src: SPRING },
    "go-http": {
      path: "cmd/api/main.go",
      src: `package main
// The orders service.
func main() {
  r := gin.Default()
  r.GET("/orders/:id", getOrder)
  r.POST("/orders", createOrder)
  http.HandleFunc("GET /health/{check}", health)
  resp, _ := http.Get("https://api.partner.com/v1/rates")
  req, _ := http.NewRequest("POST", "https://api.partner.com/v1/charge", body)
}`,
    },
    "aspnet": {
      path: "Controllers/BillingController.cs",
      src: `// Billing endpoints.
[Route("api/[controller]")]
public class BillingController : ControllerBase {
  [HttpGet("{id}")]
  public async Task<Invoice> GetOne(long id) { return await _svc.Find(id); }
  [HttpPost]
  public async Task<Invoice> Create(InvoiceDto dto) {
    var r = await _http.PostAsJsonAsync("https://tax.internal/v1/compute", dto);
    return await _svc.Create(dto);
  }
}`,
    },
    "rails": {
      path: "config/routes.rb",
      src: `Rails.application.routes.draw do
  get "/health", to: "status#show"
  post "/orders/:id/cancel", to: "orders#cancel"
  resources :riders
end`,
    },
    "laravel": {
      path: "routes/api.php",
      src: `<?php
Route::get('/orders/{id}', [OrderController::class, 'show']);
Route::post('/orders', [OrderController::class, 'store']);`,
    },
  };
  for (const r of API_READERS) {
    const fx = FIXTURES[r.name];
    assert.ok(fx, `no conformance fixture for reader "${r.name}" — add one with the reader`);
    const got = r.extract("r", "main", fx.path, fx.src);
    assert.ok(got.endpoints.length + got.outbound.length > 0,
      `reader "${r.name}" extracted nothing from its own fixture`);
    assert.deepEqual(conforms(got), [], `reader "${r.name}" violates the contract`);
  }
});

test("the core's one entry point dispatches by file, never by framework", () => {
  assert.ok(readApi("r", "m", "A.java", SPRING).endpoints.length > 0);
  assert.ok(readApi("r", "m", "a.ts", `@Controller("x")\nclass C { @Get("/y") y() {} }`)
    .endpoints.length > 0);
  assert.deepEqual(readApi("r", "m", "notes.txt", "GET /nothing"),
    { endpoints: [], outbound: [] }, "an unclaimed file yields nothing, loudly typed");
});

test("the deployable app is the service, detected from the ref's file list", async () => {
  const { detectApps, appOf, serviceId } = await import("../src/apps.js");
  const files = [
    "apps/watchtower/project.json", "apps/watchtower/src/main.ts",
    "apps/wrench/project.json", "apps/wrench/src/main.ts",
    "libs/alert-client/src/index.ts", "package.json",
  ];
  const apps = detectApps(files);
  assert.deepEqual(apps.map((a) => a.name), ["watchtower", "wrench"]);
  assert.equal(appOf(apps, "apps/wrench/src/main.ts"), "wrench");
  assert.equal(appOf(apps, "libs/alert-client/src/index.ts"), "",
    "shared code belongs to the repo, not to whichever app imports it first");
  assert.equal(serviceId("alerts", "wrench"), "alerts/wrench");

  // One app IS the repo — cash-management/apps/cash is not two services.
  assert.deepEqual(detectApps(["apps/cash/project.json", "libs/x/a.ts"]), []);
  // A JVM multi-module repo: one module per deployable, only when there are several.
  assert.deepEqual(
    detectApps(["settings.gradle", "kafka-stream/src/main/A.java", "rollup/src/main/B.java"])
      .map((a) => a.name),
    ["kafka-stream", "rollup"]);
  // The config's word is total, even for a single app — they chose the name.
  assert.deepEqual(detectApps(files, [{ name: "only", dir: "apps/only" }]),
    [{ name: "only", dir: "apps/only/" }]);
});

test("an internal library's calls run in its consumers' processes", async () => {
  const { libManifestPaths, libName, consumedLibs, projectLibFacts } = await import("../src/packages.js");
  assert.deepEqual(libManifestPaths(["libs/alert-client/package.json", "apps/w/package.json",
    "package.json", "libs/alert-client/src/deep/package.json"]),
    ["libs/alert-client/package.json"]);
  assert.equal(libName(`{"name":"@pidge/alert-client"}`), "@pidge/alert-client");
  assert.equal(libName(`{"private":true}`), "");
  assert.deepEqual(
    consumedLibs(`{"dependencies":{"@pidge/alert-client":"^2.0.0","axios":"1.0.0"},
      "devDependencies":{"@pidge/test-kit":"1.0.0"}}`,
      new Set(["@pidge/alert-client", "@pidge/test-kit"])),
    ["@pidge/alert-client"],
    "a devDependency never runs in the consumer's process");

  const calls = [
    { repo: "alerts", ref: "master", file: "libs/alert-client/src/http.ts", method: "POST", path: "/alerts" },
    { repo: "alerts", ref: "master", file: "apps/watchtower/src/a.ts", method: "GET", path: "/x" },
  ];
  const libs = [{ pkg: "@pidge/alert-client", repo: "alerts", ref: "master", dir: "libs/alert-client/" }];
  const consumers = new Map([["@pidge/alert-client",
    [{ repo: "dd-int-backbone", ref: "master" }, { repo: "pidge_backend", ref: "master" }]]]);
  const r = projectLibFacts(calls as never[], libs, consumers,
    (f: never, pkg: string, host: string) => ({ ...(f as object), fromPackage: `${pkg} (source: ${host})` }) as never);
  assert.deepEqual((r.added as Array<{ repo: string }>).map((f) => f.repo).sort(),
    ["dd-int-backbone", "pidge_backend"]);
  // The host's copy is dropped — the library's repo does not RUN this code; its importers do.
  assert.deepEqual((r.kept as Array<{ file: string }>).map((f) => f.file),
    ["apps/watchtower/src/a.ts"]);
  assert.equal(r.unconsumed, 0);
});

test("a dependency directory is root-anchored; a domain directory named vendor is code", async () => {
  const { isExcluded } = await import("../src/build.js");
  const { loadConfig } = await import("../src/config.js");
  const cfg = loadConfig("graph.yml");
  // Go/PHP vendoring at the root is dependencies.
  assert.equal(isExcluded("vendor/github.com/x/y.go", cfg, []), true);
  assert.equal(isExcluded("target/classes/A.class", cfg, []), true);
  // dd-int-backbone's src/vendor/ is application code — deleting it hid every /channel/vendor
  // route production serves, found by strata observed against real span metrics.
  assert.equal(isExcluded("src/vendor/vendor.controller.ts", cfg, []), false);
  assert.equal(isExcluded("apps/x/node_modules/y.js", cfg, []), true,
    "node_modules nests anywhere and is always dependencies");
});

test("observed span names parse into comparable routes", async () => {
  const { parseSpanName } = await import("../src/observed.js");
  assert.deepEqual(parseSpanName("GET /v1.0/store/bop/orders/:id"),
    { method: "GET", path: "/v1.0/store/bop/orders/{param}" });
  assert.deepEqual(parseSpanName("grpc.notification.NotificationService/getEvent"),
    { method: "RPC", path: "notification.NotificationService/getEvent" });
  // The wire verb in front of a gRPC path is transport, not meaning.
  assert.deepEqual(parseSpanName("POST zone.ZoneService/GetZoneInfo"),
    { method: "RPC", path: "zone.ZoneService/GetZoneInfo" });
  assert.equal(parseSpanName("GET"), null, "a bare verb carries no route to compare");
});

test("a library on two branches projects each call to a consumer exactly once", async () => {
  const { projectLibFacts } = await import("../src/packages.js");
  const calls = [
    { repo: "alerts", ref: "master", file: "libs/alert-client/src/http.ts", line: 5 },
    { repo: "alerts", ref: "dev_v1", file: "libs/alert-client/src/http.ts", line: 5 },
  ];
  const libs = [
    { pkg: "@pidge/alert-client", repo: "alerts", ref: "master", dir: "libs/alert-client/" },
    { pkg: "@pidge/alert-client", repo: "alerts", ref: "dev_v1", dir: "libs/alert-client/" },
  ];
  const consumers = new Map([["@pidge/alert-client", [
    { repo: "dd-int-backbone", ref: "master" },
    { repo: "dd-int-backbone", ref: "dev_v2" },     // a ref the library never had
  ]]]);
  const r = projectLibFacts(calls as never[], libs, consumers, (f: never) => f);
  const got = (r.added as Array<{ repo: string; ref: string }>).map((f) => `${f.repo}@${f.ref}`).sort();
  // master pairs with master; dev_v2 has no lib counterpart so it takes the primary — once.
  assert.deepEqual(got, ["dd-int-backbone@dev_v2", "dd-int-backbone@master"]);
});

test("a Javadoc sentence cannot eat a controller's base path", async () => {
  // "A REST controller class handling billing" put the word "class" before the annotations;
  // two successive anchors fell for it. Comments are blanked (string-aware — a // inside
  // "https://…" is a URL, not a comment), so prose can never read as code again.
  const { springRoutes, blankComments } = await import("../src/readers/spring.js");
  const src = `/** A REST controller class handling billing requests. */
@RestController
@RequestMapping("/billing")
public class BillingController {
  @GetMapping("/invoices")
  public List<Invoice> all() { return svc.all(); }
}`;
  assert.deepEqual(springRoutes("r", "m", "B.java", src).map((e) => `${e.method} ${e.path}`),
    ["GET /billing/invoices"]);
  assert.ok(blankComments(`String u = "https://x.internal"; // note`).includes("https://x.internal"),
    "a URL inside a string survives; the trailing comment does not");
});

test("optionals separated by literals expand to every real combination", async () => {
  const { expandOptionalParams } = await import("../src/api.js");
  assert.deepEqual(
    expandOptionalParams([{ path: "/a/{param}?/b/{param}?" }]).map((e) => e.path).sort(),
    ["/a/b", "/a/b/{param}", "/a/{param}/b", "/a/{param}/b/{param}"]);
});

test("the Go reader covers the router families and discloses the rest", async () => {
  const { goApi } = await import("../src/readers/go.js");
  const src = `package main
func main() {
  r := gin.Default()
  r.GET("/orders/:id", getOrder)              // gin
  mux.HandleFunc("/legacy", legacyHandler)     // gorilla, verb unknown -> ALL
  http.HandleFunc("GET /v2/orders/{id}", get)  // Go 1.22 pattern
  http.Handle("/metrics", promhttp.Handler())
  dynamic := base + "/x"
  http.Get(dynamic)                            // runtime URL: NOT claimed
  http.Get("https://api.ext.com/v1/ping")
}`;
  const got = goApi("svc", "main", "cmd/api/main.go", src);
  assert.deepEqual(got.endpoints.map((e) => `${e.method} ${e.path}`), [
    "GET /orders/{param}",
    "ALL /legacy",
    "GET /v2/orders/{param}",
    "ALL /metrics",
  ]);
  assert.equal(got.endpoints[0]?.handler, "getOrder");
  assert.deepEqual(got.outbound.map((o) => `${o.method} ${o.host}${o.path}`),
    ["GET api.ext.com/v1/ping"]);
});

test("the ASP.NET reader expands [controller] the way the framework does", async () => {
  const { dotnetApi } = await import("../src/readers/dotnet.js");
  const src = `[Route("api/[controller]")]
public class OrdersController : ControllerBase {
  [HttpGet("{id}")] public Order One(long id) => _db.Find(id);
  [HttpPost] public Order Create(OrderDto d) => _svc.Create(d);
}
var app = builder.Build();
app.MapGet("/healthz", () => "ok");`;
  const got = dotnetApi("svc", "main", "Api.cs", src);
  assert.deepEqual(got.endpoints.map((e) => `${e.method} ${e.path}`), [
    "GET /api/orders/{param}",
    "POST /api/orders",
    "GET /healthz",
  ]);
  assert.equal(got.endpoints[0]?.handler, "One");

  // An interpolated HttpClient URL keeps its literal runs; the hole is a param.
  const call = dotnetApi("svc", "main", "Client.cs",
    `var r = await _http.GetAsync($"https://billing.internal/v1/invoices/{id}");`);
  assert.deepEqual(call.outbound.map((o) => `${o.method} ${o.host}${o.path}`),
    ["GET billing.internal/v1/invoices/{param}"]);
});

test("Rails resources expand to the seven documented routes; Laravel names its handler", async () => {
  const { railsApi, laravelApi } = await import("../src/readers/rails-laravel.js");
  const r = railsApi("shop", "main", "config/routes.rb",
    `resources :orders\nget "/status/:id", to: "status#show"`);
  const orders = r.endpoints.filter((e) => e.path.startsWith("/orders"));
  assert.equal(orders.length, 8,
    "resources :orders is eight rows by Rails' own contract — PATCH and PUT both update");
  assert.ok(r.endpoints.some((e) => e.method === "GET" && e.path === "/status/{param}"
    && e.handler === "status#show"));

  const l = laravelApi("shop", "main", "routes/api.php",
    `Route::put('/orders/{id?}', [OrderController::class, 'update']);`);
  assert.deepEqual(l.endpoints.map((e) => `${e.method} ${e.path} -> ${e.handler}`),
    ["PUT /orders/{param} -> OrderController.update"]);
});

test("a Go cache read is not a route", async () => {
  // Every Go router takes an absolute path; a two-argument .Get on anything else used to
  // fabricate an endpoint out of a cache key.
  const { goApi } = await import("../src/readers/go.js");
  assert.deepEqual(goApi("r", "m", "a.go",
    `v := cache.Get("user:1", fallback)\nq.Post("jobs", payload)`).endpoints, []);
  assert.equal(goApi("r", "m", "a.go", `r.GET("/health", h)`).endpoints[0]?.path, "/health");
});

test("the review's five findings stay fixed", async () => {
  // 1. A bare $$ inside a TAGGED body is content, not the closer.
  const { extractSql } = await import("../src/extract.js");
  const dollar = extractSql(
    "DO $body$ UPDATE rider_wallets SET note = 'cost: $$ due' WHERE rider_id = 1; $body$;",
    "m.sql").hits.map((h) => `${h.table}.${h.column}:${h.kind}`);
  assert.ok(dollar.includes("rider_wallets.note:WRITES"), `truncated body: ${dollar}`);
  assert.ok(dollar.includes("rider_wallets.rider_id:FILTERS"),
    "the WHERE clause after the embedded $$ was lost");

  // 2. Two controllers in one C# file each keep their own base.
  const { dotnetApi } = await import("../src/readers/dotnet.js");
  const two = dotnetApi("r", "m", "Two.cs", `[Route("api/[controller]")]
public class BillingController : ControllerBase {
  [HttpGet("{id}")] public Invoice One(long id) => _db.Find(id);
}
[Route("api/[controller]")]
public class OrdersController : ControllerBase {
  [HttpPost] public Order Create(OrderDto d) => _svc.Create(d);
}`);
  assert.deepEqual(two.endpoints.map((e) => `${e.method} ${e.path}`).sort(),
    ["GET /api/billing/{param}", "POST /api/orders"]);

  // 3. A const host head plus a literal path keeps the path.
  const { extractApi } = await import("../src/api.js");
  const chain = extractApi("r", "m", "a.ts", `const BASE = "https://billing.internal";
export function f(id: string) { return fetch(BASE + "/orders/" + id, { method: "GET" }); }`);
  assert.deepEqual(chain.outbound.map((o) => `${o.host}${o.path}`),
    ["billing.internal/orders/{param}"]);

  // 4. Somebody's errorHandleFunc helper is not a route.
  const { goApi } = await import("../src/readers/go.js");
  assert.deepEqual(goApi("r", "m", "a.go",
    `errorHandleFunc("/weird", logIt)`).endpoints, []);
  assert.equal(goApi("r", "m", "a.go",
    `mux.HandleFunc("/real", h)`).endpoints[0]?.path, "/real");

  // 5. Rails namespaces mount, PUT exists, and Laravel groups prefix.
  const { railsApi, laravelApi } = await import("../src/readers/rails-laravel.js");
  const rails = railsApi("r", "m", "config/routes.rb", `Rails.application.routes.draw do
  namespace :admin do
    resources :orders
  end
  get "/health", to: "status#show"
end`);
  const paths = rails.endpoints.map((e) => `${e.method} ${e.path}`);
  assert.ok(paths.includes("PUT /admin/orders/{param}"), `PUT missing or unprefixed: ${paths}`);
  assert.ok(paths.includes("GET /health"), "the route after the namespace lost its footing");
  assert.ok(!paths.some((p) => p === "GET /orders"), "a namespaced route leaked out bare");

  const lara = laravelApi("r", "m", "routes/api.php",
    `Route::prefix('v2')->group(function () {
  Route::get('/cart/{id}', [CartController::class, 'show']);
});
Route::post('/checkout', [CheckoutController::class, 'store']);`);
  assert.deepEqual(lara.endpoints.map((e) => `${e.method} ${e.path}`).sort(),
    ["GET /v2/cart/{param}", "POST /checkout"]);
});

test("a library call re-homes to the APPS that import it, not the bare repo", async () => {
  // In a monorepo the repo is not a service — fulfillment deploys as fulfillment/<app>. A fact
  // homed to app:"" carries a service id nothing else has, so its edge dangles: real, indexed,
  // and missing from every per-service view (how fulfillment → alerts/watchtower went unseen).
  const { projectLibFacts } = await import("../src/packages.js");
  const calls = [
    { repo: "alerts", ref: "master", file: "libs/alert-client/src/http.ts", method: "GET", path: "/alerts" },
  ];
  const libs = [{ pkg: "@pidge/alert-client", repo: "alerts", ref: "master", dir: "libs/alert-client/" }];
  const consumers = new Map([["@pidge/alert-client", [
    { repo: "fulfillment", ref: "master", apps: ["rider-task-alerts", "rider-last-task-alert"] },
    { repo: "cash-management", ref: "master", apps: [] },   // single-app repo: no app grain known
  ]]]);
  const r = projectLibFacts(calls as never[], libs, consumers, (f: never) => f);
  const homes = (r.added as Array<{ repo: string; app?: string }>).map((f) => `${f.repo}/${f.app ?? ""}`).sort();
  assert.deepEqual(homes, [
    "cash-management/",                       // repo grain survives where no app imports it
    "fulfillment/rider-last-task-alert",      // one copy per importing app — each process calls
    "fulfillment/rider-task-alerts",
  ]);
});
