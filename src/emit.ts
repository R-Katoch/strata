import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { GraphConfig } from "./config.js";
import { blastRadius } from "./query.js";
import type { Index } from "./index-model.js";

/**
 * Teaching an agent to use this — the part that decides whether any of it gets used.
 *
 * A tool an agent does not reach for is a tool that does not exist. Two things make the
 * difference, and neither is the tool's capability:
 *
 *   - **The skill names the trigger, not the feature.** "Before changing a database column"
 *     fires; "query the organisation graph" does not, because the agent has to already be
 *     thinking about the graph to think of it.
 *   - **The examples are real.** A skill written with `<your-table>` in it gets pattern-matched
 *     into a guess. The skills below are generated FROM the index, so every repo and table in
 *     them exists in this organisation and the commands can be run as printed.
 *
 * Which also means they are regenerated, not hand-maintained: after a rebuild they describe
 * what the index now contains rather than what it contained the day someone wrote them.
 */

export interface EmitResult {
  skills: string[];
  /** Skills left untouched because a person had edited them. */
  kept?: string[];
  mcpConfig: string;
  /** Shown to the user — the command to register the MCP server. */
  registerCommand: string;
}

/** A table that lots of services touch — the best possible example for a blast-radius skill. */
function exemplar(ix: Index): { table: string; repos: string[] } | null {
  const byTable = new Map<string, Set<string>>();
  for (const u of ix.usages) {
    const s = byTable.get(u.table) ?? new Set<string>();
    s.add(u.repo);
    byTable.set(u.table, s);
  }
  let best: { table: string; repos: string[] } | null = null;
  for (const [table, repos] of byTable) {
    if (!best || repos.size > best.repos.length) best = { table, repos: [...repos].sort() };
  }
  return best && best.repos.length > 1 ? best : null;
}

/** A column shared by several repos — the example that makes `where-used` land. */
function exemplarColumn(ix: Index): string | null {
  const byCol = new Map<string, Set<string>>();
  for (const u of ix.usages) {
    if (!u.column) continue;
    const k = `${u.table}.${u.column}`;
    const s = byCol.get(k) ?? new Set<string>();
    s.add(u.repo);
    byCol.set(k, s);
  }
  let best: { key: string; n: number } | null = null;
  for (const [k, repos] of byCol) if (!best || repos.size > best.n) best = { key: k, n: repos.size };
  return best && best.n > 1 ? best.key : null;
}

function skill(name: string, description: string, body: string): { name: string; text: string } {
  return {
    name,
    text: `---\nname: ${name}\ndescription: ${description}\n---\n\n${body.trim()}\n`,
  };
}

/**
 * What an organisation needs to own its graph.
 *
 * The tool and the graph have different owners, and that split only holds if the organisation
 * can keep theirs current without the person who set it up. So the bootstrap leaves behind
 * everything maintenance needs: the config, a scheduled job that rebuilds it, and a note
 * saying which parts are theirs to edit.
 *
 * Written once and never overwritten. These are files a team edits — a schedule changed, a
 * repo added, a check written — and a tool that silently replaces them teaches people to move
 * their work somewhere it will not be clobbered.
 */
