import ts from "typescript";
import { languageOf } from "./languages.js";
/**
 * Columns touched through an ORM, which raw-SQL extraction cannot see.
 *
 * The SQL extractor finds columns inside query strings. A service that reaches its data
 * through Sequelize or Mongoose has no query strings — it has
 * `this.zoneUpdateRequest.destroy({ where: { entity_id, entity_type, status } })` — so every
 * column it touches was invisible. On this estate that was ~1,200 call sites and thirteen
 * repositories that looked like they touched no data at all, which is not a gap in coverage
 * so much as a wrong answer: "nothing reads this column" was being said about columns that
 * three services read.
 *
 * The chain this follows is the one the code actually uses:
 *
 *     @Table({ tableName: 'allocation_configs' })   →  class AllocationConfigModel
 *     @InjectModel(AllocationConfigModel)           →  this.allocationConfigModel
 *     this.allocationConfigModel.findAll({ where: { id } })
 *
 * The first link crosses files, so model declarations are collected here and joined to call
 * sites by the build, the same way a data fact is joined to its enclosing function.
 *
 * NOTHING IS GUESSED. Sequelize will invent a table name from a class name when `tableName`
 * is absent, and this does not: an unresolved model is reported as a gap, because a column
 * attributed to a table that does not exist is worse than a column nobody found.
 */
