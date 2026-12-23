import type { UiData } from "./ui.js";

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
export function renderPage(d: UiData): string {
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
@media (max-width:620px){ .wrap{padding:24px 14px 60px} h1{font-size:21px} }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${esc(d.organisation)}<small>estate graph · built ${esc(d.builtAt.slice(0, 16).replace("T", " "))} UTC · strata ${esc(d.strataVersion)}</small></h1>
    <div class="stats" id="stats"></div>
  </header>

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
</script>
</body>
</html>`;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
