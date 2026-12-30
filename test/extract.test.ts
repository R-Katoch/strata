import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSql, cteProjections, extractDefinitions } from "../src/extract.js";
import { parseKey } from "../src/notes.js";
import { impliedTables } from "../src/build.js";

/**
 * Every test here is a bug this extractor actually had against the Pidge estate, not a
 * hypothetical. The comment on each says what went wrong, because a regression test whose
 * purpose is forgotten gets deleted the first time it is inconvenient.
 */

/** Columns the extractor attributed to `table`, as a sorted list. */
function cols(src: string, table: string): string[] {
  return [...new Set(extractSql(src, "q.js").hits.filter((h) => h.table === table).map((h) => h.column))].sort();
}
function tables(src: string): string[] {
  return [...new Set(extractSql(src, "q.js").hits.map((h) => h.table))].sort();
}

test("a nested template inside ${} does not swallow the JavaScript after it", () => {
  // The regex scanner paired the INNER closing backtick with the opening of the NEXT literal
  // and returned everything between as one SQL fragment, so `const`, `await` and `new` were
  // reported as unresolved columns — 60k false gaps across the estate.
  const src = [
    "const a = `SELECT id FROM riders WHERE x = ${fn(`inner`)}`;",
    "const unrelated = await thing.create({ raw: true });",
    "const b = `SELECT name FROM orders o WHERE o.id = 1`;",
  ].join("\n");
  const t = tables(src);
  assert.deepEqual(t, ["orders", "riders"]);
  for (const bad of ["const", "await", "new", "raw"]) {
    assert.ok(!extractSql(src, "q.js").hits.some((h) => h.column === bad), `${bad} leaked in as a column`);
  }
});

test("a quote inside a comment does not open a runaway string", () => {
  const src = [
    "// we don't do this any more",
    "const q = `SELECT rider_id FROM rider_attendances ra WHERE ra.shift_id = 1`;",
  ].join("\n");
  assert.deepEqual(tables(src), ["rider_attendances"]);
});

test("a CTE name is not a table, and its columns are not invented", () => {
  // `WITH ft AS (…) … FROM ft` produced a table called `ft` with columns nobody could find.
  const src = "const s = `with ft as ( select trip_id from trips t ) select ft.trip_id from ft`;";
  assert.ok(!tables(src).includes("ft"), "the CTE became a table");
  assert.ok(tables(src).includes("trips"));
});

test("an undeclared qualifier is a gap, never an invented table", () => {
  const src = "const s = `SELECT zz.something FROM riders r WHERE r.id = 1`;";
  const out = extractSql(src, "q.js");
  assert.ok(!out.hits.some((h) => h.table === "zz"), "invented a table from an unknown alias");
  assert.ok(out.unsure.some((u) => u.why.includes("zz")), "the unresolved qualifier was not recorded");
});

test("a function call is not a column", () => {
  // `lpad(...)`, `floor(...)` — checked positionally, since every dialect adds its own.
  const src = "const s = `SELECT lpad(r.code, 4) FROM riders r WHERE floor(r.score) > 1`;";
  assert.deepEqual(cols(src, "riders"), ["code", "score"]);
});

test("a string literal inside the SQL is a value, not schema", () => {
  // `to_char(t, 'YYYY-MM-DD HH24')` was read as the columns yyyy, mm, dd, hh24.
  const src = "const s = `SELECT to_char(r.created_at, 'YYYY-MM-DD HH24') FROM riders r`;";
  assert.deepEqual(cols(src, "riders"), ["created_at"]);
});

test("a bind parameter is not a column", () => {
  const src = "const s = `SELECT r.id FROM riders r WHERE r.id = :riderId AND r.zone = $1`;";
  assert.deepEqual(cols(src, "riders"), ["id", "zone"]);
});

test("the real getTotalLoginTime query resolves the columns that matter", () => {
  // The query the PIDGE-15817 investigation turned on. EXTRACT(EPOCH FROM …) used to cut the
  // SELECT clause short and lose both *_time_real columns — the only two that mattered.
  const src = "const q = `SELECT SUM(EXTRACT(EPOCH FROM (ra.logout_time_real - ra.login_time_real)))" +
    " FROM rider_attendances ra WHERE ra.rider_id = :riderId AND ra.shift_id = :shiftId" +
    " AND ra.login_time_real IS NOT NULL`;";
  const c = cols(src, "rider_attendances");
  for (const want of ["login_time_real", "logout_time_real", "rider_id", "shift_id"]) {
    assert.ok(c.includes(want), `missing ${want} (got ${c.join(", ")})`);
  }
});

