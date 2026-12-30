import { KIND_RANK } from "./index-model.js";
export { KIND_RANK };
const IDENT = "[A-Za-z_][A-Za-z0-9_]*";
/**
 * Words that can follow a table name but are never its alias.
 *
 * Without this the optional alias group swallows the next keyword, and the regex then
 * resumes PAST it — so the table on the other side of a JOIN disappears from the statement.
 */
const AFTER_TABLE = "(?:join|inner|left|right|full|cross|outer|natural|lateral|on|using|where"
    + "|group|order|having|limit|offset|union|intersect|except|set|values|returning|window"
    + "|for|into|with|select|and|or|not|is|as)\\b";
const QUOTED = `(?:"[^"]+"|\`[^\`]+\`|\\[[^\\]]+\\]|${IDENT})`;
/** `schema.table` → `table`; strips quoting. Comparison is lowercase everywhere. */
function bare(name) {
    const last = name.split(".").pop() ?? name;
    return last.replace(/^["`\[]|["`\]]$/g, "").toLowerCase();
}
/**
 * Functions and keywords that look exactly like a bare column.
 *
 * `current_date` takes no arguments, so the positional "followed by a parenthesis" test that
 * catches every other function cannot see it, and it was reported as a column of whichever
 * tables the statement happened to name.
 */
const NO_ARG_FUNCTIONS = new Set([
    "current_date", "current_time", "current_timestamp", "localtime", "localtimestamp",
    "current_user", "session_user", "system_user", "current_schema", "current_catalog",
    "current_role", "user", "excluded", "filter", "default",
]);
/** A table name that is not really one — SQL keywords caught by a FROM/JOIN pattern. */
const NOT_A_TABLE = new Set([
    "select", "where", "from", "join", "on", "and", "or", "as", "set", "values", "into",
    "lateral", "unnest", "dual", "only", "table",
]);
function known(t) {
    return !!t && !NOT_A_TABLE.has(t) && t.length > 1;
}
/**
 * Every string literal in a source file, with its line.
 *
 * This is a real scanner rather than a regex, and the reason is a bug the regex version
 * actually had. `` /`([^`]{12,})`/g `` cannot see nesting, so given
 *
 *     const q = `SELECT ... ${sub(`inner`)} ...`;
 *
 * it pairs the INNER closing backtick with the opening of the NEXT literal in the file and
 * returns everything between them — hundreds of lines of JavaScript — as one "SQL fragment".
 * That is where `const`, `await` and `new` came from when they were reported as unresolved
 * column names. The false positives were the visible half; the invisible half is worse, since
 * every real query swallowed inside such a span is never seen at all.
 *
 * Comments are skipped because SQL keywords are common in them, and a quote or apostrophe
 * inside one ("don't") would otherwise open a string that runs away.
 *
 * Known limit: a regex literal containing a quote (`/don't/`) can still be mistaken for the
 * start of a string. The damage is bounded — an unterminated single-quoted string is abandoned
 * at the newline rather than allowed to swallow the file — and it is the reason `'` and `"`
 * literals are not permitted to span lines.
 */
/** After these, a `/` begins a regular expression rather than a division. */
const REGEX_MAY_FOLLOW = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^", "<", ">"]);
function stringLiterals(src) {
    const out = [];
    let line = 1;
    const n = src.length;
    let i = 0;
    /**
     * Walk a template body from `from`, returning the index of its closing backtick.
     *
     * The interpolations inside it are REAL CODE, not text: they contain braces, quotes and
     * further templates. Counting only `${` as an opener and treating every `}` as a closer —
     * which is what this did — meant the brace ending an ordinary arrow-function body closed
     * the interpolation early. The scanner then read the next backtick as the end of the outer
     * template, truncating that fragment and inverting backtick parity for everything after it,
     * so a later real query in the same file could be swallowed or never seen.
     */
    function scanTemplate(from) {
        let k = from;
        while (k < n) {
            const ch = src[k];
            if (ch === "\\") {
                k += 2;
                continue;
            }
            if (ch === "\n") {
                line++;
                k++;
                continue;
            }
            if (ch === "`")
                return k;
            if (ch === "$" && src[k + 1] === "{") {
                k = scanInterpolation(k + 2);
                continue;
            }
            k++;
        }
        return k;
    }
    /**
     * Walk the code inside `${ … }`, returning the index just past its closing brace.
     *
     * This is a small JavaScript scanner, and it has to be: an interpolation holds comments,
     * regular expressions and strings, and every one of them can contain a brace or a quote
     * that means nothing. Getting a regex wrong is not a small error — `${k.replace(/'/g, "''")}`
     * read naively starts a string at the quote inside the regex and does not find its partner
     * for 207,000 characters, swallowing the rest of the file as one SQL fragment.
     */
    function scanInterpolation(from) {
        let k = from, braces = 0;
        // Whether a `/` starts a regex or divides depends on what came before it.
        let prev = "";
        while (k < n) {
            const ch = src[k];
            if (ch === "\n") {
                line++;
                k++;
                continue;
            }
            if (ch === " " || ch === "\t" || ch === "\r") {
                k++;
                continue;
            }
            if (ch === "\\") {
                k += 2;
                continue;
            }
            if (ch === "/" && src[k + 1] === "/") {
                while (k < n && src[k] !== "\n")
                    k++;
                continue;
            }
            if (ch === "/" && src[k + 1] === "*") {
                k += 2;
                while (k < n && !(src[k] === "*" && src[k + 1] === "/")) {
                    if (src[k] === "\n")
                        line++;
                    k++;
                }
                k += 2;
                prev = "/";
                continue;
            }
            if (ch === "/" && REGEX_MAY_FOLLOW.has(prev)) {
                k = scanRegex(k);
                prev = "/";
                continue;
            }
            if (ch === "`") {
                k = scanTemplate(k + 1) + 1;
                prev = "`";
                continue;
            }
            if (ch === "'" || ch === '"') {
                k = scanQuoted(k);
                prev = ch;
                continue;
            }
            if (ch === "{") {
                braces++;
                k++;
                prev = ch;
                continue;
            }
            if (ch === "}") {
                if (braces === 0)
                    return k + 1;
                braces--;
                k++;
                prev = ch;
                continue;
            }
            prev = ch;
            k++;
        }
        return k;
    }
    /** Step over a regular expression literal, character class and all. */
    function scanRegex(from) {
        let k = from + 1, inClass = false;
        while (k < n) {
            const ch = src[k];
            if (ch === "\\") {
                k += 2;
                continue;
            }
            // A regex cannot span a line. If it did, this was division after all — step over the
            // slash alone rather than guessing further.
            if (ch === "\n")
                return from + 1;
            if (ch === "[")
                inClass = true;
            else if (ch === "]")
                inClass = false;
            else if (ch === "/" && !inClass) {
                k++;
                while (k < n && /[a-z]/i.test(src[k]))
                    k++; // flags
                return k;
            }
            k++;
        }
        return from + 1;
    }
    /**
     * Step over a quoted string inside interpolated code.
     *
     * Unterminated on its line means it was never a string — an apostrophe in a comment, or a
     * quote inside something this scanner misread. Stepping over the one character mirrors what
     * the top-level scanner does and keeps the damage to that character.
     */
    function scanQuoted(from) {
        const q = src[from];
        let k = from + 1;
        while (k < n) {
            if (src[k] === "\\") {
                k += 2;
                continue;
            }
            if (src[k] === "\n")
                return from + 1;
            if (src[k] === q)
                return k + 1;
            k++;
        }
        return from + 1;
    }
    while (i < n) {
        const c = src[i];
        if (c === "\n") {
            line++;
            i++;
            continue;
        }
        if (c === "/" && src[i + 1] === "/") {
            while (i < n && src[i] !== "\n")
                i++;
            continue;
        }
        if (c === "/" && src[i + 1] === "*") {
            i += 2;
            while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
                if (src[i] === "\n")
                    line++;
                i++;
            }
            i += 2;
            continue;
        }
        if (c === "'" || c === '"') {
            const quote = c, startLine = line, start = i + 1;
            let j = start;
            while (j < n && src[j] !== quote && src[j] !== "\n")
                j += src[j] === "\\" ? 2 : 1;
            if (j < n && src[j] === quote) {
                out.push({ text: src.slice(start, j), line: startLine });
                i = j + 1;
                continue;
            }
            // Unterminated on this line — not a string (most likely a regex or an apostrophe in
            // text). Step over the opening character only, so the scan cannot run away.
            i++;
            continue;
        }
        if (c === "`") {
            const startLine = line;
            const start = i + 1;
            const end = scanTemplate(start);
            out.push({ text: src.slice(start, end), line: startLine });
            i = end + 1;
            continue;
        }
        i++;
    }
    return out;
}
/**
 * The string literals that are actually SQL.
 *
 * The test is the content, not the quoting: a fragment needs a SQL verb AND a clause that
 * names a table. False positives are cheap — a hit carries its evidence and a human dismisses
 * it in a second. False negatives are not, because nothing points at what was missed.
 */
function sqlFragments(src) {
    return stringLiterals(src).filter(({ text }) => text.length >= 12 &&
        /\b(select|insert|update|delete|from|join|into)\b/i.test(text) &&
        /\b(from|into|update|join|set)\b/i.test(text) &&
        isSqlShaped(text));
}
/**
 * Does this string have SQL's SHAPE, or is it English that happens to contain "from"?
 *
 * The keyword test alone passes ordinary prose — an echoed line reading "on THIS mac; from
 * inside a container use" registered a table called `inside` with a column called `this`.
 * Adding languages that carry more prose in strings (shell, Groovy, Perl) makes that worse,
 * not better, so the gate asks for something prose does not have: a statement verb, or a
 * clause keyword, or the `name AS (` of a common table expression.
 *
 * Deliberately NOT "must contain SELECT". Half the queries in this estate are composed from
 * fragments, and a fragment that is only `FROM trips t JOIN riders r ON …` is real SQL whose
 * verb lives in another constant.
 */
function isSqlShaped(text) {
    if (/\b(select|insert|update|delete|merge|truncate|create|alter|drop)\b/i.test(text))
        return true;
    if (/\b(where|having|values|join|limit|offset|returning|on\s+conflict)\b/i.test(text))
        return true;
    if (/\b(group|order|partition)\s+by\b/i.test(text))
        return true;
    // A CTE or derived-table fragment: `ft AS ( … )`.
    return /\b\w+\s+as\s*\(/i.test(text);
}
/**
 * Names introduced by `WITH <name> AS (…)` — CTEs.
 *
 * A CTE is referenced exactly like a table (`FROM eligible_businesses`), so without this it
 * enters the index as one. That is worse than a missing fact: it invents a table nobody can
 * find, and `where-used` on the real table loses every column the CTE was standing in for.
 */
function cteNames(sql) {
    const out = new Set();
    // The `<name> AS (` shape, with no requirement that the fragment contain the keyword WITH.
    // Requiring it missed the common case where the CTE BODIES live in one exported constant
    // (`export const TERMINAL_DETAIL_CTES_BQ = \`ft AS ( … )\``) and the WITH that consumes them
    // sits in another — the fragment declaring `ft` has no `with` in it at all.
    //
    // Nothing else uses this shape: an output alias is `expr AS name` with no parenthesis, and a
    // cast is `AS type`. A window alias (`w AS (PARTITION BY …)`) does match, and that is right —
    // a window name is not a table either.
    for (const m of sql.matchAll(new RegExp(`\\b(${IDENT})\\s+as\\s*\\(`, "gi"))) {
        const n = (m[1] ?? "").toLowerCase();
        if (n && !SQL_WORDS.has(n))
            out.add(n);
    }
    return out;
}
/**
 * What each common table expression SELECTS, so a column read from it reaches its source.
 *
 * `WITH ft AS (SELECT t.trip_id, t.distance AS km FROM trips t) SELECT ft.km FROM ft` —
 * `ft.km` is `trips.distance`. Without this the column was reported as belonging to "whatever
 * the subquery selected", which is true and useless: the whole point of the question is which
 * real table a change would touch, and a CTE is not one.
 *
 * Only exact, single-source mappings are recorded. A computed output (`sum(x) AS total`), a
 * `SELECT *`, or a name the body's own tables cannot settle is left out — a reader is better
 * served by the original gap than by a column attributed to the wrong table.
 */
export function cteProjections(sql, extraCtes, 
/** Filled with, per CTE, where a bare `*` in its select list came from. */
starsOut = new Map(), 
/**
 * Filled with the names that came from an INLINE derived table rather than a named CTE.
 *
 * The two are scoped differently and must not be pooled. A named CTE legitimately spans
 * fragments — its body and the query using it routinely live in separate constants, which
 * is why that map is file-wide. A derived table is written inside one statement and cannot
 * be referred to outside it, and its aliases are short and generic (`u`, `t1`, `rd`), so
 * pooling them across a file blends unrelated subqueries that merely share a letter.
 */
derivedOut = new Set(), 
/**
 * Filled with, per CTE, the TABLES its body names. When a column read off the CTE cannot be
 * traced to a projected item (an expression, a star nothing resolves), the body's tables are
 * still its only possible homes — the schema can often pick the one that declares it.
 */
tablesOut = new Map()) {
    const out = new Map();
    /**
     * Every subquery this statement gives a name to, named or inline.
     *
     * `WITH recent AS (SELECT …)` and `FROM (SELECT …) u` are the same construct wearing two
     * syntaxes: a query body with a name attached. Only the first was being read, so a column
     * read off an inline derived table — `u.login_time` where `u` is
     * `(SELECT a.login_time FROM attendances a) u` — stayed a gap even though the statement
     * says outright where it came from. Short aliases like `u`, `rd` and `t1` are almost all
     * of this shape, and together they were the largest remaining blind spot in the SQL reader.
     */
    const named = [];
    for (const m of sql.matchAll(new RegExp(`\\b(${IDENT})\\s+as\\s*\\(`, "gi"))) {
        const name = (m[1] ?? "").toLowerCase();
        if (!name || SQL_WORDS.has(name))
            continue;
        const body = balanced(sql, m.index + m[0].length - 1);
        if (body)
            named.push({ name, body });
    }
    // `( SELECT … ) [AS] alias` sitting where a table goes. The opening paren must be preceded
    // by FROM, JOIN or a comma, or an ordinary parenthesised expression in a WHERE clause would
    // be read as a table.
    /**
     * Where this statement's own FROM clause begins, ignoring parenthesised ones.
     *
     * A comma only joins tables AFTER it. Before it, a comma separates select-list items, and
     * `SELECT a.x, (SELECT b.name FROM b) AS owner_name FROM a` was read as a derived table
     * called `owner_name` — a scalar subquery given a column alias, which nothing will ever
     * qualify a column against.
     */
    let fromAt = -1;
    for (let i = 0, depth = 0; i < sql.length; i++) {
        const ch = sql[i];
        if (ch === "(")
            depth++;
        else if (ch === ")")
            depth--;
        else if (depth === 0 && /from/i.test(sql.slice(i, i + 4))
            && !/\w/.test(sql[i - 1] ?? " ") && !/\w/.test(sql[i + 4] ?? " ")) {
            fromAt = i;
            break;
        }
    }
    for (const m of sql.matchAll(/\b(from|join|,)\s*\(\s*select\b/gi)) {
        if (m[1] === "," && (fromAt < 0 || m.index < fromAt))
            continue;
        const open = sql.indexOf("(", m.index + (m[1] ?? "").length);
        if (open < 0)
            continue;
        const body = balanced(sql, open);
        if (!body)
            continue;
        const close = open + body.length + 1;
        const after = new RegExp(`^\\s*(?:as\\s+)?(${IDENT})`, "i").exec(sql.slice(close + 1));
        const name = (after?.[1] ?? "").toLowerCase();
        if (!name || SQL_WORDS.has(name))
            continue;
        derivedOut.add(name);
        named.push({ name, body });
    }
    for (const { name, body } of named) {
        // A nested CTE's own body is read on its own pass; this one only needs its outermost
        // SELECT, and `tablesIn` already ignores names that are themselves CTEs.
        // NOT skipped when there is no real table: a CTE that selects from another CTE has
        // none, and that is exactly the chain worth following — `t3 AS (SELECT t2.* FROM t2)`
        // was being dropped before its star was ever looked at.
        const tables = tablesIn(body, extraCtes);
        if (tables.length)
            tablesOut.set(name, tables.map((t) => t.table));
        const bodyCtes = cteAliases(body, extraCtes);
        const cols = new Map();
        const stars = [];
        for (const item of selectItems(body)) {
            // `SELECT t2.*` means every column of t2, which cannot be listed without the schema —
            // but it does say where any column read off this CTE comes from, and that is the
            // question being asked. A chain of `SELECT t3.*` CTEs is how every long report in this
            // estate is built, and each link in it was a gap.
            const star = /^\s*(?:(\w+)\.)?\*\s*$/.exec(item);
            if (star) {
                const q = (star[1] ?? "").toLowerCase();
                if (!q) {
                    for (const t of tables)
                        stars.push(t.table);
                    continue;
                }
                const own = owner(q, tables);
                if (own.sure && own.table)
                    stars.push(own.table);
                else
                    stars.push(bodyCtes.get(q) ?? q);
                continue;
            }
            const mapped = projectedColumn(item, tables);
            if (mapped)
                cols.set(mapped.as, { table: mapped.table, column: mapped.column });
        }
        if (cols.size || stars.length) {
            out.set(name, cols);
            if (stars.length)
                starsOut.set(name, [...new Set(stars)]);
        }
    }
    return out;
}
/** The text inside the parentheses that start at `open`, or "" when they never close. */
function balanced(sql, open) {
    if (sql[open] !== "(")
        return "";
    let depth = 0;
    for (let i = open; i < sql.length; i++) {
        if (sql[i] === "(")
            depth++;
        else if (sql[i] === ")") {
            depth--;
            if (depth === 0)
                return sql.slice(open + 1, i);
        }
    }
    return "";
}
/** The comma-separated items of the outermost SELECT list, with nesting respected. */
function selectItems(body) {
    const m = /\bselect\b([\s\S]*?)\bfrom\b/i.exec(body);
    if (!m?.[1])
        return [];
    const items = [];
    let depth = 0, cur = "";
    for (const c of m[1]) {
        if (c === "(")
            depth++;
        else if (c === ")")
            depth--;
        if (c === "," && depth === 0) {
            items.push(cur);
            cur = "";
            continue;
        }
        cur += c;
    }
    if (cur.trim())
        items.push(cur);
    return items;
}
/**
 * One SELECT item as `output name -> source column`, when it is a plain column reference.
 *
 * Anything computed is skipped on purpose: `sum(d.km) AS total` produces a value no table
 * holds, and recording `total` against `d` would invent a column.
 */
function projectedColumn(item, tables) {
    const t = item.trim();
    const aliased = new RegExp(`^(${IDENT}(?:\\.${IDENT})?)\\s+as\\s+(${IDENT})$`, "i").exec(t)
        ?? new RegExp(`^(${IDENT}(?:\\.${IDENT})?)\\s+(${IDENT})$`, "i").exec(t);
    const ref = aliased ? aliased[1] : t;
    const as = aliased ? aliased[2].toLowerCase() : "";
    const parts = new RegExp(`^(?:(${IDENT})\\.)?(${IDENT})$`, "i").exec(ref.trim());
    if (!parts)
        return undefined;
    const column = parts[2].toLowerCase();
    if (SQL_WORDS.has(column))
        return undefined;
    const o = owner(parts[1] ?? "", tables);
    if (!o.sure || !o.table)
        return undefined;
    return { as: as || column, table: o.table, column };
}
/**
 * Aliases given to a DERIVED TABLE — `FROM ( SELECT … ) ro`.
 *
 * `tablesIn` looks for an identifier after FROM/JOIN, so a parenthesised subquery registers no
 * table and its alias stays unknown. Every `ro.x` in the statement then looked like a column of
 * a table called `ro` — 232 sites in `pidge_backend` alone. Like a CTE, the alias names a
 * QUERY, not a table: the honest answer is that the column belongs to whatever the subquery
 * selected, which this index does not resolve.
 *
 * Matched by walking from the `(` to its own closing paren, so the alias read is the one that
 * belongs to that group and not a later one.
 */
function derivedAliases(sql) {
    const out = new Set();
    const re = /\b(?:from|join)\s*\(/gi;
    let m;
    while ((m = re.exec(sql))) {
        let i = m.index + m[0].length - 1; // at the "("
        let depth = 0;
        for (; i < sql.length; i++) {
            if (sql[i] === "(")
                depth++;
            else if (sql[i] === ")") {
                depth--;
                if (depth === 0)
                    break;
            }
        }
        if (i >= sql.length)
            continue;
        const after = sql.slice(i + 1, i + 80);
        const a = new RegExp(`^\\s*(?:as\\s+)?(${IDENT})`, "i").exec(after);
        const name = (a?.[1] ?? "").toLowerCase();
        if (name && !SQL_WORDS.has(name))
            out.add(name);
    }
    return out;
}
/** Tables named by a statement, with the alias each was given. */
function tablesIn(sql, extraCtes) {
    const ctes = cteNames(sql);
    // A query is often assembled from several template literals, so the `WITH ft AS (…)` that
    // names a CTE and the `FROM ft` that uses it land in different fragments. Names collected
    // across the whole FILE cover that; a CTE name is not reused as a real table in practice.
    if (extraCtes)
        for (const n of extraCtes)
            ctes.add(n);
    const out = [];
    // The alias must not be a KEYWORD. In `FROM priced JOIN riders rd` the optional alias
    // group matched the word JOIN, the match consumed it, and `riders` was never seen as a
    // table at all — so every column of it became unqualified and every use of `rd` became an
    // undeclared qualifier.
    const re = new RegExp(`\\b(?:from|join|into|update)\\s+(${QUOTED}(?:\\.${QUOTED})?)` +
        `(?:\\s+(?:as\\s+)?(?!${AFTER_TABLE})(${IDENT}))?`, "gi");
    let m;
    while ((m = re.exec(sql))) {
        const table = bare(m[1] ?? "");
        if (!known(table) || ctes.has(table))
            continue;
        const alias = (m[2] ?? "").toLowerCase();
        out.push({ table, alias: NOT_A_TABLE.has(alias) ? "" : alias });
    }
    return out;
}
/**
 * Aliases given to a COMMON TABLE EXPRESSION — `FROM filtered_orders fo`.
 *
 * `tablesIn` drops these on purpose, because a CTE is not a table. But the alias is still
 * how the rest of the query refers to it, so dropping it meant `fo.trip_id` was an
 * undeclared qualifier — 230 of them from one alias — when the chain
 * `fo` → `filtered_orders` → what that CTE selected → a real table is written down in full.
 */
function cteAliases(sql, extraCtes) {
    const ctes = cteNames(sql);
    if (extraCtes)
        for (const n of extraCtes)
            ctes.add(n);
    const out = new Map();
    const re = new RegExp(`\\b(?:from|join)\\s+(${IDENT})(?:\\s+(?:as\\s+)?(?!${AFTER_TABLE})(${IDENT}))?`, "gi");
    let m;
    while ((m = re.exec(sql))) {
        const name = (m[1] ?? "").toLowerCase();
        const alias = (m[2] ?? "").toLowerCase();
        if (!alias || !ctes.has(name) || NOT_A_TABLE.has(alias))
            continue;
        out.set(alias, name);
    }
    return out;
}
/**
 * A column read off a CTE that selected `*` from somewhere.
 *
 * `WITH t3 AS (SELECT t2.* …), t4 AS (SELECT t3.* …) SELECT t4.fare` — nothing lists `fare`
 * anywhere, and following the stars back says it came from whatever t2 selected from. Only
 * followed when each link has exactly ONE source: two would be a guess about which.
 */
function throughStar(name, col, cols, stars, depth = 0) {
    if (!stars || depth > 6)
        return undefined;
    const from = stars.get(name);
    if (!from || from.length !== 1)
        return undefined;
    const src = from[0];
    const direct = cols?.get(src)?.get(col);
    if (direct)
        return direct;
    if (cols?.has(src) || stars.has(src))
        return throughStar(src, col, cols, stars, depth + 1);
    // The chain ends at a real table, and every column read off it is that table's.
    return { table: src, column: col };
}
/**
 * Which table a column belongs to.
 *
 * `ra.created_at` resolves through the alias. A bare `created_at` cannot be resolved when the
 * statement names more than one table — and that is reported as unsure rather than guessed,
 * because attributing a column to the wrong table is worse than admitting the ambiguity.
 */
function owner(qualifier, tables, fileAliases) {
    if (qualifier) {
        const q = qualifier.toLowerCase();
        const byAlias = tables.find((t) => t.alias === q);
        if (byAlias)
            return { table: byAlias.table, sure: true };
        const byName = tables.find((t) => t.table === bare(q));
        if (byName)
            return { table: byName.table, sure: true };
        // Declared by ANOTHER fragment of the same file. Half the queries in this estate are
        // composed from constants — one holds `FROM flat_trips ft`, another uses `ft.trip_id` —
        // so the alias is written down, just not here. Same reasoning as the file-wide CTE pass
        // above, and only where the alias means one table across the whole file.
        const inFile = fileAliases?.get(q);
        if (inFile)
            return { table: inFile, sure: true };
        return { table: bare(q), sure: false };
    }
    if (tables.length === 1 && tables[0])
        return { table: tables[0].table, sure: true };
    return { table: "", sure: false };
}
/** Columns in one clause, tagged with a kind. */
function scanClause(clause, kind, tables, line, hits, unsure, ctes, 
/** Offset of this clause within the fragment, and the fragment's text, so each fact can
 *  report the line it is ACTUALLY on rather than the line the query opened on. */
clauseAt = 0, fragText = "", 
/** Aliases declared anywhere in this file — see `owner`. */
fileAliases, 
/** What each CTE in this file selects — see `cteProjections`. */
cteCols, 
/** Aliases that stand for a CTE — see `cteAliases`. */
cteAlias, 
/** Per CTE, where a bare `*` in it came from — see `cteProjections`. */
cteStars, 
/** Per CTE, the tables its body names — candidates for a column the projection cannot trace. */
cteTables) {
    // Newlines before an offset, counted once per call rather than per match.
    const lineAt = (offsetInClause) => {
        if (!fragText)
            return line;
        const abs = clauseAt + offsetInClause;
        let n = 0;
        for (let i = 0; i < abs && i < fragText.length; i++)
            if (fragText[i] === "\n")
                n++;
        return line + n;
    };
    const re = new RegExp(`(?:(${IDENT})\\.)?(${IDENT})`, "g");
    let m;
    while ((m = re.exec(clause))) {
        const col = (m[2] ?? "").toLowerCase();
        const hitLine = lineAt(m.index);
        if (!col || NOT_A_TABLE.has(col) || SQL_WORDS.has(col) || col.length < 2)
            continue;
        // A bind parameter is not a column. `WHERE ba.type_of_owner = $owner_type` names a
        // placeholder the driver fills in — `$x`, `:x` and `@x` across the drivers in this
        // estate — and reading it as an unqualified column invented a gap every time.
        const before = clause[m.index - 1];
        if (before === "$" || before === ":" || before === "@")
            continue;
        // A function that takes no arguments and therefore no parentheses to recognise it by.
        if (NO_ARG_FUNCTIONS.has(col))
            continue;
        // `lpad(x, 2)` is a function call, not a column. Checked positionally rather than against
        // a list of function names, because every dialect adds its own and a list is never done.
        if (clause[re.lastIndex] === "(")
            continue;
        // A bare identifier that is itself a table name is the table, not a column.
        if (!m[1] && tables.some((t) => t.table === col))
            continue;
        const o = owner(m[1] ?? "", tables, fileAliases);
        if (!o.table) {
            unsure.push({
                line: hitLine, why: `\`${col}\` is not qualified and the statement names ${tables.length} tables`,
                evidence: clause.trim().slice(0, 120),
                // The tables the STATEMENT names, not the clause. A bare column sits in a WHERE while
                // its candidate tables sit in the FROM, so without carrying them here nothing
                // downstream can tell which tables were even in play.
                tables: tables.map((t) => t.table),
                column: col,
            });
            continue;
        }
        // `sure: false` means the qualifier was not declared by this statement — a CTE, or a join
        // assembled in another fragment. Recording it anyway INVENTS a table: `ft.trip_id` became
        // a table called `ft` with a column `trip_id`, which no schema has and no search finds.
        // An unresolved qualifier is a gap, and a gap is a first-class fact here.
        if (!o.sure) {
            const q = (m[1] ?? "").toLowerCase();
            // A column read from a CTE belongs to whatever the CTE selected — and the CTE says so,
            // in its own body. `ft.km` where `ft` is `SELECT t.distance AS km FROM trips t` is
            // `trips.distance`, which is the table a change would actually touch.
            // Either the qualifier IS the CTE, or it is an alias for one.
            const viaAlias = cteAlias?.get(q);
            const name = cteCols?.has(q) || cteStars?.has(q) ? q : viaAlias;
            const through = (name ? cteCols?.get(name)?.get(col) : undefined)
                ?? (name ? throughStar(name, col, cteCols, cteStars) : undefined);
            if (through) {
                hits.push({
                    table: through.table, column: through.column, kind, line: hitLine,
                    evidence: `${clause.trim().slice(0, 100)}  [${q}.${col} is ` +
                        `${through.table}.${through.column}, through the subquery]`,
                });
                continue;
            }
            const cteT = (name ? cteTables?.get(name) : undefined) ?? cteTables?.get(q);
            unsure.push({
                line: hitLine,
                why: ctes?.has(q)
                    ? `\`${q}\` names a subquery (CTE or derived table), so \`${col}\` belongs to whatever it selected`
                    : `qualifier \`${q}\` is not declared in this statement`,
                evidence: clause.trim().slice(0, 120),
                // Carried so the resolver can test the qualifier against the schema: an undeclared
                // `orders.status` is usually the table itself, written out instead of aliased — and a
                // CTE column's candidates are the tables the CTE's own body names.
                column: col, qualifier: q,
                ...(cteT?.length ? { tables: cteT } : {}),
            });
            continue;
        }
        hits.push({ table: o.table, column: col, kind, line: hitLine, evidence: clause.trim().slice(0, 160) });
    }
}
const SQL_WORDS = new Set([
    "interval", "using", "within", "over", "partition",
    "select", "distinct", "from", "where", "and", "or", "not", "in", "is", "null", "as", "on",
    "join", "left", "right", "inner", "outer", "full", "cross", "lateral", "group", "by", "order",
    "asc", "desc", "limit", "offset", "having", "union", "all", "insert", "into", "values",
    "update", "set", "delete", "returning", "case", "when", "then", "else", "end", "exists",
    "between", "like", "ilike", "count", "sum", "avg", "min", "max", "coalesce", "greatest",
    "least", "extract", "epoch", "interval", "cast", "with", "over", "partition", "row_number",
    "true", "false", "using", "natural", "fetch", "only",
    // Functions. A name here is computing a value, not naming a field.
    "floor", "ceil", "round", "abs", "nullif", "concat", "substring", "trim", "lower", "upper",
    "length", "now", "date", "date_trunc", "to_char", "to_date", "timestamp", "age", "json",
    "jsonb", "array", "any", "string_agg", "array_agg", "json_agg", "row", "rows", "first",
    "last", "lag", "lead", "rank", "dense_rank", "ntile", "if", "ifnull", "isnull", "int",
    "integer", "bigint", "numeric", "decimal", "text", "varchar", "boolean", "float", "double",
]);
/**
 * Positions of a top-level keyword — one that is NOT inside parentheses.
 *
 * `EXTRACT(EPOCH FROM (a - b))` and `SUBSTRING(x FROM 2)` both put FROM inside a function call.
 * Splitting a SELECT list on the first FROM therefore cuts the expression in half and loses
 * every column after it: on the real `getTotalLoginTime` query that silently dropped BOTH
 * `logout_time_real` and `login_time_real`, which are the only columns that matter there.
 * Depth-aware scanning is the difference between finding the dependency and reporting none.
 */
/** Paren depth at every character, in one pass. */
function depths(sql) {
    const d = new Int32Array(sql.length + 1);
    let cur = 0;
    for (let i = 0; i < sql.length; i++) {
        const c = sql[i];
        if (c === "(")
            cur++;
        else if (c === ")")
            cur--;
        d[i] = cur;
    }
    d[sql.length] = cur;
    return d;
}
/** Every `\bword\b` position, with the paren depth it sits at. */
function wordsAt(sql, d, word) {
    const re = new RegExp(`\\b${word}\\b`, "gi");
    const out = [];
    let m;
    while ((m = re.exec(sql)))
        out.push({ at: m.index, depth: d[m.index] ?? 0 });
    return out;
}
/**
 * EVERY region that starts at `start` and runs to the next `ends` keyword — at any nesting.
 *
 * The previous version took only the FIRST top-level occurrence, which meant a CTE body or a
 * subquery was never read at all: `WITH ft AS (SELECT trip_id FROM trips) …` contributed
 * nothing, because its SELECT sits at depth 1. In an estate whose reporting queries are almost
 * all CTEs, that is most of the SQL.
 *
 * A region ends at whichever comes first: the next terminating keyword at the SAME depth, or
 * the close of the parenthesis the region lives in — so a subquery's WHERE cannot run on past
 * its own closing bracket and swallow the outer query's columns.
 */
function segments(sql, start, ends) {
    const d = depths(sql);
    const starts = wordsAt(sql, d, start);
    if (!starts.length)
        return [];
    const terminators = ends.flatMap((e) => wordsAt(sql, d, e));
    const out = [];
    for (const s0 of starts) {
        const from = s0.at + start.length;
        let stop = sql.length;
        // The enclosing group closes here.
        for (let i = from; i < sql.length; i++) {
            if ((d[i] ?? 0) < s0.depth) {
                stop = i;
                break;
            }
        }
        for (const t of terminators) {
            if (t.at > s0.at && t.at < stop && t.depth === s0.depth)
                stop = t.at;
        }
        out.push({ text: sql.slice(from, stop), at: from });
    }
    return out;
}
function clauses(sql) {
    const out = [];
    const push = (kind, text, at = 0) => {
        if (text && text.trim())
            out.push({ kind, text, at });
    };
    // `expr AS name` names an OUTPUT column in every clause, not just the select list — and a
    // RETURNING or an ORDER BY carries them too. Blanked rather than removed so the offsets of
    // everything before them still point at the right line.
    const unalias = (t) => t.replace(/\bas\s+[A-Za-z_][A-Za-z0-9_]*/gi, (m) => m.replace(/[^\n]/g, " "));
    const all = (kind, start, ends) => {
        for (const t of segments(sql, start, ends))
            push(kind, unalias(t.text), t.at);
    };
    // `expr AS name` names an OUTPUT column, not a stored one. Dropping the alias keeps invented
    // columns out: `… AS total_login_minutes` labels a computed value no table has.
    for (const t of segments(sql, "select", ["from"])) {
        // The alias is blanked, not removed, so the offsets of the columns before it hold.
        push("PROJECTS", t.text.replace(/\bas\s+[A-Za-z_][A-Za-z0-9_]*/gi, (m) => m.replace(/[^\n]/g, " ")), t.at);
    }
    all("FILTERS", "where", ["group", "order", "limit", "returning"]);
    all("FILTERS", "group", ["order", "limit", "having"]);
    all("FILTERS", "order", ["limit"]);
    // A join's ON condition — but NOT Postgres's `DISTINCT ON (…)`, which is part of the
    // select list and has nothing to do with a join. Reading it as one made the whole SELECT
    // list a filter clause, so every `expr AS alias` in it was recorded as a bare column and
    // every table alias as a column too: three invented gaps from one ordinary query.
    for (const m of sql.matchAll(/\bon\b([\s\S]*?)(?=\b(?:join|where|group|order|limit)\b|$)/gi)) {
        const before = sql.slice(Math.max(0, m.index - 24), m.index);
        if (/\bdistinct\s*$/i.test(before))
            continue;
        push("FILTERS", m[1], m.index + 2);
    }
    all("WRITES", "set", ["where", "returning"]);
    // INSERT … (cols) — the parenthesised list right after the table.
    for (const m of sql.matchAll(/\binsert\s+into\s+\S+\s*\(([^)]*)\)/gi)) {
        push("WRITES", m[1] ?? "", m.index + m[0].indexOf("(") + 1);
    }
    return out;
}
/** Every table and column this source file touches, with how. */
/**
 * How many facts one SQL statement may contribute.
 *
 * A generated or machine-written query can name thousands of columns — a 20,000-column SELECT
 * in one file produced 20,001 facts here, more than a third of this whole estate's real ones.
 * The index is then dominated by a file nobody wrote, every "N sites" count is distorted, and
 * the build spends its time there.
 *
 * Capped and REPORTED, never silently truncated: a statement that hit the cap is recorded as a
 * gap, so the file is still findable and the reader knows the list is partial.
 */
const MAX_HITS_PER_STATEMENT = 400;
/**
 * Files above this are generated, minified or vendored, whatever their extension says.
 *
 * Hand-written source does not reach a megabyte. Parsing one costs seconds and yields facts
 * about code no person maintains.
 */
export const MAX_SOURCE_BYTES = 1_000_000;
/**
 * Strip from a SQL fragment everything that is not schema, without moving anything.
 *
 * Offsets into the cleaned text have to keep pointing at the same character of the original,
 * because the LINE of each fact is computed from them. Substituting a different number of
 * characters shifts everything after it, and every column in a sixty-line query ends up
 * reported at the line the template opened on.
 */
/**
 * Same-file string constants, for filling template holes.
 *
 * `FROM ${BILLING.details}` is not "a table chosen at runtime" when three lines up the file
 * says `const BILLING = { details: "billing_details" }` — the table is chosen at WRITE time
 * and merely spelled through a constant. Only same-file, only plain string literals: an
 * import, a computed key or a ternary stays a hole, honestly.
 */
export function fileStringConsts(src) {
    const out = new Map();
    // const NAME = "literal"
    for (const m of src.matchAll(/\b(?:const|let|var|static(?:\s+readonly)?)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*["'`]([^"'`\n${}]+)["'`]/g)) {
        out.set(m[1], m[2]);
    }
    // const OBJ = { key: "literal", ... }  →  OBJ.key
    for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:Object\.freeze\s*\(\s*)?\{/g)) {
        const open = src.indexOf("{", m.index);
        let depth = 0, end = -1;
        for (let i = open; i < src.length && i < open + 4000; i++) {
            if (src[i] === "{")
                depth++;
            else if (src[i] === "}") {
                depth--;
                if (depth === 0) {
                    end = i;
                    break;
                }
            }
        }
        if (end < 0)
            continue;
        const body = src.slice(open + 1, end);
        // Depth-0 properties only, so a nested object's keys do not land on the parent.
        let d = 0, masked = "";
        for (const ch of body) {
            if (ch === "{" || ch === "[" || ch === "(") {
                d++;
                masked += ch;
                continue;
            }
            if (ch === "}" || ch === "]" || ch === ")") {
                d--;
                masked += ch;
                continue;
            }
            masked += d > 0 && ch !== "\n" ? " " : ch;
        }
        for (const prop of masked.matchAll(/(?:^|[,{\n])\s*["']?([A-Za-z_$][\w$]*)["']?\s*:\s*["'`]([^"'`\n${}]+)["'`]/g)) {
            out.set(`${m[1]}.${prop[1]}`, prop[2]);
        }
    }
    return out;
}
/**
 * Fill the holes a same-file constant answers, WITHOUT moving any line.
 *
 * The literal replaces the hole outright. Column offsets within that line shift, but no
 * newline is ever added or removed (multi-line literals are refused), so every LINE number
 * downstream still points at the real line — and the line is all the evidence cites. This
 * also inlines constants holding SQL FRAGMENTS, which is how half the long reports in an
 * estate are composed: `${SELECT} FROM ${BILLING.details}` becomes a readable statement.
 */
export function fillConstHoles(text, consts) {
    if (!consts.size)
        return text;
    return text.replace(/\$\{\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\}/g, (hole, name) => {
        const lit = consts.get(name);
        return lit && !lit.includes("\n") ? lit : hole;
    });
}
function cleanSql(text) {
    // Filled with `?`, not spaces. A space would let `FROM ${TT.flatTrips} ft` read as
    // `FROM            ft`, capturing the ALIAS as the table name — a table called `ft` that
    // exists nowhere. `?` is not an identifier character, so the clause correctly resolves to
    // no table at all, which is the truth: the table name is chosen at runtime.
    const blank = (m) => m.replace(/[^\n]/g, "?");
    return text
        // `${...}` holds JAVASCRIPT, not SQL. Left in, its contents are scanned as column names
        // and every `const`, `await` and `new` in an interpolated expression becomes an
        // unresolvable "column" — 80k false gaps on this estate, which buries the real ones.
        // Replaced rather than deleted, so `WHERE x = ${v}` still reads as a comparison.
        .replace(/\$\{[^}]*\}/g, blank)
        // A quoted literal INSIDE the SQL is a value, not schema. Without this the format string
        // in `to_char(t, 'YYYY-MM-DD HH24')` is read as the columns `yyyy`, `mm`, `dd`, `hh24`.
        .replace(/'(?:[^']|'')*'/g, blank)
        // `EXTRACT(epoch FROM now() - created_at)` — the FROM here is part of the function's
        // own syntax, not a FROM clause, and reading it as one indexed a table called `now`.
        // Same for SUBSTRING(x FROM 1 FOR 2), TRIM(BOTH ' ' FROM x), POSITION(a IN b) and
        // OVERLAY. The keyword alone is blanked, so the arguments are still read as the columns
        // they are — `created_at` stays a column of whatever the real FROM clause names.
        .replace(/\b(extract|substring|trim|position|overlay)\s*\(((?:[^()]|\([^()]*\))*)\)/gi, (_m, fn, args) => `${fn}(${args.replace(/\b(from|for|in)\b/gi, (k) => "?".repeat(k.length))})`)
        // `AT TIME ZONE` is an operator spelled as three bare identifiers. Stripped as a PHRASE
        // rather than by blacklisting the words: `zone` and `time` are perfectly good column
        // names in a logistics schema, and blacklisting them loses real columns.
        .replace(/\bat\s+time\s+zone\b/gi, blank)
        // Bind parameters are not columns either. `:riderId`, `$1`, `@name` are placeholders the
        // driver fills — reporting them as columns invents fields no table has.
        .replace(/[:@][A-Za-z_][A-Za-z0-9_]*|\$\d+/g, blank)
        // A comment is prose. Its words are not columns, and a semicolon inside one must not end
        // a statement.
        .replace(/--[^\n]*/g, blank)
        .replace(/\/\*[\s\S]*?\*\//g, blank)
        // A dollar-quoted body is a function definition, not a sequence of statements. Left in,
        // every `;` inside `AS $$ BEGIN … END; $$` splits the function into nonsense fragments.
        // The closer must carry the SAME tag: with `\$\1?\$` a bare $$ inside a tagged body —
        // a currency string, a JSON blob — closed it early and orphaned the rest of the
        // statement. A non-participating group backreferences to "", so the untagged $$…$$
        // form still closes on $$ with no optionality needed.
        .replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$/g, blank);
}
/**
 * Split a file that is SQL end to end into statements.
 *
 * `extractSql` finds SQL by looking INSIDE JavaScript string literals, so a plain `.sql` file
 * — whose SQL is not inside any delimiter — yielded nothing at all, and nothing marked it as
 * unread either. A repo of reporting and seed scripts looked indexed while every column fact
 * in it was missing.
 *
 * Split on the CLEANED text so a semicolon inside a quoted value or a comment does not end a
 * statement, but slice the ORIGINAL, because the evidence a reader checks has to be the real
 * line.
 */
function sqlStatements(src) {
    const cleaned = cleanSql(src);
    const out = [];
    let start = 0, line = 1;
    const push = (end, startLine) => {
        const text = src.slice(start, end);
        if (!text.trim())
            return;
        // Report from the statement's first real SQL character.
        //
        // Whitespace alone is not enough to skip: a statement is routinely introduced by a
        // comment, and `-- note` is not whitespace, so the fact was filed under the comment's
        // line. Blanking the comment first does not help either — the blank is still a
        // character. Both have to be stepped over explicitly.
        let lead = 0;
        for (;;) {
            while (lead < text.length && /\s/.test(text[lead]))
                lead++;
            if (text.startsWith("--", lead)) {
                while (lead < text.length && text[lead] !== "\n")
                    lead++;
                continue;
            }
            if (text.startsWith("/*", lead)) {
                const close = text.indexOf("*/", lead);
                lead = close < 0 ? text.length : close + 2;
                continue;
            }
            break;
        }
        const skipped = text.slice(0, lead).split("\n").length - 1;
        // The text is sliced to the same point the line now names. Every fact's line is computed
        // as this line plus its offset INSIDE the fragment, so leaving the comment in the text
        // while skipping it in the line counted those newlines twice.
        out.push({ text: text.slice(lead), line: startLine + skipped });
    };
    let startLine = 1;
    for (let i = 0; i < cleaned.length; i++) {
        if (cleaned[i] === "\n")
            line++;
        if (cleaned[i] !== ";")
            continue;
        push(i, startLine);
        start = i + 1;
        startLine = line;
    }
    push(src.length, startLine);
    return out;
}
/**
 * `path` is REQUIRED, not defaulted.
 *
 * It decides whether the file is SQL end to end or JavaScript with SQL inside it. As an
 * optional parameter it was silently omitted at one of the two call sites, so `.sql` files
 * were read correctly by `strata build` and not at all by the ticket overlay — the same bug,
 * fixed in one place and left in the other, with nothing to catch it.
 */
/**
 * A statement split into the query levels it is really made of.
 *
 * `WITH t1 AS (…), t2 AS (…) SELECT … FROM t4 JOIN riders` is not one query over six tables:
 * it is five queries, each over its own. Collecting every FROM in the fragment and offering
 * all of them as candidates for every bare column made `rider_id` ambiguous between six
 * tables when the SELECT that used it joined two — and SQL would have rejected the statement
 * if it were truly ambiguous.
 *
 * Each level keeps its ORIGINAL offsets: a fact still reports the line it is on, so the
 * evidence a reader checks is the line they would open.
 */
export function queryLevels(sql) {
    const bodies = [];
    for (const m of sql.matchAll(new RegExp(`\\b(?:${IDENT})\\s+as\\s*\\(`, "gi"))) {
        const open = m.index + m[0].length - 1;
        let depth = 0;
        for (let i = open; i < sql.length; i++) {
            if (sql[i] === "(")
                depth++;
            else if (sql[i] === ")") {
                depth--;
                if (depth === 0) {
                    bodies.push({ from: open + 1, to: i });
                    break;
                }
            }
        }
    }
    // Only the OUTERMOST bodies are levels of their own; one nested inside another is reached
    // when that one is split in turn, and treating it as a sibling would scan it twice.
    const top = bodies.filter((b) => !bodies.some((o) => o !== b && o.from < b.from && b.to < o.to));
    if (!top.length)
        return [{ text: sql, at: 0 }];
    const out = [];
    for (const b of top)
        out.push({ text: sql.slice(b.from, b.to), at: b.from });
    // The main query is whatever is left once the bodies are blanked — blanked, not removed,
    // so every offset after them still points where it did.
    let main = sql;
    for (const b of top) {
        main = main.slice(0, b.from) + main.slice(b.from, b.to).replace(/[^\n]/g, " ") + main.slice(b.to);
    }
    out.push({ text: main, at: 0 });
    return out;
}
export function extractSql(src, path) {
    const hits = [];
    const unsure = [];
    // Cleaned ONCE, up front, and reused. The CTE pre-pass below used to read the raw fragment
    // text, so an ordinary quoted VALUE that happened to read like a CTE — `note = 'label as
    // (nested value)'` — registered `label` as a common table expression for the whole file,
    // and every real `FROM label` in it was then dropped with no gap recorded. Reading the
    // cleaned text means a string literal cannot name a CTE, because it is no longer there.
    const whole = path.toLowerCase().endsWith(".sql");
    // A whole .sql file has no JavaScript constants to read holes from.
    const consts = whole ? new Map() : fileStringConsts(src);
    /**
     * A dollar-quoted body is CODE, recursed into — not data, blanked away.
     *
     * cleanSql blanks dollar-quoted bodies so their semicolons cannot shred statement
     * splitting, which silently discarded every fact inside them: the UPDATE in a DO block and
     * the SELECTs in a function body are the most real SQL a migration has. Each body becomes
     * its own fragment, at its own line, gated by the same shape test every string faces — a
     * dollar-quoted JSON value is data and stays out.
     */
    const dollarBodies = (text, baseLine) => {
        const out = [];
        for (const m of text.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)?\$([\s\S]*?)\$\1\$/g)) {
            const body = m[2] ?? "";
            if (!isSqlShaped(body))
                continue;
            const line = baseLine + text.slice(0, m.index).split("\n").length - 1;
            out.push({ text: body, line });
        }
        return out;
    };
    const frags = (whole ? sqlStatements(src) : sqlFragments(src))
        .flatMap((frag) => [frag, ...dollarBodies(frag.text, frag.line)])
        .map((frag) => ({ ...frag, sql: cleanSql(fillConstHoles(frag.text, consts)) }));
    // Every CTE named anywhere in this file, so a `FROM <cte>` in another fragment is not
    // mistaken for a table.
    const fileCtes = new Set();
    for (const frag of frags) {
        for (const n of cteNames(frag.sql))
            fileCtes.add(n);
        for (const n of derivedAliases(frag.sql))
            fileCtes.add(n);
    }
    /**
     * Every table alias declared anywhere in this file, where it means ONE table.
     *
     * A query assembled from several constants declares `FROM flat_trips ft` in one and uses
     * `ft.trip_id` in another, and the qualifier was reported unresolved — thousands of times
     * in this estate. The alias IS written down; it is simply not in the same fragment. An
     * alias that names two different tables in one file is dropped, because then it genuinely
     * does not say which.
     */
    const fileAliases = new Map();
    const contested = new Set();
    for (const frag of frags) {
        for (const t of tablesIn(frag.sql, fileCtes)) {
            if (!t.alias || !t.table || fileCtes.has(t.alias))
                continue;
            const prior = fileAliases.get(t.alias);
            if (prior && prior !== t.table)
                contested.add(t.alias);
            else
                fileAliases.set(t.alias, t.table);
        }
    }
    for (const a of contested)
        fileAliases.delete(a);
    /**
     * What each CTE in this file selects, so a read from one reaches the real table.
     *
     * File-wide for the same reason the alias map is: a CTE body and the query that consumes it
     * routinely live in different constants.
     */
    const cteCols = new Map();
    /** An alias for a CTE, anywhere in this file — see `cteAliases`. */
    const aliasToCte = new Map();
    const contestedCteAlias = new Set();
    for (const frag of frags) {
        for (const [alias, name] of cteAliases(frag.sql, fileCtes)) {
            const prior = aliasToCte.get(alias);
            if (prior && prior !== name)
                contestedCteAlias.add(alias);
            else
                aliasToCte.set(alias, name);
        }
    }
    for (const a of contestedCteAlias)
        aliasToCte.delete(a);
    /** Per CTE, the one place a bare `*` in it came from — see `cteProjections`. */
    const cteStars = new Map();
    /**
     * An inline derived table belongs to ONE statement, so its projections are kept beside
     * that fragment instead of being pooled into the file-wide map.
     *
     * `(SELECT a.foo FROM a) u` in one query and `(SELECT b.bar FROM b) u` in another are two
     * unrelated subqueries that happen to share a letter. Pooled, they merge into a single `u`
     * holding both columns, and a read of `u.bar` in the first query resolves confidently to a
     * table that query never mentions. Named CTEs stay file-wide, because their bodies and the
     * queries using them genuinely do live in separate constants.
     */
    const fragScope = frags.map(() => ({
        cols: new Map(),
        stars: new Map(),
        tables: new Map(),
    }));
    const cteTables = new Map();
    frags.forEach((frag, i) => {
        const stars = new Map();
        const derived = new Set();
        const bodyTables = new Map();
        for (const [name, cols] of cteProjections(frag.sql, fileCtes, stars, derived, bodyTables)) {
            if (derived.has(name)) {
                fragScope[i].cols.set(name, cols);
                continue;
            }
            const prior = cteCols.get(name);
            if (!prior) {
                cteCols.set(name, cols);
                continue;
            }
            // The same CTE name defined twice with different bodies says nothing certain.
            for (const [k, v] of cols) {
                const had = prior.get(k);
                if (had && (had.table !== v.table || had.column !== v.column))
                    prior.delete(k);
                else
                    prior.set(k, v);
            }
        }
        for (const [name, tbls] of bodyTables) {
            if (derived.has(name)) {
                fragScope[i].tables.set(name, tbls);
                continue;
            }
            // Two bodies for one name: the UNION of their tables can only widen the candidate set,
            // which can only make the schema test more conservative — never wrongly confident.
            const prior = cteTables.get(name) ?? [];
            cteTables.set(name, [...new Set([...prior, ...tbls])]);
        }
        for (const [name, from] of stars) {
            if (derived.has(name)) {
                fragScope[i].stars.set(name, from);
                continue;
            }
            const prior = cteStars.get(name);
            // Two definitions disagreeing about where a star came from say nothing certain either —
            // the column map already worked this way and the star map did not.
            if (prior && (prior.length !== from.length || prior.some((t, j) => t !== from[j]))) {
                cteStars.set(name, []);
            }
            else if (!prior)
                cteStars.set(name, from);
        }
    });
    frags.forEach((frag, fragIndex) => {
        const sql = frag.sql;
        const scoped = fragScope[fragIndex];
        // File-wide CTEs, plus the derived tables of THIS statement and no other.
        const hereCols = scoped.cols.size ? new Map([...cteCols, ...scoped.cols]) : cteCols;
        const hereStars = scoped.stars.size ? new Map([...cteStars, ...scoped.stars]) : cteStars;
        const tables = tablesIn(sql, fileCtes);
        // SQL this extractor cannot be trusted on. Said plainly rather than half-read.
        //
        // Checked BEFORE abandoning a fragment with no resolvable table, because that is exactly
        // the case this reports: when the ONLY table is interpolated there is nothing to resolve,
        // and skipping first dropped the gap silently — the query vanished from the index with no
        // trace, which is the one outcome this tool is built to prevent.
        if (/\b(from|join|into|update)\s+\$\{/i.test(frag.text)) {
            unsure.push({ line: frag.line, why: "the table name is interpolated at runtime", evidence: frag.text.trim().slice(0, 140) });
        }
        if (!tables.length)
            return;
        if (/\bselect\s+(?:distinct\s+)?\*/i.test(sql)) {
            for (const t of tables) {
                hits.push({ table: t.table, column: "", kind: "STAR", line: frag.line, evidence: sql.trim().slice(0, 160) });
            }
        }
        const before = hits.length;
        // Scanned LEVEL BY LEVEL. A bare column belongs to the tables of the query it sits in,
        // not to every table the statement mentions — a WITH chain of five selects offered all
        // six of its tables as candidates for each one, and SQL would have refused the statement
        // if that were really ambiguous.
        for (const level of queryLevels(sql)) {
            const here = tablesIn(level.text, fileCtes);
            // A level with no table of its own selects from a CTE; its columns resolve through the
            // projection map, and offering the whole statement's tables would be the old bug.
            for (const c of clauses(level.text)) {
                scanClause(c.text, c.kind, here, frag.line, hits, unsure, fileCtes, c.at + level.at, sql, fileAliases, hereCols, aliasToCte, hereStars, new Map([...cteTables, ...scoped.tables]));
            }
        }
        if (hits.length - before > MAX_HITS_PER_STATEMENT) {
            const dropped = hits.length - before - MAX_HITS_PER_STATEMENT;
            hits.length = before + MAX_HITS_PER_STATEMENT;
            unsure.push({
                line: frag.line,
                why: `this statement names more than ${MAX_HITS_PER_STATEMENT} columns; ` +
                    `${dropped} were not recorded — it is almost certainly generated`,
                evidence: frag.text.trim().slice(0, 120),
            });
        }
    });
    return { hits: dedupe(hits), unsure };
}
/**
 * Columns a migration or an ORM model DECLARES.
 *
 * These are the only hits that establish a column exists from code alone, which matters when
 * no database credential is available: without catalog access, migrations are the nearest
 * thing to a schema, and `tableName` on a model is the nearest thing to a mapping.
 */
export function extractDefinitions(src, path) {
    const hits = [];
    const line = (i) => src.slice(0, i).split("\n").length;
    // CREATE TABLE x ( a type, b type, ... )
    for (const m of src.matchAll(new RegExp(`create\\s+table(?:\\s+if\\s+not\\s+exists)?\\s+(${QUOTED}(?:\\.${QUOTED})?)\\s*\\(([\\s\\S]*?)\\n\\s*\\)`, "gi"))) {
        const table = bare(m[1] ?? "");
        if (!known(table))
            continue;
        for (const col of (m[2] ?? "").split("\n")) {
            const c = new RegExp(`^\\s*(${IDENT})\\s+\\S`).exec(col);
            const name = (c?.[1] ?? "").toLowerCase();
            if (!name || SQL_WORDS.has(name) || /^(primary|foreign|unique|constraint|check|index|key)$/i.test(name))
                continue;
            hits.push({ table, column: name, kind: "DEFINES", line: line(m.index ?? 0), evidence: col.trim().slice(0, 120) });
        }
    }
    // ALTER TABLE x ADD COLUMN y
    // `IF NOT EXISTS` is part of the statement, not the column's name — and it is how every
    // idempotent migration in this estate is written, so the column it guards was recorded 184
    // times across the estate as a column called `if`.
    /**
     * The column name may be QUOTED, and one ALTER may add several.
     *
     * ClickHouse migrations here write `ADD COLUMN IF NOT EXISTS \`a__b__c\` ... , ADD COLUMN
     * IF NOT EXISTS \`d__e\``. A bare-identifier pattern cannot match a quoted name, so the
     * optional IF NOT EXISTS group backtracked and matched the word "if" as the column — and
     * only ever the first of the several being added. The table is found once, then every ADD
     * COLUMN in that statement is read.
     */
    const ALTER_HEAD = new RegExp(`alter\\s+table\\s+(?:if\\s+exists\\s+)?(${QUOTED}(?:\\.${QUOTED})?)`, "gi");
    const ADD_COL = new RegExp(`add\\s+(?:column\\s+)?(?:if\\s+not\\s+exists\\s+)?(${QUOTED})`, "gi");
    /**
     * Scanned over text with the string VALUES blanked out.
     *
     * A quoted default is data, not schema, and reading it as schema invents columns out of
     * prose: `ADD COLUMN note TEXT DEFAULT 'add column y'` recorded a column called `y`, and a
     * semicolon inside a default (`DEFAULT 'a;b'`) ended the statement early and lost every
     * column after it. Blanked character-for-character so every offset, and therefore every
     * line number, still points at the real text. Only single quotes: in SQL double quotes and
     * backticks are identifiers, and those ARE the column names.
     */
    const masked = src.replace(/'(?:[^']|'')*'/g, (m) => m.replace(/[^\n]/g, "?"));
    const heads = [...masked.matchAll(ALTER_HEAD)];
    for (let hi = 0; hi < heads.length; hi++) {
        const head = heads[hi];
        const table = bare(head[1] ?? "");
        if (!known(table))
            continue;
        const from = head.index + head[0].length;
        // The statement ends at its semicolon — or at the next ALTER TABLE, because a script
        // without terminators would otherwise hand this table the NEXT table's columns.
        const semi = masked.indexOf(";", from);
        const nextHead = heads[hi + 1]?.index ?? -1;
        const ends = [semi, nextHead].filter((x) => x >= 0);
        const stop = ends.length ? Math.min(...ends) : from + 400;
        const body = masked.slice(from, stop);
        for (const m of body.matchAll(ADD_COL)) {
            const col = bare(m[1] ?? "");
            // NOT a general SQL-word filter. `count`, `date`, `text`, `timestamp`, `age` and
            // `order` are all legal unquoted column names in Postgres and all sit in SQL_WORDS, so
            // screening against it silently deleted real columns — the same failure as the `if`
            // this fix was written to stop, just spread wider. Only names that cannot be a column
            // in this position are excluded, the same list the CREATE TABLE reader uses.
            if (/^(primary|foreign|unique|constraint|check|index|key)$/i.test(col))
                continue;
            // The COLUMN's line. A multi-line ALTER adding four columns pointed all four at the
            // ALTER, which sends a reader to the wrong line for three of them.
            hits.push({ table, column: col, kind: "DEFINES", line: line(from + (m.index ?? 0)),
                evidence: (head[0] + " " + m[0]).trim().slice(0, 120) });
        }
    }
    // Sequelize / TypeORM: tableName: 'x' — maps a model file to a table even with no SQL in it.
    for (const m of src.matchAll(/tableName\s*:\s*["'`]([A-Za-z0-9_]+)["'`]/g)) {
        hits.push({ table: (m[1] ?? "").toLowerCase(), column: "", kind: "DEFINES", line: line(m.index ?? 0), evidence: `tableName: '${m[1]}' (${path})` });
    }
    /**
     * Knex migrations declare the schema one method call at a time.
     *
     * `createTable('riders', (t) => { t.string('phone'); ... })` is a complete column list for
     * a table, written in JavaScript — and in a repo whose migrations are knex, it is the ONLY
     * place the schema exists in code. These columns were invisible, which left thousands of
     * bare-column gaps unresolvable offline that the migrations answer outright.
     */
    const COLUMN_METHODS = "string|text|integer|bigInteger|biginteger|tinyint|smallint|mediumint" +
        "|bigint|float|double|decimal|boolean|date|datetime|dateTime|time|timestamp|binary|enum|enu" +
        "|json|jsonb|uuid|increments|bigIncrements|specificType|point|geometry";
    const KNEX_HEAD = /\.(?:createTable|createTableIfNotExists|alterTable|table)\(\s*["'`]([A-Za-z0-9_]+)["'`]\s*,/g;
    for (const m of src.matchAll(KNEX_HEAD)) {
        const table = (m[1] ?? "").toLowerCase();
        if (!known(table))
            continue;
        // The callback body: from the head to its balancing close-paren.
        const open = m.index + m[0].length - 1;
        let depth = 1, end = src.length;
        for (let i = (src.indexOf("(", open + 1) >= 0 ? m.index + m[0].length : open); i < src.length; i++) {
            if (src[i] === "(")
                depth++;
            else if (src[i] === ")") {
                depth--;
                if (depth === 0) {
                    end = i;
                    break;
                }
            }
        }
        const body = src.slice(m.index, end);
        const colRe = new RegExp(`\\.(?:${COLUMN_METHODS})\\(\\s*["'\`]([A-Za-z0-9_]+)["'\`]`, "g");
        for (const c of body.matchAll(colRe)) {
            const col = (c[1] ?? "").toLowerCase();
            if (!col)
                continue;
            hits.push({ table, column: col, kind: "DEFINES", line: line((m.index ?? 0) + (c.index ?? 0)),
                evidence: c[0].slice(1, 120) + ` on ${table} (knex migration)` });
        }
    }
    /**
     * A mongoose schema is the collection's column list.
     *
     * Mongo's own catalog is SAMPLED — the fields of documents that happened to be read — so a
     * field every document carries can still be missing from it. The Schema literal is the
     * declaration. The collection name comes from the same file's `model('X', schema)` call
     * (mongoose lowercases and pluralises the model name) or an explicit `collection:` option.
     */
    const modelCalls = [...src.matchAll(/\bmodel\s*(?:<[^>]*>)?\(\s*["'`]([A-Za-z0-9_]+)["'`]/g)];
    const explicit = /collection\s*:\s*["'`]([A-Za-z0-9_]+)["'`]/.exec(src)?.[1];
    if (modelCalls.length === 1 || explicit) {
        const name = explicit ?? (modelCalls[0]?.[1] ?? "");
        const collection = explicit ?? (name.toLowerCase().endsWith("s") ? name.toLowerCase() : `${name.toLowerCase()}s`);
        for (const m of src.matchAll(/new\s+(?:mongoose\.)?Schema\s*(?:<[^>]*>)?\(\s*\{/g)) {
            const open = m.index + m[0].length - 1;
            let depth = 1, end = src.length;
            for (let i = open + 1; i < src.length; i++) {
                if (src[i] === "{")
                    depth++;
                else if (src[i] === "}") {
                    depth--;
                    if (depth === 0) {
                        end = i;
                        break;
                    }
                }
            }
            // Top-level keys only: nested objects are a field's OPTIONS ({ type, default }) or
            // subdocuments, and reading their keys invents columns called `type` on every table.
            const body = src.slice(open + 1, end);
            let d = 0;
            let masked = "";
            for (const ch of body) {
                if (ch === "{" || ch === "[" || ch === "(") {
                    d++;
                    masked += ch;
                    continue;
                }
                if (ch === "}" || ch === "]" || ch === ")") {
                    d--;
                    masked += ch;
                    continue;
                }
                masked += d > 0 && ch !== "\n" ? " " : ch;
            }
            for (const k of masked.matchAll(/(?:^|[,{\n])\s*["'`]?([A-Za-z_][A-Za-z0-9_]*)["'`]?\s*:/g)) {
                const col = (k[1] ?? "");
                if (!col || col === "type")
                    continue;
                hits.push({ table: collection, column: col, kind: "DEFINES",
                    line: line((m.index ?? 0) + (k.index ?? 0)),
                    evidence: `${col} declared in ${name || collection}'s mongoose schema` });
            }
        }
    }
    return dedupe(hits);
}
/** One hit per (table, column, kind, line) — a clause scanned twice must not count twice. */
function dedupe(hits) {
    const seen = new Set();
    const out = [];
    for (const h of hits) {
        const k = `${h.table}|${h.column}|${h.kind}|${h.line}`;
        if (seen.has(k))
            continue;
        seen.add(k);
        out.push(h);
    }
    return out;
}
/** Rank order for presenting hits: a write before a filter before a projection. */
//# sourceMappingURL=extract.js.map