import ts from "typescript";
import { dirname, join, relative, resolve } from "node:path";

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
  | "const" | "enum" | "module"
  /**
   * A name bound by a pattern, a loop, a parameter or a class field.
   *
   * Separate from `const` because it is a different thing to a reader and to a query: a
   * parameter is the function's contract, a destructured binding is a shape the caller must
   * supply, and a loop variable is one element of something. Lumping them in with `const`
   * also made them candidates for a call, which they almost never are.
   */
  | "binding" | "param" | "field";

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
  /**
   * The condition this call sits inside, when it sits inside one.
   *
   * An order routes one way when `smart_allocation` is on and another way when it is not, and
   * that difference is invisible in a call graph: both paths are edges from the same function.
   * Recording the guard makes "what only happens when this flag is set" answerable, which is
   * the question a configuration-driven estate actually gets asked.
   *
   * The condition's TEXT is kept, not an interpretation of it. Deciding what a condition means
   * requires evaluating it, which needs the data; quoting it lets a person decide.
   */
  when?: string;
  /**
   * The module the receiver's type was imported from — `@pidge/alert-client`.
   *
   * This is the evidence that decides WHICH definition a call reaches when a class name is
   * used in more than one repository. `AlertClient` is declared in two repos here; only the
   * import says which one this file means.
   */
  via?: string;
  /** The receiver of a method call was never identified — see Resolution.unknownReceiver. */
  unknownReceiver?: true;
}

export interface Extracted {
  nodes: SymbolNode[];
  edges: Edge[];
  /** False for a language with no extractor — the caller records it as uncovered. */
  parsed: boolean;
  /** True when call edges were produced; declaration-only languages set this false. */
  calls: boolean;
}

import { languageOf, extensionOf } from "./languages.js";
import { extractDeclarations, SHAPES } from "./declarations.js";

/** Kept as the module's own name for an extension, now answered in one place. */
export const extOf = extensionOf;

/**
 * Methods that belong to the language, not to this codebase.
 *
 * `rows.map(...)` records a call to `map`. If any repository also defines a method called
 * `map` — and in a large estate one always does — the call is counted as AMBIGUOUS, and the
 * blind-spot figure fills with builtins. It read as 74,000 unresolvable calls when the great
 * majority were `Array.prototype.map` and `Promise.prototype.then`.
 *
 * Skipped only when the receiver's type is unknown. `this.repository.find(...)` on a declared
 * type still resolves, because there the name is qualified and means something specific.
 *
 * This is about honesty in the number, not about hiding work: a metric that counts the
 * language itself as a gap cannot be used to judge whether the index is improving.
 */
const BUILTIN_METHODS = new Set([
  // Array and iterable
  "map", "filter", "reduce", "forEach", "find", "findIndex", "some", "every", "includes",
  "push", "pop", "shift", "unshift", "slice", "splice", "concat", "join", "sort", "reverse",
  "flat", "flatMap", "indexOf", "lastIndexOf", "fill", "keys", "values", "entries",
  // Promise
  "then", "catch", "finally", "all", "allSettled", "race", "resolve", "reject",
  // String
  "split", "trim", "trimStart", "trimEnd", "replace", "replaceAll", "toLowerCase",
  "toUpperCase", "startsWith", "endsWith", "padStart", "padEnd", "repeat", "substring",
  "substr", "charAt", "charCodeAt", "codePointAt", "normalize", "localeCompare", "match",
  "matchAll", "search",
  // Object, Map, Set, JSON, number, date
  "toString", "valueOf", "hasOwnProperty", "toFixed", "toPrecision", "getTime", "toISOString",
  "stringify", "parse", "assign", "freeze", "add", "delete", "clear", "has",
  // Node and timers
  "on", "once", "off", "emit", "bind", "call", "apply", "setTimeout", "setInterval",
]);

/**
 * The name given to a callback that nothing else names.
 *
 * `app.post("/v1/holds", async (req, res) => { … })` declares a function with no name, at
 * module level, so it had no enclosing symbol — and every call inside it was therefore
 * attributed to nothing and DROPPED. On an Express service that is the entire request path.
 *
 * Named after the call that receives it, so the symbol is something a person recognises:
 * `POST /v1/holds` rather than `anonymous@14`. api.ts derives the same name for the route's
 * handler, which is what joins the endpoint to the body that serves it.
 */