test("a CTE body and a subquery are read, not skipped", () => {
  // Clause scanning used to take only the FIRST top-level `select`/`where`, so everything
  // inside `WITH … AS ( … )` or a subquery contributed nothing. Most reporting SQL here is
  // CTEs, so that was the majority of the estate's queries.
  const src = "const s = `with ft as ( select t.trip_id from trips t where t.failed_reason is not null )" +
    " select r.name from riders r where r.id in ( select o.rider_id from orders o where o.status = 2 )`;";
  const got = extractSql(src, "q.js").hits.map((h) => `${h.table}.${h.column}`);
  for (const want of ["trips.trip_id", "trips.failed_reason", "riders.name", "riders.id",
                      "orders.rider_id", "orders.status"]) {
    assert.ok(got.includes(want), `missing ${want} (got ${[...new Set(got)].sort().join(", ")})`);
  }
});

test("a subquery's WHERE does not leak into the outer query", () => {
  const src = "const s = `select r.name from riders r where r.id in ( select o.rider_id from orders o where o.status = 2 )`;";
  const o = extractSql(src, "q.js");
  assert.ok(!o.hits.some((h) => h.table === "riders" && h.column === "status"), "status leaked onto riders");
  assert.ok(!o.hits.some((h) => h.table === "orders" && h.column === "name"), "name leaked onto orders");
});

test("each fact reports the line it is actually on, not where the query opened", () => {
  // Every fact in a multi-line template used to carry the template's opening line. In a
  // sixty-line report query that makes "open the evidence" point at a backtick, which defeats
  // the only guarantee that lets a reader check an answer.
  const src = [
    "const q = `",                              // 1
    "  SELECT ra.login_time_real,",             // 2
    "         ra.logout_time_real AS out",      // 3
    "  FROM rider_attendances ra",              // 4
    "  WHERE ra.rider_id = ${id}",              // 5
    "    AND ra.status = 'ACTIVE'",             // 6
    "`;",
  ].join("\n");
  const at = (col: string) => extractSql(src, "q.js").hits.find((h) => h.column === col)?.line;
  assert.equal(at("login_time_real"), 2);
  assert.equal(at("logout_time_real"), 3);
  assert.equal(at("rider_id"), 5);
  assert.equal(at("status"), 6);
});

test("an interpolated table name does not make its alias the table", () => {
  // `FROM ${TT.flatTrips} ft` — blanking the interpolation with SPACES let `FROM` match
  // straight through to `ft`, inventing a table named after the alias. The fill has to be a
  // character an identifier cannot contain.
  const src = "const q = `SELECT ft.trip_id FROM ${TT.flatTrips} ft WHERE ft.id = 1`;";
  const out = extractSql(src, "q.js");
  assert.ok(!out.hits.some((h) => h.table === "ft"), `invented a table from an alias: ${
    out.hits.map((h) => h.table).join(", ")}`);
  // And it is reported as a runtime-chosen table rather than silently dropped.
  assert.ok(out.unsure.some((u) => u.why.includes("interpolated at runtime")),
    "an interpolated table name was not recorded as a gap");
});

test("a quoted literal is blanked without shifting the lines after it", () => {
  const src = [
    "const q = `",
    "  SELECT ra.name FROM riders ra",
    "  WHERE ra.label = 'multi word literal'",
    "    AND ra.status = 2",
    "`;",
  ].join("\n");
  assert.equal(extractSql(src, "q.js").hits.find((h) => h.column === "status")?.line, 4);
});

test("a generated statement cannot dominate the index", () => {
  // A 20,000-column SELECT in one file produced 20,001 facts — more than a third of a real
  // estate's. The index is then about a file nobody wrote, and every "N sites" count is
  // distorted by it.
  const cols = Array.from({ length: 5000 }, (_, i) => `r.c${i}`).join(", ");
  const out = extractSql(`const q = \`SELECT ${cols} FROM riders r\`;`, "q.js");
  assert.ok(out.hits.length <= 400, `${out.hits.length} facts from one statement`);
  // Capped, never silently truncated: the reader has to know the list is partial.
  assert.ok(out.unsure.some((u) => u.why.includes("generated")),
    "the cap was applied without reporting it");
});

test("an ordinary query is nowhere near the cap", () => {
  // A cap that bites real code would quietly lose facts, which is worse than the problem.
  const src = "const q = `SELECT ra.rider_id, ra.shift_id, ra.login_time_real, ra.status " +
    "FROM rider_attendances ra WHERE ra.business_id = 1 AND ra.deleted_at IS NULL " +
    "ORDER BY ra.created_at`;";
  const out = extractSql(src, "q.js");
  assert.ok(out.hits.length > 0 && out.hits.length < 400);
  assert.ok(!out.unsure.some((u) => u.why.includes("generated")), "a normal query hit the cap");
});