export function emitWorkspace(root: string, organisation: string, configPath: string): string[] {
  const written: string[] = [];
  const put = (rel: string, body: string) => {
    const p = join(root, rel);
    if (existsSync(p)) return;               // never clobber what a team has edited
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    written.push(p);
  };

  const cfgName = configPath.replace(/^.*\//, "");

  put(".github/workflows/strata.yml", `# Keeps ${organisation}'s graph current.
#
# The graph belongs to this repository; strata is the tool that builds it. This job is the
# whole of maintenance: it rebuilds on a schedule and fails if a golden query stops holding.
name: strata

on:
  schedule:
    - cron: "0 6 * * *"      # daily, before the working day
  workflow_dispatch:

jobs:
  rebuild:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: "22" }

      - name: Install strata
        run: npm install -g strata

      # Credentials live in the repository's secrets, never in the config. Only a schema is
      # read — table and column names, never a row. The dispatch command is the one that
      # reads values, and only from route-named columns.
      - name: Rebuild
        env:
          BITBUCKET_TOKEN: \${{ secrets.BITBUCKET_TOKEN }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: strata build --fetch --config ${cfgName}

      # A golden query that stops holding means the index quietly got worse. Non-zero here is
      # the point: emptier answers are not obviously wrong, so nothing else would notice.
      - name: Check
        run: strata check --config ${cfgName}

      - name: Publish the page
        run: strata ui --out strata-graph.html --config ${cfgName}
      - uses: actions/upload-artifact@v4
        with: { name: strata-graph, path: strata-graph.html }
`);

  put("STRATA.md", `# ${organisation}'s estate graph

This graph belongs to this repository. **strata** is the tool that builds it; the graph, the
configuration and the golden queries are yours.

## Yours to edit

| File | What it is |
|---|---|
| \`${cfgName}\` | which repos and branches are indexed, which datastores are read, and the golden queries |
| \`.env\` | credentials. Never committed — the index contains none, and secrets are redacted from it |
| \`.github/workflows/strata.yml\` | the schedule that keeps it current |

## Keeping it current

\`\`\`bash
strata build --fetch     # re-read every repository at its live branches
strata check             # re-run the golden queries; non-zero if one stops holding
strata ui                # one self-contained page of the whole estate
\`\`\`

The scheduled job does all three. Nothing here needs the person who set it up.

## Adding a repository

Add it to \`repos:\` in \`${cfgName}\` with the branches that are ALIVE for it, then rebuild.
The branch list is explicit on purpose: an index built from one branch answers confidently
about that branch while the reader assumes it covers the system.

## Adding a golden query

A check is a fact you already know. An index degrades quietly — a parser change or a repo
that stopped being fetched makes answers emptier, not obviously wrong — so these are the
canary:

\`\`\`yaml
checks:
  - name: orders reach the warehouse
    subject: orders
    expectRepos: [service-a, pipeline]
    minSites: 10
\`\`\`

## What it will not do

It reads git, and optionally a database **catalog** — table and column names, never a row.
The dispatch command is the single exception: it reads DISTINCT values from columns whose name
says they hold a route, to link a config row to the endpoint it names.
The session is read-only on the server as well, and a datastore marked \`env: prod\` is skipped
unless someone passes \`--allow-prod\`.
`);

  return written;
}

/**
 * Marks a file strata owns.
 *
 * At the END of the file, never the start: a skill begins with YAML frontmatter, and anything
 * above the opening `---` stops it being read as a skill at all.
 */
const GENERATED_MARK =
  "<!-- generated by strata — rerun `strata skills` to update; delete this line to keep your edits -->";

export function emitSkills(cfg: GraphConfig, ix: Index, root: string, configPath: string): EmitResult {
  const org = ix.organisation;
  const repos = [...new Set(ix.refs.map((r) => r.repo))];
  const multiRefRepos = repos.filter((r) => ix.refs.filter((x) => x.repo === r).length > 1);
  const ex = exemplar(ix);
  const exCol = exemplarColumn(ix);

  // A worked example with real numbers, so the skill shows what an answer looks like.
  let worked = "";
  if (ex) {
    const a = blastRadius(ix, ex.table);
    worked = [
      "```",
      `$ strata blast ${ex.table}`,
      "",
      `changing ${ex.table} would be felt by:`,
      ...a.result.slice(0, 5).map((r) =>
        `  ${r.repo.padEnd(22)} ${r.strongest.padEnd(8)} ${r.sites} site(s)  [${r.refs.join(", ")}]`),
      "```",
    ].join("\n");
  }

  const refExample = multiRefRepos[0]
    ? `strata diff ${multiRefRepos[0]} ${ix.refs.filter((r) => r.repo === multiRefRepos[0])
        .slice(0, 2).map((r) => r.ref).join(" ")}`
    : "strata diff <repo> <branchA> <branchB>";

  const skills = [
    skill(
      "data-lineage",
      `Trace how data reaches a table in ${org} — source table, Kafka topic, consumer, and the ` +
      `warehouse table it lands in. Use when asked where a table's rows come from, how data ` +
      `gets into the warehouse or ClickHouse, what feeds a report, or before changing a column ` +
      `that a pipeline copies.`,
      `
# Where does this data come from?

A row written by one service reaches the warehouse through a connector nobody's code mentions
and a consumer in another language in another repository. No call graph, SQL query or HTTP
link spans that gap.

\`\`\`
strata lineage <table>     # source -> topic -> consumer -> warehouse table
strata streams             # which services a Kafka topic joins
strata pipeline            # every topic, sink and batch source found
\`\`\`

Not every table arrives by stream. A scheduled job reading one database and writing another is
the other half, and \`lineage\` reports it as a batch job with the source it reads.

A change-data-capture topic carries its source table in its NAME, which is the only place that
relationship is recorded. If \`lineage\` returns nothing for a table you know is loaded, check
\`patterns.cdcTopic\` in graph.yml — without it no topic can be decoded.

## What this cannot see

- A connector configured outside these repositories — a managed Debezium, a ClickPipe, an
  ETL tool. Its topics exist, but nothing in any codebase names them.
- A URL or topic assembled at runtime from values no static pass can read.

So an empty answer means "no code here describes this path", never "nothing loads this table".
Say which, and say what was searched.
      `,
    ),
    skill(
      "service-api-impact",
      `Find which services call an HTTP endpoint, and how ${org}'s services connect to each ` +
      `other. Use BEFORE changing or removing any API route, when tracing a flow that crosses ` +
      `services, and whenever the question is "who calls this API".`,
      `
# Before you change an HTTP endpoint

A call leaves one codebase as a string and arrives in another as a route. No compiler, type
checker or test crosses that gap, and no diff shows it — so the callers of an endpoint are
invisible from the repository that serves it.

\`\`\`
strata endpoint /v2.0-internal/address   # who calls this route, and what serves it
strata services                          # which services call which, over HTTP
strata services --repo <service>         # just the edges touching one service
strata endpoints --repo <service>        # a service's whole API surface
\`\`\`

## Changing a route

Check \`strata endpoint <path>\` first. A caller in another repository means the change is a
coordinated release, not a local edit: the two deploy separately, so the old route has to keep
answering until the caller has shipped.

## When behaviour differs per business or per flag

\`\`\`
strata branches <field>    # what runs only when a config value is set
\`\`\`

A call graph shows both sides of an \`if\` as edges from the same function, so a workflow that
routes one way with a flag on and another way with it off looks like one workflow that does
everything. The condition is QUOTED, never evaluated — whether a guard means the feature is on
depends on data this index does not hold, so read the line and judge it.

## The limits, which must be stated with any answer

- **Roughly half of all outbound calls build their URL at runtime** — a base URL configured on
  a client, a path assembled from variables. Those have no recoverable target and are counted
  but not linked.
- **A route served by several services is never linked to one of them.** \`/health\` exists
  everywhere; guessing would manufacture a dependency.
- **External callers are invisible.** Mobile apps, partners and browsers are not in any
  repository here.

So "nothing calls this endpoint" is never a reason to delete it. Say what was searched and
what the index could not see.
      `,
    ),
    skill(
      "symbol-impact",
      `Find who calls a function or method across all of ${org}'s repositories and branches. ` +
      `Use BEFORE changing a function signature, deleting a function, or concluding that code ` +
      `is dead.`,
      `
# Before you change or delete a function

\`\`\`
strata callers <name>                # who calls it, transitively
strata callers <name> --depth 3      # follow further
strata callers <name> --ref <branch> # on one branch only
\`\`\`

Call edges come from the real TypeScript compiler AST, not a regex, so a name inside a string
is not mistaken for a call.

## Two things the answer will tell you, and you must repeat

1. **Ambiguous call sites are not resolved.** A name defined in several places resolves to
   none of them, deliberately — guessing one produces a blast radius that is wrong in a way
   nobody can see. The count is printed with every answer; it is a hole, not a total.
2. **Some languages are declaration-only.** Python and SQL files contribute symbols but no
   call edges. "Nothing calls it" never means "it is dead" where those are in the picture.

So: never delete code because this returned nothing. Say what was searched, on which branches,
and what the index could not see.
      `,
    ),
    skill(
      "data-impact",
      `Check which services a database table or column change would affect, across all of ${org}'s repositories. ` +
      `Use BEFORE editing, renaming, or dropping any table or column, before writing a migration, ` +
      `and before saying a column is unused.`,
      `
# Before you change a table or a column

A single-repository search cannot answer this. ${repos.length} repositories in ${org} share
these datastores, and a column one service renames is a column another service reads.

## Ask first

\`\`\`
strata blast <table>              # which services would feel it
strata touches <table>.<column>   # which FUNCTIONS touch it, with file and line
strata where-used <table>.<column>  # the actual call sites, strongest first
strata notes                      # what PEOPLE know about these things, that the code does not say
strata observed                   # what PRODUCTION served in the last day, compared with this graph
\`\`\`

Work in that order. \`blast\` tells you who to talk to; \`touches\` tells them where to look.

Read \`strata notes\` before concluding anything about behaviour. The graph says what the code
does; a note says what somebody DECIDED — "a negative tip cancels surge" is not derivable from
reading \`applySurge\`, and acting without it produces a correct-looking change that breaks a
rule nobody wrote down. Found something of that kind? Write it back:
\`strata note symbol:<repo>/<path>:<name> "<what the next person needs to know>"\`.

${worked}

## Reading the answer

Edges are ranked by how much a change hurts: **WRITES** > **DEFINES** > **FILTERS** >
**JOINS** > **PROJECTS**. A repo that WRITES a column breaks loudly; one that only PROJECTS it
breaks quietly, in a report somebody reads on Monday.

## Three rules

1. **An empty answer is not proof.** Every result prints what the index could not read and how
   current it is. Read that before concluding something is unused — say "no usage found, and
   here is what the index could not see", never "it is unused".
2. **Check the branch.** Facts are per branch. Something absent from the default branch may be
   live on an integration branch: \`${refExample}\`.
3. **Open the evidence.** Every fact carries \`repo/path:line\`. Quote it, and read it before
   relying on it.

## When it is stale

\`strata status\` says how far behind each branch is. \`strata build --fetch\` refreshes it
— safe to run against a clone you are working in; it touches no working tree.
      `,
    ),

    skill(
      "ticket-graph",
      `Build a versioned graph for an in-flight ticket from its worktrees, and see what the ` +
      `change ADDS to or REMOVES from ${org}'s data dependencies. Use when working on a branch ` +
      `that touches database access, and before raising a pull request.`,
      `
# The graph as your ticket would leave it

A worktree is not a separate codebase to index — it is a proposed change to the whole estate.
Overlay it on the organisation's graph and every cross-repo answer reflects your branch,
including work you have not committed yet.

\`\`\`
strata ticket <TICKET-ID>                  # finds the worktrees for you
strata ticket <TICKET-ID> --worktree <path> [--worktree <path>]
strata impact <TICKET-ID>                  # what this change adds or removes
strata blast <table> --ticket <TICKET-ID>  # any query, against your branch's version
\`\`\`

## What to look for

\`impact\` lists new and removed data dependencies, **most-shared first**. The line that
matters is one where \`also touched by\` names another service:

- You start **reading** a column another service **writes** → your correctness now depends on
  their release. Ask them before merging.
- You **stop** reading a column nobody else reads → it may now be dead. Worth saying so.
- You **write** a column another service reads → you have just become their upstream.

## Before raising the PR

Put the \`impact\` output in the description when it names another service. Nothing else in a
pull request makes a cross-repository data dependency visible, and the reviewer cannot see it
from the diff.

Rebuild after rebasing: the ticket graph is computed against a base branch, and a rebase moves
it.
      `,
    ),

    skill(
      "cross-repo-search",
      `Find where something lives across every ${org} repository and branch at once — tables, ` +
      `columns, and which services share them. Use when a search in one repository comes up ` +
      `empty, or when you do not know which repository owns something.`,
      `
# Looking across ${repos.length} repositories at once

\`\`\`
strata exists-on <table>            # which repos and branches touch it at all
strata exists-on <table>.<column>
strata where-used <table>.<column> --ref <branch> --limit 100
strata status                       # what is indexed, and how stale
\`\`\`

${exCol ? `Worked example: \`strata where-used ${exCol}\`` : ""}

## The failure this prevents

Searching one repository and finding nothing reads as "it does not exist". Across ${repos.length}
repositories that conclusion is wrong more often than right — and when the repository you
searched is checked out on its default branch while the code lives on an integration branch,
it is wrong twice over.

Indexed repositories:

${repos.map((r) => `- ${r}`).join("\n")}

If something is genuinely not here, say which branches were searched and when the index was
last built. "Not found on master as of yesterday" is a fact; "it does not exist" is a guess.
      `,
    ),
    skill(
      "deployment-config",
      `What a service in ${org} actually runs with — the value behind every environment ` +
      `variable, per environment. Use when asked what a config value IS in dev or production, ` +
      `why a service behaves differently between environments, which Kafka topic or database ` +
      `host a variable carries, or which apps are enabled where.`,
      `
# What is this service actually configured with?

Code reads \`process.env.TOPIC_NAME\` and stops there. The deploy repository is the only place
that says the variable carries \`uat.public.trip_distance_day_wises\` in dev and
\`prod.public.trip_distance_day_wises\` in production. Without it, every such read is a dead end.

\`\`\`
strata environments               # every environment, and how many apps each runs
strata deploy <app>               # one app's variables, side by side across environments
strata env <VAR_NAME>             # what a variable is set to, wherever it is set
strata env-diff <envA> <envB>     # which apps are on in one and not the other
\`\`\`

## Read the branch, not just the environment

A deploy repository usually has a branch per target, and they drift. Every row carries
\`<environment>@<branch>\` for that reason: \`gcp-production@argo-dev\` is what the dev branch
BELIEVES production runs, which is not the same fact as \`gcp-production@argo-master\`. When
they disagree, say so — that disagreement is often the answer.

## What this cannot see

- A value that comes from a mounted secret. The deployment names the variable and where the
  secret lives; the value itself is in the vault, never in git, and must not be guessed.
- A variable set by the image's own entrypoint or a base chart outside these repositories.
- Anything the template computes rather than reads. A \`{{ }}\` that is not a plain value
  reference is reported unresolved WITH the path it wanted, never filled in.

A variable reported as unresolved is a fact about the deployment, not a failure to look.
      `,
    ),
    skill(
      "config-impact",
      `What changes in ${org} if a stored VALUE changes — a configuration row, a feature ` +
      `flag, a column whose value decides behaviour. Use BEFORE editing such a row, and ` +
      `whenever asked what a setting controls, what turns a code path on, or what would ` +
      `break if a config value were different.`,
      `
# What does this stored value actually control?

A value in a database reaches the running system by four routes, and each lives in a
different layer. Asking them one at a time gets four partial answers that have to be joined
by hand — and the join is where the mistake happens: checking only the reads concludes a
column is used in two places, having missed that a guard on its value switches a whole
pathway off.

\`\`\`
strata affects <table>            # every route, for the table's distinctive columns
strata affects <table>.<column>   # one column, including the generic ones
strata affects <t>.<c> --hops 3   # follow further past the guard
\`\`\`

It answers with four things: the code that reads the column, the conditions that mention it,
everything those conditions gate transitively, and any endpoint or environment variable the
value itself names.

## The one thing it will not tell you

**Which WAY the behaviour changes.** Conditions are quoted, never evaluated — whether
\`!cfg.disabled\` means the feature is on depends on the value, which is data this index does
not hold. Report what a change reaches; read the condition yourself to say what it does.

## When it finds no guard

That is a real answer and not a failure. A value can change behaviour without an \`if\`:
read into a variable, passed to a helper, used to pick a strategy by name. The reads are
still the place to look.

## Generic column names are deliberately skipped

A condition mentioning \`created_at\` or \`status\` says nothing about WHICH table, so for a
whole-table question those columns are not searched and the answer says which were skipped.
Ask for one by name to search it anyway.
      `,
    ),
  ];

  const dir = join(root, ".claude", "skills");
  const written: string[] = [];
  const kept: string[] = [];
  for (const s of skills) {
    const path = join(dir, s.name, "SKILL.md");
    mkdirSync(dirname(path), { recursive: true });
    // These are regenerated rather than hand-maintained, and that was true but invisible: any
    // local edit was destroyed in silence the next time anyone ran `strata skills`.
    const body = `${s.text.trimEnd()}\n\n${GENERATED_MARK}\n`;
    if (existsSync(path)) {
      const current = readFileSync(path, "utf8");
      // Unmarked but byte-identical to what would be written is a file generated before the
      // marker existed — adopt it. Only genuinely different unmarked content is a person's.
      const owned = current.includes(GENERATED_MARK) || current.trimEnd() === s.text.trimEnd();
      if (!owned) { kept.push(path); continue; }
    }
    writeFileSync(path, body);
    written.push(path);
  }

  // Where strata ITSELF lives, which is not where the config lives. `root` is the project
  // the skills are written into — pointing the MCP command at it produces a command that
  // references a `src/cli.ts` in somebody else's repo, and fails the first time it is run.
  const self = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  // Prefer the compiled entry point when it exists: an MCP server that depends on a dev
  // runner is one `npm ci` away from silently not starting.
  const compiled = join(self, "dist", "cli.js");
  const useDist = existsSync(compiled);
  const args = useDist
    ? [compiled, "mcp", "--config", resolve(configPath)]
    : ["--import", "tsx", join(self, "src", "cli.ts"), "mcp", "--config", resolve(configPath)];

  // Written as a convenience for anyone who prefers a checked-in project file, but it is NOT
  // the recommended path — see `registerCommand`. A project-scoped server only exists inside
  // this directory.
  const mcpPath = join(root, ".mcp.json");
  const existing = existsSync(mcpPath)
    ? JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> }
    : {};
  const merged = {
    ...existing,
    mcpServers: { ...(existing.mcpServers ?? {}), strata: { command: "node", args } },
  };
  writeFileSync(mcpPath, JSON.stringify(merged, null, 2) + "\n");

  return {
    skills: written,
    ...(kept.length ? { kept } : {}),
    mcpConfig: mcpPath,
    // `--scope user`, deliberately. Without it the server is registered for the CURRENT project
    // only, which for this tool is backwards: a cross-repo index is wanted precisely when you
    // are working somewhere else. Project scope also arrives as "pending approval" and silently
    // does nothing until someone notices the prompt.
    registerCommand: `claude mcp add --scope user strata -- node ${args.join(" ")}`,
  };
}
