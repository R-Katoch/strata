import { test } from "node:test";
import assert from "node:assert/strict";
import { extractPipeline, decodeCdcTopic } from "../src/pipeline.js";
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
