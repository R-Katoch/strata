import { test } from "node:test";
import assert from "node:assert/strict";
import type { SymbolGraph } from "../src/graph.js";
import { extractPipeline, decodeCdcTopic, type Topic } from "../src/pipeline.js";
import { extractMongo, normaliseModel } from "../src/mongo.js";

const CDC = "{server}.{schema}.{table}";

// ───────────────────────────────────────────── the pipeline layer

test("a change-data-capture topic decodes to the table it mirrors", () => {
  // This decode is the only place the link between a Postgres table and the ClickHouse table
  // fed from it is written down. Nothing in either codebase states it.
  assert.deepEqual(decodeCdcTopic("dev.public.rider_shifts", CDC),
    { server: "dev", schema: "public", table: "rider_shifts" });

  // Not every topic is a CDC topic, and guessing would invent source tables.
  assert.equal(decodeCdcTopic("notification", CDC), null);
  assert.equal(decodeCdcTopic("a.b.c.d", CDC), null);
  assert.equal(decodeCdcTopic("dev.public.x", ""), null, "no template must mean no decode");

  // A template with a literal segment must match it.
  assert.equal(decodeCdcTopic("dev.public.x", "prod.{schema}.{table}"), null);
  assert.deepEqual(decodeCdcTopic("prod.public.x", "prod.{schema}.{table}"),
    { server: "", schema: "public", table: "x" });
});

test("a python consumer's topic and warehouse sink are both found", () => {
  const src = [
    'from kafka import KafkaConsumer',
    'kafka_topic = os.getenv("KAFKA_TOPIC", "dev.public.rider_shifts")',
    'clickhouse_url = f"jdbc:clickhouse://{ch_host}:{ch_port}/{ch_db}"',
    'consumer = KafkaConsumer(kafka_topic, **consumer_config)',
    'df.write.format("jdbc").option("dbtable", "pidge_dwh.rider_shifts").mode("append").save()',
  ].join("\n");
  const { topics, sinks } = extractPipeline("pipe", "develop", "kafka_consumer/x.py", src, CDC);

  assert.equal(topics.length, 1);
  assert.equal(topics[0]!.topic, "dev.public.rider_shifts");
  assert.equal(topics[0]!.role, "consumes");
  assert.equal(topics[0]!.source?.table, "rider_shifts", "the source table was not decoded");

  assert.equal(sinks.length, 1);
  assert.equal(sinks[0]!.target, "pidge_dwh.rider_shifts");
  assert.equal(sinks[0]!.engine, "clickhouse", "the engine was not read from the connection URL");
});

test("an unresolvable topic variable is dropped, not recorded as a topic", () => {
  // Recording the VARIABLE name puts `kafka_topic` in the graph as a topic no broker has.
  const src = 'consumer = KafkaConsumer(kafka_topic)\n';
  const { topics } = extractPipeline("pipe", "develop", "a.py", src, CDC);
  assert.equal(topics.length, 0, `invented a topic: ${topics.map((t) => t.topic).join(", ")}`);
});

test("an EventEmitter emit is not a Kafka topic", () => {
  // `emit` exists on every Node object. Treating it as Kafka fills the graph with in-process
  // event names ("CANCEL", "closed", "error") that no broker has ever heard of.
  const src = "export function f(){ this.events.emit('CANCEL', payload); }";
  const { topics } = extractPipeline("svc", "master", "a.ts", src, CDC);
  assert.equal(topics.length, 0, `read an EventEmitter call as Kafka: ${topics.map((t) => t.topic).join(", ")}`);
});

test("nest and kafkajs producers and consumers are read", () => {
  const nest = extractPipeline("svc", "master", "c.ts",
    "export class C { @EventPattern('order.created') handle() {} }", CDC);
  assert.deepEqual(nest.topics.map((t) => `${t.role} ${t.topic}`), ["consumes order.created"]);

  const js = extractPipeline("svc", "master", "p.ts",
    "export async function go(){ await producer.send({ topic: 'vas.charging.events', messages: [] }); }", CDC);
  assert.deepEqual(js.topics.map((t) => `${t.role} ${t.topic}`), ["produces vas.charging.events"]);
});

// ───────────────────────────────────────────── the mongo layer

test("model names normalise so two conventions are one collection", () => {
  // `orderModel` in one repo and `OrderEntity` in another are the same collection to everyone
  // except a parser. Cross-repo identity is the whole point.
  assert.equal(normaliseModel("orderModel"), "order");
  assert.equal(normaliseModel("OrderEntity"), "order");
  assert.equal(normaliseModel("smartAllocationConfigModel"), "smart_allocation_config");
  assert.equal(normaliseModel("NetworkFulfillmentOrderModel"), "network_fulfillment_order");
});

