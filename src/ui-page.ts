import type { UiData } from "./ui.js";
import type { ExplorerPack } from "./explorer.js";

/**
 * The page, as one file.
 *
 * Everything is inline — styles, script, data. No CDN, no fetch, no build step. A graph that
 * needs infrastructure to look at is a graph nobody looks at, and the people who most need to
 * see this are the ones least likely to run a dev server.
 *
 * The layout is deterministic rather than force-directed. A physics simulation rearranges
 * itself every time it loads, so two people looking at "the same" diagram see different
 * pictures and cannot point at anything. Services are placed on a ring ordered by how
 * connected they are, which is stable, and the same estate always draws the same way.
 */
export function renderPage(d: UiData, pack: ExplorerPack | null): string {
  const json = JSON.stringify(d).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en" data-theme-source="system">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(d.organisation)} — estate graph</title>
<style>
:root{
  --bg:#fbfaf8; --panel:#ffffff; --ink:#1a1916; --muted:#6b675f; --line:#e4e0d8;
  --accent:#1f6f5c; --accent-soft:#e8f1ee; --http:#1f6f5c; --stream:#a8632a;
  --warn:#8a5a00; --warn-soft:#fdf4e3;
  --w:#b03030; --d:#7a4ea8; --f:#1f6f5c; --p:#6b675f;
}
@media (prefers-color-scheme:dark){ :root:not([data-theme="light"]){
  --bg:#141412; --panel:#1c1c19; --ink:#eceae5; --muted:#9a958b; --line:#2e2d29;
  --accent:#5fbfa3; --accent-soft:#17302a; --http:#5fbfa3; --stream:#d79a5e;
  --warn:#d7b065; --warn-soft:#2a2316;
  --w:#e07a7a; --d:#b99ae0; --f:#5fbfa3; --p:#9a958b;
}}
:root[data-theme="dark"]{
  --bg:#141412; --panel:#1c1c19; --ink:#eceae5; --muted:#9a958b; --line:#2e2d29;
  --accent:#5fbfa3; --accent-soft:#17302a; --http:#5fbfa3; --stream:#d79a5e;
  --warn:#d7b065; --warn-soft:#2a2316;
  --w:#e07a7a; --d:#b99ae0; --f:#5fbfa3; --p:#9a958b;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
  font:15px/1.55 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif;}
.wrap{max-width:1180px;margin:0 auto;padding:40px 24px 80px}
header{display:flex;flex-wrap:wrap;gap:16px;align-items:baseline;justify-content:space-between;
  border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:28px}
h1{font-size:26px;margin:0;letter-spacing:-.01em}
h1 small{display:block;font-size:13px;font-weight:400;color:var(--muted);letter-spacing:0;margin-top:4px}
h2{font-size:17px;margin:40px 0 6px;letter-spacing:-.01em}
h2+p.note{margin:0 0 16px;color:var(--muted);font-size:13.5px;max-width:70ch}
.stats{display:flex;gap:22px;flex-wrap:wrap}
.stat b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.stat span{font-size:11.5px;color:var(--muted);text-transform:uppercase;letter-spacing:.07em}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:18px}
svg{display:block;width:100%;height:auto;overflow:visible}
.node rect{fill:var(--panel);stroke:var(--line);stroke-width:1.5}
.node text{font-size:11.5px;fill:var(--ink)}
.node.dim{opacity:.22}
.node.on rect{stroke:var(--accent);stroke-width:2.5}
.edge{fill:none;stroke-width:1.6;opacity:.55}
.edge.http{stroke:var(--http)} .edge.stream{stroke:var(--stream);stroke-dasharray:5 4}
.edge.dim{opacity:.07} .edge.on{opacity:1;stroke-width:2.6}
.legend{display:flex;gap:18px;font-size:12.5px;color:var(--muted);margin-top:10px;flex-wrap:wrap}
.legend i{display:inline-block;width:22px;height:0;border-top:2px solid;vertical-align:middle;margin-right:6px}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;font-weight:600;font-size:11.5px;text-transform:uppercase;letter-spacing:.06em;
  color:var(--muted);padding:8px 10px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--panel)}
td{padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:0}
code{font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
.scroll{max-height:460px;overflow:auto;border:1px solid var(--line);border-radius:10px;background:var(--panel)}
.scrollx{overflow-x:auto}
input[type=search]{width:100%;padding:9px 12px;border:1px solid var(--line);border-radius:8px;
  background:var(--panel);color:var(--ink);font:inherit;font-size:13.5px;margin-bottom:12px}
input[type=search]:focus{outline:2px solid var(--accent);outline-offset:1px}
.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;
  border:1px solid currentColor;margin-right:5px;white-space:nowrap}
.k-WRITES{color:var(--w)} .k-DEFINES{color:var(--d)} .k-FILTERS{color:var(--f)}
.k-PROJECTS,.k-JOINS,.k-STAR{color:var(--p)}
.gap{display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid var(--line)}
.gap:last-child{border-bottom:0}
.gap b{font-variant-numeric:tabular-nums;color:var(--warn)}
.callout{background:var(--warn-soft);border:1px solid var(--line);border-left:3px solid var(--warn);
  border-radius:8px;padding:14px 16px;font-size:13.5px;max-width:78ch}
footer{margin-top:52px;padding-top:18px;border-top:1px solid var(--line);
  color:var(--muted);font-size:12.5px;display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}
.muted{color:var(--muted)}
/* ── explorer ───────────────────────────────────────────────────────────────── */
.exp{display:grid;grid-template-columns:300px 1fr;gap:0;border:1px solid var(--line);
  border-radius:10px;background:var(--panel);overflow:hidden;min-height:540px}
