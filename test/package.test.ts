import { readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";

/**
 * What a publish would ship.
 *
 * Without a `files` whitelist npm ships the whole checkout, which on a working installation
 * means `graph.yml` — an organisation's repository names and the variables holding its
 * database credentials. Nobody reviews a tarball, so this is asserted instead.
 */
const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  files?: string[]; scripts: Record<string, string>; engines?: { node?: string };
  dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>; bin?: Record<string, string>;
};

test("only the built tool and its documentation are published", () => {
  assert.ok(pkg.files?.length, "no `files` whitelist — npm would ship the entire checkout");
  for (const unwanted of ["src", "test", "graph.yml", ".env", ".strata"]) {
    assert.ok(!pkg.files!.some((f) => f.replace(/\/$/, "") === unwanted),
      `${unwanted} is in the published files`);
  }
  assert.ok(pkg.files!.some((f) => f.startsWith("dist")), "dist is not published, so the bin is missing");
});

test("the real configuration is never the example", () => {
  // The example must describe the shape without naming anyone's repositories.
  const example = join(root, "graph.example.yml");
  assert.ok(existsSync(example), "no example config ships, so a new user has nothing to copy");
  const text = readFileSync(example, "utf8");
  assert.ok(!/pidge/i.test(text), "the example still contains real organisation names");

  // And it must actually load — a broken example is worse than none.
  const cfg = loadConfig(example);
  assert.ok(cfg.repos.length, "the example parses to no repos");
  assert.ok(cfg.datastores.length, "the example shows no datastores");
  assert.ok(cfg.checks.length, "the example shows no golden queries");
});

test("dist cannot be missing or stale when installed", () => {
  // Two eras. A `prepare` script built dist on install-from-git — until npm's git-prepare
  // sandbox proved unable to run tsc, so dist is now COMMITTED (the way gitnexus installs)
  // and the guard changes shape: the bin's target must be tracked in git, and no dist file
  // may be older than the newest source, or an install ships yesterday's build.
  assert.ok(pkg.bin?.strata?.includes("dist"), "the bin does not point into dist");
  assert.match(pkg.scripts.prepublishOnly ?? "", /check|test/, "a publish would skip the tests");
  const tracked = execFileSync("git", ["ls-files", "dist/cli.js"], { cwd: root }).toString().trim();
  assert.equal(tracked, "dist/cli.js", "dist/cli.js is not committed — a git install has no binary");

  const newest = (dir: string, ext: string): number => {
    let t = 0;
    for (const f of readdirSync(join(root, dir), { recursive: true }) as string[]) {
      if (!f.endsWith(ext)) continue;
      t = Math.max(t, statSync(join(root, dir, f)).mtimeMs);
    }
    return t;
  };
  assert.ok(newest("dist", ".js") >= newest("src", ".ts") - 2000,
    "src is newer than dist — run npm run build before committing");
});

test("database drivers are optional, and type packages are not shipped", () => {
  // A driver is only needed when that datastore is configured; as a hard dependency it is
  // downloaded by everyone, including people who never read a schema.
  for (const driver of ["pg", "mongodb"]) {
    assert.ok(!pkg.dependencies?.[driver], `${driver} is a hard dependency`);
    assert.ok(pkg.optionalDependencies?.[driver], `${driver} should be an optional dependency`);
  }
  for (const types of Object.keys(pkg.dependencies ?? {})) {
    assert.ok(!types.startsWith("@types/"), `${types} is a runtime dependency but only used at build time`);
  }
});

test("the declared node version supports what the code uses", () => {
  // `import.meta.dirname` is 20.11+. Declaring >=20 would install cleanly and then fail.
  const engines = pkg.engines?.node ?? "";
  const min = /(\d+)\.?(\d+)?/.exec(engines);
  assert.ok(min, `no node engine declared: ${engines}`);
  const major = Number(min[1]), minor = Number(min[2] ?? 0);
  assert.ok(major > 20 || (major === 20 && minor >= 11),
    `engines.node is ${engines}, but the code uses APIs added in 20.11`);
});