test("a brace inside an interpolation does not end the template", () => {
  // Counting only `${` as an opener and every `}` as a closer meant the brace ending an
  // arrow-function body closed the interpolation early. The next backtick was then read as
  // the end of the outer template, inverting backtick parity for the rest of the file — so a
  // later, perfectly ordinary query could be swallowed or never seen.
  const src =
    "const sql = `SELECT * FROM orders WHERE id IN (${ids.map(i => { return i; }).join(',') + `X`})`;\n" +
    "const other = `SELECT * FROM riders WHERE status = 'active'`;\n";
  const tables = new Set(extractSql(src, "q.js").hits.map((h) => h.table));
  assert.ok(tables.has("orders"), "the interpolated query was lost");
  assert.ok(tables.has("riders"), "the query AFTER the interpolated one was lost");
});

test("a quoted value cannot register as a common table expression", () => {
  // The CTE pre-pass read raw fragment text, so a string that merely looked like `x as (` put
  // that name on the file-wide CTE list and every real query against that table was dropped —
  // silently, with no gap recorded.
  const src =
    "const sql1 = `SELECT * FROM orders WHERE note = 'label as (nested value)'`;\n" +
    "const sql2 = `SELECT * FROM label`;\n";
  const tables = new Set(extractSql(src, "q.js").hits.map((h) => h.table));
  assert.ok(tables.has("label"), "a real table was dropped by the CTE heuristic");
  assert.ok(tables.has("orders"));
});

test("a real common table expression is still not counted as a table", () => {
  const src = "const q = `WITH recent AS (SELECT id FROM orders) SELECT id FROM recent`;";
  const tables = new Set(extractSql(src, "q.js").hits.map((h) => h.table));
  assert.ok(tables.has("orders"));
  assert.ok(!tables.has("recent"), "the CTE was reported as a table");
});

test("a .sql file is read as SQL, not hunted for string literals", () => {
  // extractSql finds SQL inside JS string literals, so a plain .sql file yielded nothing at
  // all — and nothing marked it unread either. A repo of reporting scripts looked indexed
  // while every column fact in it was missing.
  const src = [
    "-- daily report; do not drop",
    "SELECT o.id, c.email",
    "  FROM orders o JOIN customers c ON c.id = o.customer_id",
    " WHERE o.status = 'open;pending';",
    "",
    "UPDATE stock SET on_hand = 0 WHERE sku = 'X';",
  ].join("\n");
  const { hits } = extractSql(src, "report.sql");
  const tables = new Set(hits.map((h) => h.table));
  assert.deepEqual([...tables].sort(), ["customers", "orders", "stock"]);
  // A semicolon inside a comment or a quoted value must not end a statement.
  assert.ok(hits.some((h) => h.table === "orders" && h.column === "status"),
    "the statement was split at the semicolon inside the quoted value");
  assert.ok(hits.some((h) => h.table === "stock" && h.kind === "WRITES"));
  // The same text in a .js file is not SQL at the top level and must stay empty.
  assert.equal(extractSql(src, "report.js").hits.length, 0);
});

test("a statement preceded by a comment reports its own line", () => {
  // trimStart() stops at a leading `-- comment`, because a comment is not whitespace — so a
  // documented statement was reported at the line of the comment above it.
  const src = "SELECT 1;\n-- a documenting comment\nSELECT o.id FROM orders o;\n";
  const hit = extractSql(src, "x.sql").hits.find((h) => h.table === "orders");
  assert.equal(hit?.line, 3, "reported the comment's line instead of the statement's");
});

test("a dollar-quoted body is read as its own SQL, without shredding the file", () => {
  // Two eras of this test. First the body's semicolons shredded statement splitting, so
  // bodies were blanked — which then silently discarded the most real SQL a migration has.
  // Now the body is its OWN fragment: its facts are kept, the outer file still splits
  // cleanly, and the statement after the function is still found.
  const src = [
    "CREATE FUNCTION f() RETURNS int AS $$",
    "BEGIN",
    "  SELECT id FROM rider_shifts;",
    "END;",
    "$$ LANGUAGE plpgsql;",
    "",
    "SELECT id FROM orders;",
  ].join("\n");
  const hits = extractSql(src, "fn.sql").hits;
  const tables = new Set(hits.map((h) => h.table));
  assert.ok(tables.has("rider_shifts"), "the body's own read was discarded");
  assert.ok(tables.has("orders"), "the real statement after the function was lost");
  // The body's fact points INTO the body, not at the CREATE line.
  const inBody = hits.find((h) => h.table === "rider_shifts");
  assert.equal(inBody?.line, 3);
});

test("an alias declared in another fragment of the same file still resolves", () => {
  // Half the reporting queries in this estate are assembled from constants: one holds the
  // FROM clause, another uses its alias. The alias IS written down — just not in the same
  // string — and reporting it unresolved lost the column every time.
  const src = [
    "const JOINS = `FROM flat_trips ft JOIN trip_legs tl ON tl.trip_id = ft.trip_id`;",
    "const Q = `SELECT ft.distance, r.name FROM riders r WHERE ft.rider_id = r.id`;",
  ].join("\n");
  const { hits, unsure } = extractSql(src, "report.ts");
  const by = (c: string): string | undefined => hits.find((h) => h.column === c)?.table;
  assert.equal(by("distance"), "flat_trips");
  assert.equal(by("name"), "riders");
  assert.equal(unsure.some((u) => /qualifier `ft`/.test(u.why)), false,
    `still unresolved: ${unsure.map((u) => u.why).join("; ")}`);
});