test("a mongo query yields the collection and the fields it names", () => {
  const src = [
    "export class S {",
    "  async find(id: string) {",
    "    return this.orderModel.findOne({ reference_id: id, 'owner.type': 2 }, { status: 1 });",
    "  }",
    "}",
  ].join("\n");
  const hits = extractMongo(src, "s.ts");
  const cols = hits.filter((h) => h.table === "order");
  assert.ok(cols.some((h) => h.column === "reference_id" && h.kind === "FILTERS"), "filter field missed");
  assert.ok(cols.some((h) => h.column === "owner"), "a dotted path should name its root field");
  assert.ok(cols.some((h) => h.column === "status" && h.kind === "PROJECTS"), "projection missed");
});

test("an update is a WRITE, and $operators are not fields", () => {
  const src = "export class S { go(){ return this.riderModel.updateOne({ id: 1 }, { $set: { status: 3 } }); } }";
  const hits = extractMongo(src, "s.ts");
  assert.ok(hits.some((h) => h.column === "status" && h.kind === "WRITES"), "the updated field was not a write");
  assert.ok(!hits.some((h) => h.column.startsWith("$")), "a mongo operator was recorded as a field");
});

test("a plain array .find() is not a mongo query", () => {
  // Without requiring a model-shaped receiver, every `.find()` in the codebase becomes one.
  const src = "export function f(rows: number[]){ return rows.find(r => r > 1); }";
  assert.equal(extractMongo(src, "a.ts").length, 0, "an array method was read as a Mongo query");
});

test("the injected connection name is kept", () => {
  // An estate with several Mongo clusters needs to know which one a collection lives in.
  const src = [
    "export class S {",
    "  constructor(@InjectModel(BusinessWalletModel, 'billing') private businessWalletModel: Model<X>) {}",
    "  go(){ return this.businessWalletModel.findOne({ owner_id: 1 }); }",
    "}",
  ].join("\n");
  const hits = extractMongo(src, "s.ts");
  assert.ok(hits.length, "no hits at all");
  assert.equal(hits[0]!.connection, "billing", "the named connection was lost");
});

test("a filterless read still registers the collection", () => {
  // `find()` reads everything. Recording nothing would hide the collection from a blast radius.
  const hits = extractMongo("export class S { go(){ return this.orderModel.find(); } }", "a.ts");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.table, "order");
  assert.equal(hits[0]!.kind, "STAR");
});

// ───────────────────────────────────────────── streams, branches, catalog

test("a topic produced by one service and consumed by another is an edge", async () => {
  const { streamGraph } = await import("../src/query-api.js");
  const g: SymbolGraph = {
    version: 1 as const, builtAt: "now", nodes: [], edges: [], coverage: {},
    calls: { resolved: 0, ambiguous: 0, external: 0, crossRepo: 0 },
    endpoints: [], outbound: [], links: [], unlinked: [], sinks: [], sources: [],
    topics: [
      { repo: "a", ref: "master", topic: "notification", role: "produces" as const, transport: "kafka" as const, file: "p.js", line: 1 },
      { repo: "b", ref: "master", topic: "notification", role: "consumes" as const, transport: "kafka" as const, file: "c.ts", line: 2 },
      { repo: "a", ref: "master", topic: "internal", role: "produces" as const, transport: "kafka" as const, file: "p.js", line: 3 },
      { repo: "a", ref: "master", topic: "internal", role: "consumes" as const, transport: "kafka" as const, file: "q.js", line: 4 },
      { repo: "c", ref: "master", topic: "orphan", role: "produces" as const, transport: "kafka" as const, file: "z.js", line: 5 },
    ],
  };
  const a = streamGraph(g);
  assert.equal(a.result.length, 1, `expected one cross-service edge, got ${a.result.length}`);
  assert.equal(a.result[0]!.from, "a");
  assert.equal(a.result[0]!.to, "b");
  // A service reading its own topic is a queue, not a dependency between services.
  assert.ok(!a.result.some((e) => e.topic === "internal"), "an in-service queue became an edge");
  assert.ok(a.blindSpots.some((s) => s.includes("orphan")), "a produced-but-unconsumed topic was not reported");
});