.exp-side{border-right:1px solid var(--line);display:flex;flex-direction:column;min-width:0}
.exp-side .pad{padding:12px 12px 0}
.exp-side input[type=search]{margin-bottom:8px}
.hits{overflow:auto;flex:1;padding:0 6px 10px}
.hit{display:block;width:100%;text-align:left;background:none;border:0;border-radius:7px;
  padding:7px 8px;cursor:pointer;color:var(--ink);font:inherit;font-size:13px;line-height:1.35}
.hit:hover,.hit:focus-visible{background:var(--accent-soft);outline:none}
.hit[aria-current=true]{background:var(--accent-soft);box-shadow:inset 2px 0 0 var(--accent)}
.hit .nm{display:block;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hit .sub{display:block;color:var(--muted);font-size:11.5px;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.exp-main{display:flex;flex-direction:column;min-width:0}
.exp-head{padding:14px 18px;border-bottom:1px solid var(--line);display:flex;gap:12px;
  align-items:flex-start;flex-wrap:wrap;justify-content:space-between}
.exp-head h3{margin:0;font-size:17px;letter-spacing:-.01em;word-break:break-word}
.exp-head .where{color:var(--muted);font-size:12.5px;margin-top:3px}
.exp-acts{display:flex;gap:7px;flex-wrap:wrap}
.btn{background:var(--panel);border:1px solid var(--line);border-radius:7px;padding:4px 10px;
  font:inherit;font-size:12px;color:var(--ink);cursor:pointer;white-space:nowrap}
.btn:hover{border-color:var(--accent);color:var(--accent)}
.btn:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.btn.on{background:var(--accent-soft);border-color:var(--accent);color:var(--accent)}
.crumbs{padding:8px 18px;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted);
  display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.crumbs button{background:none;border:0;color:var(--accent);cursor:pointer;font:inherit;
  font-size:12px;padding:0;text-decoration:underline;text-underline-offset:2px}
.exp-body{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,340px);gap:0;flex:1;min-height:0}
.exp-canvas{padding:10px;border-right:1px solid var(--line);min-width:0;display:flex;
  align-items:center;justify-content:center}
.exp-rel{overflow:auto;max-height:520px;padding:12px 14px;min-width:0}
.relgrp{margin-bottom:14px}
.relgrp h4{margin:0 0 5px;font-size:11px;text-transform:uppercase;letter-spacing:.07em;
  color:var(--muted);display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.relgrp h4 b{font-variant-numeric:tabular-nums;color:var(--ink);font-size:12px}
.rel{display:block;width:100%;text-align:left;background:none;border:0;border-left:2px solid var(--line);
  border-radius:0 6px 6px 0;padding:4px 8px;margin-bottom:1px;cursor:pointer;color:var(--ink);
  font:inherit;font-size:12.5px;line-height:1.35}
.rel:hover,.rel:focus-visible{background:var(--accent-soft);border-left-color:var(--accent);outline:none}
.rel .ev{display:block;color:var(--muted);font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.more{background:none;border:0;color:var(--accent);cursor:pointer;font:inherit;font-size:12px;
  padding:3px 8px;text-decoration:underline;text-underline-offset:2px}
.kind{display:inline-block;padding:0 6px;border-radius:999px;font-size:10.5px;font-weight:700;
  letter-spacing:.03em;text-transform:uppercase;border:1px solid currentColor;margin-right:6px;
  vertical-align:1px;white-space:nowrap}
.n-service{color:var(--accent)} .n-table,.n-column{color:var(--d)}
.n-endpoint{color:var(--stream)} .n-topic{color:var(--warn)}
.n-function,.n-method{color:var(--f)} .n-class,.n-interface,.n-type,.n-enum,.n-const{color:var(--muted)}
.g-node{cursor:pointer}
.g-node circle{stroke-width:1.6;fill:var(--panel)}
.g-node text{font-size:10.5px;fill:var(--ink);pointer-events:none}
.g-node.focus circle{stroke-width:2.6;fill:var(--accent-soft)}
.g-node:hover circle{stroke-width:2.6}
.g-edge{fill:none;stroke:var(--line);stroke-width:1.4}
.g-edge.in{stroke-dasharray:4 3}
.g-lab{font-size:9px;fill:var(--muted);pointer-events:none}
.empty{color:var(--muted);font-size:13px;padding:28px 18px;text-align:center;max-width:46ch;margin:0 auto}
.pathbar{padding:10px 18px;border-bottom:1px solid var(--line);font-size:12.5px;
  background:var(--accent-soft);display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.pathbar code{font-size:11.5px}
.chain{padding:12px 18px;border-bottom:1px solid var(--line);font-size:12.5px}
.chain ol{margin:6px 0 0;padding-left:20px}
.chain li{margin-bottom:3px}
@media (max-width:900px){ .exp{grid-template-columns:1fr} .exp-side{border-right:0;
  border-bottom:1px solid var(--line);max-height:280px} .exp-body{grid-template-columns:1fr}
  .exp-canvas{border-right:0;border-bottom:1px solid var(--line)} }
@media (max-width:620px){ .wrap{padding:24px 14px 60px} h1{font-size:21px} }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${esc(d.organisation)}<small>estate graph · built ${esc(d.builtAt.slice(0, 16).replace("T", " "))} UTC · strata ${esc(d.strataVersion)}</small></h1>
    <div class="stats" id="stats"></div>
  </header>

<h2>Explore the graph</h2>
  <p class="note">Every function, class, table column, route and topic in the estate is a node;
  every call, read, write and request between them is an edge. Search for anything, then walk
  outwards — each step carries the file and line it was read from.</p>
  <div class="exp" id="exp">
    <div class="exp-side">
      <div class="pad">
        <input type="search" id="gq" placeholder="Search the graph…" aria-label="Search the graph"
          autocomplete="off" spellcheck="false">
      </div>
      <div class="hits" id="hits"></div>
    </div>
    <div class="exp-main" id="expMain"></div>
  </div>

  <h2>How the services connect</h2>
  <p class="note">An HTTP call or a queue message between two services. Each edge was recovered
  from a call on one side and a route or subscription on the other — the two never reference
  each other, so this is usually the only place the dependency is written down.</p>
  <div class="panel"><div id="map"></div>
    <div class="legend">
      <span><i style="border-color:var(--http)"></i>HTTP</span>
      <span><i style="border-color:var(--stream);border-top-style:dashed"></i>queue</span>
      <span class="muted">click a service to isolate it</span>
    </div>
  </div>

  <h2>Tables more than one service touches</h2>
  <p class="note">The cross-service surface. A table one service uses is that service's
  business; a table three use is everyone's. Strongest relationship first —
  <b>WRITES</b> breaks loudly, <b>PROJECTS</b> breaks quietly in a report somebody reads on Monday.</p>
  <input type="search" id="q" placeholder="Filter tables or services…" aria-label="Filter tables">
  <p class="note" id="sharedCap" style="margin:0 0 10px"></p>
  <div class="scroll scrollx"><table id="shared"><thead><tr><th>Table</th><th>Touched by</th></tr></thead><tbody></tbody></table></div>

  <h2>Where warehouse data comes from</h2>
  <p class="note">A row written by one service reaches the warehouse through a connector no
  codebase mentions. For a change-data-capture topic the source table is decoded from the
  topic's name, which is the only place that link exists.</p>
  <div class="scroll scrollx"><table id="lineage"><thead><tr><th>Warehouse table</th><th>Arrives via</th><th>From</th><th>Written at</th></tr></thead><tbody></tbody></table></div>

  <h2>What this graph cannot see</h2>
  <p class="note">Stated rather than hidden. A dependency graph that is quietly wrong is worse
  than one with known holes, because people stop checking it.</p>
  <div class="panel" id="gaps"></div>
  <p class="note" style="margin-top:14px">An empty answer here never means "nothing exists" —
  it means nothing was found on the branches indexed, and the list above is what was unreadable.</p>

  <h2>Repositories and branches</h2>
  <div class="scroll scrollx"><table id="repos"><thead><tr><th>Repository</th><th>Branches</th><th style="text-align:right">Files</th><th style="text-align:right">Facts</th></tr></thead><tbody></tbody></table></div>

  <footer>
    <span>Generated by strata. Every fact carries its repository, branch, file and line —
      check anything here with <code>strata where-used &lt;table.column&gt;</code>.</span>
    <span id="fresh"></span>
  </footer>
</div>

<script id="data" type="application/json">${json}</script>
<script id="graph" type="application/octet-stream">${pack ? pack.b64 : ""}</script>
<script>
const D = JSON.parse(document.getElementById("data").textContent);
const el = (t, c, x) => { const n = document.createElement(t); if (c) n.className = c; if (x != null) n.textContent = x; return n; };

// ── headline numbers ────────────────────────────────────────────────────────────────
const S = [["repos","repositories"],["branches","branches"],["facts","data facts"],
           ["symbols","symbols"],["endpoints","endpoints"],["gaps","known gaps"]];
const stats = document.getElementById("stats");
for (const [k, label] of S) {
  if (!D.stats[k]) continue;
  const d = el("div", "stat");
  d.appendChild(el("b", null, D.stats[k].toLocaleString()));
  d.appendChild(el("span", null, label));
  stats.appendChild(d);
}
const stale = D.freshness.filter(f => !f.includes("is current")).length;
document.getElementById("fresh").textContent = stale
  ? stale + " of " + D.freshness.length + " branches may be behind — rebuild with \`strata build --fetch\`"
  : "All " + D.freshness.length + " branches current at build time.";

// ── service map ─────────────────────────────────────────────────────────────────────
// A ring ordered by connectedness. Deterministic on purpose: a force-directed layout draws a
// different picture every load, so two people cannot point at the same thing.
(function map() {
  const host = document.getElementById("map");
  const deg = new Map();
  for (const e of D.edges) {
    deg.set(e.from, (deg.get(e.from) || 0) + 1);
    deg.set(e.to, (deg.get(e.to) || 0) + 1);
  }
  const nodes = [...deg.keys()].sort((a, b) => (deg.get(b) - deg.get(a)) || a.localeCompare(b));
  if (!nodes.length) { host.appendChild(el("p", "muted", "No service-to-service edges were found.")); return; }

  const W = 1080, H = Math.max(420, 150 + nodes.length * 26);
  const cx = W / 2, cy = H / 2, rx = W / 2 - 150, ry = H / 2 - 48;
  const pos = new Map();
  nodes.forEach((n, i) => {
    const a = (i / nodes.length) * Math.PI * 2 - Math.PI / 2;
    pos.set(n, { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry, a });
  });

  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 " + W + " " + H);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Service dependency map");

  const defs = document.createElementNS(NS, "defs");
  for (const [id, v] of [["ah", "--http"], ["as", "--stream"]]) {
    const m = document.createElementNS(NS, "marker");
    m.setAttribute("id", id); m.setAttribute("viewBox", "0 0 10 10");
    m.setAttribute("refX", "9"); m.setAttribute("refY", "5");
    m.setAttribute("markerWidth", "6"); m.setAttribute("markerHeight", "6");
    m.setAttribute("orient", "auto-start-reverse");
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", "M0,0 L10,5 L0,10 z");
    p.setAttribute("fill", "var(" + v + ")");
    m.appendChild(p); defs.appendChild(m);
  }
  svg.appendChild(defs);

  const edgeEls = [];
  for (const e of D.edges) {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const path = document.createElementNS(NS, "path");
    // Curved toward the centre so two edges between the same pair stay distinguishable.
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    path.setAttribute("d", "M" + a.x + "," + a.y + " Q" + (mx + (cx - mx) * 0.45) + "," + (my + (cy - my) * 0.45) + " " + b.x + "," + b.y);
    path.setAttribute("class", "edge " + e.kind);
    path.setAttribute("marker-end", "url(#" + (e.kind === "http" ? "ah" : "as") + ")");
    const title = document.createElementNS(NS, "title");
    title.textContent = e.from + " → " + e.to + " (" + e.kind + ")\\n" + e.detail.join("\\n");
    path.appendChild(title);
    svg.appendChild(path);
    edgeEls.push({ el: path, e });
  }

  const nodeEls = [];
  for (const n of nodes) {
    const p = pos.get(n);
    const g = document.createElementNS(NS, "g");
    g.setAttribute("class", "node");
    g.setAttribute("tabindex", "0");
    const w = Math.max(84, n.length * 6.6 + 18);
    const r = document.createElementNS(NS, "rect");
    r.setAttribute("x", p.x - w / 2); r.setAttribute("y", p.y - 13);
    r.setAttribute("width", w); r.setAttribute("height", 26); r.setAttribute("rx", 7);
    const t = document.createElementNS(NS, "text");
    t.setAttribute("x", p.x); t.setAttribute("y", p.y + 4);
    t.setAttribute("text-anchor", "middle"); t.textContent = n;
    g.appendChild(r); g.appendChild(t);
    const title = document.createElementNS(NS, "title");
    title.textContent = n + " — " + (deg.get(n) || 0) + " connection(s)";
    g.appendChild(title);
    svg.appendChild(g);
    nodeEls.push({ el: g, name: n });
  }

  let focus = null;
  const apply = () => {
    for (const { el: g, name } of nodeEls) {
      const touched = !focus || name === focus || D.edges.some(e =>
        (e.from === focus && e.to === name) || (e.to === focus && e.from === name));
      g.classList.toggle("dim", !!focus && !touched);
      g.classList.toggle("on", name === focus);
    }
    for (const { el: p, e } of edgeEls) {
      const on = !focus || e.from === focus || e.to === focus;
      p.classList.toggle("dim", !!focus && !on);
      p.classList.toggle("on", !!focus && on);
    }
  };
  for (const { el: g, name } of nodeEls) {
    const toggle = () => { focus = focus === name ? null : name; apply(); };
    g.addEventListener("click", toggle);
    g.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); } });
  }
  host.appendChild(svg);
})();

