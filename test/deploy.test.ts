import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractDeploy, readTemplate, readValueFileChain, resolveTemplate, mergeValues, fillChain, dig,
} from "../src/deploy.js";

/**
 * The deployment layer is the only thing that can say what a configured value IS.
 *
 * That makes a wrong answer here especially expensive: it does not read as a guess, it reads
 * as the cluster's own truth. So the tests are mostly about the cases where it must REFUSE to
 * produce a value rather than the cases where it produces one.
 */

const APP_TEMPLATE = `{{- range $app := .Values.apps -}}
{{- if $app.enabled -}}
---
apiVersion: argoproj.io/v1alpha1
kind: Application
spec:
  sources:
    - repoURL: {{ $.Values.repo.url }}
      path: charts/apps/{{ $app.chart }}
      helm:
        valueFiles:
          - values.yaml
          - $values/enviroments/configs/base/common.yaml
          - $values/enviroments/configs/{{ $.Values.project.config }}/common.yaml
          - $values/enviroments/configs/{{ $.Values.project.config }}/{{ $app.config }}.yaml
{{- end -}}
{{- end -}}`;

const DEPLOYMENT = `apiVersion: apps/v1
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
                name: orders-secret
          env:
            - name: NODE_ENV
              value: "{{ .Values.env }}"
            - name: ORDER_TOPIC
              value: "{{ .Values.kafka.topics.orders }}"
            - name: MISSING_ONE
              value: "{{ .Values.kafka.topics.nowhere }}"
            - name: TIMEOUT_MS
              value: "{{ .Values.timeoutMs | default 3000 }}"
          ports:
            - containerPort: 8080`;

const SECRET = `apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: orders-secret
spec:
  data:
  - secretKey: DB_PASS
    remoteRef:
      key: kv/secret/{{ .Values.env }}/orders
      property: DB_PASS`;

function estate(): Map<string, string> {
  return new Map<string, string>([
    ["argocdproj/apps/templates/application.yaml", APP_TEMPLATE],
    ["argocdproj/overlays/values.yaml", `overlays:
- name: prod
  enabled: true
  cluster: eu-prod
  config: prod
  env: production
- name: dev
  enabled: true
  cluster: eu-dev
  config: dev
  env: development`],
    ["enviroments/overlays/prod/services.yaml", `apps:
- name: orders
  enabled: true
  chart: orders
  config: orders
- name: legacy
  enabled: false
  chart: legacy
  config: legacy`],
    ["enviroments/overlays/dev/services.yaml", `apps:
- name: orders
  enabled: true
  chart: orders
  config: orders`],
    ["enviroments/configs/base/common.yaml", `image:
  registry: registry.example
timeoutMs: 1000`],
    ["enviroments/configs/prod/common.yaml", `kafka:
  topics:
    orders: prod.public.orders`],
    ["enviroments/configs/dev/common.yaml", `kafka:
  topics:
    orders: dev.public.orders`],
    ["enviroments/configs/prod/orders.yaml", `image:
  tag: "41"`],
    ["enviroments/configs/dev/orders.yaml", `image:
  tag: "dev-7"`],
    ["charts/apps/orders/Chart.yaml", `name: orders`],
    ["charts/apps/orders/values.yaml", `meta:
  name: orders
image:
  repository: orders
  tag: local`],
    ["charts/apps/orders/templates/deployment.yaml", DEPLOYMENT],
    ["charts/apps/orders/templates/secrets.yaml", SECRET],
  ]);
}

test("a variable resolves to a different value in each environment", () => {
  const f = extractDeploy("gitops", "main", estate());
  const topic = (env: string): string | undefined =>
    f.resolved.find((r) => r.name === "ORDER_TOPIC" && r.environment === env)?.value;
  assert.equal(topic("prod"), "prod.public.orders");
  assert.equal(topic("dev"), "dev.public.orders");
});

test("the environment an app RUNS AS is not the overlay's name", () => {
  // `prod` is the overlay; the containers in it see NODE_ENV=production. Reading the overlay
  // name reported a value no container ever holds.
  const f = extractDeploy("gitops", "main", estate());
  const nodeEnv = (env: string): string | undefined =>
    f.resolved.find((r) => r.name === "NODE_ENV" && r.environment === env)?.value;
  assert.equal(nodeEnv("prod"), "production");
  assert.equal(nodeEnv("dev"), "development");
});

test("a reference that resolves nowhere is reported unresolved, never filled in", () => {
  const f = extractDeploy("gitops", "main", estate());
  const missing = f.resolved.find((r) => r.name === "MISSING_ONE" && r.environment === "prod");
  assert.equal(missing?.value, undefined);
  assert.match(missing?.unresolved ?? "", /kafka\.topics\.nowhere is not set in prod/);
});

test("a template's own `default` is a value, and the later layer still wins", () => {
  const f = extractDeploy("gitops", "main", estate());
  // base/common.yaml sets 1000, so the template's `| default 3000` must not be used.
  assert.equal(f.resolved.find((r) => r.name === "TIMEOUT_MS")?.value, "1000");
  // With nothing set anywhere, the template's own default is the answer.
  assert.deepEqual(resolveTemplate("{{ .Values.timeoutMs | default 3000 }}", {}), { value: "3000", from: "timeoutMs" });
});

