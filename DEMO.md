# A ten-minute tour

Everything below runs against the **sample estate** — six small repositories in three
languages that `strata demo` writes for you, so there is nothing to configure and nothing to
believe on faith: run the same commands and you get the same output.

```bash
npm i -g $(npm pack git+https://github.com/R-Katoch/strata.git | tail -1)
strata demo
```

`demo` prints the config path it built; every command here takes it via `--config` (or just
run them from the demo directory).

## Which services would feel a change?

```
$ strata blast stock

changing stock would be felt by:
  replenishment          WRITES   9 site(s)  [master]
  inventory-svc          WRITES   3 site(s)  [master]

  currency:
    · replenishment@master indexed at 030b34ed0 — the remote was not checked (offline build)
```

Two things to notice, because they hold for every answer strata gives:

- **Per branch.** A column absent from master may still be live on dev; the answer says which
  branches it saw.
- **The footer is part of the answer.** What the index could not read, and how fresh each
  branch is, ride along on every response — an answer that hides its blind spots is a guess
  wearing a suit.

## Which functions, exactly?

```
$ strata touches stock.on_hand

stock.on_hand is touched by 2 function(s):
  WRITES    inventory-svc/src/holds.js:4            createHold              @master
  FILTERS   replenishment/src/replenish.service.ts:10  ReplenishService.lowStock  @master

  not visible to the index:
    · 2 use(s) of this column sit outside any function the symbol layer could identify
```

File and line on every fact. The "not visible" line is the disclosure rule at work: those two
uses are module-level code, and strata says so rather than attributing them to the nearest
plausible function.

## How do the services connect?

```
$ strata services

1 service-to-service edge(s), most traffic first:
  checkout-api → inventory-svc   1 call(s)  [env-var-and-path]
      POST /v1/holds
```

The call left one repository as a string and arrived in another as a route; no compiler ever
sees that edge. `[env-var-and-path]` says how the match was made — link strength is part of
the fact.

## What runs where?

```
$ strata environments

2 environment(s):
  dev    runs as development  on eu-dev    2 app(s) on, 0 off
  prod   runs as production   on eu-prod   1 app(s) on, 1 off
```

The deploy repository is read like any other: which apps each environment enables, what every
variable resolves to, and `strata env-diff dev prod` for what is on in one and off in the
other.

## Ask it anything: Cypher

```
$ strata graphdb
$ strata cypher "MATCH (s:Symbol)-[t:TOUCHES]->(c:DbColumn) WHERE c.id = 'stock.on_hand' RETURN s.name, t.kind"
```

The whole index projects into an embedded graph database (KuzuDB — no server, no network), so
a question nobody anticipated is a query, not a feature request.

## And for agents

```
$ strata mcp --config <path>/graph.yml
```

Registers ~20 tools (blast radius, callers, lineage, service graph, the team's notes …) over
stdio. Point Claude Code at it:

```json
{ "strata": { "command": "strata", "args": ["mcp", "--config", "/path/graph.yml"] } }
```

## Then your own estate

```bash
strata init      # a resumable wizard: writes graph.yml, finds your repos
strata build     # ten minutes the first time; seconds after (content-addressed cache)
strata ui        # one self-contained graph.html — open it, send it, put it behind a link
```

Everything the demo showed scales up unchanged: same commands, same evidence, same
disclosures — on as many repositories, branches and languages as the estate has.
