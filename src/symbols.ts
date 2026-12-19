import ts from "typescript";
import { basename, dirname, join, relative, resolve } from "node:path";

/**
 * The symbol layer: functions, classes, calls, imports.
 *
 * This is the half a data-only index cannot do. "Which services read this column" is answered
 * by the SQL layer; "which FUNCTION reads it, and who calls that function" needs the code
 * structure, and the two together are what makes a blast radius actionable — a service name
 * tells you who to talk to, a function name tells them where to look.
 *
 * TypeScript and JavaScript go through the real compiler AST rather than a regex. Blast radius
 * is only worth anything if "who calls this" is accurate, and a regex cannot tell a call from a
 * string that happens to contain the name. Everything else gets a declaration-level pass that
 * finds symbols but no call edges, and SAYS so through `coverage` rather than reporting a
 * confident zero.
 *
 * Every node and edge carries the branch it was found on, for the same reason every data fact
 * does: a function that exists on an integration branch and not on the default one is a real
 * difference, and an answer that cannot express it is wrong half the time.
 *
 * Adapted from the `strata` prototype, whose design this keeps: unresolved call targets are
 * retained rather than guessed, because a name defined in three places resolves to none of
 * them and picking one produces a blast radius that is wrong in a way nobody can see.
 */

export type SymbolKind =
  | "function" | "method" | "class" | "interface" | "type"
  | "const" | "enum" | "module";

export interface SymbolNode {
  /** `<repo>:<path>:<name>` — stable across rebuilds, so an overlay can replace one. */
  id: string;
  repo: string;
  ref: string;
  path: string;
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  /** Named exports leave the file; everything else is local to it. */
  exported: boolean;
}

export type EdgeKind = "calls" | "imports" | "contains" | "implements";

export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
  repo: string;
  ref: string;
  /** Unresolved targets keep their raw text, so a later pass can still match them. */
  raw?: string;
}

export interface Extracted {
  nodes: SymbolNode[];
  edges: Edge[];
  /** False for a language with no extractor — the caller records it as uncovered. */
  parsed: boolean;
  /** True when call edges were produced; declaration-only languages set this false. */
  calls: boolean;
}

const TS_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export function extOf(p: string): string {
  const b = basename(p);
  const i = b.lastIndexOf(".");
  return i < 0 ? "" : b.slice(i);
}

export const symbolId = (repo: string, path: string, name: string): string => `${repo}:${path}:${name}`;

export function extractSymbols(
  repo: string, ref: string, root: string, relPath: string, text: string,
): Extracted {
  if (TS_EXT.has(extOf(relPath))) return extractTs(repo, ref, root, relPath, text);
  if (extOf(relPath) === ".py") return extractPython(repo, ref, relPath, text);
  return { nodes: [], edges: [], parsed: false, calls: false };
}

