import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { parse } from "yaml";
const KINDS = ["table", "column", "repo", "service", "symbol", "endpoint", "topic"];
/** The kind and subject of a key, or null when the key is not addressable. */
export function parseKey(key) {
    const at = key.indexOf(":");
    if (at < 1)
        return null;
    const kind = key.slice(0, at).toLowerCase();
    const subject = key.slice(at + 1).trim();
    if (!subject || !KINDS.includes(kind))
        return null;
    // `service:` and `repo:` name the same thing from two directions; one spelling downstream.
    return { kind: kind === "service" ? "repo" : kind, subject };
}
/**
 * Read the notes file beside a config, if there is one.
 *
 * Absent is not an error — most estates start with none, and the file appearing later must
 * not require anything else to change.
 */
export function readNotes(configPath, override) {
    const path = override
        ? resolve(override)
        : resolve(dirname(resolve(configPath)), "strata-notes.yml");
    if (!existsSync(path))
        return { notes: [], path };
    const raw = parse(readFileSync(path, "utf8"));
    const list = Array.isArray(raw) ? raw : raw?.notes;
    if (!Array.isArray(list))
        return { notes: [], path };
    const notes = [];
    for (const row of list) {
        if (!row || typeof row !== "object")
            continue;
        const r = row;
        const key = typeof r["key"] === "string" ? r["key"].trim() : "";
        const note = typeof r["note"] === "string" ? r["note"].trim() : "";
        if (!key || !note || !parseKey(key))
            continue;
        notes.push({
            key, note,
            ...(Array.isArray(r["tags"]) ? { tags: r["tags"].map(String) } : {}),
            ...(typeof r["source"] === "string" ? { source: r["source"] } : {}),
            ...(typeof r["by"] === "string" ? { by: r["by"] } : {}),
        });
    }
    return { notes, path };
}
/** Append a note, creating the file if it does not exist. Round-trips as plain YAML. */
export function addNote(path, n) {
    const esc = (s) => JSON.stringify(s);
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
//# sourceMappingURL=notes.js.map