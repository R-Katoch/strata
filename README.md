# strata

One index of an organisation's code and data — **across every repo, per branch, with evidence.**

A single-repo code graph answers "what calls this function". It cannot answer the question that
actually costs time: *if I change this column, what breaks, and is that true on `master` or only
on `dev`?* Four services can read one table and none of their graphs know about the other three.

strata answers that. It is a parser and some git plumbing — no model, no tokens, no server,
and it knows nothing about any particular organisation until you run `init`.

## The graph

`strata ui` writes one self-contained HTML file — no server, no network, no build step. It
opens as a **map of the estate** and zoom is the level of detail:

| Zoom | What it draws |
|------|---------------|
| out  | services, and the calls between them |
| in   | and the tables more than one service touches |
| in further | and the columns of the most-shared tables |
| in fully | and the functions that read and write those columns |

The last level is the one that finishes the sentence. A service touching a table is an
aggregate; the thing that actually reads a column is a function, with a file and a line.

Click a service to see its routes, tables and topics; double-click to drop into the detailed
graph of its functions and columns. Edges are directed and coloured — teal for an HTTP call,
one colour for reads and another for writes.

The left panel is the way in when you do not yet know what to search for:

- **Regions** — parts of the system that call themselves more than anything else, found by
  label propagation over the call graph and named after the directory or the function they
  are organised around. Deterministic: the same index always produces the same regions.
- **Flows** — a request followed through the code until it reaches data, for example
  `POST /internal/executions/{id}/dispatch → SchedulerService.dispatchCurrentExecution →
  ExecutionProducerService.publish → rider_transaction_executions.dispatched_at`.
- **Search** — every symbol, column, route and topic in the estate.

Four questions sit in the toolbar, the same ones the MCP tools answer: **What breaks? · Who
calls this? · What data? · Path**. The canvas is capped at 180 nodes and says what it left
out; every relationship in the panel carries the file and line it was read from.


## Languages and datastores

| Language | Data facts | Declarations | Call graph | Routes | Streams |
|---|:--:|:--:|:--:|:--:|:--:|
| TypeScript / JavaScript | yes | yes | **yes** | yes | yes |
| Python | yes | yes | — | yes | yes |
| Java · Kotlin · Scala · Groovy | yes | yes | — | — | — |
| Go · C# · Rust · C/C++ | yes | yes | — | — | — |
| Ruby · PHP · Elixir · Perl | yes | yes | — | — | — |
| Swift · Dart · Lua | yes | yes | — | — | — |
| Shell | yes | yes | — | — | — |
| SQL files | yes | — | — | — | — |

A dash is a capability that is **absent, not partial**. A half-right call graph reports a blast
radius that is confidently incomplete, and a reader cannot tell which half they are holding —
so languages read without a compiler contribute declarations and the data inside them, which
is a claim this approach can keep. The data layer is language-agnostic because SQL travels as
text.

| Datastore | Schema | Config values |
|---|:--:|:--:|
| PostgreSQL | yes | yes |
| MySQL / MariaDB | yes | yes |
| MongoDB | yes, sampled | yes, including nested fields |
| ClickHouse | yes | yes |
| SQL Server / Azure SQL | yes | — |
| SQLite | yes, no driver to install | — |
| Elasticsearch / OpenSearch | yes, mappings as dotted fields | — |

An engine with no adapter is **named** rather than skipped: its code facts are still indexed,
and only the schema that would settle an ambiguous column name is missing.

Schema reads touch `information_schema` only. `strata dispatch` is the single command that
reads values, and only from columns whose name says they hold a route. Both are read-only at
the server as well as in this code, bounded by a statement timeout, a row cap and a
per-datastore ceiling, and both refuse a production datastore without `--allow-prod`.


## Install

```bash
npm i -g $(npm pack git+https://github.com/R-Katoch/strata.git | tail -1)
```

One command, no build step — dist ships in the repo. (A plain `npm i -g <git-url>` trips a
long-standing npm bug where a GLOBAL git install leaves a symlink into npm's temp clone; the
pack-then-install form sidesteps it on every npm version.)

## Share a built index

The `.strata/` outputs are the product; whoever holds them can ask everything without the
repos or any credential:

```bash
# on the machine that built it
tar czf estate.tgz .strata/index.json .strata/symbols.json

# on theirs: unpack beside a five-line stub config
printf 'organisation: X\nrefs: [master]\nrepos: []\ndatastores: []\n' > graph.yml
strata blast <table> --config graph.yml          # every CLI question works
strata mcp --config graph.yml                    # and so does the MCP server
```

MCP registration in Claude Code: `{"command": "strata", "args": ["mcp", "--config", "/path/graph.yml"]}`.

## Start

```bash
strata init
```

