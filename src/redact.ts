/**
 * Removing secrets from anything the index stores.
 *
 * The index is designed to be shared: committed, copied to a laptop, read by an agent, pasted
 * into a review. Every fact carries a snippet of real source as its evidence, and source
 * sometimes contains a hard-coded credential. One connection string with a password in a SQL
 * template is enough to turn a shareable artefact into a leak — and the person who shares it
 * will have no idea, because the snippet looks like any other.
 *
 * So the evidence is redacted on the way in, not on the way out. A redaction applied at
 * display time protects one surface and misses the file on disk, the JSON output, and the MCP
 * reply. Doing it at extraction means the secret never reaches storage at all.
 *
 * What is NOT attempted: detecting every secret. That is unachievable, and a tool that implies
 * it would be trusted further than it deserves. What this catches is the shapes that are
 * unambiguous — a URL with credentials in it, a recognised token format, a key block, an
 * assignment whose name says it is a secret. Anything else is a judgement call that belongs to
 * a scanner built for the purpose.
 */

/** A replacement that is obviously a replacement, so nobody mistakes it for the real value. */
const MASK = "«redacted»";

interface Rule {
  what: string;
  re: RegExp;
  /** Keeps the useful half — the host of a URL, the name of a variable — and masks the rest. */
  replace: (m: RegExpMatchArray) => string;
}

const RULES: Rule[] = [
  {
    // `postgres://user:password@host/db` — the credentials go, the shape stays readable.
    //
    // The username is allowed to be EMPTY. Redis, AMQP and Memcached conventionally write a
    // password-only URL as `redis://:secret@host`, which is exactly the shape this rule
    // exists to catch; requiring a non-empty username let every one of them through in
    // plaintext, into an index whose whole point is that it can be shared.
    what: "connection string",
    re: /\b([a-z][a-z0-9+.-]*):\/\/([^\s/:@"'`]*):([^\s/@"'`]+)@/gi,
    replace: (m) => `${m[1]}://${m[2]}:${MASK}@`,
  },
  {
    // `?password=hunter2` / `&api_key=...` — a credential in a query string is still a
    // credential, and connection URLs carry them routinely (sslpassword, authToken).
    what: "credential in a URL query",
    re: /([?&](?:password|passwd|pwd|secret|api_?key|access_?token|auth_?token|token|sslpassword)=)([^&\s"'`]+)/gi,
    replace: (m) => `${m[1]}${MASK}`,
  },
  {
    // Recognised token formats. Each prefix is issued by one provider and means one thing.
    what: "api token",
    re: /\b(ATATT|ghp_|gho_|ghu_|ghs_|github_pat_|xox[baprs]-|sk-|AKIA|ASIA|glpat-)[A-Za-z0-9_\-]{8,}/g,
    replace: (m) => `${m[1]}${MASK}`,
  },
  {
    what: "private key",
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: () => `-----BEGIN PRIVATE KEY----- ${MASK} -----END PRIVATE KEY-----`,
  },
  {
    // `password: "hunter2"` / `apiKey = 'abc123'`. The NAME is kept: it is the useful part,
    // and knowing a credential is set here is exactly what a reader needs.
    what: "inline credential",
    re: /\b(password|passwd|pwd|secret|api_?key|access_?token|auth_?token|private_?key|client_?secret)\s*([:=]\s*)(["'`])([^"'`\n]{4,})\3/gi,
    replace: (m) => `${m[1]}${m[2]}${m[3]}${MASK}${m[3]}`,
  },
  {
    // A bearer token in a header literal.
    what: "authorization header",
    re: /\b(Authorization\s*[:=]\s*["'`]?\s*(?:Bearer|Basic)\s+)([A-Za-z0-9._\-+/=]{8,})/gi,
    replace: (m) => `${m[1]}${MASK}`,
  },
];

/**
 * Redact a snippet before it is stored.
 *
 * Returns the text unchanged when nothing matches, which is the overwhelming majority of
 * calls — the scan is a handful of regular expressions over a string that is already capped at
 * a couple of hundred characters.
 */
export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.re, (...args) => {
      // `replace` hands the callback the match and groups; rebuild the array shape the rules expect.
      const groups = args.slice(0, -2) as unknown as RegExpMatchArray;
      return rule.replace(groups);
    });
  }
  return out;
}

/** Did this text contain something worth redacting? Used to report, not to decide. */
export function findsSecret(text: string): string[] {
  const found: string[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(text)) found.push(rule.what);
    rule.re.lastIndex = 0;
  }
  return found;
}