export function callbackName(receiver: string, firstArg: string, line: number): string {
  const path = firstArg.replace(/^['"`]|['"`]$/g, "");
  // " handler" so it is not word-for-word the endpoint's own label: "POST /v1/holds handled
  // by POST /v1/holds" reads as a bug even when it is right.
  if (/^\/[^\s]*$/.test(path) && receiver) return `${receiver.toUpperCase()} ${path} handler`;
  return `${receiver || "callback"}@${line}`;
}

export const symbolId = (repo: string, path: string, name: string): string => `${repo}:${path}:${name}`;

/**
 * Every name a binding pattern introduces.
 *
 * `const { a, b: { c }, ...rest } = x` binds four names, and `const [first, , third] = y`
 * binds two. None of them was recorded, so "every variable in this repository" was missing
 * the whole destructured half of a modern codebase.
 */
function patternNames(name: ts.BindingName, out: Array<{ name: string; node: ts.Node }> = []):
Array<{ name: string; node: ts.Node }> {
  if (ts.isIdentifier(name)) { out.push({ name: name.text, node: name }); return out; }
  for (const el of name.elements) {
    // An array pattern's hole — `const [, second] = x` — has no binding at all.
    if (ts.isOmittedExpression(el)) continue;
    patternNames(el.name, out);
  }
  return out;
}

export function extractSymbols(
  repo: string, ref: string, root: string, relPath: string, text: string,
): Extracted {
  // Which extractor to use is the language table's answer, not a list repeated here.
  switch (languageOf(relPath)?.symbols) {
    case "calls": return extractTs(repo, ref, root, relPath, text);
    case "declarations": {
      // Python is indentation-structured and has its own reader; everything else is a brace
      // or `end` language and shares one.
      const shape = languageOf(relPath)?.shape;
      if (!shape) return extractPython(repo, ref, relPath, text);
      const spec = SHAPES[shape];
      if (!spec) return { nodes: [], edges: [], parsed: false, calls: false };
      return {
        nodes: extractDeclarations(repo, ref, relPath, text, spec),
        edges: [], parsed: true, calls: false,
      };
    }
    default: return { nodes: [], edges: [], parsed: false, calls: false };
  }
}

function extractTs(repo: string, ref: string, root: string, relPath: string, text: string): Extracted {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const nodes: SymbolNode[] = [];
  const edges: Edge[] = [];
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  /**
   * What type is each name in this file?
   *
   * Without it, `this.alertClient.raise(...)` records a call to the bare name `raise`, which
   * five repositories here define — so it resolves to none of them and the edge is lost. With
   * it, the call records `AlertClient.raise`, which exactly one class defines, and the edge
   * crosses the repository boundary to where that class actually lives.
   *
   * This is the single largest source of unresolved calls in a dependency-injected codebase,
   * because every service reaches its collaborators through a constructor-injected field.
   *
   * Only DECLARED types are used — an annotation someone wrote, or a `new X()`. Nothing is
   * inferred, so a name whose type is genuinely unknown stays unresolved rather than guessed.
   */
  /**
   * Keyed by ENCLOSING CLASS, not by bare name.
   *
   * One flat map per file meant two classes in one file that both inject a collaborator under
   * the same parameter name — `repository`, `logger`, `service`, the everyday names in a
   * dependency-injected codebase — overwrote each other. The later class won for BOTH, so
   * `OrderService.save()` recorded a call to `UserRepository.save`, and if that name resolved
   * uniquely elsewhere the result was a confident edge to entirely the wrong class. A false
   * resolved edge is worse than an unresolved one: nothing downstream can tell it is wrong.
   */
  const typeOf = new Map<string, string>();
  /** Names whose type is genuinely contested at the same scope — never guessed at. */
  const contested = new Set<string>();
  const typeKey = (cls: string, name: string): string => `${cls}\u0000${name}`;

  /** Imported type name → the module it came from. The disambiguator for a shared class name. */
  const importedFrom = new Map<string, string>();

  /** The named type of an annotation, when it is a plain reference. */
  const typeName = (t: ts.TypeNode | undefined): string => {
    if (!t) return "";
    if (ts.isTypeReferenceNode(t)) {
      const n = t.typeName;
      return ts.isIdentifier(n) ? n.text : n.right.text;
    }
    // `Model<Order>` and `Promise<X>` carry their meaning in the argument, but a call on them
    // is a call on the wrapper, so the wrapper is the right answer here.
    return "";
  };

  const noteType = (cls: string, name: string, t: ts.TypeNode | undefined, init?: ts.Expression): void => {
    if (!name) return;
    const declared = typeName(t) ||
      (init && ts.isNewExpression(init) && ts.isIdentifier(init.expression) ? init.expression.text : "");
    if (!declared) return;
    const key = typeKey(cls, name);
    const seen = typeOf.get(key);
    // Two different declared types for one name in one scope: the file is telling us the name
    // is reused. Refusing is the honest answer — a guess here becomes a wrong edge.
    if (seen && seen !== declared) { contested.add(key); return; }
    typeOf.set(key, declared);
  };

  /** The declared type of a name as seen from inside `cls`, falling back to file scope. */
  const lookupType = (cls: string, name: string): string => {
    for (const where of cls ? [cls, ""] : [""]) {
      const key = typeKey(where, name);
      if (contested.has(key)) return "";
      const hit = typeOf.get(key);
      if (hit) return hit;
    }
    return "";
  };

  // Collect types first, so a call earlier in the file than its declaration still resolves.
  const collectTypes = (n: ts.Node, cls = ""): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      const named = n.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) importedFrom.set(el.name.text, spec);
      }
      if (n.importClause?.name) importedFrom.set(n.importClause.name.text, spec);
    }
    // `const { raise } = require("@pidge/alert-client")` and `const moment = require("moment")`.
    // The monolith is CommonJS throughout, so without this it has no import information at
    // all — and every call to a library name that a local file also defines was counted as
    // an ambiguity in this codebase rather than a call into a package.
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isCallExpression(n.initializer)
      && ts.isIdentifier(n.initializer.expression) && n.initializer.expression.text === "require"
      && n.initializer.arguments.length === 1) {
      const arg = n.initializer.arguments[0]!;
      if (ts.isStringLiteral(arg)) {
        if (ts.isIdentifier(n.name)) importedFrom.set(n.name.text, arg.text);
        else if (ts.isObjectBindingPattern(n.name)) {
          for (const el of n.name.elements) {
            if (ts.isIdentifier(el.name)) importedFrom.set(el.name.text, arg.text);
          }
        }
      }
    }
    const here = (ts.isClassDeclaration(n) || ts.isClassExpression(n)) && n.name ? n.name.text : cls;
    // `constructor(private readonly alertClient: AlertClient)` — the NestJS shape.
    if (ts.isParameter(n) && ts.isIdentifier(n.name)) noteType(here, n.name.text, n.type, n.initializer);
    // `private alertClient: AlertClient;`
    if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name)) noteType(here, n.name.text, n.type, n.initializer);
    // `const client: AlertClient = …` / `const client = new AlertClient()`
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) noteType(here, n.name.text, n.type, n.initializer);
    n.forEachChild((c) => collectTypes(c, here));
  };
  collectTypes(sf);

  /** Declarations in scope, innermost last — a call is attributed to the one enclosing it. */
  const scope: string[] = [];
  const self = () => scope[scope.length - 1];
  /** Enclosing class names, innermost last — the scope a receiver's type is read from. */
  const classes: string[] = [];
  const inClass = () => classes[classes.length - 1] ?? "";

  /** How many symbols in this file have already claimed each id. */
  const claimed = new Map<string, number>();

  /**
   * Record a symbol, giving it an id nothing else in the file holds.
   *
   * A file-and-name id collides whenever one file declares the same name twice — and the
   * commonest shape in this estate does exactly that: an array of route objects, each with a
   * `handler` property. Every handler got the id `repo:routes.js:handler`, so anything looking
   * a symbol up by id found the first and the rest did not exist. The line disambiguates, and
   * `name` is left alone so searching by name still finds all of them.
   */
  const add = (name: string, kind: SymbolKind, n: ts.Node, exported: boolean): string => {
    const base = symbolId(repo, relPath, name);
    const line = lineOf(n.getStart(sf));
    const seen = claimed.get(base) ?? 0;
    claimed.set(base, seen + 1);
    const id = seen === 0 ? base : `${base}@${line}`;
    nodes.push({
      id, repo, ref, path: relPath, name, kind,
      line, endLine: lineOf(n.getEnd()), exported,
    });
    return id;
  };

  /**
   * A name bound inside something, recorded WITH the edge that says where.
   *
   * Containment used to be implicit in the line ranges. That is enough to attribute a SQL
   * statement to a function, and not enough to answer "which variables does this function
   * touch" — which needs an edge, not an interval test.
   */
  const bind = (name: string, kind: SymbolKind, n: ts.Node, exported = false): string => {
    const id = add(name, kind, n, exported);
    const holder = self();
    if (holder && holder !== id) edges.push({ from: holder, to: id, kind: "contains", repo, ref });
    return id;
  };

  /**
   * The parameters of a function-like, bound to it.
   *
   * A parameter is the function's contract — the thing a caller must supply — and it was the
   * one category of name the graph had no record of at all. A NestJS constructor's
   * parameters are also its injected dependencies, so this is how a service's collaborators
   * become visible as nodes rather than as types mentioned in a signature.
   */
  const params = (n: ts.SignatureDeclarationBase): void => {
    for (const p of n.parameters) {
      for (const b of patternNames(p.name)) bind(b.name, "param", b.node);
    }
  };

  const isExported = (n: ts.Node): boolean =>
    !!(ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Export);

  /** Conditions enclosing the current node, innermost last. */
  const guards: string[] = [];

  const walk = (n: ts.Node): void => {
    // `if (cfg.smart_allocation) { … }` — the THEN branch is guarded by the condition; the
    // ELSE branch is guarded by its negation, and saying so is the whole point.
    if (ts.isIfStatement(n)) {
      const cond = n.expression.getText(sf).replace(/\s+/g, " ").slice(0, 120);
      guards.push(cond);
      walk(n.thenStatement);
      guards.pop();
      if (n.elseStatement) {
        guards.push(`!(${cond})`);
        walk(n.elseStatement);
        guards.pop();
      }
      walk(n.expression);
      return;
    }
    // `a ? b() : c()` guards each side the same way.
    if (ts.isConditionalExpression(n)) {
      const cond = n.condition.getText(sf).replace(/\s+/g, " ").slice(0, 120);
      walk(n.condition);
      guards.push(cond); walk(n.whenTrue); guards.pop();
      guards.push(`!(${cond})`); walk(n.whenFalse); guards.pop();
      return;
    }

    /**
     * A callback with no enclosing symbol becomes one, so its body is not lost.
     *
     * Only when `scope` is empty: a callback INSIDE a named function already attributes to
     * that function, and naming every `.map()` body would add tens of thousands of nodes
     * that answer nothing.
     */
    // A callback's own parameters are variables the body reads, whether or not the callback
    // gets a name. They attribute to whatever named thing encloses it.
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && scope.length) params(n);

    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && !scope.length && !n.name) {
      const parent = n.parent;
      let label = "";
      if (parent && ts.isCallExpression(parent)) {
        const callee = parent.expression;
        const verb = ts.isPropertyAccessExpression(callee) ? callee.name.text
          : ts.isIdentifier(callee) ? callee.text : "";
        const first = parent.arguments[0];
        label = callbackName(verb, first ? first.getText(sf) : "", lineOf(n.getStart(sf)));
      } else {
        label = callbackName("", "", lineOf(n.getStart(sf)));
      }
      const id = add(label, "function", n, false);
      scope.push(id); n.forEachChild(walk); scope.pop();
      return;
    }

    if (ts.isFunctionDeclaration(n) && n.name) {
      const id = add(n.name.text, "function", n, isExported(n));
      scope.push(id);
      params(n);
      n.forEachChild(walk);
      scope.pop();
      return;
    }

    // `for (const row of rows)` and `for (let i = 0; …)` bind a name the body uses, and it
    // was recorded nowhere. The initializer is a variable statement only in the C-style form.
    if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
      const init = n.initializer;
      if (ts.isVariableDeclarationList(init)) {
        for (const d of init.declarations) {
          for (const b of patternNames(d.name)) bind(b.name, "binding", b.node);
        }
      }
      walk(n.expression);
      walk(n.statement);
      return;
    }
    // A named class EXPRESSION — `const X = class Foo { … }` — is tracked the same way.
    // collectTypes already keys its properties under "Foo", so without pushing the name
    // here the lookup during the walk missed them and a call that used to resolve stopped.
    if (ts.isClassExpression(n) && n.name) {
      classes.push(n.name.text);
      n.forEachChild(walk);
      classes.pop();
      return;
    }
    if (ts.isClassDeclaration(n) && n.name) {
      const id = add(n.name.text, "class", n, isExported(n));
      for (const h of n.heritageClauses ?? []) {
        for (const t of h.types) {
          edges.push({ from: id, to: "", kind: "implements", repo, ref, raw: t.expression.getText(sf) });
        }
      }
      classes.push(n.name.text);
      scope.push(id);
      for (const m of n.members) {
        if (ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m)) {
          const mn = ts.isConstructorDeclaration(m) ? "constructor" : m.name?.getText(sf) ?? "";
          if (!mn) continue;
          const mid = add(`${n.name.text}.${mn}`, "method", m, isExported(n));
          edges.push({ from: id, to: mid, kind: "contains", repo, ref });
          scope.push(mid);
          params(m);
          m.forEachChild(walk);
          scope.pop();
        } else if (ts.isPropertyDeclaration(m) && m.name) {
          // `field = 7` and `static S = 8` are state the class owns, and every query about
          // what a class holds needs them.
          const fn = m.name.getText(sf);
          if (fn) {
            const fid = add(`${n.name.text}.${fn}`, "field", m, isExported(n));
            edges.push({ from: id, to: fid, kind: "contains", repo, ref });
          }
          if (m.initializer) walk(m.initializer);
        } else walk(m);
      }
      scope.pop(); classes.pop(); return;
    }
    if (ts.isInterfaceDeclaration(n)) { add(n.name.text, "interface", n, isExported(n)); return; }
    if (ts.isTypeAliasDeclaration(n)) { add(n.name.text, "type", n, isExported(n)); return; }
    if (ts.isEnumDeclaration(n)) { add(n.name.text, "enum", n, isExported(n)); return; }
    if (ts.isVariableStatement(n)) {
      const exported = isExported(n);
      for (const d of n.declarationList.declarations) {
        // A pattern binds several names and an identifier binds one. Both are variables
        // somebody can read, and the question "which variables does this touch" needs both.
        if (!ts.isIdentifier(d.name)) {
          for (const b of patternNames(d.name)) bind(b.name, "binding", b.node, exported);
          if (d.initializer) walk(d.initializer);
          continue;
        }
        const init = d.initializer;
        // `const f = () => {}` is a function by any useful definition.
        const fnLike = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        // Through `bind`, so an ordinary local carries the edge saying which function holds
        // it. Without that, "which variables does this function touch" is an interval test
        // over line ranges rather than something a graph query can answer.
        const id = bind(d.name.text, fnLike ? "function" : "const", d, exported);
        if (init) {
          /**
           * A plain variable does not OWN the calls in its initializer.
           *
           * `const base = await basePrice(sku)` inside `quote` made `base` the caller, so the
           * call graph recorded `base calls basePrice` and `quote` called nothing. On this
           * estate 50,225 of 192,000 call edges hung off variable names that way, which
           * fragments every caller query and every region built from them. A function-valued
           * variable is a real owner; so is a module-level one with nothing around it. An
           * ordinary local in the middle of a function is neither.
           */
          const owns = fnLike || !scope.length;
          if (owns) scope.push(id);
          // Walk the initializer ITSELF when it is an object literal, not its children: the
          // object-literal branch below is what turns function-valued properties into
          // symbols, and descending past the object meant it never saw one. A helper written
          // as `let mx = { add_log() {…}, … }` — the commonest shape in this estate's helper
          // modules — contributed a single file-spanning `const`, so every fact inside it was
          // attributed to `mx` rather than to the function that actually reads the column.
          // …and the same for a class expression: descending past it meant the branch that
          // tracks the enclosing class name never saw it.
          // The initializer ITSELF, not its children.
          //
          // `const base = basePrice(sku)` has the call AS the initializer, so descending to
          // its children visited the callee name and the argument and never the call — the
          // edge was lost outright. It only appeared when something wrapped it, which is why
          // `const x = await f()` worked and `const x = f()` did not.
          walk(init);
          if (owns) scope.pop();
        }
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
        if (ts.isPropertyAccessExpression(e)) {
          const method = e.name.text;
          // Qualify the call with the receiver's declared type when it is known:
          // `this.alertClient.raise` becomes `AlertClient.raise`, which one class defines,
          // instead of `raise`, which five repositories define.
          const recv = e.expression;
          let holder = "";
          if (ts.isPropertyAccessExpression(recv) && recv.expression.kind === ts.SyntaxKind.ThisKeyword) {
            holder = lookupType(inClass(), recv.name.text);
          } else if (ts.isIdentifier(recv)) {
            holder = lookupType(inClass(), recv.text);
          }
          // An unqualified builtin is a call into the language, not into this codebase.
          if (!holder && BUILTIN_METHODS.has(method)) { n.forEachChild(walk); return; }

          // Where the call goes, in order of how much it is actually known:
          //   the receiver's declared TYPE, then the receiver's own IMPORT.
          // `logger.info()` has no type, but the file wrote `const logger = require("pino")`
          // — so the call goes to pino, not to whichever local function is also called
          // `info`. Without this, every logger, every `Boom.badRequest` and every `_.get` in
          // the estate was counted as an ambiguity in this codebase.
          const recvName = ts.isIdentifier(recv) ? recv.text
            : ts.isPropertyAccessExpression(recv) && ts.isIdentifier(recv.expression)
              ? recv.expression.text : "";
          const via = (holder ? importedFrom.get(holder) : undefined)
            ?? (recvName ? importedFrom.get(recvName) : undefined);
          const when = guards.length ? guards[guards.length - 1] : undefined;
          edges.push({
            from, to: "", kind: "calls", repo, ref,
            raw: holder ? `${holder}.${method}` : method,
            ...(via ? { via } : {}),
            // A bare method name whose receiver was never identified. Matching it against
            // local functions of the same name is a coin toss, and reporting the collision as
            // a hole in the blast radius is a different claim from the truth, which is that
            // nothing here knows what object this is.
            ...(holder ? {} : { unknownReceiver: true as const }),
            ...(when ? { when } : {}),
          });
        } else if (ts.isIdentifier(e)) {
          const when = guards.length ? guards[guards.length - 1] : undefined;
          // Where the NAME came from, when this file imported it. A call to `findOne` in a
          // file that imported `findOne` from a package is a call into that package, however
          // many local symbols happen to share the name.
          const nameVia = importedFrom.get(e.text);
          edges.push({
            from, to: "", kind: "calls", repo, ref, raw: e.text,
            ...(nameVia ? { via: nameVia } : {}),
            ...(when ? { when } : {}),
          });
        }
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
  /**
   * A method call whose receiver was never identified.
   *
   * Reported apart from `ambiguous` because it is a different fact. An ambiguous call is a
   * hole in THIS codebase's blast radius; an unknown receiver is usually `logger.info()` or
   * `res.send()` — a call into something that was never going to be in the graph. Counting
   * them together made the index look 65,000 facts short of the truth when it was not.
   */
  unknownReceiver: number;
  /** No definition in scope at all: a library, a builtin, a runtime method. Expected. */
  external: number;
  /** Resolved by a qualified name to a definition in ANOTHER repository. */
  crossRepo: number;
  /**
   * The caller's own file binds the name, so the call is local whatever else shares it.
   *
   * Counted apart because it is not a hole: the target is a parameter, a destructured
   * import, a closure variable — something with no body to point at. Reported as ambiguity
   * it made 13,895 perfectly ordinary calls look like gaps in the blast radius.
   */
  shadowed: number;
}

/** A module path without its extension, so an import and a file compare equal. */
function stem(path: string): string {
  return path.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "").replace(/\/index$/, "");
}

