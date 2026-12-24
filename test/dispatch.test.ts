import { test } from "node:test";
import assert from "node:assert/strict";
import { routeOf, matchRoute, routeFields } from "../src/dispatch.js";
import { assertReadOnly, assertReadOnlyStatement } from "../src/catalog.js";

/**
 * Data to code.
 *
 * A dispatcher calls whatever its configuration says, so the target is a value in a row and
 * not a name in any file. These are the two judgements that turn such a value into an edge,
 * and both of them must refuse rather than guess.
 */

test("a route is recognised bare or inside an absolute URL", () => {
  assert.equal(routeOf("/v1/riders/logout"), "/v1/riders/logout");
  assert.equal(routeOf("https://api.dev.pidge.in/v3.0/payment/webhook/cash"), "/v3.0/payment/webhook/cash");
  assert.equal(routeOf("http://localhost:3002/v3.0/payment/webhook/cash?x=1"), "/v3.0/payment/webhook/cash");
  assert.equal(routeOf("not a url"), null);
  assert.equal(routeOf(""), null);
});

test("a config value matches a parameterised route", () => {
  const eps = [{ repo: "pidge_backend", method: "POST", path: "/v3.0/payment/webhook/{param}" }];
  const hit = matchRoute("/v3.0/payment/webhook/cash", eps);
  assert.equal(hit?.repo, "pidge_backend");
  assert.deepEqual(hit?.methods, ["POST"]);
});

test("a catch-all route is not evidence of anything", () => {
  // `/{param}` matches every one-segment URL on the internet. It matched a webhook.site
  // address and claimed pidge_backend served it.
  const eps = [{ repo: "pidge_backend", method: "OPTIONS", path: "/{param}" }];
  assert.equal(matchRoute("/c661fe42-dbd4-4903-928a", eps), null);
});

test("a path served by two services is refused, not picked", () => {
  const eps = [
    { repo: "a", method: "POST", path: "/webhook/{param}" },
    { repo: "b", method: "POST", path: "/webhook/{param}" },
  ];
  assert.equal(matchRoute("/webhook/cash", eps), null);
});

test("every method serving the path is reported, because the row holds no verb", () => {
  const eps = [
    { repo: "a", method: "GET", path: "/v1/thing" },
    { repo: "a", method: "POST", path: "/v1/thing" },
  ];
  assert.deepEqual(matchRoute("/v1/thing", eps)?.methods, ["GET", "POST"]);
});

test("the value reader may read a business table; the schema reader may not", () => {
  // Splitting these was the point: reading a CONFIG VALUE has to touch a real table, and the
  // schema reader must never. One relaxed function would have weakened both.
  const sql = `SELECT DISTINCT "callback_url" AS v FROM "public"."cod_orders" WHERE "callback_url" IS NOT NULL LIMIT 200`;
  assert.doesNotThrow(() => assertReadOnlyStatement(sql));
  assert.throws(() => assertReadOnly(sql), /catalog table/);
});

test("the value reader still refuses anything that is not one read-only statement", () => {
  for (const bad of [
    `UPDATE cod_orders SET callback_url = 'x'`,
    `SELECT 1; DROP TABLE cod_orders`,
    `SELECT * INTO copies FROM cod_orders`,
  ]) {
    assert.throws(() => assertReadOnlyStatement(bad), new RegExp("refusing"), bad);
  }
});

test("two routes of the SAME repo matching one value is refused too", () => {
  // A literal sibling and a parameterised route at the same depth is an ordinary REST shape.
  // Picking the alphabetically-first was a guess, and a guess here fabricates a dependency.
  const eps = [
    { repo: "a", method: "GET", path: "/v1/branches/{id}/employees/active" },
    { repo: "a", method: "GET", path: "/v1/branches/{id}/employees/{employeeId}" },
  ];
  assert.equal(matchRoute("/v1/branches/55/employees/active", eps), null);
  // The unambiguous sibling still resolves.
  assert.equal(matchRoute("/v1/branches/55/employees/77", eps)?.path,
    "/v1/branches/{id}/employees/{employeeId}");
});

test("a protocol-relative URL is not read as an internal path", () => {
  // `//host/path` starts with a slash but is a URL; reading it as a path fed the HOST into
  // the route comparison as if it were a segment.
  assert.equal(routeOf("//evil.example/v1/riders"), "/v1/riders");
  assert.equal(routeOf("https://api.pidge.in/v1/riders#section"), "/v1/riders");
  assert.equal(routeOf("/v1/riders#frag"), "/v1/riders");
});

test("a route field is found inside an array of actions", () => {
  // This is the shape the whole Mongo side exists for: an alert configuration holds a LIST
  // of actions, and the one that calls an API keeps its target two levels inside that list.
  // Skipping arrays missed it entirely.
  const doc = {
    title: "rider idle too long",
    alias: "titan_timeout_alert",
    actions: [
      { type: "notify", options: { template: "x" } },
      { type: "api", options: { url: "/v1/riders/{id}/logout", method: "POST" } },
    ],
  };
  assert.deepEqual([...routeFields(doc)], ["actions.options.url"]);
});

test("a nested object field is found, and a non-route string is not", () => {
  assert.deepEqual([...routeFields({ update_info: { callback_url: "/x" } })],
    ["update_info.callback_url"]);
  assert.deepEqual([...routeFields({ title: "/not/a/route/field", count: 3 })], []);
  // A route-named field holding something other than a string is not a route.
  assert.deepEqual([...routeFields({ url: { nested: true } })], []);
});