test("an alias meaning two different tables in one file resolves to neither", () => {
  // Then it genuinely does not say which, and picking one would attribute columns to the
  // wrong table — the thing this extractor exists to avoid.
  const src = [
    "const A = `SELECT t.id FROM trips t JOIN legs l ON l.trip_id = t.id`;",
    "const B = `SELECT t.id FROM tasks t JOIN steps s ON s.task_id = t.id`;",
    "const C = `SELECT t.label FROM labels lb WHERE lb.id = t.label_id`;",
  ].join("\n");
  const { unsure } = extractSql(src, "two.ts");
  assert.equal(unsure.some((u) => /qualifier `t` is not declared/.test(u.why)), true);
});

test("a Sequelize model with no tableName gets the conventional name, if the catalog has it", () => {
  // Two documented conventions, one function: Sequelize snake_cases and pluralises, mongoose
  // lowercases the whole name and pluralises — OrderEntity stores in `orderentities`. The
  // rule alone is never evidence; every candidate is confirmed against the estate or the gap
  // stands.
  assert.deepEqual(impliedTables("RiderShift"),
    ["rider_shifts", "rider_shift", "ridershifts", "ridershift"]);
  assert.deepEqual(impliedTables("OrderEntity"),
    ["order_entities", "order_entity", "orderentities", "orderentity"]);
  assert.deepEqual(impliedTables("billing_plan"), ["billing_plans", "billing_plan"]);
  assert.deepEqual(impliedTables("Address"), ["addresses", "address"]);
  assert.deepEqual(impliedTables("Delivery"), ["deliveries", "delivery"]);
  assert.deepEqual(impliedTables("HTTPProxy"),
    ["http_proxies", "http_proxy", "httpproxies", "httpproxy"]);
});

test("a column read from a CTE is attributed to the table the CTE selected it from", () => {
  // `ft.km` where `ft` is `SELECT t.distance AS km FROM trips t` is `trips.distance` — which
  // is the table a change would actually touch. "Belongs to whatever the subquery selected"
  // is true and useless: the question is which real table is affected.
  const src = `const Q = \`
    WITH ft AS (SELECT t.trip_id, t.distance AS km FROM trips t)
    SELECT ft.km, ft.trip_id FROM ft WHERE ft.km > 10
  \`;`;
  const { hits, unsure } = extractSql(src, "report.ts");
  const on = (c: string): string | undefined =>
    hits.find((h) => h.column === c && h.table !== "ft")?.table;
  assert.equal(on("distance"), "trips");
  assert.equal(on("trip_id"), "trips");
  assert.equal(unsure.some((u) => /names a subquery/.test(u.why)), false,
    `still unresolved: ${unsure.map((u) => u.why).join("; ")}`);
  // And never as a table called `ft`, which no schema has and no search finds.
  assert.equal(hits.some((h) => h.table === "ft"), false);
});

test("a computed CTE output is not attributed to any table", () => {
  // `sum(d.km) AS total` produces a value no table holds. Recording `total` against `trips`
  // would invent a column, which is worse than leaving the gap.
  const src = `const Q = \`
    WITH agg AS (SELECT d.rider_id, sum(d.km) AS total FROM deliveries d GROUP BY d.rider_id)
    SELECT agg.total, agg.rider_id FROM agg
  \`;`;
  const { hits, unsure } = extractSql(src, "agg.ts");
  assert.equal(hits.some((h) => h.column === "total"), false);
  assert.equal(hits.some((h) => h.table === "deliveries" && h.column === "rider_id"), true);
  assert.equal(unsure.some((u) => /`total`/.test(u.why) && /subquery/.test(u.why)), true,
    "the computed column stays a gap, and says why");
});

test("the same CTE name with two different bodies resolves only what they agree on", () => {
  const src = [
    "const A = `WITH c AS (SELECT t.id, t.name FROM trips t) SELECT c.id FROM c`;",
    "const B = `WITH c AS (SELECT u.id, u.label FROM users u) SELECT c.id, c.name FROM c`;",
  ].join("\n");
  const { hits, unsure } = extractSql(src, "two.ts");
  // Each CTE body genuinely reads its own table, so `trips.id` and `users.id` are real facts.
  // What must NOT happen is the OUTER `c.id` being traced through a body it did not use.
  const traced = hits.filter((h) => /through the subquery/.test(h.evidence) && h.column === "id");
  assert.deepEqual(traced, [], "a CTE name with two bodies settles nothing about its output");
  assert.equal(unsure.some((u) => /names a subquery/.test(u.why)), true);
  // `name` appears in only one body, so it is still settled — disagreement is per column.
  assert.equal(hits.some((h) => /through the subquery/.test(h.evidence)
    && h.table === "trips" && h.column === "name"), true);
});

