import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

/**
 * A working organisation to point strata at, so anyone can see what it does in one command.
 *
 * Everything else here needs somebody's repositories and, usually, their credentials — which
 * means the first honest answer to "does this work?" was "clone thirty repos and find out".
 * This writes a small estate that exercises every layer: raw SQL, an ORM, HTTP routes, a call
 * from one service to another, a Kafka topic, and a .sql file. It is tiny, it is offline, and
 * the answers it produces are checkable by reading the five files it wrote.
 *
 * It is a demo of the TOOL, not a sample of anyone's code; nothing here is copied from a real
 * repository.
 */

interface File { path: string; body: string }

const REPOS: Record<string, File[]> = {
  "checkout-api": [
    {
      path: "src/orders.controller.ts",
      body: `import { Controller, Get, Post, Body, Param } from "@nestjs/common";
import { OrderStore } from "./orders.store";
import { reserve } from "./inventory.client";

@Controller("orders")
export class OrdersController {
  constructor(private readonly store: OrderStore) {}

  @Get(":id")
  async findOne(@Param("id") id: string) {
    return this.store.byId(id);
  }

  @Post()
  async create(@Body() body: { sku: string; qty: number }) {
    const held = await reserve(body.sku, body.qty);
    return this.store.insert(body.sku, body.qty, held.hold_id);
  }
}
`,
    },
    {
      path: "src/orders.store.ts",
      body: `import { pool } from "./db";

export class OrderStore {
  async byId(id: string) {
    const { rows } = await pool.query(
      "SELECT id, sku, qty, status, placed_at FROM orders WHERE id = $1", [id]);
    return rows[0];
  }

  async insert(sku: string, qty: number, holdId: string) {
    const { rows } = await pool.query(
      \`INSERT INTO orders (sku, qty, status, hold_id, placed_at)
       VALUES ($1, $2, 'pending', $3, now()) RETURNING id\`, [sku, qty, holdId]);
    return rows[0];
  }

  async stale() {
    return pool.query(
      \`SELECT o.id, o.sku, c.email
         FROM orders o JOIN customers c ON c.id = o.customer_id
        WHERE o.status = 'pending' AND o.placed_at < now() - interval '1 day'\`);
  }
}
`,
    },
    {
      path: "src/inventory.client.ts",
      body: `const BASE = process.env.INVENTORY_URL || "http://inventory-svc:8080";

export async function reserve(sku: string, qty: number) {
  const r = await fetch(\`\${BASE}/v1/holds\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sku, qty }),
  });
  return r.json();
}
`,
    },
    {
      path: "src/pricing.ts",
      body: `import { pool } from "./db";

/**
 * A small cluster of functions that call each other, so the sample estate has a REGION —
 * a part of the system that talks to itself more than to anything else.
 */
export async function quote(sku: string, qty: number) {
  const base = await basePrice(sku);
  const surcharge = await zoneSurcharge(sku);
  return applyRounding(withTax(base * qty + surcharge));
}

export async function basePrice(sku: string) {
  const { rows } = await pool.query("SELECT list_price FROM prices WHERE sku = $1", [sku]);
  return Number(rows[0]?.list_price ?? 0);
}

export async function zoneSurcharge(sku: string) {
  const { rows } = await pool.query(
    "SELECT surcharge FROM price_zones WHERE sku = $1 AND active = true", [sku]);
  return Number(rows[0]?.surcharge ?? 0);
}

export function withTax(amount: number) {
  return applyRounding(amount * 1.18);
}

export function applyRounding(amount: number) {
  return Math.round(amount * 100) / 100;
}

export async function quoteMany(skus: string[]) {
  return Promise.all(skus.map((s) => quote(s, 1)));
}
`,
    },
    { path: "src/db.ts", body: `import { Pool } from "pg";\nexport const pool = new Pool({ connectionString: process.env.DATABASE_URL });\n` },
    { path: "package.json", body: `{ "name": "checkout-api", "version": "1.0.0" }\n` },
  ],

  "inventory-svc": [
    {
      path: "src/server.js",
      body: `const express = require("express");
const { createHold, releaseHold } = require("./holds");
const app = express();

app.post("/v1/holds", async (req, res) => {
  res.json(await createHold(req.body.sku, req.body.qty));
});

app.delete("/v1/holds/:id", async (req, res) => {
  await releaseHold(req.params.id);
  res.status(204).end();
});

module.exports = app;
`,
    },
    {
      path: "src/holds.js",
      body: `const { db } = require("./db");
const { publish } = require("./bus");

async function createHold(sku, qty) {
  const { rows } = await db.query(
    "UPDATE stock SET on_hand = on_hand - $2, held = held + $2 WHERE sku = $1 RETURNING sku, on_hand",
    [sku, qty]);
  const hold = await db.query(
    "INSERT INTO holds (sku, qty, created_at) VALUES ($1, $2, now()) RETURNING id", [sku, qty]);
  await publish("inventory.hold.created", { sku, qty, hold_id: hold.rows[0].id });
  return { hold_id: hold.rows[0].id, on_hand: rows[0].on_hand };
}

async function releaseHold(id) {
  await db.query("DELETE FROM holds WHERE id = $1", [id]);
  await publish("inventory.hold.released", { hold_id: id });
}

module.exports = { createHold, releaseHold };
`,
    },
    {
      path: "src/bus.js",
      body: `const { Kafka } = require("kafkajs");
const producer = new Kafka({ brokers: [process.env.KAFKA_BROKER] }).producer();

async function publish(topic, payload) {
  await producer.send({ topic, messages: [{ value: JSON.stringify(payload) }] });
}

// The topic this service publishes its own events to is configuration, not code. Nothing in
// this repository can say what it is; the deploy repository can, per environment.
async function publishHoldEvent(payload) {
  await producer.send({ topic: process.env.HOLD_TOPIC, messages: [{ value: JSON.stringify(payload) }] });
}
module.exports = { publish, publishHoldEvent };
`,
    },
    { path: "src/db.js", body: `const { Pool } = require("pg");\nconst db = new Pool({ connectionString: process.env.DATABASE_URL });\nmodule.exports = { db };\n` },
    { path: "package.json", body: `{ "name": "inventory-svc", "version": "1.0.0" }\n` },
  ],


  "settlement": [
    {
      path: "src/main/java/com/sample/SettlementRepository.java",
      body: `package com.sample;

import java.util.List;

/** Java, read without a compiler: the declarations, and the data each one touches. */
@Repository
public class SettlementRepository {
    private final JdbcTemplate jdbc;

    public List<Payout> dueToday(int supplierId) {
        return jdbc.query(
            "SELECT p.id, p.amount, p.status FROM payouts p WHERE p.supplier_id = ? AND p.status = 1",
            new PayoutMapper());
    }

    public void markPaid(long payoutId) {
        jdbc.update("UPDATE payouts SET status = 2, paid_at = now() WHERE id = ?", payoutId);
    }
}
`,
    },
    { path: "pom.xml", body: `<project><artifactId>settlement</artifactId></project>
` },
  ],

  "ledger": [
    {
      path: "store.go",
      body: `package ledger

// Go keeps the receiver, so a method is searchable as LedgerStore.Record, not as Record.
type LedgerStore struct {
	db *sql.DB
}

func (s *LedgerStore) EntriesFor(payoutID int64) ([]Entry, error) {
	return s.db.Query(
		"SELECT id, payout_id, amount, kind FROM ledger_entries WHERE payout_id = $1", payoutID)
}

func (s *LedgerStore) Record(payoutID int64, amount int) error {
	_, err := s.db.Exec(
		"INSERT INTO ledger_entries (payout_id, amount, kind) VALUES ($1, $2, 3)", payoutID, amount)
	return err
}
`,
    },
    { path: "go.mod", body: `module example.com/ledger

go 1.22
` },
  ],

  "replenishment": [
    {
      path: "src/stock.model.ts",
      body: `import { Table, Column, Model } from "sequelize-typescript";

@Table({ tableName: "stock", underscored: true })
export class StockModel extends Model {
  @Column declare sku: string;
  @Column declare on_hand: number;
  @Column declare reorder_level: number;
}
`,
    },
    {
      path: "src/replenish.service.ts",
      body: `import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { StockModel } from "./stock.model";

@Injectable()
export class ReplenishService {
  constructor(@InjectModel(StockModel) private readonly stockModel: typeof StockModel) {}

  /** Reached through the ORM, so nothing here is a SQL string. */
  async lowStock() {
    return this.stockModel.findAll({
      attributes: ["sku", "on_hand"],
      where: { on_hand: 0 },
      order: [["sku", "ASC"]],
    });
  }

  async reorder(sku: string) {
    await this.stockModel.update({ reorder_level: 50 }, { where: { sku } });
  }
}
`,
    },
    {
      path: "reports/daily.sql",
      body: `-- Yesterday's holds, by sku. Comments and semicolons inside strings are not statements.
SELECT h.sku, count(*) AS holds, sum(h.qty) AS units
  FROM holds h
 WHERE h.created_at >= now() - interval '1 day'
 GROUP BY h.sku;

SELECT s.sku, s.on_hand FROM stock s WHERE s.on_hand < s.reorder_level;
`,
    },
    { path: "package.json", body: `{ "name": "replenishment", "version": "1.0.0" }\n` },
  ],
  "platform-gitops": [
    {
      path: "argocdproj/apps/templates/application.yaml",
      body: `{{- range $app := .Values.apps -}}
{{- if $app.enabled -}}
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: {{ $.Values.project.name }}-{{ $app.name }}
spec:
  sources:
    - path: charts/{{ $app.chart }}
      helm:
        valueFiles:
          - values.yaml
          - $values/config/base/common.yaml
          - $values/config/{{ $.Values.project.config }}/common.yaml
          - $values/config/{{ $.Values.project.config }}/{{ $app.config }}.yaml
{{- end -}}
{{- end -}}
`,
    },
    {
      path: "argocdproj/overlays/values.yaml",
      body: `overlays:
- name: dev
  enabled: true
  cluster: eu-dev
  config: dev
  env: development
- name: prod
  enabled: true
  cluster: eu-prod
  config: prod
  env: production
`,
    },
    {
      path: "overlays/dev/services.yaml",
      body: `apps:
- name: inventory-svc
  enabled: true
  chart: inventory-svc
  config: inventory-svc
  namespace: inventory
- name: checkout-api
  enabled: true
  chart: checkout-api
  config: checkout-api
  namespace: checkout
`,
    },
    {
      path: "overlays/prod/services.yaml",
      body: `apps:
- name: inventory-svc
  enabled: true
  chart: inventory-svc
  config: inventory-svc
  namespace: inventory
- name: checkout-api
  enabled: false
  chart: checkout-api
  config: checkout-api
  namespace: checkout
`,
    },
    {
      path: "config/base/common.yaml",
      body: `image:
  registry: registry.example
kafka:
  brokers:
`,
    },
    {
      path: "config/dev/common.yaml",
      body: `kafka:
  brokers: kafka.dev.svc:9092
  topics:
    holds: dev.inventory.holds
`,
    },
    {
      path: "config/prod/common.yaml",
      body: `kafka:
  brokers: kafka.prod.svc:9092
  topics:
    holds: prod.inventory.holds
`,
    },
    { path: "config/dev/inventory-svc.yaml", body: `image:\n  tag: "dev-412"\n` },
    { path: "config/prod/inventory-svc.yaml", body: `image:\n  tag: "7"\n` },
    { path: "config/dev/checkout-api.yaml", body: `image:\n  tag: "dev-118"\n` },
    { path: "config/prod/checkout-api.yaml", body: `image:\n  tag: "3"\n` },
    { path: "charts/inventory-svc/Chart.yaml", body: `name: inventory-svc\nversion: 0.1.0\n` },
    {
      path: "charts/inventory-svc/values.yaml",
      body: `meta:
  name: inventory-svc
image:
  repository: inventory-svc
  tag: local
`,
    },
    {
      path: "charts/inventory-svc/templates/deployment.yaml",
      body: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Values.meta.name }}
spec:
  template:
    spec:
      containers:
        - name: {{ .Values.meta.name }}
          image: "{{ .Values.image.registry }}/{{ .Values.image.repository }}:{{ .Values.image.tag }}"
          envFrom:
            - secretRef:
                name: inventory-svc-secret
          env:
            - name: NODE_ENV
              value: "{{ .Values.env }}"
            - name: HOLD_TOPIC
              value: "{{ .Values.kafka.topics.holds }}"
            - name: KAFKA_BROKER
              value: "{{ .Values.kafka.brokers }}"
          ports:
            - containerPort: 8080
`,
    },
    {
      path: "charts/inventory-svc/templates/secrets.yaml",
      body: `apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: inventory-svc-secret
spec:
  data:
  - secretKey: DATABASE_URL
    remoteRef:
      key: kv/{{ .Values.env }}/inventory-svc
      property: DATABASE_URL
`,
    },
    { path: "charts/checkout-api/Chart.yaml", body: `name: checkout-api\nversion: 0.1.0\n` },
    {
      path: "charts/checkout-api/values.yaml",
      body: `meta:\n  name: checkout-api\nimage:\n  repository: checkout-api\n  tag: local\n`,
    },
    {
      path: "charts/checkout-api/templates/deployment.yaml",
      body: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Values.meta.name }}
spec:
  template:
    spec:
      containers:
        - name: {{ .Values.meta.name }}
          image: "{{ .Values.image.registry }}/{{ .Values.image.repository }}:{{ .Values.image.tag }}"
          env:
            - name: NODE_ENV
              value: "{{ .Values.env }}"
            - name: INVENTORY_URL
              value: "http://inventory-svc.inventory.svc.cluster.local"
`,
    },
  ],
};

