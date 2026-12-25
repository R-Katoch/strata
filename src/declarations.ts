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
 * string or a comment — so both are removed first, and the removal carries state ACROSS lines,
 * because every one of these languages has a string or a comment that spans them.
 */

/** A multi-line string form. Each language opts into the ones it actually has. */
export type StringForm =
  /** Java/Kotlin/Scala `"""…"""`. */
  | "tripleQuote"
  /** C# `@"…"`, where a backslash is an ordinary character and `""` is one quote. */
  | "verbatim"
  /** Go and Kotlin `` `…` `` — raw, no escapes, spans lines. */
  | "backtickRaw"
  /** Rust `r"…"`, `r#"…"#`, `r##"…"##`. */
  | "rustRaw"
  /** PHP `<<<EOT … EOT;` and `<<<'EOT' … EOT;`. */
  | "heredoc";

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
  /** Does `/* … *\/` span lines here? True for every C-family language. */
  blockComment?: boolean;
  /** Ruby's `=begin` / `=end` comment block. */
  eqBeginComment?: boolean;
  /**
   * What opens a block an `end` closes, when the language is not Ruby.
   *
   * Every `end` lowers the depth, so anything that opens one has to raise it — including the
   * constructs this file does not track. Lua's `function`/`if`/`for` are not Ruby's, and
   * using Ruby's list there meant nothing ever opened: every declaration was closed by the
   * `end` that belonged to it and the file indexed as empty.
   */
  blockOpens?: RegExp;
  /**
   * Does a type declared WITHOUT a block own the rest of the file?
   *
   * Perl's `package Store;` does, and so the subs below it are `Store::by_id` rather than
   * free functions. Treating it as a one-line declaration lost the qualification a reader
   * searches by.
   */
  fileScopedTypes?: boolean;
  /** Multi-line string forms, beyond the ordinary single-line quoted ones. */
  strings?: StringForm[];
  /**
   * Does `fun x() = expr` declare a function with no body block?
   *
   * Kotlin and Scala do. Such a declaration opens no brace, so the brace counter must not
   * wait for one — that was how a one-expression function swallowed the next declaration.
   */
  expressionBody?: boolean;
}

const JVM_TYPES = [
  /^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public|private|protected|internal|abstract|final|sealed|open|static|data|inner|annotation|value)?[\w\s]*\b(?:class|interface|enum|record|object|trait)\s+([A-Z]\w*)/,
];

