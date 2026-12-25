import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LANGUAGES, PARSEABLE_EXTENSIONS, languageOf, supports, hasCallGraph } from "../src/languages.js";

/**
 * One table decides which files this tool reads.
 *
 * Extension lists had grown independently in five modules, so adding a language meant finding
 * all five and getting all five right — and missing one fails silently: files are read for
 * symbols but not for routes, and nothing says so. These tests exist to keep it that way.
 */

test("every declared language is reachable from a path", () => {
  for (const lang of LANGUAGES) {
    for (const ext of lang.extensions) {
      assert.equal(languageOf(`some/file${ext}`)?.name, lang.name, `${ext} did not resolve`);
      assert.ok(PARSEABLE_EXTENSIONS.has(ext), `${ext} missing from the parseable set`);
    }
  }
});

test("capabilities are answered from the table, not guessed per module", () => {
  assert.ok(supports("a.ts", "symbols"));
  assert.ok(supports("a.ts", "api"));
  assert.ok(supports("a.ts", "pipeline"));
  assert.ok(hasCallGraph("a.ts"));

  // Python contributes declarations and routes but NO call edges. A half-right call graph
  // reports a blast radius that is confidently incomplete.
  assert.ok(supports("a.py", "symbols"));
  assert.ok(!hasCallGraph("a.py"), "python must not claim a call graph");

  // SQL files carry data facts only.
  assert.ok(supports("a.sql", "sql"));
  assert.ok(!supports("a.sql", "symbols"));
  assert.ok(!supports("a.sql", "api"));

  // A language read WITHOUT a compiler contributes declarations and data facts, and must
  // not claim a call graph — the same honesty rule Python is held to.
  for (const ext of ["a.java", "a.go", "a.cs", "a.rb", "a.php", "a.kt", "a.rs", "a.scala"]) {
    assert.ok(supports(ext, "symbols"), `${ext} contributes no symbols`);
    assert.ok(supports(ext, "sql"), `${ext} contributes no data facts`);
    assert.ok(!hasCallGraph(ext), `${ext} must not claim a call graph`);
  }

  // An unknown extension supports nothing, and says so rather than throwing.
  assert.equal(languageOf("a.zig"), undefined);
  assert.ok(!supports("a.zig", "sql"));
});

test("extensions are lower-case, dotted, and unique across languages", () => {
  const seen = new Set<string>();
  for (const lang of LANGUAGES) {
    assert.ok(lang.extensions.length, `${lang.name} declares no extensions`);
    for (const ext of lang.extensions) {
      assert.match(ext, /^\.[a-z0-9]+$/, `${ext} is not a lower-case dotted extension`);
      assert.ok(!seen.has(ext), `${ext} is claimed by two languages`);
      seen.add(ext);
    }
  }
});

test("a path is matched on its extension, not on a substring of its name", () => {
  // `report.ts.bak` is not TypeScript, and `my.python.notes` is not Python.
  assert.equal(languageOf("report.ts.bak"), undefined);
  assert.equal(languageOf("my.python.notes"), undefined);
  assert.equal(languageOf("dir.py/file.txt"), undefined, "a directory extension is not a file one");
  assert.equal(languageOf("UPPER.TS")?.name, "TypeScript/JavaScript", "extensions are case-insensitive");
});

test("no module keeps its own extension list any more", () => {
  // The whole point of the table. A hard-coded list elsewhere is the bug class this prevents,
  // so it is asserted rather than trusted — a reviewer will not spot a sixth copy.
  const dir = join(import.meta.dirname, "..", "src");
  const offenders: string[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".ts") || file === "languages.ts" || file === "discover.ts") continue;
    const text = readFileSync(join(dir, file), "utf8");
    // A list is two or more quoted dotted extensions near each other.
    const sets = text.match(/"\.[a-z]{1,4}"\s*,\s*"\.[a-z]{1,4}"/g) ?? [];
    if (sets.length) offenders.push(`${file}: ${sets[0]}`);
  }
  assert.deepEqual(offenders, [],
    `these modules still hard-code extensions instead of asking languages.ts:\n  ${offenders.join("\n  ")}`);
});

test("every question-shaped command is reachable from a skill", () => {
  // A capability no skill mentions is one an agent never reaches for, which makes building it
  // pointless. Housekeeping commands are excluded: a person runs those, not an agent mid-task.
  const dir = join(import.meta.dirname, "..", "src");
  const cli = readFileSync(join(dir, "cli.ts"), "utf8");
  const emit = readFileSync(join(dir, "emit.ts"), "utf8");

  // `demo` is housekeeping by this test's own rule: a person runs it once to satisfy
  // themselves the install works, and an agent mid-task has no use for a sample estate.
  // Commands about the INDEX rather than about the code. An agent asking a question about
  // the estate never needs them, so a skill that mentioned them would be noise.
  const housekeeping = new Set(["init", "build", "mcp", "skills", "check", "catalog",
    "tickets", "ticket", "demo", "dispatch", "coverage", "graphdb"]);
  const commands = [...new Set(
    [...cli.matchAll(/^\s+strata ([a-z-]+)/gm)].map((m) => m[1]!),
  )].filter((c) => !housekeeping.has(c));

  const missing = commands.filter((c) => !new RegExp(`strata ${c}\\b`).test(emit));
  assert.deepEqual(missing, [],
    `these answer questions but no generated skill mentions them, so an agent will not use them: ${missing.join(", ")}`);
});

test("no command prints a shortened list without saying so", () => {
  // `strata endpoints` printed "4021 endpoint(s):" and then forty of them, with nothing to
  // say the rest existed. A reader greps that output, finds nothing, and concludes the
  // estate has no such route. Every cap goes through `capped` or `cut`, which disclose.
  const cli = readFileSync(join(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
  const offenders: string[] = [];
  cli.split("\n").forEach((line, i) => {
    if (!/\.slice\(0,\s*limit\)/.test(line)) return;
    // The two helpers are the sanctioned way; a disclosure on the same statement is fine.
    if (/function (capped|cut)\b/.test(line)) return;
    if (/return \[\.\.\.rows\.slice|return a\.result\.slice/.test(line)) return;
    if (/\u2026 \+|more not shown/.test(cli.split("\n").slice(i, i + 2).join(" "))) return;
    offenders.push(`${i + 1}: ${line.trim().slice(0, 72)}`);
  });
  assert.deepEqual(offenders, [],
    `these shorten a list with no disclosure:\n  ${offenders.join("\n  ")}`);
});