It asks where your repositories are (Bitbucket, GitHub, GitLab, or a directory of clones),
lists them **most recently active first** so you can pick the ones that matter, works out which
branches are alive for each, then reads your own code and deployment manifests to find the
accesses it needs and writes a `.env` naming each one with the file and line that uses it.

It asks how your organisation names its long-lived branches, as a plain name or a regex, and
**shows you what the pattern matches before accepting it** — a pattern matching nothing looks
exactly like a repo with no branches:

```
How does Acme name its long-lived branches?
A plain name works ("master"). So does a regex, for versioned branches ("dev_v\d+").

Production branch name or regex (master): master|main
  matches in payout-service: master
Integration / dev branch name or regex (dev): dev|develop|dev_v\d+
  matches in payout-service: dev_v3, dev_v2
```

One pattern then covers repos that disagree with each other — in this estate the same two
expressions correctly pick `dev_v3`, `develop` and `dev_v1` across three services. Skip the
prompt with `--production` and `--integration`.

It stops when it needs you — a token, a database credential — and **resumes where it left off**:

```
Wrote ./.env
Fill in BITBUCKET_TOKEN, then run:

    strata init
```

Run `strata init` again and it carries on. The gaps between steps are long in practice (a
token takes minutes, read-only database credentials take days), so the state is on disk rather
than in a terminal somebody has to leave open.

When everything is answered it indexes, writes Claude skills, and prints the one command that
registers the MCP server.

Non-interactive, for CI or a second machine:

```bash
strata init --forge github --workspace acme --all --skip-credentials \
  --production 'master|main' --integration 'develop|dev_v\d+'
strata init --forge local --root ~/code --since-months 12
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

## Four layers

**Data** — which tables and columns each repo reads and writes, parsed from SQL and ORM calls.
**Symbols** — functions, methods, classes, calls and imports, from the real TypeScript compiler
AST rather than a regex, so a name inside a string is not mistaken for a call.
**API** — the HTTP routes each service serves (Hapi, NestJS, Express, FastAPI, Flask), the calls
each service makes, and which calls reach which service.
**Pipeline** — Kafka topics produced and consumed, which services those topics join, the
warehouse tables they land in, and the source table a change-data-capture topic mirrors. This
is how "where does this data come from" becomes answerable.
**Deployment** — what each service is actually given to run with, per environment: every
environment variable resolved to its value, the image, the secrets it mounts, and which apps
each environment enables. Read from Helm charts and ArgoCD, Kustomize overlays, plain
Kubernetes manifests or Compose files, whichever the estate uses.

The data layer covers **Mongo as well as SQL**: `this.orderModel.findOne({ reference_id })` is a
fact about the `order` collection and its fields, indexed beside the SQL ones so one question
covers both. Model names normalise (`orderModel`, `OrderEntity` → `order`) so the same
collection named two ways in two repositories is one entity.

The deployment layer is what finishes the other three. Code says `process.env.ORDER_TOPIC`
and stops; only the deploy repository knows that in production the variable carries
`prod.public.orders`. With it resolved, a Kafka topic the code never named becomes a real
topic, a `*_URL` variable becomes the service it reaches, and the stream and service graphs
join across a gap that no amount of reading the code can cross:

```
strata env ORDER_TOPIC
  dev@main         orders-api  = dev.public.orders
  production@main  orders-api  = prod.public.orders
```

A value is never invented. A template expression this cannot evaluate exactly is reported
unresolved **with the values path it wanted**; a variable behind a `{{ if }}` the values
cannot settle is reported with its condition rather than claimed present; and an environment
that syncs from a branch the index did not read says so on every answer it appears in.

They are joined: every data fact is attributed to the function containing it. That is the
difference between an answer you can act on and one you have to go and investigate —
"payout-service reads this column" starts a conversation, "payout-service's
`RiderAttributeExecutor.compute` reads it at line 212" ends one.

Both layers are per-branch, for the same reason. A function live on an integration branch and
absent from the default one is a real difference, and a graph that cannot express it is wrong
half the time.

## Ask it things

```bash
strata blast rider_attendances.login_time_real   # which services would feel a change
strata where-used orders.status --ref master     # the real call sites, strongest first
strata exists-on demand_orderentities            # which repos and branches touch it at all
strata diff pidge_backend master dev_v16         # what dev has that master does not
strata callers getTotalLoginTime                   # who calls it, transitively
strata touches orders.status                       # which FUNCTIONS touch it, with file and line
strata services                                    # which services call which, over HTTP
strata endpoint /v2.0-internal/address             # who calls one route, and what serves it
strata endpoints --repo payout-service             # a service's whole API surface
strata lineage rider_shifts                        # source -> topic -> consumer -> warehouse
strata pipeline                                    # every topic and warehouse sink
strata streams                                     # which services a Kafka topic joins
strata branches smart_allocation                   # what runs only when a config value is set
strata environments                                # every environment, and what each runs
strata deploy rider-performance                    # one app's variables, across environments
strata env KAFKA_BROKERS                           # what a variable is set to, wherever it is
strata env-diff dev production                     # which apps are on in one and not the other
strata dispatch                                    # read config VALUES that name a route
strata catalog                                     # read schema, settling ambiguous columns
strata status                                      # what is indexed, and how stale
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
strata ticket PIDGE-14358          # finds the worktrees by branch name
strata impact PIDGE-14358          # what this change adds to or removes from the estate
strata blast orders.status --ticket PIDGE-14358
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

