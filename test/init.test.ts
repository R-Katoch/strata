/**
 * The init wizard, driven the way a person in a terminal drives it — answers on stdin,
 * judged by what it says back. Local forge only: these tests never touch the network.
 *
 * The scenario behind most of them is real: `strata init` run twice with two different
 * workspace names acted on NEITHER, because a remembered config from another directory fed
 * the run and piped answers were silently discarded in favour of defaults.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function runInit(cwd: string, answers: string[]): Promise<{ out: string; code: number }> {
  return new Promise((done) => {
    const p = execFile("node", [CLI, "init"], { cwd, timeout: 60_000 }, (err, stdout, stderr) =>
      done({ out: stdout + stderr, code: (err as { code?: number } | null)?.code ?? 0 }));
    p.stdin!.write(answers.join("\n") + "\n");
    p.stdin!.end();
  });
}

function makeRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"),
    "export const x = process.env.ORDERS_DB_URL;\n" +
    "export const y = process.env.DB_MAX_CONNECTION;\n" +
    "export const z = process.env.SLACK_URL;\n");
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };
  git("init", "-q");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
}

function estate(): { estateDir: string; runDir: string } {
  const base = mkdtempSync(join(tmpdir(), "strata-init-"));
  const estateDir = join(base, "estate");
  makeRepo(join(estateDir, "repo-a"));
  makeRepo(join(estateDir, "repo-b"));
  const runDir = join(base, "run");
  mkdirSync(runDir);
  return { estateDir, runDir };
}

test("piped answers are consumed, and the whole local flow lands a graph.yml in the cwd", async () => {
  const { estateDir, runDir } = estate();
  const { out } = await runInit(runDir, ["local", estateDir, "Acme", "", "master", ""]);

  // The dialogue echoes each question WITH the answer it took — a piped run's log is legible.
  assert.match(out, /Where do your repositories live\?.*local/);
  assert.match(out, /Organisation name.*Acme/);

  // The config landed HERE, not wherever a previous setup happened to live.
  const cfg = join(runDir, "graph.yml");
  assert.ok(existsSync(cfg), "graph.yml written in the directory init ran in");
  const yml = readFileSync(cfg, "utf8");
  assert.match(yml, /name: repo-a/);
  assert.match(yml, /name: repo-b/);
  assert.match(yml, /organisation: Acme/);

  // .env holds only what a person FILLS; everything else goes to the inventory sidecar.
  const envText = readFileSync(join(runDir, ".env"), "utf8");
  assert.match(envText, /ORDERS_DB_URL=/);
  assert.doesNotMatch(envText, /DB_MAX_CONNECTION/, "a pool size was offered as a datastore");
  assert.doesNotMatch(envText, /SLACK_URL/, ".env is overloaded with variables nobody needs to fill");
  const inv = readFileSync(join(runDir, ".strata", "env-inventory.txt"), "utf8");
  assert.match(inv, /DB_MAX_CONNECTION/);
  assert.match(inv, /SLACK_URL/);
});

test("a rerun resumes OUT LOUD, and 'restart' really starts over", async () => {
  const { estateDir, runDir } = estate();
  await runInit(runDir, ["local", estateDir, "Acme", "", "master", ""]);

  const second = await runInit(runDir, ["restart", "local", estateDir, "Beta", "", "master", ""]);
  assert.match(second.out, /Resuming the setup started here/,
    "the remembered state is said back, never silently applied");
  assert.match(second.out, /Starting over/);
  assert.match(readFileSync(join(runDir, "graph.yml"), "utf8"), /organisation: Beta/,
    "the restarted run's answers won");
});

test("a forge typo is refused and re-asked, not cast into a forge", async () => {
  const { estateDir, runDir } = estate();
  const { out } = await runInit(runDir, ["bitbucet", "local", estateDir, "Acme", "", "master", ""]);
  assert.match(out, /"bitbucet" is not one of/);
  assert.ok(existsSync(join(runDir, "graph.yml")), "the corrected answer carried the run through");
});

test("a root with no clones in it explains what root should be", async () => {
  const { runDir } = estate();
  const empty = mkdtempSync(join(tmpdir(), "strata-empty-"));
  const { out } = await runInit(runDir, ["local", empty, "Acme", ""]);
  assert.match(out, /no git repositories found under/);
  assert.match(out, /HOLDS the clones/);
});

test("checkboxSelect declines a non-TTY stream so the text prompt keeps working when piped", async () => {
  const { checkboxSelect } = await import("../src/select-ui.ts");
  const picked = await checkboxSelect("t", [{ label: "a", selected: true }],
    { in: { isTTY: false } as NodeJS.ReadStream, out: { isTTY: false } as NodeJS.WriteStream });
  assert.equal(picked, null);
});