test("a bare column belongs to the query it sits in, not to the whole statement", () => {
  // A WITH chain is not one query over every table it mentions — it is several, each over
  // its own. Offering all of them as candidates made an unqualified column ambiguous between
  // six tables when the SELECT using it joined two, and SQL itself would have rejected the
  // statement if that were really so.
  const src = [
    "const Q = `WITH recent AS (SELECT t.trip_id, t.rider_id FROM trips t WHERE t.live = 1),",
    "  priced AS (SELECT r.trip_id, p.fare FROM recent r JOIN prices p ON p.trip_id = r.trip_id)",
    "  SELECT fare, name FROM priced JOIN riders rd ON rd.id = priced.trip_id`;",
  ].join("\n");
  const { hits, unsure } = extractSql(src, "report.ts");
  // `name` is only in riders at the outer level; `prices` and `trips` are not candidates.
  assert.equal(hits.find((h) => h.column === "name")?.table, "riders");
  assert.equal(unsure.some((u) => /`name` is not qualified/.test(u.why)), false,
    `name was left ambiguous: ${unsure.map((u) => u.why).join("; ")}`);
  // And the inner levels still resolve against their own tables.
  assert.equal(hits.find((h) => h.column === "live")?.table, "trips");
  assert.equal(hits.find((h) => h.column === "fare" && h.table === "prices")?.table, "prices");
});

test("a bind parameter and a no-argument function are never columns", () => {
  // `WHERE a.type = $owner_type` names a placeholder the driver fills in; `current_date`
  // takes no parentheses to recognise it by. Both were reported as unqualified columns of
  // whichever tables the statement happened to name.
  const src = "const q = `SELECT o.id FROM orders o JOIN riders r ON r.id = o.rider_id "
    + "WHERE o.type = $owner_type AND o.at > current_date AND o.x = :limit`;";
  const { unsure } = extractSql(src, "a.ts");
  for (const bad of ["owner_type", "current_date", "limit"]) {
    assert.equal(unsure.some((u) => u.why.includes("`" + bad + "`")), false,
      `${bad} was read as a column: ${unsure.map((u) => u.why).join("; ")}`);
  }
});

test("an alias for a CTE resolves through what that CTE selected", () => {
  // `FROM filtered_orders fo` — a CTE with an alias. The alias was thrown away with the CTE,
  // so every `fo.x` became an undeclared qualifier: 230 of them from this one alias, while
  // the chain fo → filtered_orders → trips is written down in full.
  const src = [
    "const Q = `WITH filtered_orders AS (SELECT t.trip_id, t.bundle_id FROM trips t WHERE t.live = 1)",
    "  SELECT fo.trip_id, fo.bundle_id FROM filtered_orders fo`;",
  ].join("\n");
  const { hits, unsure } = extractSql(src, "route.ts");
  assert.equal(hits.filter((h) => h.table === "trips" && h.column === "trip_id").length >= 1, true);
  assert.equal(unsure.some((u) => /qualifier `fo`/.test(u.why)), false,
    `fo stayed undeclared: ${unsure.map((u) => u.why).join("; ")}`);
});

test("a column read off a chain of SELECT * CTEs reaches the table it came from", () => {
  // Nothing lists `fare` anywhere; following the stars back says where it came from. This
  // is how every long report in this estate is built, and each link was a gap.
  const src = [
    "const Q = `WITH t2 AS (SELECT p.fare, p.trip_id FROM prices p),",
    "  t3 AS (SELECT t2.* FROM t2),",
    "  t4 AS (SELECT t3.* FROM t3)",
    "  SELECT t4.fare FROM t4`;",
  ].join("\n");
  const { hits, unsure } = extractSql(src, "chain.ts");
  assert.ok(hits.some((h) => h.table === "prices" && h.column === "fare"),
    `fare did not reach prices: ${JSON.stringify(hits.map((h) => h.table + "." + h.column))}`);
  assert.equal(unsure.some((u) => /`fare`/.test(u.why)), false);
});

test("a star from two places is not followed — that would be a guess about which", () => {
  const src = [
    "const Q = `WITH both AS (SELECT a.*, b.* FROM alpha a JOIN beta b ON b.id = a.id)",
    "  SELECT both.whatever FROM both`;",
  ].join("\n");
  const { hits, unsure } = extractSql(src, "two.ts");
  assert.equal(hits.some((h) => h.column === "whatever"), false);
  assert.equal(unsure.some((u) => /`whatever`/.test(u.why)), true,
    "an unfollowable star must stay a gap, not become an answer");
});