// ── shared tables ───────────────────────────────────────────────────────────────────
const sharedCap = document.getElementById("sharedCap");
if (sharedCap && D.sharedTotal > D.shared.length) {
  sharedCap.textContent = "Showing " + D.shared.length + " of " + D.sharedTotal
    + " tables touched by more than one service — ask for the rest with: strata blast <table>";
}
const tbody = document.querySelector("#shared tbody");
function drawShared(filter) {
  tbody.textContent = "";
  const f = (filter || "").trim().toLowerCase();
  let shown = 0;
  for (const row of D.shared) {
    if (f && !row.table.toLowerCase().includes(f) && !row.repos.some(r => r.repo.toLowerCase().includes(f))) continue;
    const tr = el("tr");
    const td1 = el("td"); td1.appendChild(el("code", null, row.table)); tr.appendChild(td1);
    const td2 = el("td");
    for (const r of row.repos) {
      const s = el("span", "pill k-" + r.kind, r.kind);
      td2.appendChild(s);
      td2.appendChild(document.createTextNode(r.repo + " (" + r.sites + ") "));
    }
    tr.appendChild(td2); tbody.appendChild(tr); shown++;
  }
  if (!shown) {
    const tr = el("tr"); const td = el("td", "muted", "Nothing matches that.");
    td.colSpan = 2; tr.appendChild(td); tbody.appendChild(tr);
  }
}
drawShared("");
document.getElementById("q").addEventListener("input", e => drawShared(e.target.value));

