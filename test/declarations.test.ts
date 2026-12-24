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