test("a call inside an if records the condition that guards it", async () => {
  const { extractSymbols } = await import("../src/symbols.js");
  const src = [
    "export function route(cfg: any) {",
    "  if (cfg.smart_allocation) { return parallel(); }",
    "  else { return direct(); }",
    "}",
  ].join("\n");
  const out = extractSymbols("svc", "master", "/r", "a.ts", src);
  const par = out.edges.find((e) => e.raw === "parallel");
  const dir = out.edges.find((e) => e.raw === "direct");
  assert.equal(par?.when, "cfg.smart_allocation", "the guard was not recorded");
  assert.equal(dir?.when, "!(cfg.smart_allocation)", "the else branch was not negated");
});

test("branches finds what only runs when a config value is set", async () => {
  const { extractSymbols, resolveEdges } = await import("../src/symbols.js");
  const { branches } = await import("../src/query-api.js");
  const out = extractSymbols("svc", "master", "/r", "a.ts",
    "export function route(cfg: any) { if (cfg.smart_allocation) { return parallel(); } return direct(); }\n" +
    "export function parallel() {}\nexport function direct() {}\n");
  const r = resolveEdges(out.nodes, out.edges);
  const g = {
    version: 1 as const, builtAt: "now", nodes: out.nodes, edges: r.edges, coverage: {},
    calls: { resolved: r.resolved, ambiguous: r.ambiguous, external: r.external, crossRepo: r.crossRepo },
    endpoints: [], outbound: [], links: [], unlinked: [], topics: [], sinks: [], sources: [],
  };
  const a = branches(g, "smart_allocation");
  assert.ok(a.result.some((x) => x.calls === "parallel"), `missed the guarded call: ${JSON.stringify(a.result)}`);
  assert.ok(!a.result.some((x) => x.calls === "direct"), "an unguarded call was reported as guarded");
  // The caveat must always be stated: a condition is quoted, never evaluated.
  assert.ok(a.blindSpots.some((s) => s.includes("not evaluated")));
});

test("the catalog settles a column only when exactly one named table has it", async () => {
  const { columnOwners } = await import("../src/catalog.js");
  const cat = {
    version: 1 as const, readAt: "now",
    stores: {
      pg: {
        engine: "postgres", env: "dev", tables: [
          { schema: "public", table: "riders", columns: ["id", "rider_id", "name"] },
          { schema: "public", table: "trips", columns: ["id", "trip_id"] },
        ],
      },
    },
  };
  const owners = columnOwners(cat);
  assert.deepEqual([...(owners.get("rider_id") ?? [])], ["riders"], "unique owner not found");
  // `id` is in both, so it must stay ambiguous — the catalog removes ignorance, not judgement.
  assert.equal((owners.get("id") ?? new Set()).size, 2, "a shared column was wrongly narrowed");
});

test("a Spark batch job's jdbc sink and database source are both found", () => {
  // Not every warehouse table arrives by Kafka. Seven jobs in this estate read Mongo and write
  // ClickHouse on a schedule; a pipeline layer that only models streams reports those tables
  // as having no source at all, which reads as "nothing loads this".
  const src = [
    'mongo_uri = os.getenv("MONGO_DB_URI")',
    'clickhouse_url = f"jdbc:clickhouse://{ch_host}:{ch_port}/{ch_db}"',
    'spark = SparkSession.builder.config("spark.mongodb.read.connection.uri", mongo_uri).getOrCreate()',
    'final_df.write.option("batchsize", 25000).jdbc(url=clickhouse_url, table="alert_logs", mode="append")',
  ].join("\n");
  const out = extractPipeline("pipe", "develop", "alert_logs.py", src, CDC);

  assert.equal(out.sinks.length, 1, "the .jdbc(table=…) sink form was missed");
  assert.equal(out.sinks[0]!.target, "alert_logs");
  assert.equal(out.sinks[0]!.engine, "clickhouse");
  assert.ok(out.sources.some((s) => s.engine === "mongodb"), "the Mongo source was missed");
  assert.equal(out.topics.length, 0, "a batch job is not a stream");
});

test("one source per engine per file, however the connector is spelled", () => {
  // Spark connectors are configured across several lines; each is one source, not five.
  const src = [
    '.config("spark.mongodb.read.connection.uri", uri)',
    '.config("spark.mongodb.read.tls.enabled", "true")',
    '.config("spark.jars", "/opt/mongo-spark-connector_2.12-10.4.0-all.jar")',
  ].join("\n");
  const out = extractPipeline("p", "develop", "x.py", src, CDC);
  assert.equal(out.sources.filter((s) => s.engine === "mongodb").length, 1);
});