// ── lineage ─────────────────────────────────────────────────────────────────────────
const lt = document.querySelector("#lineage tbody");
if (!D.lineage.length) {
  const tr = el("tr"); const td = el("td", "muted", "No warehouse sinks were found.");
  td.colSpan = 4; tr.appendChild(td); lt.appendChild(tr);
} else for (const l of D.lineage) {
  const tr = el("tr");
  const a = el("td"); a.appendChild(el("code", null, l.table)); tr.appendChild(a);
  tr.appendChild(el("td", null, l.via));
  const c = el("td"); if (l.source) c.appendChild(el("code", null, l.source)); else c.append("—");
  tr.appendChild(c);
  const d4 = el("td"); d4.appendChild(el("code", "muted", l.where)); tr.appendChild(d4);
  lt.appendChild(tr);
}

// ── blind spots ─────────────────────────────────────────────────────────────────────
const gaps = document.getElementById("gaps");
if (!D.blindSpots.length) gaps.appendChild(el("p", "muted", "Nothing was recorded as unreadable."));
else for (const b of D.blindSpots) {
  const row = el("div", "gap");
  row.appendChild(el("span", null, b.what));
  row.appendChild(el("b", null, b.count.toLocaleString()));
  gaps.appendChild(row);
}

// ── repositories ────────────────────────────────────────────────────────────────────
const rt = document.querySelector("#repos tbody");
for (const r of D.repos) {
  const tr = el("tr");
  const a = el("td"); a.appendChild(el("code", null, r.name)); tr.appendChild(a);
  tr.appendChild(el("td", "muted", r.branches.join(", ")));
  const f = el("td", null, r.files.toLocaleString()); f.style.textAlign = "right"; tr.appendChild(f);
  const g2 = el("td", null, r.facts.toLocaleString()); g2.style.textAlign = "right"; tr.appendChild(g2);
  rt.appendChild(tr);
}