/** How many repositories the sample estate has, so no description of it can go stale. */
export function sampleRepoCount(): number {
  return Object.keys(REPOS).length;
}

/** Write the sample estate and make each repository a real git repository. */
export function writeSampleOrg(root: string): string[] {
  const made: string[] = [];
  for (const [repo, files] of Object.entries(REPOS)) {
    const dir = join(root, repo);
    for (const f of files) {
      const path = join(dir, f.path);
      mkdirSync(resolve(path, ".."), { recursive: true });
      writeFileSync(path, f.body);
    }
    const git = (...args: string[]): void => {
      execFileSync("git", ["-C", dir, ...args], {
        stdio: "ignore",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "strata demo", GIT_AUTHOR_EMAIL: "demo@example.invalid",
          GIT_COMMITTER_NAME: "strata demo", GIT_COMMITTER_EMAIL: "demo@example.invalid",
        },
      });
    };
    if (!existsSync(join(dir, ".git"))) git("init", "-q");
    git("add", "-A");
    // Nothing to commit on a second run is success, not failure.
    try { git("commit", "-q", "-m", "the sample estate"); } catch { /* already committed */ }
    made.push(dir);
  }
  return made;
}

export function removeSampleOrg(root: string): void {
  for (const repo of Object.keys(REPOS)) rmSync(join(root, repo), { recursive: true, force: true });
}

/** What the demo should be able to answer, checked after the build so the tour cannot lie. */
export const DEMO_CHECKS = [
  { ask: "blast stock", expect: "replenishment" },
  { ask: "where-used holds.sku", expect: "createHold" },
  { ask: "services", expect: "inventory-svc" },
  // The deployment layer earns its place only if the demo would FAIL without it.
  { ask: "env HOLD_TOPIC", expect: "prod.inventory.holds" },
  { ask: "environments", expect: "eu-prod" },
];
