import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSymbols } from "../src/symbols.js";
import { extractSql } from "../src/extract.js";

/**
 * Languages read without a compiler.
 *
 * The claim for these is narrow and has to stay true: the classes, functions and methods a
 * file declares, with the line range each covers — enough to attribute a SQL statement to the
 * method that runs it. No call graph, because a half-right one reports a blast radius that is
 * confidently incomplete.
 */

const shapes: Array<{ lang: string; file: string; src: string; want: string[]; tables: string[] }> = [
  {
    lang: "Java", file: "RiderRepository.java",
    src: `@Repository
public class RiderRepository {
    public List<Rider> findActive(int networkId) {
        return jdbc.query("SELECT r.id, r.name FROM riders r WHERE r.network_id = ?");
    }

    public void markOffline(int riderId) {
        jdbc.update("UPDATE rider_attendances SET logout_time_real = now() WHERE rider_id = ?");
    }
}`,
    want: ["class:RiderRepository", "method:RiderRepository.findActive", "method:RiderRepository.markOffline"],
    tables: ["rider_attendances", "riders"],
  },
  {
    lang: "Go", file: "store.go",
    src: `type OrderStore struct {
	db *sql.DB
}

func (s *OrderStore) ByID(id string) (*Order, error) {
	return s.db.QueryRow("SELECT id, sku, qty FROM orders WHERE id = $1")
}

func NewOrderStore(db *sql.DB) *OrderStore {
	return &OrderStore{db: db}
}`,
    // A Go method is not nested in its type; the receiver is what makes the name searchable.
    want: ["class:OrderStore", "method:OrderStore.ByID", "function:NewOrderStore"],
    tables: ["orders"],
  },
  {
    lang: "C#", file: "RiderRepository.cs",
    src: `public class RiderRepository
{
    public async Task<List<Rider>> FindActiveAsync(int networkId)
    {
        return await _db.QueryAsync<Rider>("SELECT id, name FROM riders WHERE network_id = @n");
    }
}`,
    // The brace is on the next line, which is the convention this language is written in.
    want: ["class:RiderRepository", "method:RiderRepository.FindActiveAsync"],
    tables: ["riders"],
  },
  {
    lang: "Ruby", file: "rider.rb",
    src: `class RiderRepository
  def find_active(network_id)
    conn.execute("SELECT id, name FROM riders WHERE network_id = 1")
  end

  def mark_offline(rider_id)
    conn.execute("UPDATE rider_attendances SET logout_time_real = now() WHERE rider_id = 1")
  end
end`,
    want: ["class:RiderRepository", "method:RiderRepository.find_active", "method:RiderRepository.mark_offline"],
    tables: ["rider_attendances", "riders"],
  },
  {
    lang: "Kotlin", file: "repo.kt",
    src: `class RiderRepository(private val db: Database) {
    fun findActive(networkId: Int): List<Rider> {
        return db.query("SELECT id, name FROM riders WHERE network_id = ?")
    }

    suspend fun markOffline(riderId: Int) {
        db.exec("UPDATE rider_attendances SET logout_time_real = now() WHERE rider_id = ?")
    }
}`,
    want: ["class:RiderRepository", "method:RiderRepository.findActive", "method:RiderRepository.markOffline"],
    tables: ["rider_attendances", "riders"],
  },
  {
    lang: "PHP", file: "Repo.php",
    src: `<?php
class RiderRepository
{
    public function findActive($networkId)
    {
        return $this->db->query("SELECT id, name FROM riders WHERE network_id = ?");
    }
}`,
    want: ["class:RiderRepository", "method:RiderRepository.findActive"],
    tables: ["riders"],
  },
  {
    lang: "Rust", file: "repo.rs",
    src: `pub struct RiderRepository {
    pool: PgPool,
}

impl RiderRepository {
    pub async fn find_active(&self, network_id: i32) -> Vec<Rider> {
        sqlx::query("SELECT id, name FROM riders WHERE network_id = $1").fetch_all(&self.pool)
    }
}`,
    // `impl X` continues the type; it does not declare a second one.
    want: ["class:RiderRepository", "method:RiderRepository.find_active"],
    tables: ["riders"],
  },
];

