import ts from "typescript";
/** Operations, and what touching a field through them means. */
const READS = new Set(["find", "findone", "findbyid", "findonebyid", "countdocuments", "count",
    "distinct", "exists", "aggregate", "populate"]);
const WRITES = new Set(["create", "insertmany", "insertone", "save", "updateone", "updatemany",
    "findoneandupdate", "findbyidandupdate", "findoneandreplace", "replaceone",
    "deleteone", "deletemany", "findoneanddelete", "findbyidanddelete", "bulkwrite"]);
/** Mongo query operators — not fields. */
const OPERATORS = /^\$/;
/**
 * `orderModel` / `OrderEntity` / `order_model` → `order`.
 *
 * Normalised so the same collection referred to by two naming conventions in two repositories
 * is one entity in the graph. Cross-repo identity is the entire point; `orderModel` in one
 * service and `OrderEntity` in another are the same collection to everyone except a parser.
 */
export function normaliseModel(raw) {
    return raw
        .replace(/[_-]/g, "")
        .replace(/(Model|Entity|Schema|Document|Collection|Repository|Repo)$/i, "")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase();
}
export function extractMongo(src, file) {
    if (!/Model\s*\.|Entity\s*\.|@InjectModel|mongoose|MongooseModule/i.test(src))
        return [];
    /**
     * A Sequelize file belongs to the ORM extractor, not to this one.
     *
     * Both recognise `this.somethingModel.findOne(…)`. This one guesses the collection from the
     * VARIABLE name — `allocationConfigModel` became `allocation_config` — while src/orm.ts
     * resolves the real table from the model's own `@Table({ tableName })`, which on this
     * estate was `allocation_configs`. Running both produced the same table under two names
     * with the facts split between them, and read Sequelize's option keys as columns: 218
     * facts on a column called `where`.
     *
     * One call site, one extractor. Mongoose keeps this one; Sequelize is handled properly
     * elsewhere, and a file that somehow uses both is left to the one that does not guess.
     */
    if (/from\s+['"`](@nestjs\/sequelize|sequelize-typescript|sequelize)['"`]/.test(src))
        return [];
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const hits = [];
    const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    /** Property name → connection, from `@InjectModel(X, 'conn')` on the constructor. */
    const connections = new Map();
    const readInjects = (n) => {
        if (ts.isParameter(n) && ts.canHaveDecorators(n)) {
            for (const d of ts.getDecorators(n) ?? []) {
                const e = d.expression;
                if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression))
                    continue;
                if (e.expression.text !== "InjectModel")
                    continue;
                const conn = e.arguments[1];
                const name = ts.isIdentifier(n.name) ? n.name.text : "";
                if (name && conn && ts.isStringLiteral(conn))
                    connections.set(name, conn.text);
            }
        }
        n.forEachChild(readInjects);
    };
    readInjects(sf);
    /** Names that belong to a query builder's options, never to a document. */
    const QUERY_OPTIONS = new Set([
        "where", "attributes", "include", "order", "group", "having", "limit", "offset",
        "transaction", "raw", "nest", "paranoid", "lock", "subQuery", "distinct", "col",
        "projection", "session", "upsert", "new", "returning", "hooks", "individualHooks",
    ]);
    /** Field names in an object literal, skipping operators and computed keys. */
    const fieldsOf = (node, depth = 0) => {
        if (depth > 3 || !ts.isObjectLiteralExpression(node))
            return [];
        const out = [];
        for (const p of node.properties) {
            if (!p.name)
                continue;
            // A computed key is a field nobody can name at build time. Skipped, not guessed.
            if (ts.isComputedPropertyName(p.name))
                continue;
            const key = p.name.getText(sf).replace(/['"`]/g, "");
            if (!key)
                continue;
            // An option is not a field. These are the names every query builder uses for its own
            // arguments, and recording them invents columns no table has.
            if (QUERY_OPTIONS.has(key))
                continue;
            if (OPERATORS.test(key)) {
                // `$set: {…}`, `$and: [...]` — the fields are one level down.
                if (ts.isPropertyAssignment(p)) {
                    const v = p.initializer;
                    if (ts.isObjectLiteralExpression(v))
                        out.push(...fieldsOf(v, depth + 1));
                    else if (ts.isArrayLiteralExpression(v)) {
                        for (const el of v.elements)
                            out.push(...fieldsOf(el, depth + 1));
                    }
                }
                continue;
            }
            // Dotted paths are real field references: `owner.id` names `owner`.
            out.push(key.split(".")[0]);
            if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer)) {
                // A nested object under a non-operator key is usually an operator block (`{ x: { $gt: 1 } }`),
                // whose keys are operators and already skipped above.
                out.push(...fieldsOf(p.initializer, depth + 1).filter((f) => !OPERATORS.test(f)));
            }
        }
        return out;
    };
    const walk = (n) => {
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
            const op = n.expression.name.text.toLowerCase();
            const recv = n.expression.expression;
            // `this.orderModel` or `orderModel` — the receiver must LOOK like a model, or every
            // `.find()` on every array in the codebase becomes a Mongo query.
            const recvName = ts.isPropertyAccessExpression(recv) ? recv.name.text
                : ts.isIdentifier(recv) ? recv.text : "";
            const isModel = /(?:Model|Entity|Repository)$/.test(recvName);
            if (isModel && (READS.has(op) || WRITES.has(op))) {
                const table = normaliseModel(recvName);
                const line = lineOf(n.getStart(sf));
                const evidence = n.getText(sf).replace(/\s+/g, " ").slice(0, 160);
                const connection = connections.get(recvName);
                const writing = WRITES.has(op);
                const seen = new Set();
                const push = (column, kind) => {
                    const key = `${column}|${kind}`;
                    if (seen.has(key))
                        return;
                    seen.add(key);
                    hits.push({ table, column, kind, line, evidence, ...(connection ? { connection } : {}) });
                };
                const args = n.arguments;
                if (!args.length) {
                    // `find()` with no filter reads the whole collection — recorded as a STAR, the same
                    // as `SELECT *`, so the collection still appears in a blast radius.
                    push("", "STAR");
                }
                else {
                    // Argument 0 is the filter for every operation here; argument 1 is the update for a
                    // write and the projection for a read.
                    for (const f of fieldsOf(args[0]))
                        push(f, writing ? "WRITES" : "FILTERS");
                    if (args[1]) {
                        for (const f of fieldsOf(args[1]))
                            push(f, writing ? "WRITES" : "PROJECTS");
                    }
                    if (!seen.size)
                        push("", "STAR");
                }
            }
        }
        n.forEachChild(walk);
    };
    sf.forEachChild(walk);
    return hits;
}
//# sourceMappingURL=mongo.js.map