test("a missing argument is a usage error, not an empty result", async () => {
  // `strata endpoint "$ROUTE"` with an unset variable used to exit 0 having checked nothing,
  // so a CI step that depended on it passed silently.
  const { execFileSync } = await import("node:child_process");
  const cli = join(root, "dist", "cli.js");
  if (!existsSync(cli)) return;   // not built in this environment

  const run = (args: string[]): number => {
    try { execFileSync("node", [cli, ...args], { stdio: "ignore" }); return 0; }
    catch (e) { return (e as { status?: number }).status ?? -1; }
  };
  for (const cmd of ["blast", "callers", "endpoint", "lineage", "touches", "where-used", "exists-on", "branches"]) {
    assert.equal(run([cmd]), 2, `\`strata ${cmd}\` with no argument should exit 2`);
  }
  assert.equal(run(["frobnicate"]), 2, "an unknown command should exit 2");
  assert.equal(run(["--help"]), 0, "help should succeed");
});

test("a bare host never becomes a datastore", async () => {
  // `PG_HOST=10.0.0.4` cannot be handed to a driver — no port, no database, no credentials.
  // Generating an entry for it produces configuration that can never work, which teaches the
  // reader that the generated file is not to be trusted.
  const { datastoreEntries } = await import("../src/discover.js");
  const v = (name: string) => ({ name, kind: "datastore" as const, sites: ["a.ts:1"], count: 1 });
  const vars = [
    { name: "PG_HOST", kind: "other" as const, sites: ["a.ts:1"], count: 1 },
    { name: "CH_HOST", kind: "other" as const, sites: ["a.ts:2"], count: 1 },
    v("POSTGRES_URL"), v("MONGODB_URI"),
  ];
  const entries = datastoreEntries(vars).map((e) => e.urlEnv);
  assert.deepEqual(entries.sort(), ["MONGODB_URI", "POSTGRES_URL"],
    `a host-only variable became a datastore: ${entries.join(", ")}`);
});