for (const s of shapes) {
  test(`${s.lang}: declarations and the tables inside them`, () => {
    const { nodes } = extractSymbols("svc", "main", "", s.file, s.src);
    assert.deepEqual(nodes.map((n) => `${n.kind}:${n.name}`), s.want);

    // Every declaration covers a real range, so a fact can be attributed to it.
    for (const n of nodes) {
      assert.ok(n.endLine >= n.line, `${n.name} ends before it starts`);
    }

    // The data layer is language-agnostic: SQL travels as text.
    const tables = [...new Set(extractSql(s.src, s.file).hits.map((h) => h.table))].sort();
    assert.deepEqual(tables, s.tables);
  });
}

test("a declaration language produces no call edges, and says so", () => {
  // The claim is declarations only. An empty edge list is the honest shape; a partial call
  // graph would be reported as if it were complete.
  const { edges, calls } = extractSymbols("svc", "main", "", "a.java",
    `public class A { public void go() { helper(); } }`);
  assert.deepEqual(edges, []);
  assert.equal(calls, false);
});

/**
 * The cases a brace counter gets wrong, each one found by review against real-world source.
 *
 * Every one of these produces the same failure if it regresses: a declaration's line range
 * runs past its own body, so the SQL inside the NEXT method is attributed to this one. That
 * is a wrong answer presented with the same confidence as a right one, which is the single
 * thing this tool must not do.
 */
