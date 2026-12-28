/**
 * Which file extensions this tool knows, and what it can read from each.
 *
 * One table, because the alternative was five. Extension lists had grown independently in
 * `symbols.ts`, `api.ts`, `pipeline.ts`, `discover.ts` and `build.ts`, so adding a language
 * meant finding all five and getting all five right — and the failure mode of missing one is
 * silent: files are read for symbols but not for routes, and nothing says so.
 *
 * This file holds no logic. Each extractor still lives with the thing it parses; what lives
 * here is the ANSWER to "is this file mine", which is the part that has to agree everywhere.
 *
 * Adding a language is this table plus whichever extractors you want. A language declared here
 * with no extractor is still useful: its files are counted in coverage, so a repository written
 * in it reports as unparsed rather than as empty.
 */

export interface Language {
  /** Display name, used in coverage output. */
  name: string;
  /** Lower-case, with the dot. */
  extensions: string[];
  /**
   * Can SQL be found in string literals of this language?
   *
   * True for nearly everything — SQL travels as text — and the data layer is language-agnostic
   * by design. A language where it is false simply contributes no data facts.
   */
  sql: boolean;
  /** Is there a symbol extractor, and does it produce call edges? */
  symbols: "none" | "declarations" | "calls";
  /** Is there a route/outbound-call extractor? */
  api: boolean;
  /** Is there a stream/warehouse extractor? */
  pipeline: boolean;
  /** Which declaration shape to use, for languages read without a compiler. */
  shape?: string;
}

export const LANGUAGES: Language[] = [
  {
    name: "TypeScript/JavaScript",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    sql: true,
    // The real compiler AST, so a name inside a string is never mistaken for a call.
    symbols: "calls",
    api: true,
    pipeline: true,
  },
  {
    name: "Python",
    extensions: [".py"],
    sql: true,
    // Declarations only. A half-right call graph reports a blast radius that is confidently
    // incomplete, which is worse than one that says it has none.
    symbols: "declarations",
    api: true,
    pipeline: true,
  },
  {
    name: "Java",
    extensions: [".java"],
    sql: true,
    symbols: "declarations",
    // Spring/JAX-RS routes and Feign/RestTemplate/WebClient calls — src/readers/spring.ts.
    api: true,
    pipeline: false,
    shape: "java",
  },
  {
    name: "Kotlin",
    extensions: [".kt", ".kts"],
    sql: true,
    symbols: "declarations",
    // Same annotations as Java — the spring reader applies to .kt too.
    api: true,
    pipeline: false,
    shape: "kotlin",
  },
  {
    name: "Go",
    extensions: [".go"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "go",
  },
  {
    name: "C#",
    extensions: [".cs"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "csharp",
  },
  {
    name: "Ruby",
    extensions: [".rb"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "ruby",
  },
  {
    name: "PHP",
    extensions: [".php"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "php",
  },
  {
    name: "Rust",
    extensions: [".rs"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "rust",
  },
  {
    name: "Scala",
    extensions: [".scala"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "scala",
  },
  {
    name: "C/C++",
    extensions: [".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".hh"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "cpp",
  },
  {
    name: "Swift",
    extensions: [".swift"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "swift",
  },
  {
    name: "Dart",
    extensions: [".dart"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "dart",
  },
  {
    name: "Groovy",
    extensions: [".groovy", ".gradle"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "groovy",
  },
  {
    name: "Elixir",
    extensions: [".ex", ".exs"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "elixir",
  },
  {
    name: "Lua",
    extensions: [".lua"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "lua",
  },
  {
    name: "Perl",
    extensions: [".pl", ".pm"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "perl",
  },
  {
    // Operations scripts carry a surprising amount of real SQL, usually in a heredoc piped
    // into psql. A repo of them indexed as nothing is a whole class of production access
    // that no question can reach.
    name: "Shell",
    extensions: [".sh", ".bash", ".zsh"],
    sql: true,
    symbols: "declarations",
    api: false,
    pipeline: false,
    shape: "shell",
  },
  {
    // A proto file declares a service's whole interface and nothing else — no SQL, no
    // symbols a call graph could use, and an API layer that is the point of the file.
    name: "Protocol Buffers",
    extensions: [".proto"],
    sql: false,
    symbols: "none",
    api: true,
    pipeline: false,
  },
  {
    name: "SQL",
    extensions: [".sql"],
    sql: true,
    symbols: "none",
    api: false,
    pipeline: false,
  },
];

/** Extensions that are worth reading at all. */
export const PARSEABLE_EXTENSIONS: ReadonlySet<string> = new Set(
  LANGUAGES.flatMap((l) => l.extensions),
);

export function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i < 0 ? "" : base.slice(i).toLowerCase();
}

export function languageOf(path: string): Language | undefined {
  const ext = extensionOf(path);
  return LANGUAGES.find((l) => l.extensions.includes(ext));
}

/** Does this file support a given layer? Asked by every extractor, answered in one place. */
export function supports(path: string, layer: "sql" | "symbols" | "api" | "pipeline"): boolean {
  const lang = languageOf(path);
  if (!lang) return false;
  if (layer === "symbols") return lang.symbols !== "none";
  return lang[layer];
}

/** True when the language's symbol extractor produces call edges, not just declarations. */
export function hasCallGraph(path: string): boolean {
  return languageOf(path)?.symbols === "calls";
}
