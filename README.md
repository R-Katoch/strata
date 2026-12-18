# orggraph

One index of an organisation's code and data — **across every repo, per branch, with evidence.**

A single-repo code graph answers "what calls this function". It cannot answer the question that
actually costs time: *if I change this column, what breaks, and is that true on `master` or only
on `dev`?* Four services can read one table and none of their graphs know about the other three.

orggraph answers that. It is a parser and some git plumbing — no model, no tokens, no server,
and it knows nothing about any particular organisation until you run `init`.

## Start

```bash
orggraph init
```

It asks where your repositories are (Bitbucket, GitHub, GitLab, or a directory of clones),
lists them **most recently active first** so you can pick the ones that matter, works out which
branches are alive for each, then reads your own code and deployment manifests to find the
accesses it needs and writes a `.env` naming each one with the file and line that uses it.

It stops when it needs you — a token, a database credential — and **resumes where it left off**:

```
Wrote ./.env
Fill in BITBUCKET_TOKEN, then run:

    orggraph init
```

Run `orggraph init` again and it carries on. The gaps between steps are long in practice (a
token takes minutes, read-only database credentials take days), so the state is on disk rather
than in a terminal somebody has to leave open.

When everything is answered it indexes, writes Claude skills, and prints the one command that
registers the MCP server.

Non-interactive, for CI or a second machine:

```bash
orggraph init --forge github --workspace acme --all --skip-credentials
orggraph init --forge local --root ~/code --since-months 12
```

## What makes an answer trustworthy

Three things, and the third is the one usually missing.

1. **Every fact names the branch it is true on.** A symbol absent from `master` is not absent
   from the system — in one estate here, a repo's live integration branch is `dev_v1` while its
   higher-numbered `dev_v16` has been dead since June.
2. **Every fact carries `repo/path:line`** and the SQL it came from, so it can be checked.
3. **Every answer carries what the index could NOT read.** An empty result is reported as
   "nothing found — and here is why that may be wrong", never as proof of absence. That specific
   mistake is why this exists.

## Ask it things

```bash
orggraph blast rider_attendances.login_time_real   # which services would feel a change
orggraph where-used orders.status --ref master     # the real call sites, strongest first
orggraph exists-on demand_orderentities            # which repos and branches touch it at all
orggraph diff pidge_backend master dev_v16         # what dev has that master does not
orggraph status                                    # what is indexed, and how stale
```

Edges are ranked by how much a change hurts: **WRITES** > **DEFINES** > **FILTERS** > **JOINS**
> **PROJECTS**. A service that writes a column breaks loudly; one that only projects it breaks
quietly, in a report somebody reads on Monday.

## In-flight work: the ticket's own graph

A worktree is not a separate codebase to index. Indexing it that way gives you a second graph
that knows one repo and nothing about the other twenty-three — the single-repo answer you
already had, plus a disagreement about which graph is current.

What a worktree actually is, is a proposed change to the **whole estate**. So it is applied as
an overlay: the organisation's index with your branch's files replaced, recomputed. Every
cross-repo answer then reflects the estate **as your ticket would leave it**.

```bash
orggraph ticket PIDGE-14358          # finds the worktrees by branch name
orggraph impact PIDGE-14358          # what this change adds to or removes from the estate
orggraph blast orders.status --ticket PIDGE-14358
```

Uncommitted work counts — the files are read from the working tree, because the point is to
answer the question while the change is still being written.

`impact` is the part that is genuinely new. Not "what does this branch touch" — a diff says
that — but which of those touches is **new**, and who else is standing on it:

```
  + FILTERS  orders.status
      app.js:1
      also touched by: svc-riders (WRITES, 1), svc-orders (PROJECTS, 1)
```

You have just made your correctness depend on another team's release, and nothing in the pull
request diff shows it.

Ticket graphs are independent: two can exist at once, neither sees the other, and the base index
is never modified. When a branch is already merged, `impact` correctly reports no change — and
when a branch turns out not to be based on any indexed branch, it says so and **discards the
overlay** rather than answering confidently about an unrelated line of history.

## Use it from Claude

`init` writes three skills into `.claude/skills/` and an `.mcp.json`, generated **from your
index** so every repo and table named in them exists and every command can be run as printed.

| Skill | Fires when |
|---|---|
| `data-impact` | before editing, renaming or dropping a table or column |
| `ticket-graph` | working on a branch that touches database access |
| `cross-repo-search` | a search in one repository came up empty |

The MCP server exposes five tools shaped as questions rather than a query language — an agent
handed nodes and edges spends its first turns learning the schema, and a wrong guess looks
exactly like a real result. Freshness and blind spots are in the **text** of every reply, not in
a field a caller has to think to read.

```bash
orggraph skills       # regenerate after a rebuild
```

## Keeping it current

```bash
orggraph build --fetch
```

That is the whole sync story — idempotent, so run it from a cron, a post-merge hook, or by hand.
`--fetch` only updates remote-tracking refs: it never touches a working tree, a local branch, or
anything uncommitted, so it is safe against a clone somebody is working in.

A full build over 24 repos and 33 branches takes about **3 seconds** offline, or ~3 minutes with
`--fetch` (almost all network). It is cheap because blobs are content-addressed: a file identical
on `master` and `dev_v2` is read and parsed **once** and tagged with both, so three branches cost
barely more than one.

Until it is re-run, every answer says how stale it is rather than pretending.

## graph.yml

Written by `init`, edited by hand afterwards. It names the organisation, where the clones are,
and the branches that matter per repo. The branch list is explicit and has no default for a
reason: an index built from one branch answers confidently about that branch while the reader
assumes it covers the system.

`checks:` holds golden queries — facts you already know. An index degrades quietly (a parser
change, a repo that stopped being fetched) and the symptom is emptier answers, not obviously
wrong ones. `orggraph check` exits non-zero when one stops holding.

## What it does not do yet

- **Resolve bare columns in multi-table statements.** `SELECT rider_id FROM a JOIN b` is
  genuinely ambiguous without the schema; those are recorded as gaps rather than guesses.
  Reading the database catalog resolves them, and is what the `.env` datastore entries are for.
- **Map workflows that branch on a configuration value** — an order routing differently when
  `smart_allocation` is on.
- **Follow a trace across a Kafka hop.**

Each is a planned phase, not an oversight. Nothing in the index is invented to cover them.

## Development

```bash
npm install
npm run check      # typecheck + tests
```
