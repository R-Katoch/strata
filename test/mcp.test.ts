import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

/**
 * The MCP server's contract, exercised the way an agent exercises it.
 *
 * An agent cannot tell the difference between "nothing matched" and "this tool threw and the
 * answer is empty" — it reports both as fact. So the three things checked here are the three
 * an agent depends on: every advertised tool answers, a missing argument is REFUSED rather
 * than turned into an empty query, and an unknown subject comes back saying so in words.
 */

let proc: ChildProcessWithoutNullStreams;
let root: string;
let id = 0;
const pending = new Map<number, (m: Record<string, unknown>) => void>();

function send(method: string, params: unknown): Promise<Record<string, unknown>> {
  return new Promise((done) => {
    const n = ++id;
    pending.set(n, done);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
  });
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const r = await send("tools/call", { name, arguments: args });
  const result = r["result"] as { content?: Array<{ text?: string }> } | undefined;
  assert.equal(r["error"], undefined, `${name} returned a JSON-RPC error`);
  return result?.content?.[0]?.text ?? "";
}

before(async () => {
  // The sample estate, not the caller's own: this test must pass on a machine with no repos.
  root = mkdtempSync(join(tmpdir(), "strata-mcp-"));
  const cli = new URL("../dist/cli.js", import.meta.url).pathname;
  execFileSync(process.execPath, [cli, "demo", "--dir", root], { stdio: "ignore" });

  proc = spawn(process.execPath, [cli, "mcp", "--config", join(root, "graph.yml")],
    { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  let buf = "";
  proc.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      const done = pending.get(msg["id"] as number);
      if (done) { pending.delete(msg["id"] as number); done(msg); }
    }
  });
  await send("initialize", {
    protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" },
  });
});

after(() => {
  proc?.kill();
  rmSync(root, { recursive: true, force: true });
});

test("every advertised tool answers without throwing", async () => {
  const listed = await send("tools/list", {});
  const tools = (listed["result"] as { tools: Array<{ name: string }> }).tools;
  assert.ok(tools.length >= 15, `only ${tools.length} tools advertised`);

  // One sensible call per tool, against the sample estate.
  const args: Record<string, Record<string, unknown>> = {
    strata_blast_radius: { table: "stock" },
    strata_where_used: { table: "stock" },
    strata_exists_on: { table: "stock" },
    strata_touches: { table: "stock", column: "on_hand" },
    strata_callers: { symbol: "createHold" },
    strata_endpoints: {},
    strata_endpoint_callers: { path: "/holds" },
    strata_service_graph: {},
    strata_streams: {},
    strata_branches: { field: "sku" },
    strata_lineage: { table: "stock" },
    strata_pipeline: {},
    strata_ref_diff: { repo: "inventory-svc", refA: "master", refB: "master" },
    strata_status: {},
    strata_notes: { about: "surge" },
    strata_deploy: { app: "inventory-svc" },
    strata_env: { name: "HOLD_TOPIC" },
    strata_environments: {},
    strata_env_diff: { envA: "dev", envB: "prod" },
    strata_ticket_impact: { id: "NONE-1" },
    strata_affects: { subject: "stock.on_hand" },
    // No Cypher database is built in the demo, so this exercises the path that says so
    // rather than failing — which is itself the behaviour that matters.
    strata_cypher: { query: "MATCH (s:Symbol) RETURN s.name LIMIT 1" },
  };
  for (const t of tools) {
    const a = args[t.name];
    assert.ok(a, `${t.name} is advertised but this test does not call it — add a case`);
    const text = await call(t.name, a);
    assert.doesNotMatch(text, /^(TypeError|ReferenceError)|Cannot read propert|\[object Object\]/,
      `${t.name} answered with a JavaScript error: ${text.slice(0, 120)}`);
  }
});

test("a missing required argument is refused, never run as an empty query", async () => {
  // The most dangerous shape: an agent omits an argument, the tool searches for "", finds
  // everything or nothing, and the agent reports the result as the answer.
  for (const name of ["strata_blast_radius", "strata_where_used", "strata_callers",
    "strata_env", "strata_deploy", "strata_lineage", "strata_branches",
    "strata_affects", "strata_cypher"]) {
    const text = await call(name, {});
    assert.match(text, /missing required argument/i,
      `${name} did not refuse an empty call: ${text.slice(0, 120)}`);
  }
});

test("a subject that does not exist comes back saying so, in words", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["strata_blast_radius", { table: "zzz_no_such_table" }],
    ["strata_env", { name: "ZZZ_NO_SUCH_VAR" }],
    ["strata_deploy", { app: "zzz-no-such-app" }],
    ["strata_callers", { symbol: "zzzNoSuchSymbol" }],
    ["strata_lineage", { table: "zzz_no_such_table" }],
    ["strata_affects", { subject: "zzz_no_such_table.zzz" }],
  ];
  for (const [name, args] of cases) {
    const text = await call(name, args);
    assert.match(text, /\bno\b|\bnot\b|nothing|Close:/i,
      `${name} found nothing and did not say so: ${text.slice(0, 120)}`);
    assert.ok(text.trim().length > 0, `${name} answered with silence`);
  }
});

test("the deployment layer answers through MCP, not only the command line", async () => {
  // The join an agent cannot make for itself: code says process.env.HOLD_TOPIC and stops.
  const text = await call("strata_env", { name: "HOLD_TOPIC" });
  assert.match(text, /dev\.inventory\.holds/);
  assert.match(text, /prod\.inventory\.holds/);
});