/** Declarations that have a body a call could reach. Everything else holds a value. */
const CALLABLE: ReadonlySet<string> = new Set(["function", "method", "class"]);

/** Does this import specifier point inside the estate — a relative path or an owned package? */
function isLocalSpecifier(via: string | undefined, internalPackages: string[]): boolean {
  // No import at all means the name was declared in this file or its scope: local.
  if (!via) return true;
  if (via.startsWith(".") || via.startsWith("/")) return true;
  return internalPackages.some((p) => via === p || via.startsWith(p));
}

export function resolveEdges(
  nodes: SymbolNode[], edges: Edge[], internalPackages: string[] = [],
): Resolution {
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
  /**
   * Qualified names, indexed across the WHOLE estate.
   *
   * `AlertClient.raise` names one class, and that class lives in whichever repository owns it
   * — which is precisely the edge worth having, because it crosses a repository boundary that
   * nothing else in the graph crosses. A bare name stays repo-scoped: `handler` means nothing
   * across repositories and matching it globally would invent edges wholesale.
   */
  const qualified = new Map<string, Array<{ id: string; ref: string; site: string }>>();
  for (const n of nodes) {
    if (!n.name.includes(".")) continue;
    const list = qualified.get(n.name);
    const entry = { id: n.id, ref: n.ref, site: `${n.repo}/${n.path}` };
    if (list) list.push(entry); else qualified.set(n.name, [entry]);
  }

  /** What each symbol IS, so a call is never resolved to something that cannot be called. */
  const kindOf = new Map(nodes.map((n) => [n.id, n.kind]));
  const nodeOf = new Map(nodes.map((n) => [n.id, n]));

  /**
   * Scope. A name defined in several files is only ambiguous if the CALLER could have meant
   * any of them, and in a language with modules it almost never could: it meant the one in
   * its own file, the one it imported, or something it bound locally. Those are not guesses —
   * they are how the language resolves the name — and together they settle 99.7% of what was
   * being reported as a hole in the blast radius.
   */
  const fileImports = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.kind !== "imports" || !e.to || e.to.startsWith("pkg:")) continue;
    // An import edge hangs off a synthetic `repo:path:*` id rather than a real node.
    const path = e.from.slice(e.repo.length + 1, e.from.lastIndexOf(":"));
    const k = `${e.repo}|${e.ref}|${path}`;
    const set = fileImports.get(k) ?? new Set<string>();
    set.add(stem(e.to.slice(e.to.indexOf(":") + 1)));
    fileImports.set(k, set);
  }
  /** Every name a file binds, of any kind — a local binding shadows a function elsewhere. */
  const fileBinds = new Map<string, Set<string>>();
  for (const n of nodes) {
    const k = `${n.repo}|${n.ref}|${n.path}`;
    const set = fileBinds.get(k) ?? new Set<string>();
    set.add(n.name.includes(".") ? n.name.slice(n.name.lastIndexOf(".") + 1) : n.name);
    fileBinds.set(k, set);
  }

  let resolved = 0, ambiguous = 0, external = 0, crossRepo = 0, unknownReceiver = 0;
  let shadowed = 0;
  const out = edges.map((e) => {
    if (e.to || !e.raw) return e;

    let hits = byScope.get(`${e.repo}|${e.ref}`)?.get(e.raw);
    // Only a declaration with a BODY is a candidate for a call. A const holds a value, a
    // parameter is a name the caller fills in, a field is state — `t` is a local const in 34
    // files, and every `t(...)` in the estate was ambiguous between all of them.
    if (hits && hits.length > 1) {
      const callable = hits.filter((id) => CALLABLE.has(kindOf.get(id) ?? ""));
      if (callable.length) hits = callable;
    }
    // Narrow by scope, in the order the language itself would.
    const caller = nodeOf.get(e.from);
    if (hits && hits.length > 1 && caller) {
      const here = hits.filter((id) => nodeOf.get(id)?.path === caller.path);
      if (here.length) hits = here;
      if (hits.length > 1) {
        const imported = fileImports.get(`${e.repo}|${e.ref}|${caller.path}`);
        if (imported) {
          const fromImport = hits.filter((id) => imported.has(stem(nodeOf.get(id)?.path ?? "")));
          if (fromImport.length) hits = fromImport;
          else {
            /**
             * A barrel: the import names a DIRECTORY (`./services` → src/services) and the
             * definition lives one level inside it, re-exported by the directory's index.
             * The import still says where the call goes; it goes through one hop the direct
             * path match cannot see. Deeper re-export chains stay ambiguous — honestly.
             */
            const viaBarrel = hits.filter((id) => {
              const sp = stem(nodeOf.get(id)?.path ?? "");
              const dir = sp.slice(0, sp.lastIndexOf("/"));
              return dir.length > 0 && imported.has(dir);
            });
            if (viaBarrel.length) hits = viaBarrel;
          }
        }
      }
    }
    if (hits?.length === 1) { resolved++; return { ...e, to: hits[0]! }; }

    // Same-scope lookup failed or was ambiguous. A qualified name gets a second chance across
    // the estate, but only when ONE definition site owns it — several sites means several
    // answers, and the rule against guessing holds exactly as it does everywhere else.
    if (e.raw.includes(".")) {
      let all = qualified.get(e.raw) ?? [];

      // Several definitions of the same class name: the IMPORT decides. A specifier's last
      // segment (`@scope/alert-client` -> `alert-client`) is matched against the defining
      // file's path, which is where a package of that name lives in a monorepo. Without this
      // the choice would be a coin toss between two real classes.
      if (all.length > 1 && e.via) {
        const seg = e.via.replace(/^@[^/]+\//, "").replace(/^\.+\//, "").split("/")[0] ?? "";
        if (seg.length > 2) {
          const narrowed = all.filter((x) => x.site.toLowerCase().includes(seg.toLowerCase()));
          if (narrowed.length) all = narrowed;
        }
      }

      const sites = [...new Set(all.map((x) => x.site))];
      if (sites.length === 1 && all.length) {
        // Prefer the definition on the caller's own branch; fall back to any, since a library
        // repo need not have a branch named the same as its consumer's.
        const pick = all.find((x) => x.ref === e.ref) ?? all[0]!;
        resolved++;
        crossRepo++;
        return { ...e, to: pick.id };
      }
      if (sites.length > 1) {
        /**
         * No import specifier, several repos defining the name: the caller can only reach
         * its OWN repo's definition. Imports do not cross repositories except through a
         * package, and a package import carries a specifier the narrowing above already
         * used — so with no specifier, the same-repo definition is the one the language
         * would bind, not a preference. Several sites within the caller's own repo is still
         * ambiguous, and stays reported as such.
         */
        if (!e.via) {
          const sameRepo = all.filter((x) => x.site.startsWith(`${e.repo}/`));
          const sameSites = [...new Set(sameRepo.map((x) => x.site))];
          if (sameSites.length === 1 && sameRepo.length) {
            const pick = sameRepo.find((x) => x.ref === e.ref) ?? sameRepo[0]!;
            resolved++;
            return { ...e, to: pick.id };
          }
        }
        ambiguous++;
        return e;
      }
    }

    // A name this file imported from outside the estate is a call into that package. The
    // local symbols sharing its name are a coincidence, and counting them as "ambiguous"
    // reported 65,000 blind spots that were almost entirely `t`, `moment`, `get` and
    // `findOne` — a number that alarms without informing, which is its own kind of lie.
    if (hits && hits.length > 1 && !isLocalSpecifier(e.via, internalPackages)) { external++; return e; }
    if (hits && hits.length > 1) {
      // The caller's own file binds this name — a parameter, a destructured hook result, a
      // local const. The call goes THERE, whatever else shares the name, and the thing it
      // goes to has no body in this graph. That is a local call, not a hole in the estate.
      // A name the file IMPORTED is bound locally too, but the import is what decides where
      // it goes — treating it as shadowing would hide a real collision between two internal
      // definitions of the same exported name.
      if (!e.via && caller && fileBinds.get(`${e.repo}|${e.ref}|${caller.path}`)?.has(e.raw)) {
        shadowed++;
        return e;
      }
      if (e.unknownReceiver) unknownReceiver++; else ambiguous++;
      return e;
    }
    external++;
    return e;
  });
  return { edges: out, resolved, ambiguous, external, crossRepo, unknownReceiver, shadowed };
}
