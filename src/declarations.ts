import { symbolId } from "./symbols.js";
import type { SymbolNode } from "./symbols.js";

/**
 * Declarations in the languages strata does not have a compiler for.
 *
 * TypeScript gets the real compiler and a call graph. Everything else gets this: the classes,
 * functions and methods a file declares, with the line range each one covers. That is enough
 * for the join that matters — a SQL statement or an ORM call inside a function is attributed
 * to THAT function — which is what turns "this repository reads the column" into "this method,
 * at this line, reads it".
 *
 * Deliberately NOT a call graph. A half-right one reports a blast radius that is confidently
 * incomplete, and a reader cannot tell which half they are holding. Declarations are a claim
 * this approach can actually keep.
 *
 * Brace-counting, not parsing. It is wrong in the places a parser is right — a brace inside a
 * string or a comment — so both are removed before counting, which covers the cases that occur
 * in real source.
 */

export interface LanguageShape {
  /**
   * A pattern whose first group is a RECEIVER type and second is the name.
   *
   * Go writes `func (s *OrderStore) ByID(...)`, where the method is not nested inside the
   * type at all — so without this it is recorded as a free function called `ByID`, and the
   * thing a reader searches for, `OrderStore.ByID`, does not exist.
   */
  receiverFunctions?: RegExp[];
  /** Patterns that open a TYPE: class, interface, struct, enum, object. */
  types: RegExp[];
  /** Patterns that open a FUNCTION or method. */
  functions: RegExp[];
  /** Line-comment marker, removed before brace counting. */
  lineComment: string;
  /** Does a declaration end with a brace, or with an `end` keyword? */
  blocks: "braces" | "end";
  /** Names starting with this are not part of the public surface. */
  privatePrefix?: string;
}

const JVM_TYPES = [
  /^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public|private|protected|internal|abstract|final|sealed|open|static|data|inner|annotation|value)?[\w\s]*\b(?:class|interface|enum|record|object|trait)\s+([A-Z]\w*)/,
];

export const SHAPES: Record<string, LanguageShape> = {
  java: {
    types: JVM_TYPES,
    functions: [
      // `public List<Rider> findActive(int id) {` — a return type, a name, parentheses, a brace.
      /^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public|private|protected|static|final|synchronized|abstract|native|default|\s)+[\w<>\[\],.?\s]+?\s+(\w+)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{?\s*$/,
    ],
    lineComment: "//",
    blocks: "braces",
  },
  kotlin: {
    types: JVM_TYPES,
    functions: [/^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public|private|protected|internal|override|open|suspend|inline|operator|\s)*fun\s+(?:<[^>]*>\s*)?(?:[\w.<>]+\.)?(\w+)\s*\(/],
    lineComment: "//",
    blocks: "braces",
  },
  scala: {
    types: JVM_TYPES,
    functions: [/^\s*(?:@\w+\s*)*(?:private|protected|final|override|implicit|\s)*def\s+(\w+)/],
    lineComment: "//",
    blocks: "braces",
  },
  csharp: {
    types: [/^\s*(?:\[[^\]]*\]\s*)*(?:public|private|protected|internal|abstract|sealed|static|partial|\s)*\b(?:class|interface|struct|enum|record)\s+([A-Z]\w*)/],
    functions: [
      // The brace is conventionally on the NEXT line in C#, so it cannot be required here.
      // `;` still excludes an interface member or an abstract declaration, which has no body.
      /^\s*(?:\[[^\]]*\]\s*)*(?:public|private|protected|internal|static|virtual|override|async|sealed|extern|unsafe|\s)+[\w<>\[\],.?\s]+?\s+(\w+)\s*\([^;]*\)\s*\{?\s*$/,
    ],
    lineComment: "//",
    blocks: "braces",
  },
  go: {
    types: [/^\s*type\s+(\w+)\s+(?:struct|interface)\b/],
    // `func NewRepo() *Repo {`
    functions: [/^\s*func\s+(\w+)\s*\(/],
    // `func (r *Repo) FindRider(id int) error {`
    receiverFunctions: [/^\s*func\s+\(\s*\w+\s+\*?(\w+)\s*\)\s*(\w+)\s*\(/],
    lineComment: "//",
    blocks: "braces",
  },
  rust: {
    types: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+(\w+)/],
    functions: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)/],
    lineComment: "//",
    blocks: "braces",
  },
  php: {
    types: [/^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+(\w+)/],
    functions: [/^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(\w+)\s*\(/],
    lineComment: "//",
    blocks: "braces",
    privatePrefix: "_",
  },
  ruby: {
    types: [/^\s*(?:class|module)\s+([A-Z]\w*)/],
    functions: [/^\s*def\s+(?:self\.)?([a-z_]\w*[?!]?)/],
    lineComment: "#",
    blocks: "end",
  },
};

