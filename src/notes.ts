import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { parse } from "yaml";

/**
 * What a person knows about a thing, which no amount of reading the code will tell you.
 *
 * "A negative tip cancels surge" is not derivable from `applySurge`; someone decided it, and
 * the decision survives in a head or a Slack thread until it doesn't. The graph is rebuilt
 * from scratch every time, so this cannot live inside it — it lives in a file the team owns
 * and is re-attached on every build by a key that does not move when code does.
 *
 * Two rules make it trustworthy. A note is attached only where its key matches something that
 * exists, and a note whose key matches NOTHING is reported, never dropped: a rename that
 * orphans a note is exactly when the note matters most and is easiest to lose.
 */

export interface Note {
  /** `table:rider_shifts`, `column:rider_shifts.rider_id`, `repo:fulfillment`,
   *  `symbol:pidge_backend/helper/pricing.js:applySurge`, `endpoint:POST /alerts`,
   *  `topic:order.created` */
  key: string;
  note: string;
  tags?: string[];
  /** Where this was decided — a ticket, a thread, a document. */
  source?: string;
  /** Who wrote it down, so a reader knows whom to ask. */
  by?: string;
}

export interface NotesFile {
  notes: Note[];
  path: string;
}

const KINDS = ["table", "column", "repo", "service", "symbol", "endpoint", "topic"] as const;
export type NoteKind = typeof KINDS[number];

/** The kind and subject of a key, or null when the key is not addressable. */
export function parseKey(key: string): { kind: NoteKind; subject: string } | null {
  const at = key.indexOf(":");
  if (at < 1) return null;
  const kind = key.slice(0, at).toLowerCase() as NoteKind;
  const subject = key.slice(at + 1).trim();
  if (!subject || !KINDS.includes(kind)) return null;
  // `service:` and `repo:` name the same thing from two directions; one spelling downstream.
  return { kind: kind === "service" ? "repo" : kind, subject };
}

/**
 * Read the notes file beside a config, if there is one.
 *
 * Absent is not an error — most estates start with none, and the file appearing later must
 * not require anything else to change.
 */
export function readNotes(configPath: string, override?: string): NotesFile {
  const path = override
    ? resolve(override)
    : resolve(dirname(resolve(configPath)), "strata-notes.yml");
  if (!existsSync(path)) return { notes: [], path };
  const raw = parse(readFileSync(path, "utf8")) as unknown;
  const list = Array.isArray(raw) ? raw : (raw as { notes?: unknown })?.notes;
  if (!Array.isArray(list)) return { notes: [], path };
  const notes: Note[] = [];
  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const key = typeof r["key"] === "string" ? r["key"].trim() : "";
    const note = typeof r["note"] === "string" ? r["note"].trim() : "";
    if (!key || !note || !parseKey(key)) continue;
    notes.push({
      key, note,
      ...(Array.isArray(r["tags"]) ? { tags: (r["tags"] as unknown[]).map(String) } : {}),
      ...(typeof r["source"] === "string" ? { source: r["source"] } : {}),
      ...(typeof r["by"] === "string" ? { by: r["by"] } : {}),
    });
  }
  return { notes, path };
}

/** Append a note, creating the file if it does not exist. Round-trips as plain YAML. */
export function addNote(path: string, n: Note): void {
  const esc = (s: string): string => JSON.stringify(s);
  const lines = [
    `  - key: ${esc(n.key)}`,
    `    note: ${esc(n.note)}`,
    ...(n.tags?.length ? [`    tags: [${n.tags.map(esc).join(", ")}]`] : []),
    ...(n.source ? [`    source: ${esc(n.source)}`] : []),
    ...(n.by ? [`    by: ${esc(n.by)}`] : []),
  ];
  const head = existsSync(path) ? readFileSync(path, "utf8").replace(/\s*$/, "") : "notes:";
  writeFileSync(path, `${head}\n${lines.join("\n")}\n`);
}