test("an inline derived table is read like the CTE it is", () => {
  // `WITH u AS (…)` and `FROM (…) u` are one construct in two syntaxes. Only the first was
  // read, so short aliases — u, rd, t1 — were the largest remaining blind spot in the reader.
  const sql = "SELECT u.login_time FROM (SELECT a.login_time FROM attendances a) u";
  const got = cteProjections(sql).get("u");
  assert.deepEqual(got?.get("login_time"), { table: "attendances", column: "login_time" });

  // The AS form, and a renaming projection through it.
  const aliased = cteProjections("SELECT t1.amt FROM (SELECT p.amount AS amt FROM payouts p) AS t1");
  assert.deepEqual(aliased.get("t1")?.get("amt"), { table: "payouts", column: "amount" });
});

test("a parenthesised subquery that is not a table is not read as one", () => {
  // `IN (SELECT …)` and `(a = 1)` sit in a WHERE clause, not where a table goes. Reading
  // them as derived tables would invent names the statement never declared.
  const sql = "SELECT x FROM orders WHERE id IN (SELECT order_id FROM items) AND (a = 1)";
  assert.deepEqual([...cteProjections(sql).keys()], []);
});

test("a FROM that belongs to a function is not a FROM clause", () => {
  // `EXTRACT(epoch FROM now() - created_at)` indexed a table called `now`. The keyword is
  // part of EXTRACT's own syntax; the real table is the one the actual FROM clause names,
  // and the arguments are still columns of it.
  const sql = "const q = `SELECT rider_id, extract(epoch from now()-created_at)/3600 AS hrs FROM rider_leaves`";
  const r = extractSql(sql, "x.js");
  assert.deepEqual([...new Set(r.hits.map((h) => h.table))], ["rider_leaves"]);
  assert.ok(r.hits.some((h) => h.column === "created_at"),
    "the argument is still a column of the real table");
  assert.ok(!r.hits.some((h) => h.table === "now"));

  // Same for SUBSTRING(x FROM n FOR m).
  const sub = extractSql("const q = `SELECT substring(name from 1 for 3) AS s FROM riders`", "x.js");
  assert.deepEqual([...new Set(sub.hits.map((h) => h.table))], ["riders"]);
});

test("a scalar subquery in a SELECT list is not a derived table", () => {
  // `(SELECT b.name FROM b) AS owner_name` is a column, not something anyone qualifies a
  // column against. A comma only joins tables after the statement's own FROM.
  const scalar = "SELECT atab.x, (SELECT btab.name FROM btab WHERE btab.id = atab.id) AS owner_name FROM atab";
  assert.deepEqual([...cteProjections(scalar).keys()], []);
  // A comma-joined derived table, which sits after the FROM, is still read.
  assert.deepEqual([...cteProjections("SELECT x FROM atab, (SELECT ctab.y FROM ctab) u").keys()], ["u"]);
});

test("a derived table's alias does not leak into another statement", () => {
  // `u` in two unrelated queries is two subqueries sharing a letter. Pooled file-wide they
  // merged, and `u.bar` in the first query resolved to a table it never mentions.
  const src = `
    const q1 = \`SELECT u.foo FROM (SELECT atab.foo FROM atab) u WHERE u.bar > 1\`
    const q2 = \`SELECT u.bar FROM (SELECT btab.bar FROM btab) u\`
  `;
  const r = extractSql(src, "x.js");
  // Each statement resolves through its OWN subquery...
  assert.deepEqual(r.hits.map((h) => `${h.table}.${h.column}`).sort(),
    ["atab.foo", "btab.bar"]);
  // ...and q1's `u.bar`, which its own subquery never selected, stays a disclosed gap
  // rather than borrowing q2's answer.
  assert.ok(r.unsure.some((u) => /`u` names a subquery/.test(u.why) && /`bar`/.test(u.why)),
    "q1's u.bar must be reported as unresolved, not resolved through q2's u");
});

test("IF NOT EXISTS is not the name of the column it guards", () => {
  // Every idempotent migration in this estate is written this way, so `if` was recorded as a
  // column 184 times — and it showed up in the UI, listed under the table like a real field.
  assert.deepEqual(
    extractDefinitions("ALTER TABLE public.rider_shifts ADD COLUMN IF NOT EXISTS hub_id integer;", "m.sql")
      .map((h) => `${h.table}.${h.column}`),
    ["rider_shifts.hub_id"]);
  assert.deepEqual(
    extractDefinitions("ALTER TABLE IF EXISTS rider_shifts ADD COLUMN IF NOT EXISTS gig_shift_id int;", "m.sql")
      .map((h) => `${h.table}.${h.column}`),
    ["rider_shifts.gig_shift_id"]);
  // The plain form still reads.
  assert.deepEqual(
    extractDefinitions("ALTER TABLE rider_shifts ADD COLUMN fleet_shift_id integer;", "m.sql")
      .map((h) => `${h.table}.${h.column}`),
    ["rider_shifts.fleet_shift_id"]);
});

