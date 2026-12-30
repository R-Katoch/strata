import ts from "typescript";
import { languageOf, supports } from "./languages.js";
/**
 * Decode a change-data-capture topic name into the table it mirrors.
 *
 * `dev.public.rider_shifts` with the template `{server}.{schema}.{table}` gives
 * server `dev`, schema `public`, table `rider_shifts` — which is the link between a Postgres
 * table and the ClickHouse table fed from it, and it exists nowhere else in any codebase.
 */
export function decodeCdcTopic(topic, template) {
    if (!template)
        return null;
    const parts = template.split(".");
    const got = topic.split(".");
    if (parts.length !== got.length)
        return null;
    const out = {};
    for (let i = 0; i < parts.length; i++) {
        const key = /^\{(\w+)\}$/.exec(parts[i] ?? "")?.[1];
        if (key)
            out[key] = got[i] ?? "";
        // A literal segment in the template must match exactly, or this is not that kind of topic.
        else if (parts[i] !== got[i])
            return null;
    }
    if (!out.table)
        return null;
    return { server: out.server ?? "", schema: out.schema ?? "", table: out.table };
}
const SINK_ENGINES = [
    [/clickhouse/i, "clickhouse"],
    [/postgres|postgresql|jdbc:postgres/i, "postgres"],
    [/mysql|mariadb/i, "mysql"],
    [/bigquery/i, "bigquery"],
    [/snowflake/i, "snowflake"],
];
/**
 * Which environment variable most likely names THIS queue.
 *
 * A file can carry several transports — the alert producer here speaks both SQS and RabbitMQ —
 * so taking the first match attributed an SQS send to `RABBITMQ_ALERT_QUEUE`. Ranked: a name
 * mentioning the right transport first, then a URL, then anything queue-shaped, and another
 * transport's queue last.
 */
function rankQueueVar(name) {
    if (/RABBIT|AMQP|KAFKA/.test(name))
        return 3;
    if (/SQS/.test(name))
        return 0;
    if (/QUEUE_URL$/.test(name))
        return 1;
    return 2;
}
function engineFrom(context) {
    for (const [re, name] of SINK_ENGINES)
        if (re.test(context))
            return name;
    return "unknown";
}
export function extractPipeline(repo, ref, file, src, cdcTemplate = "") {
    if (!supports(file, "pipeline"))
        return { topics: [], sinks: [], sources: [] };
    if (languageOf(file)?.name === "Python")
        return pythonPipeline(repo, ref, file, src, cdcTemplate);
    return { ...tsPipeline(repo, ref, file, src, cdcTemplate), sources: [] };
}
/**
 * Python consumers — the shape the warehouse pipeline is written in here.
 *
 * Topic names arrive through `os.getenv("KAFKA_TOPIC", "dev.public.rider_shifts")`, and the
 * DEFAULT is the real name: it is what runs unless an environment overrides it, and it is the
 * only version of the name present in the repository.
 */