// ── the explorer ────────────────────────────────────────────────────────────────────
//
// The rest of this page is a summary; this is the graph itself. It holds every node in the
// estate so that search is complete, and draws only a neighbourhood, because a picture of
// 32,000 nodes is a picture of nothing. Navigation is the feature: land on a node, see what
// touches it, step to one of those, repeat.
const GB = document.getElementById("graph");
const EXP = document.getElementById("exp");

function inflate(b64) {
  const bin = Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
  if (typeof DecompressionStream !== "function") return Promise.reject(new Error("nogzip"));
  const s = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(s).text().then(JSON.parse);
}

function expFail(msg) {
  EXP.innerHTML = "";
  const p = el("p", "empty", msg);
  EXP.style.display = "block";
  EXP.appendChild(p);
}

if (!GB || !GB.textContent.trim()) {
  expFail("This page was built without the symbol layer, so there is no graph to explore. " +
          "Run strata build, then strata ui.");
} else {
  // Decoding and starting fail for unrelated reasons, so they are reported separately.
  // Folding them together tells somebody whose browser is fine that their data is corrupt.
  inflate(GB.textContent.trim()).then(boot, function (e) {
    expFail(e && e.message === "nogzip"
      ? "This browser cannot decompress the graph (no DecompressionStream). Chrome 80, Safari 16.4 or Firefox 113 and later can."
      : "The graph packed into this page could not be read.");
  }).catch(function (e) {
    expFail("The graph was read, but the explorer could not start: " + ((e && e.message) || e));
  });
}

