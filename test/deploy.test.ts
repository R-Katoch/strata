import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractDeploy, readTemplate, readValueFileChain, resolveTemplate, mergeValues, fillChain, dig,
  environmentOfPath, expandRanges,
} from "../src/deploy.js";
import {
  attributeWorkloads, clusterService, serviceUrlHints, environments,
} from "../src/query-deploy.js";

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

test("a guarded variable is dropped where its guard is false", () => {
  // `{{- if .Values.debug }}` means the variable exists in SOME environments. Reporting it
  // present everywhere is a claim about the running container that is simply false, and the
  // reader cannot see the guard from the answer.
  const body = `kind: Deployment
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
              value: "8080"`;
  assert.deepEqual(readTemplate("g", "m", "t.yaml", body, {})[0]?.env.map((e) => e.name),
    ["PORT"]);
  assert.deepEqual(
    readTemplate("g", "m", "t.yaml", body, { debug: true })[0]?.env.map((e) => e.name),
    ["DEBUG", "PORT"]);
});

test("a guard the values cannot settle keeps the variable, marked conditional", () => {
  // Never dropped and never claimed: the variable is reported WITH the condition around it,
  // so the reader knows to go and look rather than being told it is simply present.
  const w = readTemplate("g", "m", "t.yaml", `kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          env:
            {{- if hasKey .Values.flags "beta" }}
            - name: BETA
              value: "on"
            {{- end }}
            - name: PORT
              value: "8080"`, {});
  const beta = w[0]?.env.find((e) => e.name === "BETA");
  assert.ok(beta, "a variable behind an unjudgeable guard must not vanish");
  assert.match(beta.conditional ?? "", /hasKey/);
  assert.equal(w[0]?.env.find((e) => e.name === "PORT")?.conditional, undefined);
});

test("an if/else takes the branch the values choose", () => {
  const body = `kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          env:
            {{- if eq .Values.env "production" }}
            - name: LOG_LEVEL
              value: "warn"
            {{- else }}
            - name: LOG_LEVEL
              value: "debug"
            {{- end }}`;
  assert.equal(readTemplate("g", "m", "t.yaml", body, { env: "production" })[0]?.env[0]?.value,
    "warn");
  assert.equal(readTemplate("g", "m", "t.yaml", body, { env: "dev" })[0]?.env[0]?.value,
    "debug");
});