function pythonPipeline(repo, ref, file, src, cdcTemplate) {
    const topics = [];
    const sinks = [];
    const sources = [];
    const lines = src.split("\n");
    /** Variable → literal, so `KafkaConsumer(kafka_topic)` resolves to the name. */
    const vars = new Map();
    lines.forEach((line) => {
        const env = /^\s*([a-z_][a-z0-9_]*)\s*=\s*os\.(?:getenv|environ\.get)\s*\(\s*["'][^"']+["']\s*,\s*["']([^"']+)["']/i.exec(line);
        if (env?.[1] && env[2]) {
            vars.set(env[1], env[2]);
            return;
        }
        const lit = /^\s*([a-z_][a-z0-9_]*)\s*=\s*["']([^"'\s]+)["']\s*$/i.exec(line);
        if (lit?.[1] && lit[2])
            vars.set(lit[1], lit[2]);
    });
    /**
     * A quoted literal, or a variable whose literal value was seen. Nothing else.
     *
     * Returning the variable NAME when it cannot be resolved puts `kafka_topic` into the graph
     * as if it were a topic — a name that exists in no broker and matches no source table.
     * An unreadable topic is better recorded as absent than as a fiction.
     */
    const resolve = (raw) => {
        const t = raw.trim();
        const quoted = /^["']([^"']+)["']$/.exec(t);
        if (quoted?.[1])
            return quoted[1];
        // `os.environ["ORDER_TOPIC"]` and `os.getenv("ORDER_TOPIC")` with no fallback name the
        // variable and nothing else. That name is what the deployment resolves.
        const env = /os\.(?:environ\[|getenv\s*\()\s*["']([A-Z][A-Z0-9_]{2,})["']/.exec(t);
        if (env?.[1])
            return env[1];
        return vars.get(t) ?? "";
    };
    lines.forEach((line, i) => {
        const ln = i + 1;
        // KafkaConsumer(topic, ...) / consumer.subscribe([topic])
        const cons = /\bKafkaConsumer\s*\(\s*([^,)]+)/.exec(line) ?? /\.subscribe\s*\(\s*\[?\s*([^,\])]+)/.exec(line);
        if (cons?.[1]) {
            const topic = resolve(cons[1]);
            if (topic) {
                const decoded = decodeCdcTopic(topic, cdcTemplate);
                topics.push({ repo, ref, topic, transport: "kafka", role: "consumes", file, line: ln, ...(decoded ? { source: decoded } : {}) });
            }
        }
        // KafkaProducer(...).send("topic", ...) / producer.send(topic, ...)
        const prod = /\bproducer\.send\s*\(\s*([^,)]+)/i.exec(line);
        if (prod?.[1]) {
            const topic = resolve(prod[1]);
            if (topic) {
                const decoded = decodeCdcTopic(topic, cdcTemplate);
                topics.push({ repo, ref, topic, transport: "kafka", role: "produces", file, line: ln, ...(decoded ? { source: decoded } : {}) });
            }
        }
        // Spark JDBC sink: .option("dbtable", "pidge_dwh.rider_shifts")
        const dbtable = /\.option\s*\(\s*["']dbtable["']\s*,\s*["']([^"']+)["']/i.exec(line);
        if (dbtable?.[1]) {
            // The engine comes from the connection URL, which is elsewhere in the file.
            sinks.push({ repo, ref, engine: engineFrom(src), target: dbtable[1], file, line: ln });
        }
        // A table name passed to a write helper: write_to_clickhouse(df, conn, "pidge_dwh.x")
        const helper = /write_to_(\w+)\s*\([^)]*["']([a-z_][\w]*\.[\w]+)["']/i.exec(line);
        if (helper?.[1] && helper[2]) {
            sinks.push({ repo, ref, engine: engineFrom(helper[1]), target: helper[2], file, line: ln });
        }
        // `final_df.write.jdbc(url=clickhouse_url, table="alert_logs", mode="append")` — the other
        // Spark sink form, and the one every scheduled Mongo-to-warehouse job here uses.
        const jdbcWrite = /\.jdbc\s*\([^)]*\btable\s*=\s*["']([^"']+)["']/i.exec(line);
        if (jdbcWrite?.[1]) {
            sinks.push({ repo, ref, engine: engineFrom(src), target: jdbcWrite[1], file, line: ln });
        }
        // A Spark job reading a database directly, rather than a stream.
        if (/spark\.mongodb\.read|mongo-spark-connector|format\(\s*["']mongodb?["']/i.test(line)) {
            sources.push({ repo, ref, engine: "mongodb", file, line: ln, ...(vars.get("mongo_collection") ? { target: vars.get("mongo_collection") } : {}) });
        }
        const jdbcRead = /spark\.read[\s\S]{0,40}format\(\s*["']jdbc["']/i.exec(line);
        if (jdbcRead)
            sources.push({ repo, ref, engine: engineFrom(src), file, line: ln });
        // Plain INSERT INTO against a warehouse, in a string.
        const ins = /INSERT\s+INTO\s+([a-z_][\w]*(?:\.[\w]+)?)/i.exec(line);
        if (ins?.[1] && /clickhouse|_dwh|warehouse/i.test(src)) {
            sinks.push({ repo, ref, engine: engineFrom(src), target: ins[1], file, line: ln });
        }
    });
    // A job reading one database and writing another IS the pipeline, even with no topic.
    return { topics, sinks, sources: dedupeSources(sources) };
}
/** One source per engine per file: the connector is configured over several lines. */
function dedupeSources(sources) {
    const seen = new Set();
    return sources.filter((s) => {
        const k = `${s.repo}|${s.ref}|${s.file}|${s.engine}`;
        if (seen.has(k))
            return false;
        seen.add(k);
        return true;
    });
}
/** TypeScript producers and consumers — Nest microservices and the kafkajs client. */
function tsPipeline(repo, ref, file, src, cdcTemplate) {
    if (!/kafka|@EventPattern|@MessagePattern|producer|consumer|emit\(|SendMessage|ReceiveMessage|Sqs|SQS/i.test(src)) {
        return { topics: [], sinks: [] };
    }
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const topics = [];
    const sinks = [];
    const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    /** `const TOPIC = 'x'` so a name declared once and used later still resolves. */
    const consts = new Map();
    const literal = (n) => {
        if (!n)
            return "";
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
            return n.text;
        if (ts.isIdentifier(n))
            return consts.get(n.text) ?? "";
        if (ts.isPropertyAccessExpression(n)) {
            // `process.env.ORDER_TOPIC` is the commonest way a topic is named in this estate, and
            // returning "" for it dropped the reference entirely. The VARIABLE NAME is a real
            // identity: the deployment layer resolves it to the topic, per environment.
            const env = /(?:^|\.)process\.env\.([A-Z][A-Z0-9_]{2,})$/.exec(n.getText(sf));
            if (env?.[1])
                return env[1];
            return consts.get(n.name.text) ?? "";
        }
        if (ts.isElementAccessExpression(n)) {
            const env = /process\.env\[['"`]([A-Z][A-Z0-9_]{2,})['"`]\]/.exec(n.getText(sf));
            if (env?.[1])
                return env[1];
        }
        return "";
    };
    const add = (topic, role, node) => {
        if (!topic || topic.length < 3)
            return;
        const decoded = decodeCdcTopic(topic, cdcTemplate);
        topics.push({
            repo, ref, topic, transport: "kafka", role, file, line: lineOf(node.getStart(sf)),
            ...(decoded ? { source: decoded } : {}),
        });
    };
    /**
     * The queue this file talks to, named by the environment variable that carries its URL.
     *
     * The URL itself is configuration and the SDK call takes it as a value, so the variable NAME
     * is the only stable identity available — and it is the same name on both sides, which is
     * what lets a producer and a consumer be matched at all.
     */
    const queueVars = [...new Set([...src.matchAll(/\b([A-Z][A-Z0-9_]*(?:QUEUE|SQS)[A-Z0-9_]*)\b/g)].map((m) => m[1]))].sort((a, b) => rankQueueVar(a) - rankQueueVar(b));
    /**
     * A queue nobody named gets an identity unique to its FILE.
     *
     * A shared placeholder would be worse than no fact at all: every unnamed queue in the estate
     * would compare equal, and the stream graph would join unrelated services through a name
     * that means "we could not tell". A per-file identity records the direction honestly while
     * guaranteeing it can never match anything else.
     */
    const queueName = () => queueVars[0] ?? `sqs:unnamed(${repo}/${file})`;
    /**
     * The queue named by a config object, when one of its properties names it.
     *
     * `new SqsTransport({ sqsUrl: process.env.ALERT_QUEUE_URL })` is how a service SUBSCRIBES.
     * It is not a receive call, so nothing recorded it, and the consumer of the alert queue was
     * only ever seen in the transport's own implementation file — where the URL is
     * `this.options.sqsUrl` and cannot be read. The producer said `ALERT_QUEUE_URL` and the
     * consumer said "unnamed", so the two never met and the alert pipeline had no first hop.
     */
    const queueFromConfig = (node) => {
        if (!ts.isObjectLiteralExpression(node))
            return null;
        let name = "", transport = "";
        const read = (o, depth) => {
            if (depth > 2)
                return;
            for (const p2 of o.properties) {
                if (!ts.isPropertyAssignment(p2) || !p2.name)
                    continue;
                const key = p2.name.getText(sf).replace(/['"]/g, "");
                const text = p2.initializer.getText(sf);
                if (/^(sqsUrl|queueUrl|QueueUrl)$/.test(key))
                    transport = "sqs";
                if (/^(queue|queueName|queueUrl|QueueUrl|sqsUrl)$/.test(key)) {
                    const env = /(?:process\.env\.|process\.env\[['"`])([A-Z][A-Z0-9_]{2,})/.exec(text);
                    if (env?.[1] && !name)
                        name = env[1];
                    else if (!name && (ts.isStringLiteral(p2.initializer)
                        || ts.isNoSubstitutionTemplateLiteral(p2.initializer))) {
                        name = p2.initializer.text;
                    }
                }
                if (/^(transport)$/.test(key) && /RMQ|RABBIT/i.test(text))
                    transport = "amqp";
                if (ts.isObjectLiteralExpression(p2.initializer))
                    read(p2.initializer, depth + 1);
            }
        };
        read(node, 0);
        if (!name)
            return null;
        return { name, transport: transport || "sqs" };
    };
    const walk = (n) => {
        // A microservice transport being CONSTRUCTED or CONNECTED is a subscription.
        if ((ts.isNewExpression(n) && ts.isIdentifier(n.expression) && /Transport$/.test(n.expression.text))
            || (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
                && n.expression.name.text === "connectMicroservice")) {
            for (const a of n.arguments ?? []) {
                const q = queueFromConfig(a);
                if (!q)
                    continue;
                topics.push({ repo, ref, topic: q.name, transport: q.transport, role: "consumes",
                    file, line: lineOf(n.getStart(sf)) });
            }
        }
        // ── SQS ─────────────────────────────────────────────────────────────────────────────
        // `new SendMessageCommand({...})` and `new ReceiveMessageCommand({...})` are the AWS SDK
        // v3 shapes; `@SqsMessageHandler` is the Nest decorator. All three say which DIRECTION the
        // message goes, which is the fact worth having even when the queue cannot be named.
        if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) {
            const cls = n.expression.text;
            if (/^SendMessage(Batch)?Command$/.test(cls)) {
                topics.push({ repo, ref, topic: queueName(), transport: "sqs", role: "produces",
                    file, line: lineOf(n.getStart(sf)) });
            }
            else if (/^ReceiveMessageCommand$/.test(cls)) {
                topics.push({ repo, ref, topic: queueName(), transport: "sqs", role: "consumes",
                    file, line: lineOf(n.getStart(sf)) });
            }
        }
        if (ts.canHaveDecorators(n)) {
            for (const d of ts.getDecorators(n) ?? []) {
                const e = d.expression;
                if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) &&
                    /^SqsMessageHandler$/.test(e.expression.text)) {
                    const named = e.arguments[0];
                    const q = named && ts.isStringLiteral(named) ? named.text : queueName();
                    topics.push({ repo, ref, topic: q, transport: "sqs", role: "consumes",
                        file, line: lineOf(d.getStart(sf)) });
                }
            }
        }
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer &&
            (ts.isStringLiteral(n.initializer) || ts.isNoSubstitutionTemplateLiteral(n.initializer))) {
            consts.set(n.name.text, n.initializer.text);
        }
        // `@EventPattern('topic')` / `@MessagePattern('topic')` — Nest consumers.
        if (ts.canHaveDecorators(n)) {
            for (const d of ts.getDecorators(n) ?? []) {
                const e = d.expression;
                if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression))
                    continue;
                if (!/^(EventPattern|MessagePattern)$/.test(e.expression.text))
                    continue;
                add(literal(e.arguments[0]), "consumes", d);
            }
        }
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
            const fn = n.expression.name.text;
            const first = n.arguments[0];
            // `consumer.subscribe({ topic: 'x' })` and `producer.send({ topic: 'x', ... })`
            // `emit` is deliberately NOT here: it is an EventEmitter method on every Node object,
            // and treating it as Kafka fills the graph with in-process event names ("CANCEL",
            // "closed", "error") that no broker has ever heard of.
            if ((fn === "subscribe" || fn === "send") && first) {
                if (ts.isObjectLiteralExpression(first)) {
                    for (const p of first.properties) {
                        if (!ts.isPropertyAssignment(p) || !p.name)
                            continue;
                        if (p.name.getText(sf).replace(/['"]/g, "") !== "topic")
                            continue;
                        add(literal(p.initializer), fn === "subscribe" ? "consumes" : "produces", n);
                    }
                }
                else {
                    const t = literal(first);
                    // A bare `send('x')` with no topic key is a different API; require a topic-shaped
                    // name rather than accepting any string that was passed first.
                    if (t && /[._-]/.test(t))
                        add(t, fn === "subscribe" ? "consumes" : "produces", n);
                }
            }
        }
        n.forEachChild(walk);
    };
    sf.forEachChild(walk);
    // One fact per queue, direction and file. The SDK call appears once per code path, and five
    // identical "sends to this queue" lines say nothing the first does not.
    const seen = new Set();
    return {
        topics: topics.filter((t) => {
            const k = `${t.topic}|${t.role}|${t.transport}|${t.file}`;
            if (seen.has(k))
                return false;
            seen.add(k);
            return true;
        }),
        sinks,
    };
}
/**
 * Does this estate's topic naming look like change-data-capture?
 *
 * Asked of the topics actually found, not of the reader. A new organisation has no reason to
 * know that a `{server}.{schema}.{table}` template is what connects a warehouse table back to
 * its source — and without it the lineage layer silently answers half the question: the sink
 * is reported, the topic and the source table are not.
 *
 * Deliberately conservative. Three segments, lower-case, and enough of them to be a convention
 * rather than a coincidence; a single three-part topic name proves nothing.
 */
export function looksLikeCdc(topics) {
    const names = [...new Set(topics.map((t) => t.topic))];
    if (names.length < 3)
        return false;
    const threePart = names.filter((n) => /^[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(n));
    // A majority, and at least three. One service using dots is a style; most of them is a shape.
    return threePart.length >= 3 && threePart.length * 2 >= names.length;
}
/** The Debezium default, which is what `looksLikeCdc` recognises. */
export const DEBEZIUM_TEMPLATE = "{server}.{schema}.{table}";
//# sourceMappingURL=pipeline.js.map