test("a column whose name is an ordinary SQL word is still a column", () => {
  // The IF NOT EXISTS fix first screened the name against SQL_WORDS, which silently deleted
  // `count`, `date`, `text`, `timestamp`, `age` and `order` — all legal unquoted Postgres
  // identifiers. That is the same failure it was written to stop, spread wider.
  for (const col of ["count", "date", "text", "timestamp", "age", "order", "status"]) {
    assert.deepEqual(
      extractDefinitions(`ALTER TABLE orders ADD COLUMN ${col} integer;`, "m.sql")
        .map((h) => h.column), [col], `${col} was dropped`);
  }
  // What cannot be a column in that position still is not one.
  assert.deepEqual(
    extractDefinitions("ALTER TABLE orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id);", "m.sql")
      .map((h) => h.column).filter((c) => c === "constraint"), []);
});

test("a quoted column name, and every column one ALTER adds", () => {
  // ClickHouse migrations here write backtick-quoted names and add several at once. A
  // bare-identifier pattern could not match a quoted name, so the optional IF NOT EXISTS
  // backtracked and recorded the word "if" — and only ever the first of the columns added.
  const ch = "ALTER TABLE pidge_dwh.demand_orderentities\n"
    + "ADD COLUMN IF NOT EXISTS `customer_detail__address__geohash` Nullable(String) AFTER `customer_detail__address__state`,\n"
    + "ADD COLUMN IF NOT EXISTS `sender_detail__address__geohash` Nullable(String);";
  assert.deepEqual(
    extractDefinitions(ch, "m.sql").map((h) => `${h.table}.${h.column}`),
    ["demand_orderentities.customer_detail__address__geohash",
     "demand_orderentities.sender_detail__address__geohash"]);
});

test("a quoted value in an ALTER is data, not schema", () => {
  // Each of these was verified broken before the fix: a default containing the words "add
  // column" invented a column, a semicolon inside a default truncated the statement and lost
  // every column after it, and a statement with no terminator took the NEXT table's columns.
  assert.deepEqual(
    extractDefinitions("ALTER TABLE orders ADD COLUMN note TEXT DEFAULT 'add column y', ADD COLUMN bar INT;", "m.sql")
      .map((h) => `${h.table}.${h.column}`),
    ["orders.note", "orders.bar"]);
  assert.deepEqual(
    extractDefinitions("ALTER TABLE orders ADD COLUMN note TEXT DEFAULT 'a;b', ADD COLUMN bar INT;", "m.sql")
      .map((h) => `${h.table}.${h.column}`),
    ["orders.note", "orders.bar"]);
  assert.deepEqual(
    extractDefinitions("ALTER TABLE orders ADD COLUMN a INT\nALTER TABLE riders ADD COLUMN b INT;", "m.sql")
      .map((h) => `${h.table}.${h.column}`),
    ["orders.a", "riders.b"]);
});

test("each added column reports its own line", () => {
  // All four columns of a multi-line ALTER used to point at the ALTER's line.
  assert.deepEqual(
    extractDefinitions("ALTER TABLE orders\nADD COLUMN a INT,\nADD COLUMN b INT;", "m.sql")
      .map((h) => `${h.column}:${h.line}`),
    ["a:2", "b:3"]);
});

test("a note is addressable, and a key that is not addressable is refused", () => {
  // The key is what survives a rebuild, so it has to be checked when it is written, not
  // discovered to be meaningless later.
  assert.deepEqual(parseKey("table:rider_shifts"), { kind: "table", subject: "rider_shifts" });
  assert.deepEqual(parseKey("column:rider_shifts.rider_id"),
    { kind: "column", subject: "rider_shifts.rider_id" });
  // `service:` and `repo:` name the same thing from two directions.
  assert.deepEqual(parseKey("service:fulfillment"), { kind: "repo", subject: "fulfillment" });
  assert.equal(parseKey("rider_shifts"), null, "a bare name says nothing about what it is");
  assert.equal(parseKey("wobble:x"), null, "an unknown kind is refused, not assumed");
  assert.equal(parseKey("table:"), null);
});

test("a dollar-quoted body is code, recursed into — not data, blanked away", () => {
  // The UPDATE in a DO block and the SELECTs in a function body are the most real SQL a
  // migration has, and blanking them (to protect statement splitting) silently discarded
  // every fact inside. The same shape test every string faces keeps data values out.
  assert.deepEqual(
    extractSql("CREATE FUNCTION f() RETURNS void AS $$ SELECT balance FROM rider_wallets WHERE rider_id = 1; $$ LANGUAGE sql;", "m.sql")
      .hits.map((h) => `${h.table}.${h.column}`).sort(),
    ["rider_wallets.balance", "rider_wallets.rider_id"]);
  assert.deepEqual(
    extractSql("DO $body$ UPDATE rider_wallets SET balance = 0; $body$;", "m.sql")
      .hits.map((h) => `${h.table}.${h.column}:${h.kind}`),
    ["rider_wallets.balance:WRITES"]);
  // A dollar-quoted VALUE is prose, and prose is not a query.
  assert.deepEqual(
    extractSql("INSERT INTO cfg (v) VALUES ($$just some prose, not a query$$);", "m.sql")
      .hits.filter((h) => h.table !== "cfg"),
    []);
});

