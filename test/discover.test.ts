import { test } from "node:test";
import assert from "node:assert/strict";
import { renderEnv, parseEnv, datastoreEntries, type DiscoveredVar } from "../src/discover.js";

const v = (name: string, kind: DiscoveredVar["kind"] = "other"): DiscoveredVar =>
  ({ name, kind, sites: [`svc/app.ts:1`], count: 1 });

test("an existing value is never overwritten", () => {
  // The one unforgivable bug in this file: `.env` is where somebody's credentials live. A tool
  // that wipes them once does not get run a second time.
  const before = "MONGO_URL=mongodb://real:secret@host/db\nAPI_KEY=abc123\n";
  const after = renderEnv([v("MONGO_URL", "datastore"), v("NEW_THING")], before);
  assert.match(after, /MONGO_URL=mongodb:\/\/real:secret@host\/db/);
  assert.match(after, /API_KEY=abc123/, "a value we did not discover was dropped");
  assert.match(after, /NEW_THING=/, "the newly discovered name was not added");
});

test("a hand-added variable survives a regeneration", () => {
  const after = renderEnv([v("KNOWN")], "HAND_WRITTEN=keepme\n");
  assert.match(after, /HAND_WRITTEN=keepme/);
  assert.match(after, /# YOURS/, "hand-added values were not kept in their own section");
});

test("required variables are listed first, as required", () => {
  const out = renderEnv([v("SOME_DB_URL", "datastore"), v("BITBUCKET_TOKEN")], "", ["BITBUCKET_TOKEN"]);
  assert.ok(out.indexOf("BITBUCKET_TOKEN") < out.indexOf("SOME_DB_URL"),
    "the token needed to start is not at the top");
  assert.match(out, /REQUIRED/);
});

test("parseEnv reads values without exporting them", () => {
  const e = parseEnv(`# comment\nexport A=1\nB="two words"\nC='three'\nD=\nnot a line\n`);
  assert.deepEqual(e, { A: "1", B: "two words", C: "three", D: "" });
  assert.equal(process.env.A, undefined, "parsing leaked into the process environment");
});

test("a value containing = survives intact", () => {
  // Connection strings routinely carry `?opt=val&x=y`; splitting on every `=` corrupts them.
  const e = parseEnv("PG=postgres://u:p@h/db?sslmode=require&foo=bar\n");
  assert.equal(e.PG, "postgres://u:p@h/db?sslmode=require&foo=bar");
});

test("a connection variable is recognised by every suffix it is trimmed by", () => {
  // Classification and naming used two different suffix lists. CONN and STRING were trimmed
  // when naming a datastore but never recognised as a connection, so ORDERS_CONN was filed as
  // miscellaneous instead of being offered as a datastore to configure.
  const vars: DiscoveredVar[] = [
    v("ORDERS_CONN", "datastore"), v("PG_URL", "datastore"),
    v("REDIS_CONNECTION_STRING", "datastore"),
  ];
  const names = datastoreEntries(vars).map((d) => d.name);
  assert.equal(names.length, 3, `not every connection became a datastore: ${names.join(", ")}`);
  // The suffix is trimmed off the datastore's name, whichever suffix it was.
  assert.ok(names.includes("orders"), names.join(", "));
  assert.ok(names.includes("pg"), names.join(", "));
  assert.ok(names.includes("redis"), names.join(", "));
});