/** Reads. The columns named are being selected or filtered on, not changed. */
const READ_OPS = new Set([
    "findAll", "findOne", "findByPk", "findAndCountAll", "count", "min", "max", "sum",
    "find", "findById", "aggregate", "distinct", "exists",
]);
/** Writes. These change rows. */
const WRITE_OPS = new Set([
    "create", "bulkCreate", "update", "upsert", "destroy", "increment", "decrement",
    "findOrCreate", "insertMany", "updateOne", "updateMany", "deleteOne", "deleteMany",
    "findOneAndUpdate", "findByIdAndUpdate", "findOneAndDelete", "save", "remove",
]);
/** Option keys whose contents are columns being read. */
const FILTER_KEYS = new Set(["where", "order", "group", "having"]);
const EMPTY = { models: [], sites: [], unresolved: [] };
export function extractOrm(path, src) {
    if (languageOf(path)?.symbols !== "calls")
        return EMPTY;
    /**
     * A Mongoose file belongs to the Mongo extractor, not to this one.
     *
     * The mirror of the rule in src/mongo.ts. Mongoose names its model type `Model<TDocument>`
     * and its collection comes from the model class, so the declared type here resolves to the
     * literal word "Model" — producing 366 gaps saying "the model Model could not be found",
     * for call sites the Mongo extractor was already reading correctly.
     *
     * A file using both belongs here, because this one resolves the table rather than guessing.
     */
    const sequelize = /from\s+['"`](@nestjs\/sequelize|sequelize-typescript|sequelize)['"`]/.test(src);
    const mongoose = /from\s+['"`](@nestjs\/mongoose|mongoose)['"`]/.test(src);
    if (mongoose && !sequelize)
        return EMPTY;
    // No `\b` before the alternatives: `@Table` begins with a non-word character, so a word
    // boundary in front of it can never match, and the guard silently skipped every model file
    // in the estate — which is why call sites found their model and never found its table.
    // A cheap pre-filter, and it has to admit every file a CERTAIN site can come from. A
    // certain site needs a receiver declared as a model, so `@InjectModel` and `typeof …Model`
    // belong here as much as the operation names — without them a service whose only query is
    // `update()` was skipped before it was ever parsed.
    if (!/(findAll|findOne|findByPk|findAndCountAll|bulkCreate|upsert|destroy|increment|@Table|@Schema|@InjectModel|sequelize\.define|typeof [A-Z]\w*Model)/.test(src)) {
        return EMPTY;
    }
    const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, true, /\.tsx?$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const text = (n) => n.getText(sf).replace(/\s+/g, " ").slice(0, 160);
    const models = [];
    const sites = [];
    const unresolved = [];
    /** Receiver name → model class, from constructor injection and property declarations. */
    const receiverModel = new Map();
    const str = (n) => n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : "";
    /** `{ tableName: 'x' }` / `{ collection: 'x' }` — the declared name, never an inferred one. */
    const declaredTable = (o) => {
        for (const p of o.properties) {
            if (!ts.isPropertyAssignment(p) || !p.name)
                continue;
            const key = p.name.getText(sf).replace(/['"]/g, "");
            if (key === "tableName" || key === "collection")
                return str(p.initializer);
        }
        return "";
    };
    /** Property names of an object literal, following Op.and / Op.or / $and / $or branches. */
    const keysOf = (node, out, depth = 0) => {
        if (depth > 4)
            return;
        if (ts.isArrayLiteralExpression(node)) {
            for (const el of node.elements)
                keysOf(el, out, depth + 1);
            return;
        }
        if (!ts.isObjectLiteralExpression(node))
            return;
        for (const p of node.properties) {
            if (ts.isSpreadAssignment(p))
                continue;
            if (!p.name)
                continue;
            // `[Op.and]: [...]` and `$or: [...]` are operators, not columns — their contents are.
            if (ts.isComputedPropertyName(p.name)) {
                if (ts.isPropertyAssignment(p))
                    keysOf(p.initializer, out, depth + 1);
                continue;
            }
            const key = p.name.getText(sf).replace(/['"]/g, "");
            if (key.startsWith("$") || key === "Op") {
                if (ts.isPropertyAssignment(p))
                    keysOf(p.initializer, out, depth + 1);
                continue;
            }
            // A nested object under a real key is that column's operators (`{ gt: 1 }`), not more
            // columns — except for `$set`-style wrappers, handled above.
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
                out.add(key);
        }
    };
    const name = (node, out) => {
        if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node))
            return;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(node.text))
            out.add(node.text);
    };
    /** Every column named in a list — `attributes: ['a', 'b']`. */
    const columnsInList = (node, out, depth = 0) => {
        if (depth > 3)
            return;
        name(node, out);
        if (ts.isArrayLiteralExpression(node)) {
            for (const el of node.elements)
                columnsInList(el, out, depth + 1);
        }
    };
    /**
     * `order: [['created_at', 'DESC'], 'id']` — the FIRST element of a tuple is the column and
     * the rest is a direction. Collecting every string here would record a column called DESC.
     */
    const orderColumns = (node, out) => {
        if (!ts.isArrayLiteralExpression(node)) {
            name(node, out);
            return;
        }
        for (const el of node.elements) {
            if (ts.isArrayLiteralExpression(el)) {
                if (el.elements[0])
                    name(el.elements[0], out);
            }
            else
                name(el, out);
        }
    };
    /** `attributes: ['a','b']` or `attributes: { include: [...], exclude: [...] }`. */
    const attributeColumns = (node, out) => {
        if (ts.isArrayLiteralExpression(node)) {
            columnsInList(node, out);
            return;
        }
        if (!ts.isObjectLiteralExpression(node))
            return;
        for (const p of node.properties) {
            if (!ts.isPropertyAssignment(p) || !p.name)
                continue;
            const key = p.name.getText(sf).replace(/['"]/g, "");
            if (key === "include" || key === "exclude")
                columnsInList(p.initializer, out);
        }
    };
    const walk = (n) => {
        // ── a model declaration ────────────────────────────────────────────────────────
        if (ts.isClassDeclaration(n) && n.name) {
            for (const d of ts.getDecorators(n) ?? []) {
                const call = d.expression;
                if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression))
                    continue;
                if (call.expression.text !== "Table" && call.expression.text !== "Schema")
                    continue;
                const arg = call.arguments[0];
                const table = arg && ts.isObjectLiteralExpression(arg) ? declaredTable(arg) : "";
                if (table)
                    models.push({ name: n.name.text, table, line: lineOf(n.getStart(sf)) });
                else {
                    unresolved.push({
                        line: lineOf(n.getStart(sf)),
                        why: `the model ${n.name.text} does not declare a tableName, so the table it ` +
                            `maps to was not recorded rather than guessed from the class name`,
                        evidence: text(d),
                    });
                }
            }
        }
        // `sequelize.define('invitation', attrs, { tableName: 'invitations' })`
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === "define") {
            const name = str(n.arguments[0]);
            const opts = n.arguments[2];
            const table = opts && ts.isObjectLiteralExpression(opts) ? declaredTable(opts) : "";
            if (name) {
                if (table)
                    models.push({ name, table, line: lineOf(n.getStart(sf)) });
                else {
                    unresolved.push({
                        line: lineOf(n.getStart(sf)),
                        why: `sequelize.define("${name}") declares no tableName, so its table was not ` +
                            `guessed from the model name`,
                        evidence: text(n),
                    });
                }
            }
        }
        // ── which model a receiver stands for ──────────────────────────────────────────
        // `@InjectModel(X) private readonly xModel: typeof X` — either half is enough.
        if ((ts.isParameter(n) || ts.isPropertyDeclaration(n)) && n.name && ts.isIdentifier(n.name)) {
            let model = "";
            for (const d of ts.getDecorators(n) ?? []) {
                const call = d.expression;
                if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) &&
                    call.expression.text === "InjectModel") {
                    const a = call.arguments[0];
                    if (a && ts.isIdentifier(a))
                        model = a.text;
                    else if (a && ts.isStringLiteral(a))
                        model = a.text;
                    // `@InjectModel(OrderEntity.name)` — the Mongoose spelling. Read as a type this
                    // resolves to the generic wrapper `Model<T>`, which names nothing; the decorator
                    // argument names the class outright.
                    else if (a && ts.isPropertyAccessExpression(a) && a.name.text === "name"
                        && ts.isIdentifier(a.expression)) {
                        model = a.expression.text;
                    }
                }
            }
            if (!model && n.type) {
                // `typeof AllocationConfigModel` — a type query, the shape Sequelize models take.
                if (ts.isTypeQueryNode(n.type) && ts.isIdentifier(n.type.exprName)) {
                    model = n.type.exprName.text;
                }
                else if (ts.isTypeReferenceNode(n.type) && ts.isIdentifier(n.type.typeName)) {
                    const named = n.type.typeName.text;
                    // `Model<OrderDocument>` names the library's base class, not a model. Its type
                    // ARGUMENT is the thing, with the Document suffix the convention adds.
                    if (named === "Model" || named === "Repository") {
                        const arg = n.type.typeArguments?.[0];
                        if (arg && ts.isTypeReferenceNode(arg) && ts.isIdentifier(arg.typeName)) {
                            model = arg.typeName.text.replace(/Document$/, "");
                        }
                    }
                    else {
                        model = named;
                    }
                }
            }
            if (model)
                receiverModel.set(n.name.text, model);
        }
        // ── a call site ────────────────────────────────────────────────────────────────
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
            const op = n.expression.name.text;
            const isRead = READ_OPS.has(op), isWrite = WRITE_OPS.has(op);
            if (isRead || isWrite) {
                const recv = n.expression.expression;
                let model = "", certain = false;
                if (ts.isPropertyAccessExpression(recv) && recv.expression.kind === ts.SyntaxKind.ThisKeyword) {
                    model = receiverModel.get(recv.name.text) ?? "";
                    certain = Boolean(model);
                }
                else if (ts.isIdentifier(recv)) {
                    const known = receiverModel.get(recv.text);
                    model = known ?? recv.text;
                    certain = Boolean(known);
                }
                if (model) {
                    const site = readCall(n, op, isWrite);
                    if (site.columns.length || site.tableLevel) {
                        sites.push({ ...site, model, certain, op, line: lineOf(n.getStart(sf)), evidence: text(n) });
                    }
                }
            }
        }
        n.forEachChild(walk);
    };
    /** Pull the columns out of one ORM call's arguments. */
    function readCall(n, op, isWrite) {
        const filters = new Set(), projects = new Set(), writes = new Set();
        const args = n.arguments;
        // `update({ fields }, { where })` and `increment('col', { where })` put the written
        // columns in the FIRST argument; everything else carries options in the first.
        const optionsAt = (op === "update" || op === "findOneAndUpdate" ||
            op === "findByIdAndUpdate" || op === "updateOne" || op === "updateMany") ? 1 : 0;
        if (optionsAt === 1 && args[0])
            keysOf(args[0], writes);
        if (op === "increment" || op === "decrement") {
            columnsInList(args[0], writes);
            if (args[0] && ts.isObjectLiteralExpression(args[0]))
                keysOf(args[0], writes);
        }
        if ((op === "create" || op === "bulkCreate" || op === "upsert" || op === "insertMany" ||
            op === "save") && args[0]) {
            keysOf(args[0], writes);
        }
        const opts = args[optionsAt];
        if (opts && ts.isObjectLiteralExpression(opts)) {
            for (const p of opts.properties) {
                if (!ts.isPropertyAssignment(p) || !p.name)
                    continue;
                const key = p.name.getText(sf).replace(/['"]/g, "");
                if (FILTER_KEYS.has(key)) {
                    if (key === "where" || key === "having")
                        keysOf(p.initializer, filters);
                    else
                        orderColumns(p.initializer, filters);
                }
                else if (key === "attributes" || key === "projection" || key === "select") {
                    attributeColumns(p.initializer, projects);
                }
            }
        }
        else if (opts && (op === "find" || op === "findOne" || op === "deleteOne" ||
            op === "deleteMany" || op === "count")) {
            // Mongoose takes the filter as the first argument directly.
            keysOf(opts, filters);
        }
        const columns = [];
        for (const c of writes)
            columns.push({ column: c, kind: "WRITES" });
        for (const c of filters)
            if (!writes.has(c))
                columns.push({ column: c, kind: "FILTERS" });
        for (const c of projects)
            if (!writes.has(c) && !filters.has(c)) {
                columns.push({ column: c, kind: "PROJECTS" });
            }
        // A delete names no column but still changes the table.
        const tableLevel = isWrite && !writes.size ? "WRITES" : (!isWrite && !columns.length ? "STAR" : undefined);
        return tableLevel ? { columns, tableLevel } : { columns };
    }
    walk(sf);
    return { models, sites, unresolved };
}
//# sourceMappingURL=orm.js.map