test("a knex migration's columns are declared schema", () => {
  const src = `exports.up = (knex) => knex.schema.createTable('payout_schemes', (t) => {
    t.increments('id'); t.string('scheme_name'); t.decimal('surge_amount', 10, 2);
  }).alterTable('riders', (t) => { t.boolean('is_active'); });`;
  const got = extractDefinitions(src, "migrations/20240101_schemes.js")
    .map((h) => `${h.table}.${h.column}`);
  assert.deepEqual(got, ["payout_schemes.id", "payout_schemes.scheme_name",
    "payout_schemes.surge_amount", "riders.is_active"]);
});

test("a mongoose schema's top-level keys are the collection's columns — options are not", () => {
  const src = `const S = new mongoose.Schema({
    order_id: { type: String, index: true },
    delivery_date: Date,
    meta: { nested_thing: String },
  });
  module.exports = mongoose.model("Order", S);`;
  const got = extractDefinitions(src, "models/order.js").map((h) => `${h.table}.${h.column}`);
  assert.deepEqual(got, ["orders.order_id", "orders.delivery_date", "orders.meta"],
    "nested option keys (type/index) and subdocument fields must not become columns");
});

test("the resolver settles gaps from declared schema, the qualifier-is-a-table rule, and sole ownership", async () => {
  const { resolveWithCatalog } = await import("../src/build.js");
  const ev = (text: string) => ({ repo: "r", path: "a.ts", line: 1, text });
  const ix = {
    usages: [
      // the declared schema: knex/mongoose/DDL facts already in the index
      { repo: "r", ref: "m", table: "orders", column: "status", kind: "DEFINES", evidence: ev("t.string('status')") },
      { repo: "r", ref: "m", table: "orders", column: "surge_amount", kind: "DEFINES", evidence: ev("") },
      { repo: "r", ref: "m", table: "riders", column: "phone", kind: "DEFINES", evidence: ev("") },
      { repo: "r", ref: "m", table: "riders", column: "status", kind: "DEFINES", evidence: ev("") },
    ],
    gaps: [
      // 1. undeclared qualifier that IS a table with that column → resolved
      { repo: "r", ref: "m", why: "qualifier `orders` is not declared in this statement",
        column: "status", qualifier: "orders", evidence: ev("orders.status = 'x'") },
      // 2. bare column, statement named two tables, only one declares it → resolved
      { repo: "r", ref: "m", why: "`surge_amount` is not qualified and the statement names 2 tables",
        column: "surge_amount", tables: ["orders", "riders"], evidence: ev("surge_amount > 0") },
      // 3. bare column, no tables named, exactly one owner estate-wide → resolved
      { repo: "r", ref: "m", why: "`phone` is not qualified and the statement names 0 tables",
        column: "phone", tables: [], evidence: ev("where('phone', x)") },
      // 4. bare column owned by two tables, none named → stays a gap, honestly
      { repo: "r", ref: "m", why: "`status` is not qualified and the statement names 0 tables",
        column: "status", tables: [], evidence: ev("where('status', x)") },
    ],
  };
  const n = resolveWithCatalog(ix as never, null);
  assert.equal(n, 3, "three of four gaps have exactly one schema-backed answer");
  assert.equal(ix.gaps.length, 1);
  assert.match(ix.gaps[0].column, /status/);
  const added = ix.usages.filter((u) => u.kind === "FILTERS");
  assert.deepEqual(added.map((u) => `${u.table}.${u.column}`).sort(),
    ["orders.status", "orders.surge_amount", "riders.phone"]);
  for (const u of added) assert.match(u.evidence.text, /attributed|qualifier is the table|only table/,
    "every attribution says on its evidence line how it was made");
});

test("a CTE column the projection cannot trace still carries the body's tables as candidates", () => {
  // `total` is SUM(amount) — no projection map can trace it. But the CTE's body names exactly
  // one table, and that fact rides the gap so the schema resolver can test it.
  const sql = `WITH recent AS (SELECT rider_id, SUM(amount) AS total FROM payouts GROUP BY rider_id)
    SELECT recent.total FROM recent WHERE recent.total > 100;`;
  const r = extractSql(sql, "q.sql");
  const gap = r.unsure.find((u) => /subquery/.test(u.why));
  assert.ok(gap, "the untraceable projected expression is a gap, not a guess");
  assert.equal(gap.column, "total");
  assert.deepEqual(gap.tables, ["payouts"]);
});