test("`not` and an empty collection follow Helm's own idea of false", () => {
  const body = `kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          env:
            {{- if not .Values.disabled }}
            - name: ON
              value: "1"
            {{- end }}
            {{- if .Values.extras }}
            - name: EXTRA
              value: "1"
            {{- end }}`;
  assert.deepEqual(readTemplate("g", "m", "t.yaml", body, { extras: [] })[0]?.env.map((e) => e.name),
    ["ON"]);
  assert.deepEqual(
    readTemplate("g", "m", "t.yaml", body, { disabled: true, extras: ["a"] })[0]?.env.map((e) => e.name),
    ["EXTRA"]);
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

/**
 * Deployment shapes other than Helm.
 *
 * An organisation using Kustomize, plain manifests or Compose must not get an index whose
 * deployment layer is silently empty — that is indistinguishable from having no deployment,
 * and it is the failure mode that looks most like success.
 */

test("a Kustomize overlay's literals are values, and its directory is the environment", () => {
  const files = new Map([
    ["deploy/overlays/production/kustomization.yaml", `namespace: orders
images:
  - name: orders
    newTag: "4.2.0"
configMapGenerator:
  - name: orders-config
    literals:
      - ORDER_TOPIC=prod.public.orders
      - TIMEOUT_MS=1000`],
    ["deploy/overlays/staging/kustomization.yaml", `configMapGenerator:
  - name: orders-config
    literals:
      - ORDER_TOPIC=stg.public.orders`],
  ]);
  const f = extractDeploy("infra", "main", files);
  const topic = (env: string): string | undefined =>
    f.resolved.find((r) => r.name === "ORDER_TOPIC" && r.environment === env)?.value;
  assert.equal(topic("production"), "prod.public.orders");
  assert.equal(topic("staging"), "stg.public.orders");
});

test("a plain Kubernetes manifest is read without any chart around it", () => {
  const files = new Map([
    ["k8s/prod/api.yaml", `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          image: registry.example/api:7
          env:
            - name: ORDER_TOPIC
              value: prod.public.orders`],
  ]);
  const f = extractDeploy("infra", "main", files);
  assert.equal(f.resolved.find((r) => r.name === "ORDER_TOPIC")?.value, "prod.public.orders");
  assert.equal(f.resolved[0]?.environment, "prod");
  assert.equal(f.workloads[0]?.image, "registry.example/api:7");
});

test("a manifest in a directory that names no environment gets none, not a guess", () => {
  const files = new Map([
    ["manifests/api.yaml", `kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          env:
            - name: PORT
              value: "8080"`],
  ]);
  const f = extractDeploy("infra", "main", files);
  assert.equal(f.workloads[0]?.environment, undefined);
  assert.equal(f.resolved[0]?.environment, "");
});

test("Compose reads both the mapping and the list form of environment", () => {
  const files = new Map([
    ["docker-compose.prod.yml", `services:
  api:
    image: registry.example/api:7
    ports:
      - "8080:8080"
    environment:
      ORDER_TOPIC: prod.public.orders
      PORT: 8080
  worker:
    image: registry.example/worker:7
    environment:
      - QUEUE_NAME=orders
      - DB_URL=\${DB_URL}
      - PASSTHROUGH`],
  ]);
  const f = extractDeploy("infra", "main", files);
  const get = (n: string): typeof f.resolved[number] | undefined =>
    f.resolved.find((r) => r.name === n);
  assert.equal(get("ORDER_TOPIC")?.value, "prod.public.orders");
  assert.equal(get("PORT")?.value, "8080");
  assert.equal(get("QUEUE_NAME")?.value, "orders");
  assert.equal(f.resolved.every((r) => r.environment === "prod"), true);
  // A `${VAR}` is a reference to the shell, not a value — reported, never filled in.
  assert.equal(get("DB_URL")?.value, undefined);
  assert.match(get("DB_URL")?.unresolved ?? "", /shell variable DB_URL/);
  assert.match(get("PASSTHROUGH")?.unresolved ?? "", /passed through from the host/);
  assert.deepEqual(f.workloads.map((w) => w.name).sort(), ["api", "worker"]);
  assert.deepEqual(f.workloads.find((w) => w.name === "api")?.ports, [8080]);
});

test("a bare compose file claims no environment", () => {
  // `docker-compose.yml` is usually the developer's laptop. Calling it "default" would say a
  // cluster runs it.
  const files = new Map([
    ["docker-compose.yml", `services:
  api:
    environment:
      PORT: "3000"`],
  ]);
  const f = extractDeploy("infra", "main", files);
  assert.equal(f.workloads[0]?.environment, undefined);
});

test("environmentOfPath trusts an explicit overlays/ segment over a conventional name", () => {
  assert.equal(environmentOfPath("deploy/overlays/blue/kustomization.yaml"), "blue");
  assert.equal(environmentOfPath("k8s/production/api.yaml"), "production");
  assert.equal(environmentOfPath("charts/base/api.yaml"), undefined);
});

test("a range over a list produces one workload per item, each with its own name", () => {
  // A chart that runs several workers writes them once, over a list. Scanning the block as
  // written finds a single workload called `{{ $name }}`, which is the name of nothing.
  const w = readTemplate("gitops", "main", "t.yaml", `{{- range $worker := .Values.workers -}}
{{- $name := printf "%s-%s" $.Values.prefix $worker.name -}}
---
kind: Deployment
metadata:
  name: {{ $name }}
spec:
  template:
    spec:
      containers:
        - name: {{ $name }}
          env:
            - name: CONCURRENCY
              value: "{{ $worker.concurrency }}"
{{- end -}}`, {
    prefix: "webhook",
    workers: [{ name: "fast", concurrency: 10 }, { name: "slow", concurrency: 2 }],
  });
  assert.deepEqual(w.map((x) => x.name), ["webhook-fast", "webhook-slow"]);
  assert.deepEqual(w.map((x) => x.env[0]?.value), ["10", "2"]);
});

test("`range $k, $v` binds the key first and the item second", () => {
  const w = readTemplate("gitops", "main", "t.yaml", `{{- range $key, $job := .Values.jobs -}}
---
kind: CronJob
metadata:
  name: {{ $key }}
spec:
  template:
    spec:
      containers:
        - name: {{ $key }}
          env:
            - name: SCHEDULE
              value: "{{ $job.cron }}"
{{- end -}}`, { jobs: { nightly: { cron: "0 2 * * *" }, hourly: { cron: "0 * * * *" } } });
  assert.deepEqual(w.map((x) => x.name), ["nightly", "hourly"]);
  assert.deepEqual(w.map((x) => x.env[0]?.value), ["0 2 * * *", "0 * * * *"]);
});

test("a range whose list does not resolve is left alone, so its references are still reported", () => {
  // Dropping it would make the workload vanish, which reads as "this chart deploys nothing".
  const w = readTemplate("gitops", "main", "t.yaml", `{{- range $w := .Values.nowhere -}}
kind: Deployment
metadata:
  name: {{ $w.name }}
spec:
  template:
    spec:
      containers:
        - name: x
          env:
            - name: WHO
              value: "{{ $w.name }}"
{{- end -}}`, {});
  assert.equal(w.length, 1);
  assert.equal(w[0]?.env[0]?.name, "WHO");
  assert.equal(w[0]?.env[0]?.value, undefined);
});

test("a nested range closes on its own end, not the inner block's", () => {
  const w = readTemplate("gitops", "main", "t.yaml", `{{- range $svc := .Values.services -}}
---
kind: Deployment
metadata:
  name: {{ $svc.name }}
spec:
  template:
    spec:
      containers:
        - name: {{ $svc.name }}
          env:
            {{- if $svc.debug }}
            - name: DEBUG
              value: "on"
            {{- end }}
            - name: PORT
              value: "{{ $svc.port }}"
{{- end -}}`, { services: [{ name: "a", port: 1 }, { name: "b", port: 2 }] });
  assert.deepEqual(w.map((x) => x.name), ["a", "b"]);
  assert.deepEqual(w.map((x) => x.env.find((e) => e.name === "PORT")?.value), ["1", "2"]);
});

test("expandRanges leaves a template with no range byte-for-byte unchanged", () => {
  assert.equal(expandRanges(DEPLOYMENT, {}), DEPLOYMENT);
});

/**
 * Attributing a deployed app to the repository it is built from.
 *
 * Nothing records this correspondence, so getting it wrong puts a service in an environment
 * it does not run in. The rules below either settle it or leave it blank — never "probably".
 */

function indexWith(workloads: Array<Record<string, unknown>>, repos: string[]): Parameters<typeof attributeWorkloads>[0] {
  return {
    version: 3, organisation: "T", builtAt: "", usages: [], gaps: [], missing: [], empty: [],
    refs: repos.map((repo) => ({
      repo, ref: "main", sha: "0", remoteSha: "", remoteChecked: false, behind: 0,
      files: 1, indexedAt: "",
    })),
    deploy: {
      environments: [], resolved: [], gaps: [],
      workloads: workloads as never,
    },
  } as never;
}

test("a workload is attributed by its image path, its name, or its app directory", () => {
  const ix = indexWith([
    { kind: "Deployment", name: "rider-performance", app: "rider-performance", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [], image: "reg.example/fulfillment/rider-performance:7" },
    { kind: "Deployment", name: "payout-service", app: "payout-service", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [] },
    { kind: "Deployment", name: "wrench", app: "alerts", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [] },
  ], ["fulfillment", "payout-service", "alerts"]);
  const { repoOf, unattributed } = attributeWorkloads(ix, new Map([["alerts", new Set(["wrench"])]]));
  assert.equal(repoOf.get("rider-performance"), "fulfillment");
  assert.equal(repoOf.get("payout-service"), "payout-service");
  assert.equal(repoOf.get("alerts"), "alerts");
  assert.deepEqual(unattributed, []);
});

test("a near-miss is offered as a suggestion and never applied", () => {
  // `data-pipeline` is almost certainly `pidge-data-pipeline`. "Almost certainly" is exactly
  // what this tool must not act on: a wrong one puts a service in the wrong environment.
  const ix = indexWith([
    { kind: "Deployment", name: "data-pipeline", app: "data-pipeline", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [] },
  ], ["pidge-data-pipeline"]);
  const { repoOf, unattributed, suggestions } = attributeWorkloads(ix, new Map());
  assert.equal(repoOf.get("data-pipeline"), undefined);
  assert.deepEqual(unattributed, ["data-pipeline"]);
  assert.deepEqual(suggestions, [["data-pipeline", "pidge-data-pipeline"]]);
});

test("a declared alias outranks every rule, including a contradicting image path", () => {
  const ix = indexWith([
    { kind: "Deployment", name: "bop", app: "bop", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [], image: "reg.example/pidge/bop:1" },
  ], ["bop-frontend", "pidge_backend"]);
  const { repoOf, suggestions } = attributeWorkloads(ix, new Map(), { bop: "bop-frontend" });
  assert.equal(repoOf.get("bop"), "bop-frontend");
  assert.deepEqual(suggestions, []);
});

test("an alias may be written against the container image name, covering every app using it", () => {
  const ix = indexWith([
    { kind: "CronJob", name: "alert-logs", app: "alert-logs", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [], image: "reg.example/pidge/data-pipeline:9" },
    { kind: "CronJob", name: "broadcast-logs", app: "broadcast-logs", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [], image: "reg.example/pidge/data-pipeline:9" },
  ], ["pidge-data-pipeline"]);
  const { repoOf } = attributeWorkloads(ix, new Map(), { "data-pipeline": "pidge-data-pipeline" });
  assert.equal(repoOf.get("alert-logs"), "pidge-data-pipeline");
  assert.equal(repoOf.get("broadcast-logs"), "pidge-data-pipeline");
});

test("a secret is not an app, and is never counted as one that could not be matched", () => {
  const ix = indexWith([
    { kind: "ExternalSecret", name: "orders-secret", app: "orders-secret", repo: "g", ref: "m", path: "p", env: [], secrets: [], envFrom: [], ports: [] },
  ], ["orders"]);
  const { unattributed } = attributeWorkloads(ix, new Map());
  assert.deepEqual(unattributed, []);
});

/**
 * Expressions whose SHAPE must be recognised before any value is taken from them.
 *
 * Coalescing every `.Values.x` in any expression produced a bare fragment where a rendered
 * string belonged, and a ternary's true branch whatever the test said. Both read exactly like
 * a fact from the cluster.
 */
test("a printf renders, it does not return its first argument", () => {
  assert.deepEqual(
    resolveTemplate('{{ printf "%s-%s" .Values.prefix .Values.name }}',
      { prefix: "webhook", name: "fast" }),
    { value: "webhook-fast", from: "prefix" });
});

test("a ternary is not resolved at all, rather than resolved to its first branch", () => {
  const r = resolveTemplate("{{ ternary .Values.a .Values.b .Values.useA }}",
    { a: "A", b: "B", useA: false });
  assert.equal(r.value, undefined, "a ternary must not be answered from its true branch");
  assert.equal(r.from, "a");
});

test("a comparison is not mistaken for the value it compares", () => {
  const r = resolveTemplate('{{ eq .Values.region "eu" }}', { region: "ap" });
  assert.equal(r.value, undefined);
});

test("a pass-through filter does not stop a plain reference resolving", () => {
  assert.equal(resolveTemplate("{{ .Values.host | quote }}", { host: "db" }).value, "db");
  assert.equal(resolveTemplate("{{ .Values.port | int }}", { port: 5432 }).value, "5432");
});

test("`default` is still honoured when another filter follows it", () => {
  // The old rule only matched `| default` at the very END, so this came back unresolved.
  assert.equal(resolveTemplate('{{ .Values.missing | default "3000" | quote }}', {}).value, "3000");
  assert.equal(resolveTemplate("{{ .Values.a | default .Values.b }}", { b: "fallback" }).value,
    "fallback");
  assert.equal(resolveTemplate("{{ .Values.a | default .Values.b }}", { a: "first", b: "x" }).value,
    "first");
});

test("coalesce takes the first argument that has a value", () => {
  assert.equal(resolveTemplate("{{ coalesce .Values.a .Values.b .Values.c }}",
    { b: "second" }).value, "second");
  assert.equal(resolveTemplate("{{ coalesce .Values.a .Values.b }}", {}).value, undefined);
});

test("an environment that syncs from another branch says so on every answer", () => {
  // ArgoCD's `targetRevision` names the branch a cluster actually pulls. Indexing a different
  // branch of the deploy repo still produces values — they are just somebody else's. Without
  // this the reader has no way to tell, and the answer looks like the cluster's own truth.
  const files = estate();
  files.set("argocdproj/overlays/values.yaml", `overlays:
- name: prod
  enabled: true
  config: prod
  env: production
  targetRevision: master
- name: dev
  enabled: true
  config: dev
  env: development
  targetRevision: argo-dev`);
  const f = extractDeploy("gitops", "argo-dev", files);

  const prod = f.environments.find((e) => e.name === "prod");
  assert.equal(prod?.targetRevision, "master");
  assert.equal(f.gaps.some((g) => /prod syncs from "master", not "argo-dev"/.test(g.why)), true);
  // `dev` syncs from the branch that was read, so it has nothing to warn about.
  assert.equal(f.gaps.some((g) => /^dev syncs/.test(g.why)), false);
});

test("a test fixture that looks like a manifest claims no environment", () => {
  // `src/test/fixtures/pod.yaml` exists in plenty of repos. Reading "test" out of the path
  // turned a fixture's values into deployment fact about a cluster.
  assert.equal(environmentOfPath("src/test/fixtures/pod.yaml"), undefined);
  assert.equal(environmentOfPath("apps/api/__tests__/dev/manifest.yaml"), undefined);
  // A conventional name on its own is not enough either — it has to be under a deploy tree.
  assert.equal(environmentOfPath("packages/local/config.yaml"), undefined);
  assert.equal(environmentOfPath("k8s/prod/api.yaml"), "prod");
  assert.equal(environmentOfPath("deploy/overlays/blue/kustomization.yaml"), "blue");
});

test("a ConfigMap's data block is read — it is the plainest configuration there is", () => {
  const w = readTemplate("g", "m", "t.yaml", `apiVersion: v1
kind: ConfigMap
metadata:
  name: api-config
data:
  ORDER_TOPIC: "prod.public.orders"
  TIMEOUT_MS: "1000"
  REGION: "{{ .Values.region }}"`, { region: "eu" });
  const cm = w.find((x) => x.kind === "ConfigMap");
  assert.equal(cm?.name, "api-config");
  assert.deepEqual(cm?.env.map((e) => `${e.name}=${e.value ?? "?"}`),
    ["ORDER_TOPIC=prod.public.orders", "TIMEOUT_MS=1000", "REGION=eu"]);
});

test("a probe's port is not reported as a port the container listens on", () => {
  const w = readTemplate("g", "m", "t.yaml", `kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          livenessProbe:
            httpGet:
              path: /health
              port: 3008
          ports:
            - containerPort: 9090`, {});
  assert.deepEqual(w[0]?.ports, [9090]);
});

test("two rules claiming different repositories is not an answer", () => {
  // Taking the first in rule order would prefer one repository over another on nothing but
  // ordering, and a workload in the wrong repository lands a service in an environment it
  // does not run in.
  const ix = indexWith([
    {
      kind: "Deployment", name: "cron", app: "cron", repo: "g", ref: "m", path: "p",
      env: [], secrets: [], envFrom: [], ports: [],
      image: "reg.example/scheduler/cron:1",
    },
  ], ["cron", "scheduler"]);
  const { repoOf, unattributed, conflicts } = attributeWorkloads(
    ix, new Map([["scheduler", new Set(["cron"])]]));
  assert.equal(repoOf.get("cron"), undefined);
  assert.deepEqual(unattributed, ["cron"]);
  assert.deepEqual(conflicts, [["cron", ["cron", "scheduler"]]]);
});

test("rules that agree still settle it", () => {
  const ix = indexWith([
    {
      kind: "Deployment", name: "orders", app: "orders", repo: "g", ref: "m", path: "p",
      env: [], secrets: [], envFrom: [], ports: [], image: "reg.example/orders/orders:1",
    },
  ], ["orders"]);
  const { repoOf, conflicts } = attributeWorkloads(ix, new Map());
  assert.equal(repoOf.get("orders"), "orders");
  assert.deepEqual(conflicts, []);
});

test("a cluster-internal URL names its service; a public one does not", () => {
  assert.equal(clusterService("http://demand.demand.svc.cluster.local"), "demand");
  assert.equal(clusterService("http://watchtower.alert.svc.cluster.local:3000"), "watchtower");
  assert.equal(clusterService("http://payments"), "payments");
  // A public host is not a sibling service and must never be read as one.
  assert.equal(clusterService("https://api.pidge.in"), undefined);
  assert.equal(clusterService("https://securegw-stage.paytm.in"), undefined);
  assert.equal(clusterService("http://localhost:3000"), undefined);
  // A URL with a path is a specific endpoint, not a service address.
  assert.equal(clusterService("http://demand.demand.svc.cluster.local/v1/orders"), undefined);
});

test("a variable pointing at two services in different environments is not a hint", () => {
  // It is a question. Taking either answer would attribute a call to a service that does not
  // serve it in half the environments.
  const base = {
    repo: "gitops", ref: "m", workload: "w", app: "a", path: "p", line: 1,
  };
  const ix = indexWith([], ["demand", "payments"]);
  ix.deploy!.resolved = [
    { ...base, environment: "dev", name: "SPLIT_URL", value: "http://demand.demand.svc.cluster.local" },
    { ...base, environment: "prod", name: "SPLIT_URL", value: "http://payments.payments.svc.cluster.local" },
    { ...base, environment: "dev", name: "GOOD_URL", value: "http://demand.demand.svc.cluster.local" },
    { ...base, environment: "prod", name: "GOOD_URL", value: "http://demand.demand.svc.cluster.local" },
  ] as never;
  const { hints, rejected } = serviceUrlHints(ix, new Map());
  assert.equal(hints["GOOD_URL"], "demand");
  assert.equal(hints["SPLIT_URL"], undefined);
  assert.ok(rejected.some((r) => r.startsWith("SPLIT_URL")));
});

test("an environment is one row, however many branches describe it", () => {
  // A deploy repository keeps every environment's description on every branch, so indexing
  // two branches produced two rows per environment labelled `gcp-dev@argo-master` — which
  // is a sentence ("gcp-dev, as the argo-master branch describes it"), not a name, and a
  // reader should not have to decode a label.
  const ix = indexWith([], ["orders"]);
  ix.refs.push({ repo: "gitops", ref: "main", sha: "a", remoteSha: "", remoteChecked: false,
    behind: 0, files: 1, indexedAt: "" });
  ix.refs.push({ repo: "gitops", ref: "release", sha: "b", remoteSha: "", remoteChecked: false,
    behind: 0, files: 1, indexedAt: "" });
  const env = (ref: string, apps: string[]) => ({
    repo: "gitops", ref, name: "prod", enabled: true, runsAs: "production",
    path: "p", config: "prod",
    apps: apps.map((name) => ({ name, chart: name, enabled: true })),
  });
  ix.deploy!.environments = [env("main", ["orders"]), env("release", ["orders", "billing"])] as never;

  const one = environments(ix);
  assert.deepEqual(one.result.map((e) => e.name), ["prod"], "one environment, one row");
  assert.equal(one.result[0]?.ref, "main", "it follows the first branch the index was given");
  // The disagreement is a finding, in words, not a suffix on every row.
  assert.ok(one.blindSpots.some((b) => /describe it differently/.test(b) && b.includes("billing")),
    one.blindSpots.join(" | "));

  // And both are still reachable when somebody asks for them.
  assert.equal(environments(ix, { allBranches: true }).result.length, 2);
});