function extractTs(repo: string, ref: string, root: string, relPath: string, text: string): Extracted {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const nodes: SymbolNode[] = [];
  const edges: Edge[] = [];
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  /** Declarations in scope, innermost last — a call is attributed to the one enclosing it. */
  const scope: string[] = [];
  const self = () => scope[scope.length - 1];

  const add = (name: string, kind: SymbolKind, n: ts.Node, exported: boolean): string => {
    const id = symbolId(repo, relPath, name);
    nodes.push({
      id, repo, ref, path: relPath, name, kind,
      line: lineOf(n.getStart(sf)), endLine: lineOf(n.getEnd()), exported,
    });
    return id;
  };

  const isExported = (n: ts.Node): boolean =>
    !!(ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Export);

  const walk = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name) {
      const id = add(n.name.text, "function", n, isExported(n));
      scope.push(id); n.forEachChild(walk); scope.pop(); return;
    }
    if (ts.isClassDeclaration(n) && n.name) {
      const id = add(n.name.text, "class", n, isExported(n));
      for (const h of n.heritageClauses ?? []) {
        for (const t of h.types) {
          edges.push({ from: id, to: "", kind: "implements", repo, ref, raw: t.expression.getText(sf) });
        }
      }
      scope.push(id);
      for (const m of n.members) {
        if (ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m)) {
          const mn = ts.isConstructorDeclaration(m) ? "constructor" : m.name?.getText(sf) ?? "";
          if (!mn) continue;
          const mid = add(`${n.name.text}.${mn}`, "method", m, isExported(n));
          edges.push({ from: id, to: mid, kind: "contains", repo, ref });
          scope.push(mid); m.forEachChild(walk); scope.pop();
        } else walk(m);
      }
      scope.pop(); return;
    }
    if (ts.isInterfaceDeclaration(n)) { add(n.name.text, "interface", n, isExported(n)); return; }
    if (ts.isTypeAliasDeclaration(n)) { add(n.name.text, "type", n, isExported(n)); return; }
    if (ts.isEnumDeclaration(n)) { add(n.name.text, "enum", n, isExported(n)); return; }
    if (ts.isVariableStatement(n)) {
      const exported = isExported(n);
      for (const d of n.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const init = d.initializer;
        // `const f = () => {}` is a function by any useful definition.
        const fnLike = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        const id = add(d.name.text, fnLike ? "function" : "const", d, exported);
        if (init) { scope.push(id); init.forEachChild(walk); scope.pop(); }
      }
      return;
    }

    // `module.exports = { fulfill: async (req, h) => {…} }` — the CommonJS controller shape.
    //
    // A property whose value is a function IS a function, and in this estate it is the most
    // common kind: 1,957 of them in one repo's controllers and helpers, every Hapi route
    // handler among them. Without this they are invisible to `callers`, and no data fact can
    // be attributed to the handler that reads it.
    //
    // Only function-valued properties are taken, so configuration objects contribute nothing.
    if (ts.isObjectLiteralExpression(n)) {
      for (const prop of n.properties) {
        let name = "";
        let body: ts.Node | undefined;
        if (ts.isPropertyAssignment(prop) && prop.name) {
          const init = prop.initializer;
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            name = prop.name.getText(sf).replace(/['"`]/g, "");
            body = init;
          }
        } else if (ts.isMethodDeclaration(prop) && prop.name) {
          // `{ async fulfill(req, h) {} }` — the shorthand form.
          name = prop.name.getText(sf).replace(/['"`]/g, "");
          body = prop;
        }
        if (!name || !body) continue;
        const id = add(name, "function", prop, true);
        scope.push(id);
        body.forEachChild(walk);
        scope.pop();
      }
      // The object's non-function properties still need walking for nested routes and calls.
      for (const prop of n.properties) {
        const isFn = (ts.isPropertyAssignment(prop) &&
          (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))) ||
          ts.isMethodDeclaration(prop);
        if (!isFn) walk(prop);
      }
      return;
    }

    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      edges.push({
        from: symbolId(repo, relPath, "*"),
        to: resolveImport(repo, root, relPath, spec),
        kind: "imports", repo, ref, raw: spec,
      });
    }

    if (ts.isCallExpression(n)) {
      const from = self();
      if (from) {
        const e = n.expression;
        // `a.b()` is attributed to `b`, which is what a reader means by "who calls b".
        const name = ts.isPropertyAccessExpression(e) ? e.name.text
          : ts.isIdentifier(e) ? e.text : "";
        if (name) edges.push({ from, to: "", kind: "calls", repo, ref, raw: name });
      }
    }
    n.forEachChild(walk);
  };

  sf.forEachChild(walk);
  return { nodes, edges, parsed: true, calls: true };
}

/** Relative specifiers resolve to a path; bare ones stay as the package name. */
function resolveImport(repo: string, root: string, from: string, spec: string): string {
  if (!spec.startsWith(".")) return `pkg:${spec}`;
  const abs = resolve(dirname(join(root, from)), spec);
  return `${repo}:${relative(root, abs)}`;
}