test("change-data-capture naming is detected from evidence, not assumed", async () => {
  const { looksLikeCdc } = await import("../src/pipeline.js");
  const t = (topic: string): Topic =>
    ({ repo: "r", ref: "m", topic, role: "consumes", transport: "kafka", file: "f", line: 1 });

  // The shape: most topics have three dot-separated parts.
  assert.ok(looksLikeCdc([t("dev.public.orders"), t("dev.public.riders"), t("dev.public.trips")]));

  // Not a convention, just names. Guessing here would invent source tables for every topic.
  assert.ok(!looksLikeCdc([t("notification"), t("unified_status"), t("rider_app_events")]));
  // One dotted name among many proves nothing.
  assert.ok(!looksLikeCdc([t("a.b.c"), t("notification"), t("orders"), t("alerts"), t("x")]));
  // Too few to be a convention at all.
  assert.ok(!looksLikeCdc([t("dev.public.orders"), t("dev.public.riders")]));
  assert.ok(!looksLikeCdc([]));

  // A different depth is a different convention and must not be read as Debezium.
  assert.ok(!looksLikeCdc([t("a.b.c.d"), t("e.f.g.h"), t("i.j.k.l")]));
});

test("an SQS send and receive are recorded, with the queue named by its env var", () => {
  // The first hop of the alert pipeline here is SQS. Modelling only Kafka left a whole
  // transport invisible, so the chain started in the middle.
  const send = extractPipeline("svc", "master", "producer.ts",
    "import { SendMessageCommand } from '@aws-sdk/client-sqs';\n" +
    "const url = process.env.ALERT_QUEUE_URL;\n" +
    "export async function go(){ await client.send(new SendMessageCommand({ QueueUrl: url })); }", CDC);
  assert.equal(send.topics.length, 1);
  assert.equal(send.topics[0]!.transport, "sqs");
  assert.equal(send.topics[0]!.role, "produces");
  assert.equal(send.topics[0]!.topic, "ALERT_QUEUE_URL");

  const recv = extractPipeline("svc2", "master", "sqs.strategy.ts",
    "import { ReceiveMessageCommand } from '@aws-sdk/client-sqs';\n" +
    "const q = process.env.ALERT_QUEUE_URL;\n" +
    "export async function poll(){ return new ReceiveMessageCommand({ QueueUrl: q }); }", CDC);
  assert.equal(recv.topics[0]!.role, "consumes");
  assert.equal(recv.topics[0]!.topic, "ALERT_QUEUE_URL");
});

test("the right transport's queue variable is chosen when a file speaks several", () => {
  // The alert producer speaks both SQS and RabbitMQ; the first match attributed an SQS send
  // to `RABBITMQ_ALERT_QUEUE`.
  const out = extractPipeline("svc", "master", "producer.ts",
    "const rabbit = process.env.RABBITMQ_ALERT_QUEUE;\n" +
    "const sqsUrl = process.env.ALERT_QUEUE_URL;\n" +
    "export async function go(){ await c.send(new SendMessageCommand({ QueueUrl: sqsUrl })); }", CDC);
  assert.equal(out.topics[0]!.topic, "ALERT_QUEUE_URL", "picked another transport's queue");
});

test("an unnameable queue can never be matched to another service's", async () => {
  // A shared placeholder is worse than no fact: every unnamed queue compares equal, and the
  // stream graph joins unrelated services through a name that means "we could not tell".
  // This fabricated two edges before it was caught.
  const { streamGraph } = await import("../src/query-api.js");
  const a = extractPipeline("repo-a", "master", "a.ts",
    "export async function go(){ await c.send(new SendMessageCommand({ QueueUrl: url })); }", CDC);
  const b = extractPipeline("repo-b", "master", "b.ts",
    "export async function poll(){ return new ReceiveMessageCommand({ QueueUrl: url }); }", CDC);

  assert.notEqual(a.topics[0]!.topic, b.topics[0]!.topic, "two unnamed queues share an identity");

  const g: SymbolGraph = {
    version: 1 as const, builtAt: "now", nodes: [], edges: [], coverage: {},
    calls: { resolved: 0, ambiguous: 0, external: 0, crossRepo: 0 },
    endpoints: [], outbound: [], links: [], unlinked: [], sinks: [], sources: [],
    topics: [...a.topics, ...b.topics],
  };
  assert.equal(streamGraph(g).result.length, 0, "fabricated an edge through an unnamed queue");
});