/** Strings and comments removed, so a brace inside one is not counted. */
function strip(line: string, lineComment: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (line.startsWith(lineComment, i)) break;
    if (line.startsWith("/*", i)) break;
    out += c;
  }
  return out;
}

/** A line that opens a block but whose body is one expression — Rust and Scala do this. */
const OPENS_BLOCK = /\{\s*$|\{.*\}\s*$/;

export function extractDeclarations(
  repo: string, ref: string, relPath: string, text: string, shape: LanguageShape,
): SymbolNode[] {
  const lines = text.split("\n");
  const nodes: SymbolNode[] = [];
  /** Open declarations, innermost last, with the brace depth each was opened at. */
  const open: Array<{ node: SymbolNode; depth: number }> = [];
  let depth = 0;
  /** Reused ids within one file get their line appended, as the TypeScript extractor does. */
  const claimed = new Map<string, number>();

  /**
   * Close everything opened DEEPER than the depth we have returned to.
   *
   * `>=` closed the enclosing class on the same brace that closed its first method, so every
   * method after the first was recorded as a free function and the class ended at the wrong
   * line. A declaration opened at depth N survives until the depth drops below N.
   */
  const close = (at: number, to: number): void => {
    while (open.length && open[open.length - 1]!.depth > to) {
      open.pop()!.node.endLine = at;
    }
  };

  lines.forEach((raw, i) => {
    const line = i + 1;
    const code = strip(raw, shape.lineComment);
    if (!code.trim()) return;

    let name = "", kind: SymbolNode["kind"] = "function";
    for (const re of shape.types) {
      const m = re.exec(code);
      if (m?.[1]) { name = m[1]; kind = "class"; break; }
    }
    if (!name) {
      for (const re of shape.receiverFunctions ?? []) {
        const m = re.exec(code);
        if (m?.[1] && m[2]) { name = `${m[1]}.${m[2]}`; kind = "method"; break; }
      }
    }
    if (!name) {
      for (const re of shape.functions) {
        const m = re.exec(code);
        if (m?.[1]) { name = m[1]; break; }
      }
    }

    // `end` languages close on the keyword; brace languages on the closing brace.
    if (shape.blocks === "end") {
      // Lower the depth FIRST. Closing at the old depth could never pop the declaration that
      // the `end` belongs to, so every method after the first was recorded as a free
      // function and its class ran to the bottom of the file.
      if (/^\s*end\b/.test(code)) {
        depth = Math.max(0, depth - 1);
        close(line, depth);
      }
    } else {
      const closes = (code.match(/\}/g) ?? []).length;
      for (let k = 0; k < closes; k++) { depth = Math.max(0, depth - 1); close(line, depth); }
    }

    if (name) {
      // `impl Foo` in Rust, and a reopened class elsewhere, continue a type already declared
      // in this file. Pushing a second node for it put the same class on the list twice.
      const already = kind === "class" ? nodes.find((x) => x.kind === "class" && x.name === name) : undefined;
      if (already) {
        open.push({ node: already, depth: depth + 1 });
        if (shape.blocks === "end") depth++;
        else depth += (code.match(/\{/g) ?? []).length;
        return;
      }
      const enclosing = open[open.length - 1]?.node;
      // A receiver-qualified name is already complete; only nesting adds a prefix.
      const full = enclosing && enclosing.kind === "class" && !name.includes(".")
        ? `${enclosing.name}.${name}` : name;
      const base = symbolId(repo, relPath, full);
      const seen = claimed.get(base) ?? 0;
      claimed.set(base, seen + 1);
      const node: SymbolNode = {
        id: seen === 0 ? base : `${base}@${line}`,
        repo, ref, path: relPath, name: full,
        kind: kind === "class" ? "class"
          : kind === "method" || enclosing?.kind === "class" ? "method" : "function",
        line, endLine: lines.length,
        exported: !shape.privatePrefix || !name.startsWith(shape.privatePrefix),
      };
      nodes.push(node);
      open.push({ node, depth: depth + (shape.blocks === "end" ? 1 : 1) });
    }

    if (shape.blocks === "end") {
      // `class`, `def`, `do`, `if` … all open a block that `end` closes. Only the ones that
      // declare something are tracked, so only those raise the depth.
      if (name) depth++;
    } else {
      const opens = (code.match(/\{/g) ?? []).length;
      depth += opens;
      if (name && !opens && !OPENS_BLOCK.test(code)) {
        // A declaration whose brace is on the NEXT line, which Java and C# allow.
        open[open.length - 1]!.depth = depth + 1;
      }
    }
  });

  for (const o of open) o.node.endLine = lines.length;
  return nodes;
}