const ranges: Array<{ lang: string; file: string; src: string; want: string[] }> = [
  {
    lang: "Java: a one-line method body does not swallow its siblings",
    file: "SettlementRepository.java",
    // The closing brace is on the same line as the opening one. Counting closes before the
    // declaration spent it on the class, which then ended at line 2 while `size` ran to the
    // end of the file and absorbed markPaid's UPDATE.
    src: `public class SettlementRepository {
    public int size() { return 1; }
    public void markPaid(long payoutId) {
        jdbc.update("UPDATE payouts SET status = 2 WHERE id = ?", payoutId);
    }
}`,
    want: [
      "class:SettlementRepository 1-6",
      "method:SettlementRepository.size 2-2",
      "method:SettlementRepository.markPaid 3-5",
    ],
  },
  {
    lang: "Java: a brace inside a Javadoc is not counted",
    file: "Payouts.java",
    src: `public class Payouts {
    /**
     * Retries when the gateway answers like {@link
     *   RetryPolicy#apply(ctx) { attempt++ }
     */
    public void run() {
        jdbc.update("UPDATE payouts SET status = 1");
    }
}`,
    want: ["class:Payouts 1-9", "method:Payouts.run 6-8"],
  },
  {
    lang: "Java: a closed block comment does not discard the code after it",
    file: "Legacy.java",
    src: `public class Legacy {
    /* kept for the 2019 importer */ public void load() {
        jdbc.query("SELECT id FROM orders");
    }
}`,
    want: ["class:Legacy 1-5", "method:Legacy.load 2-4"],
  },
  {
    lang: "Java: a text block holding a brace is a string, not code",
    file: "Report.java",
    src: `public class Report {
    static final String TPL = """
        { "shape": { "rows": [] }
        """;
    public void emit() {
        jdbc.query("SELECT id FROM orders");
    }
}`,
    want: ["class:Report 1-8", "method:Report.emit 5-7"],
  },
  {
    lang: "Kotlin: an expression body declares no block",
    file: "Repo.kt",
    src: `class Repo {
    fun size() = items.count()
    fun load() {
        db.query("SELECT id FROM riders")
    }
}`,
    want: ["class:Repo 1-6", "method:Repo.size 2-2", "method:Repo.load 3-5"],
  },
  {
    lang: "C#: a verbatim string is not escaped by a backslash",
    file: "Store.cs",
    src: `public class Store
{
    const string Root = @"C:\\data\\{raw}";
    public void Load()
    {
        Db.Query("SELECT id FROM orders");
    }
}`,
    want: ["class:Store 1-8", "method:Store.Load 4-7"],
  },
  {
    lang: "Go: a raw string spanning lines is not code",
    file: "store.go",
    src: `type Store struct {
	db *sql.DB
}

func (s *Store) Load() error {
	const q = ` + "`" + `
      { not code }
` + "`" + `
	_, err := s.db.Query("SELECT id FROM riders")
	return err
}`,
    want: ["class:Store 1-3", "method:Store.Load 5-11"],
  },
  {
    lang: "Rust: a generic impl names its own type",
    file: "repo.rs",
    src: `pub struct Repo<T> { pool: T }

impl<T: Pool> Repo<T> {
    pub fn load(&self) {
        sqlx::query("SELECT id FROM riders");
    }
}`,
    want: ["class:Repo 1-1", "method:Repo.load 4-6"],
  },
  {
    lang: "Rust: a trait impl names the type, not the trait",
    file: "disp.rs",
    src: `pub struct Repo { n: i32 }

impl Display for Repo {
    fn fmt(&self) {
        println!("x");
    }
}`,
    want: ["class:Repo 1-1", "method:Repo.fmt 4-6"],
  },
  {
    lang: "PHP: a heredoc holding braces is a string",
    file: "Repo.php",
    src: `<?php
class Repo {
    public function tpl() {
        return <<<EOT
          { "a": { "b": 1 }
        EOT;
    }
    public function load() {
        $this->db->query("SELECT id FROM orders");
    }
}`,
    want: ["class:Repo 2-11", "method:Repo.tpl 3-7", "method:Repo.load 8-10"],
  },
  {
    lang: "Ruby: a one-line def closes on its own line",
    file: "repo.rb",
    src: `class Repo
  def short; end
  def load
    db.query("SELECT id FROM riders")
  end
end`,
    want: ["class:Repo 1-6", "method:Repo.short 2-2", "method:Repo.load 3-5"],
  },
  {
    lang: "Ruby: a do-block's end does not close the method",
    file: "each.rb",
    src: `class Foo
  def bar
    [1, 2].each do |x|
      puts x
    end
    db.query("SELECT id FROM orders")
  end
end`,
    want: ["class:Foo 1-8", "method:Foo.bar 2-7"],
  },
  {
    lang: "Ruby: an if/end inside a method does not close it",
    file: "guard.rb",
    src: `class Guard
  def check(n)
    if n > 1
      log(n)
    end
    db.query("SELECT id FROM riders")
  end
end`,
    want: ["class:Guard 1-8", "method:Guard.check 2-7"],
  },
  {
    lang: "Ruby: =begin comments are not code",
    file: "doc.rb",
    src: `class Doc
=begin
  def not_a_method
=end
  def real
    db.query("SELECT id FROM orders")
  end
end`,
    want: ["class:Doc 1-8", "method:Doc.real 5-7"],
  },
];

for (const r of ranges) {
  test(`range — ${r.lang}`, () => {
    const { nodes } = extractSymbols("svc", "main", "", r.file, r.src);
    assert.deepEqual(nodes.map((n) => `${n.kind}:${n.name} ${n.line}-${n.endLine}`), r.want);
  });
}

test("a SQL statement lands in the method that runs it, not the one before", () => {
  // The whole point of the line ranges. If `size` ran long, the UPDATE would be reported as
  // happening in `size`, and a reader asking "what writes to payouts" gets the wrong answer.
  const src = `public class Repo {
    public int size() { return 1; }
    public void markPaid(long id) {
        jdbc.update("UPDATE payouts SET status = 2 WHERE id = ?", id);
    }
}`;
  const { nodes } = extractSymbols("svc", "main", "", "Repo.java", src);
  const hit = extractSql(src, "Repo.java").hits.find((h) => h.table === "payouts");
  assert.ok(hit, "the UPDATE was not found at all");
  const owner = nodes
    .filter((n) => n.kind !== "class" && n.line <= hit.line && n.endLine >= hit.line)
    .sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line))[0];
  assert.equal(owner?.name, "Repo.markPaid");
});

