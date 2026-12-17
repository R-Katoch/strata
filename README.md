# orggraph

One index of an organisation's code and data — **across every repo, per branch, with evidence.**

A single-repo code graph answers "what calls this function". It cannot answer the question
that actually costs time here: *if I change this column, what breaks, and is that true on
`master` or only on `dev`?* Four services can read one table and none of their graphs know
about the other three.

orggraph answers that. It is a parser and some git plumbing — no model, no tokens, no server.

## What makes an answer trustworthy

Three things, and the third is the one usually missing.

1. **Every fact names the branch it is true on.** `fulfillment` runs `dev_v1` while its
   `dev_v16` is dead. A symbol absent from `master` is not absent from the system.
2. **Every fact carries `repo/path:line`** and the SQL it came from, so it can be checked.
3. **Every answer carries what the index could NOT read.** An empty result is reported as
   "nothing found — and here is why that may be wrong", never as proof of absence. That
   specific mistake is why this exists.

## Use it

```bash
npm install
npm run dev -- build --fetch          # index every repo in graph.yml, at every configured ref
npm run dev -- status                 # what is indexed, and how far behind each branch is
npm run dev -- blast rider_attendances.login_time_real
npm run dev -- where-used rider_shifts.shift_id --ref master
npm run dev -- exists-on demand_orderentities
npm run dev -- diff pidge_backend master dev_v16
npm run dev -- check                  # re-run the golden queries
```

A full build over 24 repos and 32 branches takes about **3 seconds** offline, or ~3 minutes
with `--fetch` (almost all of it network). `--fetch` only updates remote-tracking refs: it
never touches a working tree, a local branch, or anything uncommitted, so it is safe to run
against a clone somebody is working in.

### Keeping it current

`build --fetch` is the whole sync story — it is idempotent, so run it from a cron, a
post-merge hook, or by hand. Nothing incremental to get wrong. The reason it is cheap: blobs
are content-addressed, so a file identical on `master` and `dev_v2` is read and parsed **once**
and tagged with both. Indexing three branches costs barely more than indexing one.

Until it is re-run, every answer says how stale it is rather than pretending.

## Use it from Claude (or any MCP client)

```bash
claude mcp add orggraph -- node --import tsx /path/to/orggraph/src/cli.ts mcp
```

Five tools, shaped as questions rather than a query language — an agent handed nodes and edges
spends its first turns learning the schema, and a wrong guess looks exactly like a real result:

| Tool | Ask it when |
|---|---|
| `orggraph_blast_radius` | planning a schema change — which services feel it |
| `orggraph_where_used` | before editing a column — read the real call sites |
| `orggraph_exists_on` | before saying something is unused |
| `orggraph_ref_diff` | before assuming `master` is the whole story |
| `orggraph_status` | an answer looks wrong, or you are about to trust an empty one |

Freshness and blind spots are in the **text** of every reply, not in a field a caller has to
think to read.

## Configure it

`graph.yml` names the organisation, where the clones are, and the branches that matter per
repo. The branch list is required and has no default for a reason: a single-ref index silently
answers for one branch while the reader assumes it covers the system.

`checks:` holds golden queries — facts already established the hard way. An index degrades
quietly (a parser change, a repo that stopped being fetched) and the symptom is emptier
answers, not obviously wrong ones. `orggraph check` exits non-zero when one stops holding.

## What it does not do yet

- **Resolve bare columns in multi-table statements.** `SELECT rider_id FROM a JOIN b` is
  genuinely ambiguous without the schema; those become gaps rather than guesses. Reading the
  database catalog resolves them, and is the next step.
- **Map workflows that branch on DB values** (an order routing differently when
  `smart_allocation` is on).
- **Follow a trace across a Kafka hop.**

Each is a planned phase, not an oversight. Nothing in the index is invented to cover them.