test("the bootstrap never clobbers what a team has edited", async () => {
  // The workspace files are a team's to change — a schedule, a repo list, a check. A tool that
  // silently replaces them teaches people to move their work somewhere it will not be lost.
  const { emitWorkspace } = await import("../src/emit.js");
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");

  const dir = mkdtempSync(join(tmpdir(), "strata-ws-"));
  try {
    const first = emitWorkspace(dir, "Acme", join(dir, "graph.yml"));
    assert.ok(first.length >= 2, "the bootstrap left nothing behind to maintain it with");

    // Edit one, as a team would.
    const edited = join(dir, "STRATA.md");
    writeFileSync(edited, "# our own notes\n");
    const second = emitWorkspace(dir, "Acme", join(dir, "graph.yml"));
    assert.deepEqual(second, [], "a second bootstrap rewrote existing files");
    assert.equal(readFileSync(edited, "utf8"), "# our own notes\n", "a team's edit was overwritten");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the index records which strata built it", async () => {
  // The tool and the graph have different owners and drift. A graph built by an older strata
  // can be missing a whole layer while looking complete.
  const { emptyIndex } = await import("../src/index-model.js");
  const ix = emptyIndex("Acme", { tool: "strata", version: "1.2.3" });
  assert.deepEqual(ix.generator, { tool: "strata", version: "1.2.3" });
  assert.equal(emptyIndex("Acme").generator, undefined, "a stamp was invented when none was given");
});

test("the generated-file templates carry no stray backtick", () => {
  // src/emit.ts writes CI workflows and docs from template literals, exactly like
  // src/ui-page.ts. A bare backtick inside one is a build error that only shows up on the
  // next compile — it has now happened in both files.
  const src = readFileSync(new URL("../src/emit.ts", import.meta.url), "utf8");
  // Lines inside a template literal that contain an UNESCAPED backtick in prose. The
  // template delimiters themselves are at the start or end of an expression, so a line with
  // exactly one backtick that also contains English words is the shape that breaks.
  const suspect = src.split("\n").filter((l) => {
    const ticks = (l.match(/(?<!\\)`/g) ?? []).length;
    return ticks === 1 && /^\s*(#|\/\/|\*)/.test(l.trim());
  });
  assert.deepEqual(suspect, [],
    `a comment inside a template literal carries one unescaped backtick:\n  ${suspect.join("\n  ")}`);
});

test("no MCP answer cuts a list short without saying so", () => {
  // A capped list that does not disclose the cap is read as the whole answer. The CLI had
  // this bug (`strata endpoints` claimed 4021 and printed 40); the MCP server inherited it
  // from the same code shape. Every `.slice(0, N)` here must sit beside a disclosure — the
  // `trim()` helper, or a nearby line that states what was left out.
  const src = readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
  const lines = src.split("\n");
  const undisclosed: string[] = [];
  lines.forEach((line, i) => {
    if (!/\.slice\(0,\s*\d+\)/.test(line)) return;
    // The disclosure may precede the cut (a "showing N of M" header) or follow it.
    const near = lines.slice(Math.max(0, i - 4), i + 5).join("\n");
    if (/\btrim\(|more\b|not shown|showing/.test(near)) return;
    undisclosed.push(`${i + 1}: ${line.trim()}`);
  });
  assert.deepEqual(undisclosed, [],
    `an MCP list is cut short with no disclosure:\n  ${undisclosed.join("\n  ")}`);
});

test("the CLI flushes stdout before exiting", async () => {
  // `process.exit` discards queued stdout, and a pipe is written asynchronously, so every
  // answer larger than the 64kB pipe buffer arrived as invalid JSON with no warning. This
  // runs the real binary and pipes it, which is the only way the bug reproduces: writing to
  // a terminal is synchronous and hides it entirely.
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const run = promisify(execFile);

  const dir = mkdtempSync(join(tmpdir(), "strata-flush-"));
  mkdirSync(join(dir, ".strata"), { recursive: true });
  writeFileSync(join(dir, "graph.yml"), `organisation: Flush\nout: .strata\nrefs: [main]\nrepos: []\n`);
  // One index far larger than a pipe buffer, written directly: the question under test is
  // whether the CLI can hand it over intact, not whether it can build it.
  writeFileSync(join(dir, ".strata", "index.json"), JSON.stringify({
    version: 3, organisation: "Flush", builtAt: new Date(0).toISOString(),
    refs: [], missing: [], empty: [], gaps: [],
    usages: Array.from({ length: 4000 }, (_, i) => ({
      repo: "r", ref: "main", table: "orders", column: `c${i}`, kind: "READS",
      evidence: { repo: "r", path: `src/file${i}.ts`, line: i + 1, text: `SELECT c${i} FROM orders` },
    })),
  }));

  const cli = new URL("../dist/cli.js", import.meta.url).pathname;
  const { stdout } = await run(process.execPath,
    [cli, "where-used", "orders", "--json", "--limit", "4000", "--config", join(dir, "graph.yml")],
    { maxBuffer: 1 << 26 });
  assert.ok(stdout.length > 70_000, `only ${stdout.length} bytes came back — too small to prove anything`);
  const parsed: unknown = JSON.parse(stdout);
  assert.ok(parsed, "the answer did not survive the pipe as valid JSON");
});

test("the first things anyone types work", async () => {
  // `--version` answered "unknown command" on a freshly installed binary, which is the very
  // first thing a stranger types. Found by running the install end to end rather than by a
  // unit test, which is the point of doing that.
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const cli = new URL("../dist/cli.js", import.meta.url).pathname;
  for (const flag of ["--version", "-v", "version"]) {
    const { stdout } = await run(process.execPath, [cli, flag]);
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+/, `${flag} did not print a version`);
  }
  for (const flag of ["--help", "-h", "help"]) {
    const { stdout } = await run(process.execPath, [cli, flag]);
    assert.match(stdout, /strata —/, `${flag} did not print the help`);
  }
});

test("a quoted argument is not merged with the value of a flag after it", () => {
  // `strata cypher "MATCH …" --config /path/graph.yml` joined every non-flag word, so the
  // config PATH was appended to the query and the parser failed on a file path. A command
  // that takes one quoted argument must read argv[1] and nothing else.
  const src = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /argv\.slice\(1\)\.filter\(\(a\) => !a\.startsWith\("--"\)\)\.join/,
    "a command is still rebuilding an argument by joining the rest of the command line");
});