## What people know: notes

The graph says what the code does. It cannot say what somebody decided — that a negative tip
is how surge gets cancelled, that a column is deprecated but still written for one consumer,
that a service must never be called during settlement. That knowledge lives in heads and chat
threads until it doesn't.

`strata-notes.yml` sits beside `graph.yml` and is owned by the team, not the tool:

```bash
strata note table:pricing_rules "A NEGATIVE tip cancels surge — the sign is the mechanism."   --tags pricing,gotcha --by rohit
strata notes          # read them back, with whatever each is attached to
```

How it evolves and syncs — three rules, all mechanical:

- **The file is the truth and git is the sync.** Notes are YAML in a repo you choose
  (`notes:` in graph.yml points anywhere), so review, history, blame and merge are the ones
  you already have. Two people editing notes resolve it the way they resolve any other file.
- **Every build re-attaches every note by its key** (`table:`, `column:`, `repo:`, `symbol:`,
  `endpoint:`, `topic:`). The graph is rebuilt from scratch; the notes never are.
- **A note whose key no longer matches is reported, never dropped.** A rename orphans the
  note exactly when it matters most; `strata notes` and every build print the orphans first.

Notes surface everywhere the thing does: at the top of its page in the UI, as `Note` nodes in
Cypher (`MATCH (n:Note)-[:ABOUT_TABLE]->(t) WHERE n.note CONTAINS "surge" RETURN t.name`),
and in MCP answers — so an agent reads the decision before it re-derives the opposite.

With ticket graphs the two compose: the overlay changes what the code says, the notes still
say what people know, and `strata blast --ticket X` answers with both. A note written during
a ticket lands in the same file through the same command, and ships with the ticket's PR like
any other reviewed change.

## Use it from Claude

`init` writes three skills into `.claude/skills/` and an `.mcp.json`, generated **from your
index** so every repo and table named in them exists and every command can be run as printed.

| Skill | Fires when |
|---|---|
| `data-impact` | before editing, renaming or dropping a table or column |
| `symbol-impact` | before changing a function signature or deleting a function |
| `service-api-impact` | before changing or removing an HTTP route |
| `data-lineage` | where a table's rows come from, or what feeds the warehouse |
| `ticket-graph` | working on a branch that touches database access |
| `cross-repo-search` | a search in one repository came up empty |

The MCP server exposes fifteen tools shaped as questions rather than a query language — an agent
handed nodes and edges spends its first turns learning the schema, and a wrong guess looks
exactly like a real result. Freshness and blind spots are in the **text** of every reply, not in
a field a caller has to think to read.

```bash
strata skills       # regenerate after a rebuild, and print the register command
```

Register it at **user scope**, not project scope:

```bash
claude mcp add --scope user strata -- node /path/to/strata/dist/cli.js mcp --config /path/to/graph.yml
```

Without `--scope user` the server exists only inside the strata directory itself — backwards
for a cross-repo index, which is wanted precisely when you are working somewhere else. Project
scope also registers as "pending approval" and silently does nothing until someone notices the
prompt.

## Keeping it current

```bash
strata build --fetch
```

That is the whole sync story — idempotent, so run it from a cron, a post-merge hook, or by hand.
`--fetch` only updates remote-tracking refs: it never touches a working tree, a local branch, or
anything uncommitted, so it is safe against a clone somebody is working in.

A full build over 29 repos and 42 branches — 58k data facts, 151k symbols, 239k edges, 4k
endpoints — takes **17–28 seconds** offline, or ~4 minutes with
`--fetch` (almost all network), and peaks around 320MB of memory. It is cheap because blobs
are content-addressed: a file identical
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
wrong ones. `strata check` exits non-zero when one stops holding.

### The service graph, and what it cannot see

An outbound call is linked to an endpoint only when the match is **unique**. Two strengths are
recorded and labelled: `env-var-and-path` (the call names a base-URL variable mapped to a
service in `graph.yml`, plus a path that service serves) and `path-only` (no usable variable,
but exactly one service in the estate serves that route).