function boot(P) {
  const n = P.L.length;
  const kindOf = function (i) { return P.kt[P.K[i]]; };
  const repoOf = function (i) { return P.rt[P.R[i]]; };
  const fileOf = function (i) { return P.ft[P.F[i]]; };
  const refOf  = function (i) { return P.xt[P.X[i]]; };

  // Adjacency, both directions. "What does this reach" and "what reaches this" are asked
  // about equally often, and walking a forward-only index backwards is the slow half.
  const out = new Array(n), inc = new Array(n);
  for (let i = 0; i < P.E.length; i += 3) {
    const a = P.E[i], b = P.E[i + 1], k = P.E[i + 2], w = P.W[i / 3];
    (out[a] || (out[a] = [])).push([b, k, w]);
    (inc[b] || (inc[b] = [])).push([a, k, w]);
  }

  // "contains" was never stored — it is implied by a node's own repo, and by a column label
  // being table.column. Rebuilding it here costs one pass and saved ~60% of the payload.
  const byRepo = new Map(), colsOf = new Map(), svcOf = new Map();
  // Class containment is dropped from the pack like the others, and has to be rebuilt here
  // too. Without it a class and its own methods were structurally unconnected — the same
  // "one hop reports no connection" bug that was fixed for services, one level down.
  const clsOf = new Map(), methodsOf = new Map();
  // The REF is part of the key. Without it the same class on master and dev_v1 collapsed to
  // one entry, so the map pointed at one branch's node while the reader was focused on the
  // other's — and the class listed none of its own methods.
  const clsKey = function (repo, ref, file, name) {
    return repo + "\u0000" + ref + "\u0000" + file + "\u0000" + name;
  };
  for (let i = 0; i < n; i++) {
    const k = kindOf(i);
    if (k === "service") { svcOf.set(P.L[i], i); continue; }
    const r = repoOf(i);
    if (k === "class") clsOf.set(clsKey(r, refOf(i), fileOf(i), P.L[i]), i);
    // Endpoints carry a repo but are SERVED, not contained, and that edge survives in the
    // pack. Bucketing them here too invented a second relationship and listed every route
    // twice under one service.
    if (r && k !== "endpoint") { let a = byRepo.get(r); if (!a) byRepo.set(r, a = []); a.push(i); }
    if (k === "column") {
      // Split on the LAST dot: a column name cannot contain one, a schema-qualified table
      // name can. Splitting on the first would file pidge_dwh.trips.id under "pidge_dwh".
      const t = P.L[i].slice(0, P.L[i].lastIndexOf("."));
      let a = colsOf.get(t); if (!a) colsOf.set(t, a = []); a.push(i);
    }
  }
  const tblOf = new Map();
  for (let i = 0; i < n; i++) if (kindOf(i) === "table") tblOf.set(P.L[i], i);
  // A method's label is written Class.method, and a class name carries no dot — so the
  // owner is the part before the FIRST dot, in the same repo and file.
  const classOfMethod = new Array(n);
  for (let i = 0; i < n; i++) {
    if (kindOf(i) !== "method") continue;
    const dot = P.L[i].indexOf(".");
    if (dot <= 0) continue;
    const owner = clsOf.get(clsKey(repoOf(i), refOf(i), fileOf(i), P.L[i].slice(0, dot)));
    if (owner === undefined) continue;
    classOfMethod[i] = owner;
    let a = methodsOf.get(owner); if (!a) methodsOf.set(owner, a = []); a.push(i);
  }

  const degree = function (i) {
    return (out[i] ? out[i].length : 0) + (inc[i] ? inc[i].length : 0);
  };

  // ── search ────────────────────────────────────────────────────────────────────────
  // Ranked, and deduplicated across branches: the same function on master and dev_v16 is one
  // row, not two, because a reader searching for a name wants the thing, not its copies.
  //
  // Labels are lower-cased once, here, rather than 58,000 times per keystroke; and ranking
  // goes through a position map rather than indexOf, which on a one-letter query turns a sort
  // into a quadratic scan over every match in the estate.
  const LOW = new Array(n);
  for (let i = 0; i < n; i++) LOW[i] = P.L[i].toLowerCase();

  const SHOW = 80;
  function search(q) {
    q = q.trim().toLowerCase();
    if (!q) return { rows: [], total: 0 };
    const exact = [], prefix = [], infix = [];
    for (let i = 0; i < n; i++) {
      const at = LOW[i].indexOf(q);
      if (at === -1) continue;
      (LOW[i].length === q.length ? exact : at === 0 ? prefix : infix).push(i);
    }
    const all = exact.concat(prefix, infix);
    const rank = new Map();
    for (let j = 0; j < all.length; j++) if (!rank.has(all[j])) rank.set(all[j], j);

    const seen = new Map(), rows = [];
    for (let j = 0; j < all.length; j++) {
      const i = all[j];
      const key = kindOf(i) + "|" + repoOf(i) + "|" + fileOf(i) + "|" + P.L[i];
      const hit = seen.get(key);
      if (hit) { if (hit.refs.indexOf(refOf(i)) === -1) hit.refs.push(refOf(i)); continue; }
      const row = { i: i, refs: [refOf(i)] };
      seen.set(key, row);
      if (rows.length < SHOW) rows.push(row);
    }
    // Within a band, the better-connected node is the one people mean.
    const band = function (i) {
      const r = rank.get(i);
      return r < exact.length ? 0 : r < exact.length + prefix.length ? 1 : 2;
    };
    rows.sort(function (a, b) {
      return band(a.i) - band(b.i) || degree(b.i) - degree(a.i) || rank.get(a.i) - rank.get(b.i);
    });
    return { rows: rows, total: seen.size };
  }

  // ── neighbours, including the derived ones ────────────────────────────────────────
  function links(i) {
    const o = [], n2 = [];
    const push = function (arr, j, kind, where, dir) {
      arr.push({ j: j, kind: kind, where: where, dir: dir });
    };
    if (out[i]) for (const e of out[i]) push(o, e[0], P.et[e[1]], P.wt[e[2]], "out");
    if (inc[i]) for (const e of inc[i]) push(n2, e[0], P.et[e[1]], P.wt[e[2]], "in");
    const k = kindOf(i);
    if (k === "service") {
      const own = byRepo.get(P.L[i]) || [];
      for (const j of own) push(o, j, "contains", "", "out");
    } else if (k === "class") {
      for (const j of (methodsOf.get(i) || [])) push(o, j, "contains", "", "out");
      const svc = svcOf.get(repoOf(i));
      if (svc !== undefined) push(n2, svc, "contains", "", "in");
    } else if (k === "table") {
      for (const j of (colsOf.get(P.L[i]) || [])) push(o, j, "contains", "", "out");
    } else if (k !== "endpoint") {
      // A method belongs to its class; everything else belongs to its service.
      const owner = classOfMethod[i];
      if (owner !== undefined) push(n2, owner, "contains", "", "in");
      const svc = svcOf.get(repoOf(i));
      if (svc !== undefined) push(n2, svc, "contains", "", "in");
      if (k === "column") {
        const t = tblOf.get(P.L[i].slice(0, P.L[i].lastIndexOf(".")));
        if (t !== undefined) push(n2, t, "contains", "", "in");
      }
    }
    return o.concat(n2);
  }

  // ── shortest chain between two nodes ──────────────────────────────────────────────
  // Undirected, because "how are these connected" is almost never a question about which way
  // the arrows point. It refuses to travel THROUGH a hub: a service touches everything in its
  // repository and a table touches all its columns, so allowing a walk to cross one makes any
  // two things two hops apart — true, and useless. A hub may still be an endpoint.
  //
  // This MUST stay identical to path() in graph-view.ts. It previously also skipped every
  // containment edge, which looks like the same rule and is not: it made "how does this service
  // relate to this function" — a one-hop containment — report NO CONNECTION in the page while
  // the command line answered it. Two answers to one question is worse than either.
  const HUB = { service: 1, table: 1 };
  function findPath(a, b, maxHops) {
    if (a === b) return [];
    const prev = new Map(); let frontier = [a]; const seen = new Set([a]);
    for (let hop = 0; hop < (maxHops || 6) && frontier.length; hop++) {
      const next = [];
      for (const cur of frontier) {
        for (const e of links(cur)) {
          if (seen.has(e.j)) continue;
          if (e.j !== b && HUB[kindOf(e.j)]) continue;
          seen.add(e.j); prev.set(e.j, { from: cur, e: e });
          if (e.j === b) {
            const chain = []; let c = b;
            while (c !== a) { const p = prev.get(c); chain.unshift({ from: p.from, to: c, e: p.e }); c = p.from; }
            return chain;
          }
          next.push(e.j);
        }
      }
      frontier = next;
    }
    return null;
  }

  // ── rendering ─────────────────────────────────────────────────────────────────────
  const hits = document.getElementById("hits");
  const main = document.getElementById("expMain");
  const q = document.getElementById("gq");
  q.placeholder = "Search " + n.toLocaleString() + " nodes…";

  let focus = null, stack = [], pathStart = null, expanded = {};

  function kindPill(i) {
    const k = kindOf(i);
    const s = el("span", "kind n-" + k, k);
    return s;
  }
  function where(i) {
    const f = fileOf(i), r = repoOf(i);
    if (!r) return "";
    return r + (f ? "/" + f + (P.N[i] ? ":" + P.N[i] : "") : "");
  }

  function drawHits(res) {
    const rows = res.rows;
    hits.innerHTML = "";
    if (!rows.length) {
      hits.appendChild(el("p", "empty", q.value.trim()
        ? "Nothing matches that name on the branches indexed."
        : "Search for a function, a table column, a route or a service."));
      return;
    }
    for (const row of rows) {
      const b = el("button", "hit");
      b.type = "button";
      if (focus === row.i) b.setAttribute("aria-current", "true");
      const nm = el("span", "nm");
      nm.appendChild(kindPill(row.i));
      nm.appendChild(document.createTextNode(P.L[row.i]));
      b.appendChild(nm);
      const sub = where(row.i) || (kindOf(row.i) === "table" ? "table" : "");
      const extra = row.refs.length > 1 ? "  ·  " + row.refs.length + " branches" : "";
      b.appendChild(el("span", "sub", sub + extra));
      b.onclick = function () { go(row.i, true); };
      hits.appendChild(b);
    }
    // Never let a truncated list read as a complete one.
    if (res.total > rows.length) {
      hits.appendChild(el("p", "ev", "showing " + rows.length + " of "
        + res.total.toLocaleString() + " matches — narrow the search to see the rest"));
    }
  }

  function go(i, reset) {
    if (focus !== null && !reset) stack.push(focus);
    if (reset) stack = [];
    focus = i; expanded = {};
    drawFocus();
    drawHits(search(q.value));
  }

  function nodeButton(cls, i, kind, ev, dir) {
    const b = el("button", cls); b.type = "button";
    const line = el("span", "");
    line.appendChild(kindPill(i));
    line.appendChild(document.createTextNode(P.L[i]));
    b.appendChild(line);
    const w = ev || where(i);
    if (w) b.appendChild(el("span", "ev", w));
    b.onclick = function () { go(i); };
    return b;
  }

  const VERB = {
    calls: ["calls", "is called by"], reads: ["reads", "is read by"],
    writes: ["writes", "is written by"], defines: ["defines", "is defined by"],
    handles: ["handled by", "handles"], requests: ["requests", "is requested by"],
    serves: ["serves", "served by"], produces: ["produces", "produced by"],
    consumes: ["consumes", "consumed by"], mirrors: ["mirrors", "is mirrored by"],
    implements: ["implements", "is implemented by"], contains: ["contains", "is in"],
    imports: ["imports", "is imported by"]
  };

  function drawFocus() {
    main.innerHTML = "";
    if (focus === null) {
      main.appendChild(el("p", "empty",
        "Pick anything on the left. A good place to start is a table column, which shows every "
        + "function in the estate that reads or writes it."));
      return;
    }

    if (stack.length) {
      const c = el("div", "crumbs");
      const back = el("button", "", "← back");
      back.type = "button";
      back.onclick = function () { focus = stack.pop(); expanded = {}; drawFocus(); drawHits(search(q.value)); };
      c.appendChild(back);
      c.appendChild(el("span", "", stack.slice(-4).map(function (x) { return P.L[x]; }).join("  ›  ")));
      main.appendChild(c);
    }

    const head = el("div", "exp-head");
    const left = el("div", "");
    const h = el("h3", "");
    h.appendChild(kindPill(focus));
    h.appendChild(document.createTextNode(P.L[focus]));
    left.appendChild(h);
    const w = where(focus);
    if (w) left.appendChild(el("div", "where", w + (refOf(focus) ? "  ·  " + refOf(focus) : "")));
    head.appendChild(left);

    const acts = el("div", "exp-acts");
    const pb = el("button", "btn" + (pathStart === focus ? " on" : ""),
      pathStart === focus ? "path start ✓" : "set as path start");
    pb.type = "button";
    pb.onclick = function () { pathStart = pathStart === focus ? null : focus; drawFocus(); };
    acts.appendChild(pb);
    head.appendChild(acts);
    main.appendChild(head);

    if (pathStart !== null && pathStart !== focus) {
      const chain = findPath(pathStart, focus);
      const box = el("div", "chain");
      if (!chain) {
        box.appendChild(el("span", "muted",
          "No chain of six hops or fewer connects " + P.L[pathStart] + " to this, going through "
          + "real relationships only."));
      } else {
        box.appendChild(el("b", "", P.L[pathStart] + " → " + P.L[focus] + "  ·  " + chain.length + " hop"
          + (chain.length === 1 ? "" : "s")));
        const ol = el("ol", "");
        for (const step of chain) {
          const li = el("li", "");
          const v = VERB[step.e.kind] || [step.e.kind, step.e.kind];
          li.appendChild(document.createTextNode(
            P.L[step.from] + "  " + (step.e.dir === "out" ? v[0] : v[1]) + "  " + P.L[step.to]));
          if (step.e.where) li.appendChild(el("code", "", "  " + step.e.where));
          ol.appendChild(li);
        }
        box.appendChild(ol);
      }
      main.appendChild(box);
    }

    const body = el("div", "exp-body");
    const canvas = el("div", "exp-canvas");
    const rel = el("div", "exp-rel");
    body.appendChild(canvas); body.appendChild(rel);
    main.appendChild(body);

    const all = links(focus);
    const groups = new Map();
    for (const e of all) {
      const key = e.dir + "|" + e.kind;
      let g = groups.get(key); if (!g) groups.set(key, g = []);
      g.push(e);
    }
    if (!groups.size) {
      rel.appendChild(el("p", "empty", "Nothing in the index links to this, on the branches indexed."));
    }
    const order = [...groups.keys()].sort(function (a, b) {
      const w = function (k) { return k.indexOf("contains") >= 0 ? 1 : 0; };
      return w(a) - w(b) || groups.get(b).length - groups.get(a).length;
    });
    for (const key of order) {
      const g = groups.get(key);
      const parts = key.split("|"), dir = parts[0], kind = parts[1];
      const v = VERB[kind] || [kind, kind];
      const grp = el("div", "relgrp");
      const hd = el("h4", "");
      hd.appendChild(document.createTextNode(dir === "out" ? v[0] : v[1]));
      hd.appendChild(el("b", "", String(g.length)));
      grp.appendChild(hd);
      g.sort(function (a, b) { return degree(b.j) - degree(a.j) || P.L[a.j].localeCompare(P.L[b.j]); });
      const cap = expanded[key] ? g.length : Math.min(g.length, 12);
      for (let x = 0; x < cap; x++) grp.appendChild(nodeButton("rel", g[x].j, kind, g[x].where, dir));
      if (g.length > cap) {
        const m = el("button", "more", "show all " + g.length);
        m.type = "button";
        m.onclick = function () { expanded[key] = true; drawFocus(); };
        grp.appendChild(m);
      }
      // What this page holds and what the index holds differ by the constants that nothing
      // references. Saying so is the difference between a smaller list and a wrong one.
      if (kind === "contains" && kindOf(focus) === "service") {
        const d = (P.drop || {})[P.L[focus]] || 0;
        if (d) {
          grp.appendChild(el("p", "ev", d.toLocaleString()
            + " unreferenced constants are not in this page; strata node service:"
            + P.L[focus] + " lists them."));
        }
      }
      rel.appendChild(grp);
    }

    canvas.appendChild(drawRing(focus, all));
  }

  // Deterministic ring, for the same reason the service map above is one: a physics
  // simulation rearranges itself on every load, so two people looking at "the same" picture
  // see different ones and cannot point at anything.
  const COLOR = {
    service: "var(--accent)", table: "var(--d)", column: "var(--d)", endpoint: "var(--stream)",
    topic: "var(--warn)", function: "var(--f)", method: "var(--f)"
  };
  function drawRing(c, all) {
    const NS = "http://www.w3.org/2000/svg";
    const W = 440, H = 440, cx = W / 2, cy = H / 2, R = 155;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("role", "img");
    const ranked = all.slice().sort(function (a, b) {
      const w = function (e) { return e.kind === "contains" ? 1 : 0; };
      return w(a) - w(b) || degree(b.j) - degree(a.j);
    });
    const seen = new Set(), ring = [];
    for (const e of ranked) {
      if (e.j === c || seen.has(e.j)) continue;
      seen.add(e.j); ring.push(e);
      if (ring.length === 14) break;
    }
    const mk = function (t, a) {
      const n2 = document.createElementNS(NS, t);
      for (const k in a) n2.setAttribute(k, a[k]);
      return n2;
    };
    ring.forEach(function (e, idx) {
      const ang = (idx / ring.length) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(ang) * R, y = cy + Math.sin(ang) * R;
      svg.appendChild(mk("path", {
        d: "M" + cx + " " + cy + "L" + x + " " + y,
        class: "g-edge " + e.dir
      }));
      const mx = cx + Math.cos(ang) * (R * 0.56), my = cy + Math.sin(ang) * (R * 0.56);
      const lab = mk("text", { x: mx, y: my, class: "g-lab", "text-anchor": "middle" });
      lab.textContent = e.kind;
      svg.appendChild(lab);

      const gnode = mk("g", { class: "g-node" });
      gnode.appendChild(mk("circle", {
        cx: x, cy: y, r: 7,
        stroke: COLOR[kindOf(e.j)] || "var(--muted)"
      }));
      const t = mk("text", {
        x: x, y: y - 12, "text-anchor": Math.cos(ang) > 0.3 ? "start" : Math.cos(ang) < -0.3 ? "end" : "middle"
      });
      const name = P.L[e.j];
      t.textContent = name.length > 22 ? name.slice(0, 21) + "…" : name;
      gnode.appendChild(t);
      gnode.onclick = function () { go(e.j); };
      const ttl = document.createElementNS(NS, "title");
      ttl.textContent = e.kind + "  ·  " + name + (e.where ? "  ·  " + e.where : "");
      gnode.appendChild(ttl);
      svg.appendChild(gnode);
    });

    const f = mk("g", { class: "g-node focus" });
    f.appendChild(mk("circle", { cx: cx, cy: cy, r: 11, stroke: COLOR[kindOf(c)] || "var(--muted)" }));
    const ft = mk("text", { x: cx, y: cy + 26, "text-anchor": "middle" });
    ft.textContent = P.L[c].length > 26 ? P.L[c].slice(0, 25) + "…" : P.L[c];
    f.appendChild(ft);
    svg.appendChild(f);

    if (all.length > ring.length) {
      const note = mk("text", { x: cx, y: H - 6, "text-anchor": "middle", class: "g-lab" });
      note.textContent = "showing " + ring.length + " of " + all.length + " — the full list is on the right";
      svg.appendChild(note);
    }
    return svg;
  }

  let timer = null;
  q.oninput = function () {
    clearTimeout(timer);
    timer = setTimeout(function () { drawHits(search(q.value)); }, 90);
  };
  drawHits({ rows: [], total: 0 });
  drawFocus();
}

</script>
</body>
</html>`;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