/**
 * Languages an organisation other than this one would bring.
 *
 * Each claims declarations only, and each has to attribute SQL to the right function — the
 * whole reason the layer exists. A language indexed as nothing is indistinguishable from a
 * repository that contains nothing, which is the failure that looks most like success.
 */
const others: Array<{ lang: string; file: string; src: string; want: string[]; tables: string[] }> = [
  {
    lang: "C++", file: "OrderStore.cpp",
    src: `#include <string>

class OrderStore {
public:
    int byId(int id) {
        return db.query("SELECT id, sku FROM orders WHERE id = ?");
    }

    void markPaid(int id) {
        db.exec("UPDATE orders SET paid = 1 WHERE id = ?");
    }
};`,
    want: ["class:OrderStore 3-12", "method:OrderStore.byId 5-7", "method:OrderStore.markPaid 9-11"],
    tables: ["orders"],
  },
  {
    lang: "Swift", file: "OrderStore.swift",
    src: `final class OrderStore {
    func byId(_ id: Int) -> Order? {
        return db.query("SELECT id, sku FROM orders WHERE id = ?")
    }
}`,
    want: ["class:OrderStore 1-5", "method:OrderStore.byId 2-4"],
    tables: ["orders"],
  },
  {
    lang: "Dart", file: "order_store.dart",
    src: `class OrderStore {
  Future<Order> byId(int id) async {
    return db.query("SELECT id, sku FROM orders WHERE id = ?");
  }
}`,
    want: ["class:OrderStore 1-5", "method:OrderStore.byId 2-4"],
    tables: ["orders"],
  },
  {
    lang: "Groovy", file: "OrderStore.groovy",
    src: `class OrderStore {
    def byId(int id) {
        sql.rows("SELECT id, sku FROM orders WHERE id = ?")
    }
}`,
    want: ["class:OrderStore 1-5", "method:OrderStore.byId 2-4"],
    tables: ["orders"],
  },
  {
    lang: "Elixir", file: "order_store.ex",
    src: `defmodule OrderStore do
  def by_id(id) do
    Repo.query("SELECT id, sku FROM orders WHERE id = $1", [id])
  end

  defp secret do
    :ok
  end
end`,
    want: ["class:OrderStore 1-9", "method:OrderStore.by_id 2-4", "method:OrderStore.secret 6-8"],
    tables: ["orders"],
  },
  {
    lang: "Lua", file: "store.lua",
    src: `local function byId(id)
  return db:query("SELECT id, sku FROM orders WHERE id = ?")
end`,
    want: ["function:byId 1-3"],
    tables: ["orders"],
  },
  {
    lang: "Perl", file: "Store.pm",
    src: `package Store;

sub by_id {
    my ($id) = @_;
    return $dbh->selectrow_hashref("SELECT id, sku FROM orders WHERE id = ?");
}

1;`,
    want: ["class:Store 1-8", "method:Store.by_id 3-6"],
    tables: ["orders"],
  },
  {
    lang: "Shell", file: "backfill.sh",
    src: `#!/bin/bash

backfill() {
  psql "$PG_URL" -c "UPDATE orders SET backfilled = true WHERE id > 0"
}

backfill`,
    want: ["function:backfill 3-5"],
    tables: ["orders"],
  },
];

for (const o of others) {
  test(`${o.lang}: declarations, ranges, and the tables inside them`, () => {
    const { nodes, calls } = extractSymbols("svc", "main", "", o.file, o.src);
    assert.deepEqual(nodes.map((n) => `${n.kind}:${n.name} ${n.line}-${n.endLine}`), o.want);
    // Declarations only: a half-right call graph is worse than an honest absence.
    assert.equal(calls, false);
    const tables = [...new Set(extractSql(o.src, o.file).hits.map((h) => h.table))].sort();
    assert.deepEqual(tables, o.tables);
  });
}