Three things are counted and never guessed at:

- **URLs built at runtime.** A base URL configured on a client and a path assembled from
  variables leave nothing a static pass can read. This is about half of all outbound calls.
- **Routes several services serve.** `/health` is everywhere; no edge is recorded.
- **External callers.** Mobile apps, partners and browsers are in no repository here.

`patterns.serviceUrls` in `graph.yml` maps a base-URL variable to the repo that answers it
(`ALLOCATION_SERVICE_URL: allocation`). It is configuration rather than inference because it is
an organisational fact — the variable name is chosen by whoever wrote the deployment, and
nothing in the calling code reveals which service responds.

### Calls through injected clients

`this.alertClient.raise(...)` used to record the bare name `raise`, which five repositories
here define — so it resolved to none of them and the edge was lost. Two declarations fix it,
and both are evidence rather than inference:

- the **declared type** of the receiver (`private readonly alertClient: AlertClient`) qualifies
  the call as `AlertClient.raise`;
- the **import** (`from '@pidge/alert-client'`) decides which class that is when the name is
  used in more than one repository — which it is here: `AlertClient` exists in two.

A qualified name may then resolve ACROSS repositories, because a class lives in exactly one
place and that edge is the one nothing else in the graph can see. A bare name never crosses a
repository: `handler` means nothing outside its own codebase.

### Call resolution is reported honestly

A call site resolves three ways and they are counted separately, because lumping them together
makes an expected number look like a broken index:

- **resolved** — exactly one definition in scope.
- **ambiguous** — the name is defined in several places, so it resolves to **none** of them.
  Guessing one produces a blast radius that is wrong in a way nobody can see. This is the real
  blind spot, and it is printed with every answer.
- **external** — no definition in the repo at all: a library, a builtin, a runtime method.
  Expected, and not a gap.

Python and SQL files contribute symbols but no call edges, and say so through `coverage`. A
half-right call graph is worse than none.

## What it does not do yet

- **Resolve every bare column.** `strata catalog` reads the schema and settles the ones where
  only one named table has the column; where several do, the gap stays a gap. Configure
  `datastores:` with a `urlEnv` (and `userEnv`/`passwordEnv` when credentials are separate).
  Only `information_schema` / `system.columns` is read — table and column names, never a row.
  `strata dispatch` is the one exception: it reads DISTINCT values from columns whose NAME
  says they hold a route (`url`, `path`, `callback_url`…), capped at 200 per column, to turn
  a config row into an edge to the endpoint it names. Read-only, and dev-only by default.

  **What protects the database.** Every statement is checked before it is sent: it must be a
  single `SELECT` against a catalog table, with no chaining, no `SELECT … INTO`, and no write
  verb. The session is read-only on the SERVER too (`BEGIN READ ONLY` on Postgres, `readonly=1`
  on ClickHouse), so the guarantee does not rest on this code being correct. Statements time
  out at 15s, each datastore at 60s, connections at 10s; ClickHouse runs at `priority=10` with
  `max_threads=1`; Mongo reads a secondary, one connection, at most 100 documents in natural
  order. Datastores marked `env: prod` are **skipped** unless `--allow-prod` is passed — a
  schema barely differs between environments, so the value of reading production is small and
  the cost of being wrong about it is not.
- **Decide what a condition MEANS.** `strata branches <field>` shows which calls a guard
  protects and quotes the guard, but whether `!cfg.disabled` means the feature is on depends on
  the data. The condition is shown, never interpreted.
- **Resolve a call whose receiver has no declared type.** Plain JavaScript and `any` leave
  nothing to qualify the call with. Where the receiver was imported, the import names the
  package and the call is recorded as external; where it was not, the call is matched against
  the one local function of that name, and the answer SAYS that it reached the target by a
  bare name rather than by a call site that names it. Those are counted apart from genuine
  ambiguity, because they are a different fact.
- **Evaluate a template it cannot be exact about.** The deployment layer reads a values
  reference, a `default`, a `coalesce`, a `printf` and a `range` block. A `ternary`, a
  comparison or a function it does not model is reported unresolved with the values path it
  wanted — never rendered to a plausible string.
- **Know which branch a cluster really syncs from.** It reads the `targetRevision` the deploy
  repository declares and warns when that is not the branch the index read. It cannot tell
  you whether the declaration is current; that is the kind of thing only a person knows.
- **Resolve an alias declared in another FILE.** One assembled from several fragments of the
  same file is resolved; one whose `FROM` clause lives in an imported constant is still a gap.

Each is a planned phase, not an oversight. Nothing in the index is invented to cover them.

## Development

```bash
npm install
npm run check      # typecheck + tests
```
