import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { runInit } from "../src/init.js";
import { loadConfig } from "../src/config.js";
import { buildAll } from "../src/build.js";

/**
 * An estate that looks nothing like the one this tool grew up in.
 *
 * Go with a cmd/ multi-binary layout, ASP.NET, Rails, Laravel and a TS caller — five stacks,
 * one build, end to end through git: detection, extraction, prefixing, linking. Every
 * assertion here is a claim the README makes about "any organisation"; if a reader or a
 * detector quietly only worked for the home estate, this is where it fails.
 */

function repo(root: string, name: string, files: Record<string, string>): void {
  const dir = join(root, name);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "init"],
    { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

async function buildPolyglot(root: string) {
  repo(root, "go-fleet", {
    "go.mod": "module fleet",
    "cmd/dispatch/main.go": `package main
func main() {
  r := gin.Default()
  r.GET("/v1/vehicles/:id", getVehicle)
  r.POST("/v1/vehicles", createVehicle)
}`,
    "cmd/tracker/main.go": `package main
func main() {
  http.HandleFunc("GET /v1/pings/{id}", getPing)
  resp, _ := http.Get("https://maps.ext.com/v1/geocode")
  _, _ = http.NewRequest("POST", "https://billing.shop.test/api/invoices", nil)
  _ = resp
}`,
  });
  repo(root, "billing-net", {
    "Billing.sln": "",
    "Controllers/InvoicesController.cs": `[Route("api/[controller]")]
public class InvoicesController : ControllerBase {
  [HttpGet("{id}")] public Invoice One(long id) => _db.Find(id);
  [HttpPost] public Invoice Create(InvoiceDto d) {
    var sql = "SELECT amount, tax FROM invoices WHERE customer_id = @id";
    return _svc.Create(d);
  }
}`,
  });
  repo(root, "storefront", {
    "Gemfile": "gem 'rails'",
    "config/routes.rb": `Rails.application.routes.draw do
  resources :orders
  get "/health", to: "status#show"
end`,
    "app/models/order.rb": `class Order < ApplicationRecord\nend`,
  });
  repo(root, "legacy-shop", {
    "composer.json": `{"name":"shop/legacy"}`,
    "routes/api.php": `<?php
Route::get('/cart/{id}', [CartController::class, 'show']);
Route::post('/cart', [CartController::class, 'store']);`,
  });
  repo(root, "web-bff", {
    "package.json": `{"name":"web-bff"}`,
    "src/client.ts": `export async function invoice(id: string) {
  // Calls the .NET service by its literal address.
  return fetch("https://billing.internal/api/invoices/" + id, { method: "GET" });
}
export async function vehicles() {
  return fetch("https://fleet.internal/v1/vehicles", { method: "POST" });
}`,
  });

  const cfgPath = join(root, "graph.yml");
  await runInit({
    configPath: cfgPath, envPath: join(root, ".env"),
    forge: "local", root, organisation: "Polyglot",
    production: "main|master", integration: "develop|dev",
    all: true, yes: true, skipCredentials: true,
  });
  const cfg = loadConfig(cfgPath);
  return await buildAll(cfg, { checkRemote: false, fetch: false, fresh: true });
}

test("a polyglot estate maps end to end", async () => {
  const root = mkdtempSync(join(tmpdir(), "strata-polyglot-"));
  try {
    const { index: ix, graph: g } = await buildPolyglot(root);

    // Go: the cmd/ layout is two deployables, each serving its own routes.
    const apps = ix.apps?.["go-fleet"]?.["main"]?.map((a) => a.name) ?? [];
    assert.deepEqual(apps, ["dispatch", "tracker"], "cmd/ detection missed a binary");
    const goEps = g.endpoints.filter((e) => e.repo === "go-fleet");
    assert.ok(goEps.some((e) => e.app === "dispatch" && e.path === "/v1/vehicles/{param}"));
    assert.ok(goEps.some((e) => e.app === "tracker" && e.method === "GET"
      && e.path === "/v1/pings/{param}"), "the Go 1.22 pattern route is missing");

    // ASP.NET: attribute routes under the expanded [controller] base — and its SQL string
    // still feeds the data layer like any other language's.
    const net = g.endpoints.filter((e) => e.repo === "billing-net").map((e) => `${e.method} ${e.path}`);
    assert.deepEqual(net.sort(), ["GET /api/invoices/{param}", "POST /api/invoices"]);
    assert.ok(ix.usages.some((u) => u.repo === "billing-net" && u.table === "invoices"
      && u.column === "tax"), "C# SQL did not reach the data layer");

    // Rails: seven documented routes per resource, plus the literal one.
    const rails = g.endpoints.filter((e) => e.repo === "storefront");
    assert.equal(rails.filter((e) => e.path.startsWith("/orders")).length, 7);
    assert.ok(rails.some((e) => e.path === "/health"));

    // Laravel.
    const php = g.endpoints.filter((e) => e.repo === "legacy-shop").map((e) => `${e.method} ${e.path}`);
    assert.deepEqual(php.sort(), ["GET /cart/{param}", "POST /cart"]);

    // Cross-LANGUAGE linking: the TS BFF's literal call must land on the C# route and the Go
    // route — a TypeScript caller and a C# server have only this index in common.
    const links = g.links.map((l) => `${l.from.repo} -> ${l.to.repo} ${l.to.method} ${l.to.path}`);
    assert.ok(links.some((x) => x === "web-bff -> billing-net GET /api/invoices/{param}"),
      `TS->C# link missing; links were:\n  ${links.join("\n  ")}`);
    assert.ok(links.some((x) => x.startsWith("web-bff -> go-fleet POST /v1/vehicles")),
      "TS->Go link missing");

    // Nothing here may be a guess: the maps.ext.com call is a disclosed third party.
    assert.ok(g.unlinked.some((u) => u.why.includes("maps.ext.com")),
      "the external host should be disclosed as outside the estate");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