export const SHAPES: Record<string, LanguageShape> = {
  java: {
    types: JVM_TYPES,
    functions: [
      // `public List<Rider> findActive(int id) {` — a return type, a name, parentheses, a brace.
      /^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public|private|protected|static|final|synchronized|abstract|native|default|\s)+[\w<>\[\],.?\s]+?\s+(\w+)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\s*(?:\{\s*.*\})?\s*\{?\s*$/,
    ],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["tripleQuote"],
  },
  kotlin: {
    types: JVM_TYPES,
    functions: [/^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public|private|protected|internal|override|open|suspend|inline|operator|\s)*fun\s+(?:<[^>]*>\s*)?(?:[\w.<>]+\.)?(\w+)\s*\(/],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["tripleQuote"],
    expressionBody: true,
  },
  scala: {
    types: JVM_TYPES,
    functions: [/^\s*(?:@\w+\s*)*(?:private|protected|final|override|implicit|\s)*def\s+(\w+)/],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["tripleQuote"],
    expressionBody: true,
  },
  csharp: {
    types: [/^\s*(?:\[[^\]]*\]\s*)*(?:public|private|protected|internal|abstract|sealed|static|partial|\s)*\b(?:class|interface|struct|enum|record)\s+([A-Z]\w*)/],
    functions: [
      // The brace is conventionally on the NEXT line in C#, so it cannot be required here.
      // `;` still excludes an interface member or an abstract declaration, which has no body.
      /^\s*(?:\[[^\]]*\]\s*)*(?:public|private|protected|internal|static|virtual|override|async|sealed|extern|unsafe|\s)+[\w<>\[\],.?\s]+?\s+(\w+)\s*\([^;]*\)\s*(?:\{\s*.*\})?\s*\{?\s*$/,
    ],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["verbatim"],
    // `public int Size => items.Count;` is an expression-bodied member.
    expressionBody: true,
  },
  go: {
    types: [/^\s*type\s+(\w+)\s+(?:struct|interface)\b/],
    // `func NewRepo() *Repo {`
    functions: [/^\s*func\s+(\w+)\s*\(/],
    // `func (r *Repo) FindRider(id int) error {`
    receiverFunctions: [/^\s*func\s+\(\s*\w+\s+\*?(\w+)\s*\)\s*(\w+)\s*\(/],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["backtickRaw"],
  },
  rust: {
    types: [
      // `impl<T> Repo<T>` and `impl Display for Repo` both name the type on the RIGHT of
      // `for`, and neither has a space before `<`. Matched ahead of the plain forms.
      /^\s*(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(?:[\w:<>,\s&'+]+?\s+for\s+)?(\w+)/,
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+(\w+)/,
    ],
    functions: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["rustRaw"],
  },
  php: {
    types: [/^\s*(?:abstract\s+|final\s+|readonly\s+)*(?:class|interface|trait|enum)\s+(\w+)/],
    functions: [/^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(\w+)\s*\(/],
    lineComment: "//",
    blocks: "braces",
    privatePrefix: "_",
    blockComment: true,
    strings: ["heredoc"],
  },
  ruby: {
    types: [/^\s*(?:class|module)\s+([A-Z][\w:]*)/],
    functions: [/^\s*def\s+(?:self\.)?([a-z_]\w*[?!=]?)/],
    lineComment: "#",
    blocks: "end",
    eqBeginComment: true,
  },
  cpp: {
    types: [
      /^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct|union)\s+(?:[A-Z_]+\s+)?(\w+)\s*(?::|\{|$)/,
      /^\s*namespace\s+(\w+)/,
    ],
    functions: [
      // `int OrderStore::ByID(int id) {` and `void run() {`. A qualified name keeps its
      // class, which is the thing a reader searches for.
      /^\s*(?:(?:static|inline|virtual|explicit|constexpr|extern|friend)\s+)*[\w:<>,\s*&]+?\s+([\w:~]+)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:\{\s*.*\})?\s*\{?\s*$/,
    ],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["rustRaw"],
  },
  swift: {
    types: [/^\s*(?:(?:public|private|internal|fileprivate|open|final)\s+)*(?:class|struct|enum|protocol|actor|extension)\s+(\w+)/],
    functions: [/^\s*(?:(?:public|private|internal|fileprivate|open|final|static|class|override|mutating|@\w+)\s+)*func\s+(\w+)/],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["tripleQuote"],
  },
  dart: {
    types: [/^\s*(?:abstract\s+)?(?:class|mixin|enum|extension)\s+(\w+)/],
    functions: [/^\s*(?:(?:static|final|const|Future<[^>]*>|void|[\w<>,?\s]+)\s+)?(\w+)\s*\([^;]*\)\s*(?:async\s*)?\{?\s*$/],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["tripleQuote"],
  },
  groovy: {
    types: JVM_TYPES,
    functions: [/^\s*(?:(?:public|private|protected|static|final|def|synchronized)\s+)+[\w<>\[\],.?\s]*?(\w+)\s*\([^;]*\)\s*(?:\{\s*.*\})?\s*\{?\s*$/],
    lineComment: "//",
    blocks: "braces",
    blockComment: true,
    strings: ["tripleQuote"],
  },
  elixir: {
    types: [/^\s*defmodule\s+([A-Z][\w.]*)/],
    functions: [/^\s*defp?\s+([a-z_]\w*[?!]?)/],
    lineComment: "#",
    blocks: "end",
  },
  lua: {
    types: [],
    // `function Store.byId(x)` and `local function helper(x)`.
    functions: [/^\s*(?:local\s+)?function\s+([\w.:]+)/],
    lineComment: "--",
    blocks: "end",
    blockOpens: /^\s*(?:local\s+)?function\b|^\s*(?:if|for|while|repeat)\b|\bdo\s*$|\bthen\s*$/,
  },
  perl: {
    types: [/^\s*package\s+([A-Z][\w:]*)/],
    functions: [/^\s*sub\s+(\w+)/],
    lineComment: "#",
    blocks: "braces",
    fileScopedTypes: true,
  },
  shell: {
    types: [],
    // `deploy() {` and `function deploy {` — both forms, since both are written.
    functions: [/^\s*(?:function\s+)?([\w.-]+)\s*\(\s*\)\s*\{/, /^\s*function\s+([\w.-]+)\s*\{/],
    lineComment: "#",
    blocks: "braces",
    strings: ["heredoc"],
  },
};

/**
 * What the stripper is in the middle of, carried from one line to the next.
 *
 * Without this every multi-line construct — a Javadoc with a brace in it, a Go raw string, a
 * PHP heredoc holding a JSON template — has its interior scanned as code, and one unbalanced
 * brace in there shifts the depth for the whole rest of the file.
 */
interface ScanState {
  inBlockComment: boolean;
  inEqBegin: boolean;
  /** The exact text that ends the string we are inside; empty when we are not inside one. */
  stringEnd: string;
  /** Does a backslash escape the next character inside it? Raw and verbatim forms say no. */
  escapes: boolean;
  /** A heredoc ends at a LINE equal to its label, not at a terminator mid-line. */
  heredocLabel: string;
}

function newState(): ScanState {
  return { inBlockComment: false, inEqBegin: false, stringEnd: "", escapes: true, heredocLabel: "" };
}

/** Strings and comments removed, so a brace inside one is not counted. Mutates `st`. */
export function stripLine(raw: string, shape: LanguageShape, st: ScanState): string {
  const forms = new Set(shape.strings ?? []);

  if (shape.eqBeginComment) {
    if (st.inEqBegin) {
      if (/^=end\b/.test(raw)) st.inEqBegin = false;
      return "";
    }
    if (/^=begin\b/.test(raw)) { st.inEqBegin = true; return ""; }
  }

  // A heredoc is closed by a whole line, so it is resolved before the character scan.
  if (st.heredocLabel) {
    if (new RegExp(`^\\s*${st.heredocLabel}\\s*[;,)]?\\s*$`).test(raw)) {
      st.heredocLabel = "";
      st.stringEnd = "";
    }
    return "";
  }

  let out = "";
  let i = 0;

  // Finish whatever the previous line left open before reading anything as code.
  if (st.inBlockComment) {
    const end = raw.indexOf("*/");
    if (end < 0) return "";
    st.inBlockComment = false;
    i = end + 2;
  } else if (st.stringEnd) {
    const end = raw.indexOf(st.stringEnd);
    if (end < 0) return "";
    i = end + st.stringEnd.length;
    st.stringEnd = "";
  }

  for (; i < raw.length; i++) {
    const c = raw[i]!;

    if (st.stringEnd) {
      if (st.escapes && c === "\\") { i++; continue; }
      if (raw.startsWith(st.stringEnd, i)) {
        // In a C# verbatim string `""` is one quote, not the end of the string.
        if (!st.escapes && st.stringEnd === '"' && raw[i + 1] === '"') { i++; continue; }
        i += st.stringEnd.length - 1;
        st.stringEnd = "";
      }
      continue;
    }

    if (raw.startsWith(shape.lineComment, i)) break;
    if (shape.blockComment && raw.startsWith("/*", i)) {
      const end = raw.indexOf("*/", i + 2);
      // A comment that closes on this line must not discard the code AFTER it — that was
      // dropping declarations written as `/* legacy */ public void foo() {`.
      if (end >= 0) { i = end + 1; continue; }
      st.inBlockComment = true;
      break;
    }

    if (forms.has("tripleQuote") && raw.startsWith('"""', i)) {
      const end = raw.indexOf('"""', i + 3);
      if (end >= 0) { i = end + 2; continue; }
      st.stringEnd = '"""'; st.escapes = false; break;
    }
    if (forms.has("verbatim") && c === "@" && raw[i + 1] === '"') {
      st.stringEnd = '"'; st.escapes = false; i++; continue;
    }
    if (forms.has("rustRaw") && c === "r") {
      const m = /^r(#*)"/.exec(raw.slice(i));
      if (m && !/\w/.test(raw[i - 1] ?? "")) {
        st.stringEnd = `"${m[1]}`; st.escapes = false; i += m[0].length - 1; continue;
      }
    }
    if (forms.has("heredoc") && raw.startsWith("<<<", i)) {
      const m = /^<<<\s*(['"]?)(\w+)\1/.exec(raw.slice(i));
      if (m) { st.heredocLabel = m[2]!; st.stringEnd = m[2]!; st.escapes = false; return out; }
    }
    if (c === "`") {
      // Go and Kotlin raw strings span lines; in every other language a backtick is not a
      // string at all, but treating it as a one-line one has always been harmless.
      st.stringEnd = "`"; st.escapes = false;
      if (!forms.has("backtickRaw")) {
        const end = raw.indexOf("`", i + 1);
        if (end >= 0) { i = end; st.stringEnd = ""; continue; }
      }
      continue;
    }
    if (c === '"' || c === "'") { st.stringEnd = c; st.escapes = true; continue; }

    out += c;
  }

  // A single-quoted or double-quoted string does not survive the end of a line in any of
  // these languages. Only the forms that explicitly do are carried over.
  if (st.stringEnd === '"' && st.escapes) st.stringEnd = "";
  if (st.stringEnd === "'") st.stringEnd = "";
  if (st.stringEnd === "`" && !forms.has("backtickRaw")) st.stringEnd = "";
  return out;
}

/** Where a declaration written as an expression — `fun x() = a + b` — actually ends. */
function expressionEnd(lines: string[], from: number, shape: LanguageShape, st: ScanState): number {
  // The state is cloned: this is a look-ahead, and it must not consume the lines the main
  // loop is about to read.
  const look: ScanState = { ...st };
  let depth = 0;
  for (let i = from; i < lines.length && i < from + 40; i++) {
    const code = stripLine(lines[i]!, shape, look);
    for (const c of code) {
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
    }
    const t = code.trimEnd();
    if (depth <= 0 && t && !/[=+\-*/.,|&?:]$|->$|=>$/.test(t)) return i + 1;
  }
  return from + 1;
}

/** Ruby keywords that open a block an `end` will close, whether or not we track them. */
const RUBY_OPENS = /^\s*(?:class|module|def|if|unless|case|while|until|for|begin)\b|\bdo\b(?:\s*\|[^|]*\|)?\s*$|\b(?:then|else|elsif|ensure|rescue)\s*$/;
/** `end` as a keyword, not `range.end`, `:end` or `@end`. */
const RUBY_END = /(?<![.:@$\w])end\b/g;

export function extractDeclarations(
  repo: string, ref: string, relPath: string, text: string, shape: LanguageShape,
): SymbolNode[] {
  const lines = text.split("\n");
  const nodes: SymbolNode[] = [];
  /**
   * Open declarations, innermost last, with the brace depth each was opened at.
   *
   * `reopen` marks a block that continues a type already declared in this file — a Rust
   * `impl` for a `struct`, a C# `partial class`. Nesting uses it so the methods inside are
   * named `Foo.method`, but its close must NOT rewrite the type's line range: doing so
   * annexed everything declared between the two blocks into the type.
   */
  const open: Array<{ node: SymbolNode; depth: number; reopen?: boolean }> = [];
  let depth = 0;
  /** Reused ids within one file get their line appended, as the TypeScript extractor does. */
  const claimed = new Map<string, number>();
  const st = newState();

  /**
   * Close everything opened DEEPER than the depth we have returned to.
   *
   * `>=` closed the enclosing class on the same brace that closed its first method, so every
   * method after the first was recorded as a free function and the class ended at the wrong
   * line. A declaration opened at depth N survives until the depth drops below N.
   */
  const close = (at: number, to: number): void => {
    while (open.length && open[open.length - 1]!.depth > to) {
      const o = open.pop()!;
      if (!o.reopen) o.node.endLine = at;
    }
  };

  /** Record a declaration found on this line and put it on the open stack. */
  const push = (name: string, kind: SymbolNode["kind"], line: number): SymbolNode | undefined => {
    const already = kind === "class"
      ? nodes.find((x) => x.kind === "class" && x.name.split(".").pop() === name)
      : undefined;
    if (already) {
      open.push({ node: already, depth: depth + 1, reopen: true });
      return undefined;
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
    open.push({ node, depth: depth + 1 });
    return node;
  };

  lines.forEach((raw, i) => {
    const line = i + 1;
    const code = stripLine(raw, shape, st);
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

    if (shape.blocks === "end") {
      // Ruby. Every `end` closes a block, but only `class`/`module`/`def` declare anything —
      // so an untracked `do |x|` or `if` must still raise the depth, or its `end` closes the
      // enclosing method early and the rest of the method's work is attributed to the class.
      const ends = (code.match(RUBY_END) ?? []).length;
      const opensBlock = (shape.blockOpens ?? RUBY_OPENS).test(code);
      // `def short; end` opens and closes on one line. The opener is pushed FIRST, then the
      // `end`s are applied, so the declaration gets the one-line range it actually has.
      if (!opensBlock) {
        for (let k = 0; k < ends; k++) { depth = Math.max(0, depth - 1); close(line, depth); }
        return;
      }
      if (name) push(name, kind, line);
      depth++;
      for (let k = 0; k < ends; k++) { depth = Math.max(0, depth - 1); close(line, depth); }
      return;
    }

    // Brace languages. The braces are applied IN ORDER around the declaration, because a
    // method whose whole body is on one line — `int size() { return 1; }` — has its closing
    // brace on the same line as its opening one. Counting all the closes first spent that
    // brace on the enclosing class, which then ended at its first method while the method
    // ran to the end of the file and swallowed every sibling's SQL.
    const at = name ? declarationBrace(code) : -1;
    const before = at < 0 ? "" : code.slice(0, at);
    const after = at < 0 ? "" : code.slice(at);

    const apply = (chunk: string): void => {
      for (const c of chunk) {
        if (c === "{") depth++;
        else if (c === "}") { depth = Math.max(0, depth - 1); close(line, depth); }
      }
    };

    apply(before);

    if (name) {
      const opensHere = after.includes("{");
      if (!opensHere && kind === "class" && shape.fileScopedTypes) {
        // `package Store;` runs to the next `package` or the end of the file. Closing it on
        // its own line made every sub below it a free function.
        while (open.length && open[0]!.depth < 0) {
          const prior = open.shift()!;
          if (!prior.reopen) prior.node.endLine = line - 1;
        }
        const node = push(name, kind, line);
        open.pop();
        if (node) open.unshift({ node, depth: -1 });
        return;
      }
      if (!opensHere && isBodyless(code, shape)) {
        // An interface member, an abstract method, or a Kotlin/Scala/C# expression body.
        // None of them opens a brace, so none may sit on the open stack waiting for one.
        const node = push(name, kind, line);
        open.pop();
        if (node) node.endLine = expressionEnd(lines, i, shape, { ...st });
        return;
      }
      const node = push(name, kind, line);
      apply(after);
      if (!opensHere && node) {
        // A declaration whose brace is on the NEXT line, which Java and C# allow.
        open[open.length - 1]!.depth = depth + 1;
      }
      return;
    }

    apply(code);
  });

  for (const o of open) if (!o.reopen) o.node.endLine = lines.length;
  return nodes;
}

/**
 * The index in the stripped line where the declaration's own block begins.
 *
 * Everything before it belongs to the scope being left; everything from it belongs to the
 * declaration. When the brace is on the next line there is nothing before it to split on.
 */
function declarationBrace(code: string): number {
  const at = code.indexOf("{");
  if (at >= 0) return at;
  // No brace on this line: the declaration owns the tail from its own keyword onwards, so
  // any `}` earlier on the line still closes the previous scope.
  const close = code.lastIndexOf("}");
  return close >= 0 ? close + 1 : 0;
}

/** A declaration with no block: `int x();`, `fun f() = y`, `int Size => n;`. */
function isBodyless(code: string, shape: LanguageShape): boolean {
  const t = code.trim();
  if (t.endsWith(";") && !t.includes("{")) return true;
  if (!shape.expressionBody) return false;
  return /\)\s*(?::\s*[\w<>\[\].?, ]+)?\s*=[^=]/.test(t) || /=>/.test(t);
}
