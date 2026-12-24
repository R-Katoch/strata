import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, findsSecret } from "../src/redact.js";

/**
 * The index is meant to be shared — committed, copied, pasted into a review, read by an agent.
 * Every fact carries a snippet of real source, and source sometimes contains a hard-coded
 * credential. One connection string with a password is enough to turn a shareable artefact
 * into a leak, and the person sharing it would have no idea.
 */

test("credentials are removed from a connection string, the shape is kept", () => {
  const out = redact("const q = `postgres://admin:s3cr3tP4ss@db.internal:5432/orders`");
  assert.ok(!out.includes("s3cr3tP4ss"), `the password survived: ${out}`);
  // The host and scheme are the useful half and must stay readable.
  assert.ok(out.includes("db.internal"), "redaction destroyed the useful part");
  assert.ok(out.includes("postgres://"), "the scheme was lost");
});

test("recognised token formats are masked", () => {
  for (const token of [
    "ATATT3xFfGF0abcdefghij", "ghp_abcdefghijklmnop", "github_pat_11ABCDEFG0abcdefgh",
    "xoxb-123456789-abcdefgh", "sk-abcdefghijklmnopqrst", "AKIAIOSFODNN7EXAMPLE",
    "glpat-abcdefghijklmnop",
  ]) {
    const out = redact(`const key = "${token}"`);
    assert.ok(!out.includes(token), `token survived: ${token} -> ${out}`);
  }
});

test("an inline credential keeps its name and loses its value", () => {
  // Knowing a password is set HERE is exactly what a reader needs; the value is not.
  const out = redact(`{ user: 'admin', password: "hunter2000", host: 'db' }`);
  assert.ok(!out.includes("hunter2000"));
  assert.ok(out.includes("password"), "the field name was lost, so the finding is useless");
  assert.ok(out.includes("admin"), "an unrelated value was destroyed");
});

test("a private key block is removed whole", () => {
  const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
  const out = redact(`const k = \`${key}\``);
  assert.ok(!out.includes("MIIEowIBAAKCAQEA"), "key material survived");
});

test("a bearer token in a header is masked", () => {
  const out = redact(`headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6" }`);
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6"));
  assert.ok(out.includes("Authorization"), "the header name should remain");
});

test("ordinary SQL is left exactly as it was", () => {
  // Redaction that mangles normal evidence makes every answer harder to check, which costs
  // more than the leak it prevents.
  for (const sql of [
    "SELECT ra.login_time_real FROM rider_attendances ra WHERE ra.rider_id = :riderId",
    "UPDATE orders SET status = 3 WHERE id = $1",
    "const url = `${process.env.ALLOCATION_SERVICE_URL}/v1/allocate`",
    "postgres://localhost:5432/mydb",
  ]) {
    assert.equal(redact(sql), sql, `ordinary text was altered: ${sql}`);
  }
});

test("findsSecret names what was there, for reporting", () => {
  assert.deepEqual(findsSecret("postgres://u:p@h/db"), ["connection string"]);
  assert.deepEqual(findsSecret("SELECT 1"), []);
  // Repeated calls must not be affected by regex state — a global regex remembers lastIndex.
  const text = `password: "abcdefgh"`;
  assert.deepEqual(findsSecret(text), findsSecret(text), "the check is not idempotent");
});

test("redaction is idempotent", () => {
  // Evidence can pass through more than once; a second pass must not mangle the mask.
  const once = redact(`postgres://u:topsecret@h/db`);
  assert.equal(redact(once), once);
});

test("a password-only connection URL is redacted", () => {
  // Redis, AMQP and Memcached write these as scheme://:password@host. Requiring a non-empty
  // username let every one of them through in plaintext.
  for (const url of [
    "redis://:S3cretPassw0rd@cache.internal:6379/0",
    "amqp://:guestpass@rabbit:5672",
    "memcached://:hunter2@mc:11211",
  ]) {
    const out = redact(url);
    assert.ok(!/S3cretPassw0rd|guestpass|hunter2/.test(out), `secret survived: ${out}`);
    assert.ok(out.includes("«redacted»"));
    assert.ok(findsSecret(url).length > 0, "the secret was not reported either");
  }
});

test("a credential in a URL query string is redacted", () => {
  const out = redact("https://api.example.com/v1?user=bob&api_key=AKIAnotarealkey99&x=1");
  assert.ok(!out.includes("AKIAnotarealkey99"), out);
  // The non-secret parts stay, so the line is still readable as evidence.
  assert.ok(out.includes("user=bob") && out.includes("x=1"));
});