test("the image tag is a per-environment fact, taken from that environment's files", () => {
  const f = extractDeploy("gitops", "main", estate());
  const img = (env: string): string | undefined =>
    f.workloads.find((w) => w.environment === env && w.kind === "Deployment")?.image;
  assert.equal(img("prod"), "registry.example/orders:41");
  assert.equal(img("dev"), "registry.example/orders:dev-7");
});

test("an app nobody enables is not reported as deployed", () => {
  const f = extractDeploy("gitops", "main", estate());
  assert.equal(f.resolved.some((r) => r.app === "legacy"), false);
  // And the missing chart for it is a gap, not silence.
  assert.equal(f.gaps.some((g) => g.why.includes("legacy")), false,
    "a disabled app has no chart to find and must not be reported as a missing one");
});

test("a secret names the variable and where it lives, never its value", () => {
  const f = extractDeploy("gitops", "main", estate());
  const secret = f.workloads.find((w) => w.kind === "ExternalSecret")?.secrets[0];
  assert.equal(secret?.key, "DB_PASS");
  assert.match(secret?.remote ?? "", /^kv\/secret\//);
  // Nothing anywhere claims to know what DB_PASS actually is.
  assert.equal(f.resolved.some((r) => r.name === "DB_PASS"), false);
});

test("`$values/` is the repository root; a bare path is the chart", () => {
  const chain = readValueFileChain(APP_TEMPLATE);
  assert.deepEqual(chain[0], { path: "values.yaml", root: "chart" });
  assert.deepEqual(chain[1], { path: "enviroments/configs/base/common.yaml", root: "repo" });
  assert.equal(chain.length, 4);
});

test("a value-file pattern with a placeholder nothing fills is skipped, not half-filled", () => {
  const app = { name: "orders", chart: "orders", enabled: true, config: "orders" };
  assert.equal(fillChain("configs/{{ $.Values.project.config }}/x.yaml", { name: "prod", config: "prod" }, app),
    "configs/prod/x.yaml");
  assert.equal(fillChain("configs/{{ $.Values.cluster.region }}/x.yaml", { name: "prod" }, app), undefined);
});

test("a template string with one failing expression yields no value at all", () => {
  // Half a connection string looks like a value and is not one.
  const r = resolveTemplate("{{ .Values.host }}:{{ .Values.port }}", { host: "db" });
  assert.equal(r.value, undefined);
  assert.equal(r.from, "host");
});

test("a later value file merges into the earlier one rather than replacing it", () => {
  const merged = mergeValues(
    { kafka: { brokers: "local", topics: { a: "1" } } },
    { kafka: { topics: { b: "2" } } },
  );
  assert.equal(dig(merged, "kafka.brokers"), "local");
  assert.equal(dig(merged, "kafka.topics.a"), "1");
  assert.equal(dig(merged, "kafka.topics.b"), "2");
});

test("a chart with workloads in subdirectories is read, not skipped", () => {
  // `templates/wrench/deployment.yaml` is how every multi-container chart in this estate is
  // laid out; matching only direct children of `templates/` skipped all of them.
  const files = estate();
  files.delete("charts/apps/orders/templates/deployment.yaml");
  files.set("charts/apps/orders/templates/api/deployment.yaml", DEPLOYMENT);
  const f = extractDeploy("gitops", "main", files);
  assert.equal(f.resolved.some((r) => r.name === "ORDER_TOPIC"), true);
});

test("a duplicate key is read the way Helm reads it, and reported", () => {
  const files = estate();
  files.set("enviroments/configs/prod/common.yaml", `kafka:
  topics:
    orders: first.orders
kafka:
  topics:
    orders: second.orders`);
  const f = extractDeploy("gitops", "main", files);
  assert.equal(f.resolved.find((r) => r.name === "ORDER_TOPIC" && r.environment === "prod")?.value,
    "second.orders");
  assert.equal(f.gaps.some((g) => g.why.includes("set twice")), true);
});

test("repeating keys down a LIST is not a duplicate", () => {
  // Every `- name:` in a sequence is a new item. Treating them as duplicates reported
  // thousands of defects that were none, which is the fastest way to make a check ignored.
  const f = extractDeploy("gitops", "main", estate());
  assert.deepEqual(f.gaps.filter((g) => g.why.includes("set twice")), []);
});

test("every fact carries the deploy branch it came from", () => {
  // Two branches of a deploy repo both describe production and they drift. A row without its
  // branch lets the dev branch's idea of production be read as production.
  const f = extractDeploy("gitops", "argo-dev", estate());
  assert.equal(f.resolved.every((r) => r.ref === "argo-dev" && r.repo === "gitops"), true);
  assert.equal(f.environments.every((e) => e.ref === "argo-dev"), true);
});

test("a template is scanned, not parsed — its control flow is not YAML", () => {
  const w = readTemplate("gitops", "main", "t.yaml", `kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          env:
            {{- if .Values.debug }}
            - name: DEBUG
              value: "on"
            {{- end }}
            - name: PORT
              value: "8080"`, {});
  assert.deepEqual(w[0]?.env.map((e) => e.name), ["DEBUG", "PORT"]);
});

test("leaving the env list stops it collecting unrelated names", () => {
  const w = readTemplate("gitops", "main", "t.yaml", `kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          env:
            - name: PORT
              value: "8080"
          volumeMounts:
            - name: config
              mountPath: /etc/config`, {});
  assert.deepEqual(w[0]?.env.map((e) => e.name), ["PORT"]);
});