/**
 * Python: declarations only, no call graph.
 *
 * A half-right call graph is worse than none — it reports a blast radius that is confidently
 * incomplete. This is recorded in `coverage` as parsed-for-symbols-only so a query can say what
 * it does not know.
 *
 * End lines come from indentation rather than being left equal to the start line. They are not
 * decoration: the line range is how a data fact is attributed to the function containing it, so
 * a zero-length range means every query in a Python file belongs to nothing.
 */
function extractPython(repo: string, ref: string, relPath: string, text: string): Extracted {
  const lines = text.split("\n");
  const nodes: SymbolNode[] = [];
  const open: Array<{ node: SymbolNode; indent: number }> = [];

  const closeTo = (indent: number, endLine: number) => {
    while (open.length && open[open.length - 1]!.indent >= indent) {
      open.pop()!.node.endLine = endLine;
    }
  };

  lines.forEach((raw, i) => {
    const line = i + 1;
    if (!raw.trim() || /^\s*#/.test(raw)) return;
    const indent = raw.length - raw.trimStart().length;

    const c = /^(\s*)class\s+([A-Za-z_]\w*)/.exec(raw);
    const d = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(raw);
    if (!c && !d) { closeTo(indent, line - 1); return; }

    closeTo(indent, line - 1);
    const enclosing = open[open.length - 1]?.node;
    const bare = (c?.[2] ?? d?.[2])!;
    const name = enclosing && enclosing.kind === "class" ? `${enclosing.name}.${bare}` : bare;
    const node: SymbolNode = {
      id: symbolId(repo, relPath, name), repo, ref, path: relPath, name,
      kind: c ? "class" : enclosing?.kind === "class" ? "method" : "function",
      line, endLine: lines.length, exported: !bare.startsWith("_"),
    };
    nodes.push(node);
    open.push({ node, indent });
  });
  closeTo(0, lines.length);
  return { nodes, edges: [], parsed: true, calls: false };
}

/**
 * Turn `raw` call names into real edges where a unique target exists.
 *
 * AMBIGUITY IS KEPT, NOT GUESSED. A name defined in several places resolves to none of them and
 * keeps its `raw`, because picking one at random produces a blast radius that is wrong in a way
 * nobody can see. Queries report those separately as unresolved — a finding rather than a
 * silent omission.
 *
 * Resolution is scoped to one repository and one branch. Across repositories a shared name like
 * `handler` means nothing, and across branches it would join two different versions of the same
 * function.
 */
export interface Resolution {
  edges: Edge[];
  /** Target found uniquely. */
  resolved: number;
  /** The name is defined in several places in scope — kept raw rather than guessed. */
  ambiguous: number;
  /** No definition in scope at all: a library, a builtin, a runtime method. Expected. */
  external: number;
}

export function resolveEdges(nodes: SymbolNode[], edges: Edge[]): Resolution {
  const byScope = new Map<string, Map<string, string[]>>();
  for (const n of nodes) {
    const scope = `${n.repo}|${n.ref}`;
    let byName = byScope.get(scope);
    if (!byName) { byName = new Map(); byScope.set(scope, byName); }
    const short = n.name.includes(".") ? n.name.slice(n.name.lastIndexOf(".") + 1) : n.name;
    for (const key of short === n.name ? [short] : [short, n.name]) {
      const list = byName.get(key);
      if (list) list.push(n.id); else byName.set(key, [n.id]);
    }
  }

  // Split deliberately. "Unresolved" as one number hides the only part that is a problem:
  // a call to `console.log` has no target in the repo and never will, while a call to a name
  // defined in three places is a real hole in the blast radius. Reporting them together makes
  // an expected 85% look like a broken index.
  let resolved = 0, ambiguous = 0, external = 0;
  const out = edges.map((e) => {
    if (e.to || !e.raw) return e;
    const hits = byScope.get(`${e.repo}|${e.ref}`)?.get(e.raw);
    if (hits?.length === 1) { resolved++; return { ...e, to: hits[0]! }; }
    if (hits && hits.length > 1) ambiguous++; else external++;
    return e;
  });
  return { edges: out, resolved, ambiguous, external };
}
