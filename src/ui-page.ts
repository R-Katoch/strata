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
  --read:#2f6f9f; --write:#b5541f;
}
@media (prefers-color-scheme:dark){ :root:not([data-theme="light"]){
  --bg:#141412; --panel:#1c1c19; --ink:#eceae5; --muted:#9a958b; --line:#2e2d29;
  --accent:#5fbfa3; --accent-soft:#17302a; --http:#5fbfa3; --stream:#d79a5e;
  --warn:#d7b065; --warn-soft:#2a2316;
  --w:#e07a7a; --d:#b99ae0; --f:#5fbfa3; --p:#9a958b;
  --read:#7cb6e0; --write:#e59457;
}}
:root[data-theme="dark"]{
  --bg:#141412; --panel:#1c1c19; --ink:#eceae5; --muted:#9a958b; --line:#2e2d29;
  --accent:#5fbfa3; --accent-soft:#17302a; --http:#5fbfa3; --stream:#d79a5e;
  --warn:#d7b065; --warn-soft:#2a2316;
  --w:#e07a7a; --d:#b99ae0; --f:#5fbfa3; --p:#9a958b;
  --read:#7cb6e0; --write:#e59457;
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
.canvas-wrap{position:relative;flex:1;min-height:0;background:
  radial-gradient(circle at 50% 40%, color-mix(in srgb, var(--accent) 5%, transparent), transparent 70%);
  border-bottom:1px solid var(--line);overflow:hidden}
#canvas{width:100%;height:100%;display:block;cursor:grab;touch-action:none}
#canvas.dragging{cursor:grabbing}
.envsel{font:inherit;font-size:11.5px;padding:3px 6px;border-radius:6px;
  border:1px solid var(--line);background:var(--panel);color:var(--ink);cursor:pointer}
.canvas-hint{position:absolute;left:12px;bottom:10px;font-size:11.5px;color:var(--muted);
  pointer-events:none;max-width:52ch;line-height:1.4}
.canvas-legend{position:absolute;right:12px;top:10px;display:flex;gap:12px;flex-wrap:wrap;
  justify-content:flex-end;max-width:46ch;pointer-events:none;background:var(--panel);
  border:1px solid var(--line);border-radius:8px;padding:7px 10px;font-size:11px;color:var(--muted)}
.exp-bar{display:flex;gap:6px;flex-wrap:wrap;align-items:center;padding:9px 12px;
  border-bottom:1px solid var(--line);background:var(--panel)}
.exp-bar .sep{width:1px;height:18px;background:var(--line);margin:0 3px}
.exp-bar .lbl{font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin-right:2px}
.exp-detail{min-height:0;max-height:none;overflow:auto;padding:12px 16px}
.gn{cursor:pointer}
.gn circle{stroke-width:2;transition:stroke-width .12s}
.gn text{font-size:10.5px;fill:var(--ink);pointer-events:none;paint-order:stroke;
  stroke:var(--panel);stroke-width:3px;stroke-linejoin:round}
.gn.sel circle{stroke-width:4}
.gn.sel text{font-weight:700}
.gn:hover circle{stroke-width:4}
/* Dimmed, not erased. At .18 a deliberate "Expand all" rendered ten nodes the viewer had
   just asked for as unreadable grey smudges — the emphasis was fighting the request. These
   read as clearly secondary while staying legible, which is what a focus state is for. */
.gn.faded{opacity:.45}
.gn.offenv{opacity:.13}
.gn.offenv circle{stroke-dasharray:3 3}
.ge{stroke:var(--line);stroke-width:1.5;fill:none;opacity:.75}
.ge.hot{stroke:var(--accent);stroke-width:2.5;opacity:1}
.ge.faded{opacity:.28}
.ge.offenv{opacity:.06}
.ge-lab{font-size:9px;fill:var(--muted);pointer-events:none;paint-order:stroke;
  stroke:var(--panel);stroke-width:3px}
.chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--line);
  border-radius:999px;padding:2px 9px;font-size:11.5px;background:var(--panel);cursor:pointer;color:var(--ink)}
.chip input{margin:0}
.chip.off{opacity:.45}
.legend-dot{width:9px;height:9px;border-radius:50%;display:inline-block;border:2px solid}
.tabs{display:flex;border-bottom:1px solid var(--line)}
.tabs button{flex:1;background:none;border:0;border-bottom:2px solid transparent;padding:9px 4px;
  font:inherit;font-size:12px;color:var(--muted);cursor:pointer;letter-spacing:.02em}
.tabs button.on{color:var(--ink);border-bottom-color:var(--accent);font-weight:650}
.tabs button:hover{color:var(--ink)}
.hit .meta{float:right;font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
.flow-end{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;vertical-align:1px}
.flow-end.data{background:var(--d)} .flow-end.stream{background:var(--warn)} .flow-end.code{background:var(--muted)}
/* ── the map ─────────────────────────────────────────────────────────────────── */
.arrow{stroke:none}
.a-http{fill:var(--http)} .a-read{fill:var(--read)} .a-write{fill:var(--write)}
.a-col{fill:var(--line)} .a-hot{fill:var(--accent)}
.ge.m-http{stroke:var(--http);stroke-width:2;opacity:.85}
.ge.m-read{stroke:var(--read);stroke-width:1.6;opacity:.7}
.ge.m-write{stroke:var(--write);stroke-width:2.2;opacity:.9}
.ge.m-col{stroke:var(--line);stroke-width:1;opacity:.5}
.ge.hot{stroke:var(--accent);stroke-width:3;opacity:1}
.gn text{font-size:11px;font-weight:600}
.gn:focus-visible circle{stroke:var(--accent);stroke-width:4}
.gn:focus{outline:none}
.gn.sel text{fill:var(--accent)}
.legend{display:flex;gap:14px;font-size:11.5px;color:var(--muted);flex-wrap:wrap;align-items:center}
.legend i{display:inline-block;width:18px;height:0;border-top:2px solid;vertical-align:middle;margin-right:5px}
.filter{width:100%;padding:6px 9px;border:1px solid var(--line);border-radius:7px;
  background:var(--panel);color:var(--ink);font:inherit;font-size:12.5px;margin:0 0 8px}
.filter:focus{outline:2px solid var(--accent);outline-offset:1px}
.side-head{padding:10px 12px 0;display:flex;flex-direction:column;gap:0}
.side-head .note{margin:0 0 7px;font-size:11.5px;line-height:1.35}
.more-row{width:100%;background:none;border:1px dashed var(--line);border-radius:7px;
  padding:7px;margin:6px 0 2px;color:var(--accent);font:inherit;font-size:12px;cursor:pointer}
.more-row:hover{border-color:var(--accent)}



[hidden]{display:none !important}
.filters{display:inline-block}
.filters>summary{cursor:pointer;font-size:12px;color:var(--muted);list-style:none;
  border:1px solid var(--line);border-radius:7px;padding:4px 10px;background:var(--panel)}
.filters>summary:hover{color:var(--ink);border-color:var(--accent)}
.filters[open]>summary{color:var(--accent);border-color:var(--accent)}
.filters[open]{display:block;flex-basis:100%;margin-top:6px}
/* Bounded to the WINDOW. Unbounded, the canvas grew to 1326px inside a 913px window, so the
   graph sat below the fold and the page scrolled — which reads exactly like "there is no
   graph". The whole point of a map is that you can see all of it at once. */
.exp{display:block;border:1px solid var(--line);border-radius:10px;background:var(--panel);
  overflow:hidden;height:calc(100vh - 250px);min-height:440px}
/* The canvas and the details beside it, which is what the space is for. */
.exp-main{display:grid;grid-template-rows:auto 1fr;min-width:0;height:100%;min-height:0}
.exp-split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,330px);min-height:0;height:100%}
.exp-split .canvas-wrap{border-right:1px solid var(--line);min-width:0}
.exp-split .exp-detail{overflow:auto;min-width:0;max-height:none}
@media (max-width:980px){ .exp-split{grid-template-columns:1fr} }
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
/* Scoped to the BUTTON. A details.more (the estate summary) carries the same class, so this
   underline cascaded into every number, label, heading and paragraph inside it — a page of
   body text drawn as though all of it were a link. Two components, one class name. */
button.more{background:none;border:0;color:var(--accent);cursor:pointer;font:inherit;font-size:12px;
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

/* ── the question, and its answer ──────────────────────────────────────────────────
   The page opens on ONE thing to do. Everything that used to be on screen at once —
   six panels, a twelve-button toolbar, a node list nobody could reach the bottom of —
   is either part of an answer now or folded away under "More about this estate". */
/* What a PERSON wrote down. Deliberately the loudest thing on the page after the name: it is
   the one fact here that reading the code cannot give you back. */
.known{border:1px solid var(--accent);border-left-width:3px;border-radius:8px;
  background:var(--accent-soft);padding:11px 14px;margin:0 0 14px}
.known h4{margin:0 0 5px;font-size:11px;letter-spacing:.06em;text-transform:uppercase;
  color:var(--accent)}
.known p{margin:0 0 4px;font-size:14px;line-height:1.5}
.known .who{font-size:11.5px;color:var(--muted)}
.ask{max-width:760px;margin:40px auto 0;text-align:center}
/* Compact: the search stays on the page WITH the graph instead of replacing it. A page
   called "the estate graph" that opens on a search box and no graph is not that page. */
.ask.compact{max-width:none;margin:0 0 10px;text-align:left}
.ask.compact .askq,.ask.compact .egs{display:none}
.ask.compact .askbox{font-size:14px;padding:9px 14px;border-radius:9px}
.ask.compact .hits{position:absolute;z-index:40;left:0;right:0;margin-top:6px;max-height:60vh;
  overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:10px}
.ask.compact{position:relative}
.askq{font-size:20px;font-weight:600;margin:0 0 16px;letter-spacing:-.01em}
.askbox{width:100%;font-size:17px;padding:14px 18px;border-radius:12px;
  border:1px solid var(--line);background:var(--panel);color:var(--ink);
  box-shadow:0 1px 2px rgba(0,0,0,.04)}
.askbox:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.egs{margin:12px 0 0;display:flex;gap:8px;flex-wrap:wrap;justify-content:center}
.eg{font:inherit;font-size:12.5px;padding:5px 11px;border-radius:999px;cursor:pointer;
  border:1px solid var(--line);background:var(--panel);color:var(--muted)}
.eg:hover{color:var(--ink);border-color:var(--accent)}
.ask .hits{max-height:none;margin-top:14px;text-align:left;border:0}
.ask .hits:empty{margin:0}

.answer{margin:28px 0 0}
.a-head{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;
  padding-bottom:10px;border-bottom:1px solid var(--line)}
.a-name{font-size:22px;font-weight:650;letter-spacing:-.015em;word-break:break-all}
.a-kind{font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);
  border:1px solid var(--line);border-radius:999px;padding:2px 9px}
.a-where{font-size:12.5px;color:var(--muted);margin-left:auto}
.a-lede{font-size:15px;margin:16px 0 0;line-height:1.55}
.a-lede b{font-weight:650}
.a-sec{margin:26px 0 0}
.a-sec h3{font-size:13px;font-weight:650;text-transform:uppercase;letter-spacing:.06em;
  color:var(--muted);margin:0 0 10px}
.a-rows{border:1px solid var(--line);border-radius:10px;overflow:hidden}
.a-row{display:flex;gap:12px;align-items:baseline;padding:9px 13px;font-size:13px;
  border-bottom:1px solid var(--line);cursor:pointer;background:var(--panel)}
.a-row:last-child{border-bottom:0}
.a-row:hover{background:var(--accent-soft)}
.a-row .nm{font-weight:550;flex:1;min-width:0;overflow-wrap:anywhere}
.a-row .tag{font-size:10.5px;text-transform:uppercase;letter-spacing:.05em;
  padding:1px 7px;border-radius:999px;border:1px solid var(--line);color:var(--muted);
  white-space:nowrap}
.a-row .tag.hard{color:var(--w);border-color:var(--w)}
.a-row .sub{color:var(--muted);font-size:12px;white-space:nowrap}
.a-more{font-size:12.5px;color:var(--muted);padding:8px 13px;background:var(--panel)}
.a-act{display:flex;gap:8px;flex-wrap:wrap;margin:18px 0 0}
.a-act button{font:inherit;font-size:13px;padding:7px 14px;border-radius:9px;cursor:pointer;
  border:1px solid var(--line);background:var(--panel);color:var(--ink)}
.a-act button:hover{border-color:var(--accent);color:var(--accent)}
.a-back{font:inherit;font-size:13px;background:none;border:0;color:var(--muted);
  cursor:pointer;padding:0;margin:0 0 14px}
.a-back:hover{color:var(--accent)}
.more{margin:56px 0 0;border-top:1px solid var(--line);padding-top:10px}
.more>summary{cursor:pointer;font-size:13px;color:var(--muted);padding:6px 0}
.more>summary:hover{color:var(--ink)}
@media (max-width:900px){ .exp{grid-template-columns:1fr} .exp-side{border-right:0;
  border-bottom:1px solid var(--line);max-height:280px} .exp-body{grid-template-columns:1fr}
  .exp-canvas{border-right:0;border-bottom:1px solid var(--line)} }
@media (max-width:620px){ .wrap{padding:24px 14px 60px} h1{font-size:21px} }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${esc(d.organisation)}<small>estate graph · built <span id="builtAt"
      data-at="${esc(d.builtAt)}">${esc(d.builtAt.slice(0, 16).replace("T", " "))} UTC</span>
      · strata ${esc(d.strataVersion)}</small></h1>
  </header>

<div class="ask" id="ask">
    <h2 class="askq">What do you want to know about?</h2>
    <input type="search" id="gq" class="askbox" autocomplete="off" spellcheck="false"
      placeholder="a table, a column, a service, a function, a route…"
      aria-label="Search the estate">
    <div class="egs" id="egs"></div>
    <div class="hits" id="hits"></div>
  </div>

  <div class="answer" id="answer" hidden></div>

  <div class="exp" id="exp" hidden>
    <div class="exp-main">
      <div class="exp-bar" id="bar"></div>
      <div class="exp-split">
        <div class="canvas-wrap">
          <svg id="canvas" role="img" aria-label="Diagram of the selected thing and what connects to it"></svg>
          <div class="canvas-hint" id="hint"></div>
          <div class="canvas-legend" id="legend"></div>
        </div>
        <div class="exp-detail" id="expMain"></div>
      </div>
    </div>
  </div>

  <details class="more" id="more">
    <summary>More about this estate</summary>
    <div class="stats" id="stats"></div>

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
  </details>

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
// A graph you BUILD UP rather than page through. Search puts a node on the canvas; expanding
// pulls its neighbours in beside what is already there; the picture grows to however many
// hops the question needs. The previous version replaced the view on every click and drew
// fourteen neighbours around one centre, which answers "what touches this" and nothing else —
// you could never see a chain, which is the whole reason to draw a graph at all.
//
// Everything here runs on the packed graph already in the page: no server, no network.
const GB = document.getElementById("graph");
const EXP = document.getElementById("exp");

function inflate(b64) {
  // An indexed loop, not Uint8Array.from with a callback: the callback form invokes a
  // JavaScript function once per character, and this string is over a million characters.
  // It is the first thing that runs and nothing can paint until it finishes.
  const raw = atob(b64);
  const bin = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bin[i] = raw.charCodeAt(i);
  if (typeof DecompressionStream !== "function") return Promise.reject(new Error("nogzip"));
  const s = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(s).text().then(JSON.parse);
}

function expFail(msg) {
  EXP.innerHTML = "";
  EXP.style.display = "block";
  EXP.appendChild(el("p", "empty", msg));
}

if (!GB || !GB.textContent.trim()) {
  expFail("This page was built without the symbol layer, so there is no graph to explore. "
    + "Run strata build, then strata ui.");
} else {
  // Decoding and starting fail for unrelated reasons, so they are reported separately.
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

  // Adjacency, both directions - "what does this reach" and "what reaches this" are asked
  // about equally often, and walking a forward-only index backwards is the slow half.
  const out = new Array(n), inc = new Array(n);
  for (let i = 0; i < P.E.length; i += 3) {
    const a = P.E[i], b = P.E[i + 1], k = P.E[i + 2], w = P.W[i / 3];
    (out[a] || (out[a] = [])).push([b, k, w]);
    (inc[b] || (inc[b] = [])).push([a, k, w]);
  }

  // Containment was never stored - it is implied by a node's own repo, by a column label
  // being table.column, and by a method's label being Class.method. Rebuilding it costs one
  // pass and saved most of the payload.
  const byRepo = new Map(), colsOf = new Map(), svcOf = new Map();
  const clsOf = new Map(), methodsOf = new Map();
  const clsKey = function (repo, ref, file, name) {
    return repo + " " + ref + " " + file + " " + name;
  };
  for (let i = 0; i < n; i++) {
    const k = kindOf(i);
    if (k === "service") { svcOf.set(P.L[i], i); continue; }
    const r = repoOf(i);
    if (k === "class") clsOf.set(clsKey(r, refOf(i), fileOf(i), P.L[i]), i);
    // Endpoints carry a repo but are SERVED, not contained, and that edge is in the pack.
    if (r && k !== "endpoint") { let a = byRepo.get(r); if (!a) byRepo.set(r, a = []); a.push(i); }
    if (k === "column") {
      // Split on the LAST dot: a column name cannot contain one, a schema-qualified table can.
      const t = P.L[i].slice(0, P.L[i].lastIndexOf("."));
      let a = colsOf.get(t); if (!a) colsOf.set(t, a = []); a.push(i);
    }
  }
  const tblOf = new Map();
  for (let i = 0; i < n; i++) if (kindOf(i) === "table") tblOf.set(P.L[i], i);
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

  function links(i) {
    const o = [], n2 = [];
    const push = function (arr, j, kind, where, dir) { arr.push({ j: j, kind: kind, where: where, dir: dir }); };
    if (out[i]) for (const e of out[i]) push(o, e[0], P.et[e[1]], P.wt[e[2]], "out");
    if (inc[i]) for (const e of inc[i]) push(n2, e[0], P.et[e[1]], P.wt[e[2]], "in");
    const k = kindOf(i);
    if (k === "service") {
      for (const j of (byRepo.get(P.L[i]) || [])) push(o, j, "contains", "", "out");
    } else if (k === "class") {
      for (const j of (methodsOf.get(i) || [])) push(o, j, "contains", "", "out");
      const svc = svcOf.get(repoOf(i));
      if (svc !== undefined) push(n2, svc, "contains", "", "in");
    } else if (k === "table") {
      for (const j of (colsOf.get(P.L[i]) || [])) push(o, j, "contains", "", "out");
    } else if (k !== "endpoint") {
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

  // A service touches everything in its repository and a table touches all its columns, so a
  // walk that crosses one makes any two things two hops apart - true, and useless. A hub may
  // still be an endpoint of a path. This MUST match path() in graph-view.ts.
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

  // Lower-cased once here rather than 60,000 times per keystroke, and ranked through a
  // position map rather than indexOf, which on a one-letter query turns a sort quadratic.
  const LOW = new Array(n);
  for (let i = 0; i < n; i++) LOW[i] = P.L[i].toLowerCase();
  const SHOW = 60;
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
    const band = function (i) {
      const r = rank.get(i);
      return r < exact.length ? 0 : r < exact.length + prefix.length ? 1 : 2;
    };
    rows.sort(function (a, b) {
      return band(a.i) - band(b.i) || degree(b.i) - degree(a.i) || rank.get(a.i) - rank.get(b.i);
    });
    return { rows: rows, total: seen.size };
  }

  // ── the canvas ────────────────────────────────────────────────────────────────────
  // A force layout, run as a short animation and then left alone. The summary map higher up
  // this page is deliberately a fixed ring because two people must see the same picture; this
  // is the opposite case - it is a working surface one person builds for one question, and
  // letting the nodes settle is what makes a six-hop chain readable.
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.getElementById("canvas");
  const hint = document.getElementById("hint");
  const bar = document.getElementById("bar");
  const detail = document.getElementById("expMain");
  const hits = document.getElementById("hits");
  const q = document.getElementById("gq");
  // Left as written in the markup: "a table, a column, a service…" tells a reader what to
  // type. "Search 182,660 nodes" tells them how big the index is, which is not their problem.

  const COLOR = {
    service: "var(--accent)", table: "var(--d)", column: "var(--d)", endpoint: "var(--stream)",
    topic: "var(--warn)", function: "var(--f)", method: "var(--f)", class: "var(--w)",
    interface: "var(--muted)", type: "var(--muted)", enum: "var(--muted)", const: "var(--muted)"
  };
  const RADIUS = { service: 13, table: 11, endpoint: 9, topic: 9, class: 9 };

  /**
   * How many nodes may be on the canvas at once.
   *
   * Two hops out from a hot column reaches 4,935 nodes on this estate. That is not a picture
   * of anything, and the layout is O(n^2) per tick, so drawing it would lock the browser.
   * A question adds the most-connected nodes up to this budget and SAYS what it left out,
   * because a silently truncated answer is the failure this whole tool exists to avoid.
   */
  const BUDGET = 180;

  // What is ON the canvas: a node id -> its position and whether a person pinned it.
  const live = new Map();
  let selected = null;
  const hiddenKinds = new Set(["contains"]);
  let view = { x: 0, y: 0, w: 1000, h: 560 };
  let anim = null;

  const reduceMotion = typeof matchMedia === "function"
    && matchMedia("(prefers-reduced-motion: reduce)").matches;

  function visibleEdges() {
    const es = [];
    const seen = new Set();
    for (const a of live.keys()) {
      for (const e of links(a)) {
        if (!live.has(e.j)) continue;
        if (hiddenKinds.has(e.kind)) continue;
        if (e.dir === "in") continue;
        const key = a + ">" + e.j + ">" + e.kind;
        if (seen.has(key)) continue;
        seen.add(key);
        es.push({ a: a, b: e.j, kind: e.kind, where: e.where });
      }
    }
    return es;
  }

  function add(i, near) {
    if (live.has(i)) return false;
    if (live.size >= BUDGET) return false;
    // Seeded from the node it came from, so an expansion grows outward instead of exploding
    // from the middle. Deterministic: the same click twice gives the same picture.
    const base = near !== undefined && live.has(near) ? live.get(near) : { x: 0, y: 0 };
    const a = (i % 23) / 23 * Math.PI * 2;
    const r = 60 + (i % 7) * 12;
    live.set(i, { x: base.x + Math.cos(a) * r, y: base.y + Math.sin(a) * r, vx: 0, vy: 0, pinned: false });
    return true;
  }

  function expand(i, cap) {
    const es = links(i).filter(function (e) { return !hiddenKinds.has(e.kind); });
    // Highest-degree first, so expanding a hot column brings in the services that matter
    // rather than forty siblings of equal weight.
    es.sort(function (x, y) { return degree(y.j) - degree(x.j); });
    const limit = cap || 12;
    let added = 0, skipped = 0;
    for (const e of es) {
      if (added >= limit) { skipped++; continue; }
      if (add(e.j, i)) added++;
    }
    return { added: added, skipped: skipped, total: es.length };
  }

  function clear() { live.clear(); selected = null; expanded = {}; }

  // ── layout ────────────────────────────────────────────────────────────────────────
  function tick(strength) {
    const ids = [...live.keys()];
    const N = ids.length;
    if (!N) return;
    const es = visibleEdges();
    const deg = new Map();
    for (const e of es) {
      deg.set(e.a, (deg.get(e.a) || 0) + 1);
      deg.set(e.b, (deg.get(e.b) || 0) + 1);
    }
    // Repulsion. O(n^2), which is fine for the few hundred nodes a person can read.
    for (let x = 0; x < N; x++) {
      const A = live.get(ids[x]);
      for (let y = x + 1; y < N; y++) {
        const B = live.get(ids[y]);
        let dx = B.x - A.x, dy = B.y - A.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = (x - y) || 1; dy = 1; d2 = 2; }
        const f = 9000 / d2;
        const d = Math.sqrt(d2);
        const ux = dx / d, uy = dy / d;
        A.vx -= ux * f; A.vy -= uy * f;
        B.vx += ux * f; B.vy += uy * f;
      }
    }
    // Springs, longer for well-connected nodes so hubs get room.
    for (const e of es) {
      const A = live.get(e.a), B = live.get(e.b);
      const want = 90 + Math.min(80, ((deg.get(e.a) || 1) + (deg.get(e.b) || 1)) * 4);
      const dx = B.x - A.x, dy = B.y - A.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - want) * 0.02;
      const ux = dx / d, uy = dy / d;
      A.vx += ux * f; A.vy += uy * f;
      B.vx -= ux * f; B.vy -= uy * f;
    }
    for (const id of ids) {
      const p = live.get(id);
      if (p.pinned) { p.vx = 0; p.vy = 0; continue; }
      p.vx -= p.x * 0.004; p.vy -= p.y * 0.004;   // gentle pull to the middle
      p.vx *= 0.82; p.vy *= 0.82;
      p.x += p.vx * strength; p.y += p.vy * strength;
    }
  }

  function settle(steps) {
    // Anything that lays out the detail graph IS the detail graph being shown. Several
    // actions - a region, a flow, a search hit, Clear - drew it while the mode still said
    // "map", so the next scroll or background click rebuilt the map over the top and the
    // canvas appeared to change its mind. One choke point, so that cannot drift again.
    if (mode !== "graph") { mode = "graph"; drawBar(); }
    if (anim) { cancelAnimationFrame(anim); anim = null; }
    let i = 0;
    const total = steps || (reduceMotion ? 1 : 60);
    if (reduceMotion) { for (let k = 0; k < 120; k++) tick(1); fit(); draw(); return; }
    const step = function () {
      for (let k = 0; k < 3; k++) tick(1);
      i++;
      if (i === 1 || i % 6 === 0) fit();
      draw();
      if (i < total) anim = requestAnimationFrame(step); else { anim = null; fit(); draw(); }
    };
    anim = requestAnimationFrame(step);
  }

  function fit() {
    if (!live.size) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of live.values()) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    /**
     * The padding has to clear the LABELS, not the dots.
     *
     * Bounds were taken from node centres and padded by a fixed 70, so a node near the edge
     * carrying a long name (PerformanceController.onRiderLogin) had its text cut in half
     * by the canvas edge. A clipped label is worse than no label: it reads as a different,
     * shorter name. The widest name on the canvas decides the side padding, and the top gets
     * enough room for the text that sits above each circle.
     */
    // Measured against what is DRAWN. A label is capped at 26 characters plus an ellipsis,
    // so measuring the raw name let one very long symbol inflate the padding far past
    // anything on screen and shrink every other node for nothing.
    let widest = 0;
    for (const id of live.keys()) widest = Math.max(widest, Math.min(27, (P.L[id] || "").length));
    const padX = Math.max(70, widest * 3.6), padY = 70;
    const w = Math.max(360, x1 - x0 + padX * 2), h = Math.max(240, y1 - y0 + padY * 2);
    view = { x: x0 - padX, y: y0 - padY, w: w, h: h };
    apply();
  }
  function apply() {
    svg.setAttribute("viewBox", view.x + " " + view.y + " " + view.w + " " + view.h);
  }

  // ── drawing ───────────────────────────────────────────────────────────────────────
  const mk = function (t, a) {
    const node = document.createElementNS(NS, t);
    for (const k in a) node.setAttribute(k, a[k]);
    return node;
  };

  function draw() {
    svg.innerHTML = "";
    const es = visibleEdges();
    const near = new Set();
    if (selected !== null) {
      near.add(selected);
      for (const e of es) {
        if (e.a === selected) near.add(e.b);
        if (e.b === selected) near.add(e.a);
      }
    }
    /**
     * Two nodes with the same name on one canvas are indistinguishable.
     *
     * A service or a function indexed on both master and a dev branch draws twice, and both
     * circles read "pidge_backend" — so the canvas silently shows the same thing twice and
     * the viewer has no way to tell which is which. The branch is what differs, so where a
     * name repeats, the branch is what gets shown. Names that appear once stay clean.
     */
    /**
     * Object.create(null), not {}.
     *
     * A node whose label is "__proto__" writes straight onto Object.prototype through a
     * plain object literal, and every other plain-object lookup on the page is corrupted for
     * the rest of the session. This tool indexes whatever an organisation's code contains,
     * so "a symbol will never be called that" is not an assumption it may make.
     */
    const labelCount = Object.create(null), labelRepos = Object.create(null),
      labelRefs = Object.create(null);
    for (const id of live.keys()) {
      const n = P.L[id];
      labelCount[n] = (labelCount[n] || 0) + 1;
      (labelRepos[n] = labelRepos[n] || Object.create(null))[repoOf(id) || ""] = 1;
      (labelRefs[n] = labelRefs[n] || Object.create(null))[refOf(id) || ""] = 1;
    }
    /**
     * Say whichever of repo and branch actually tells the two apart.
     *
     * The branch alone does not: "master" exists in every repository, so two different
     * functions of the same name in two different services both came back "@master" and
     * stayed identical — now reading as one thing drawn twice, which is worse than the
     * ambiguity it replaced. Where the repos differ, the repo is the answer; where only the
     * branches differ, the branch is; where both do, both.
     */
    const tellApart = function (id) {
      const n = P.L[id];
      if (labelCount[n] < 2) return "";
      const repo = repoOf(id) || "", ref = refOf(id) || "";
      const manyRepos = Object.keys(labelRepos[n]).length > 1;
      const manyRefs = Object.keys(labelRefs[n]).length > 1;
      if (manyRepos && manyRefs && repo && ref) return "  @" + repo + "@" + ref;
      if (manyRepos && repo) return "  @" + repo;
      if (manyRefs && ref) return "  @" + ref;
      return "";
    };

    const gEdges = mk("g", {}), gLabels = mk("g", {}), gNodes = mk("g", {});
    for (const e of es) {
      const A = live.get(e.a), B = live.get(e.b);
      const hot = selected !== null && (e.a === selected || e.b === selected);
      const faded = selected !== null && !hot;
      gEdges.appendChild(mk("path", {
        d: "M" + A.x + " " + A.y + "L" + B.x + " " + B.y,
        class: "ge" + (hot ? " hot" : "") + (faded ? " faded" : "")
      }));
      if (hot || live.size <= 26) {
        const t = mk("text", {
          x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 - 3,
          "text-anchor": "middle", class: "ge-lab"
        });
        t.textContent = e.kind;
        gLabels.appendChild(t);
      }
    }
    for (const [id, p] of live) {
      const k = kindOf(id);
      const g = mk("g", {
        class: "gn" + (id === selected ? " sel" : "")
          + (selected !== null && !near.has(id) ? " faded" : "")
      });
      const r = (RADIUS[k] || 7) + Math.min(5, Math.round(Math.log2(1 + degree(id))));
      g.appendChild(mk("circle", { cx: p.x, cy: p.y, r: r, stroke: COLOR[k] || "var(--muted)",
        fill: id === selected ? "var(--accent-soft)" : "var(--panel)" }));
      const label = P.L[id];
      const t = mk("text", { x: p.x, y: p.y - r - 5, "text-anchor": "middle" });
      const shown = label.length > 26 ? label.slice(0, 25) + "…" : label;
      t.textContent = shown + tellApart(id);
      g.appendChild(t);
      const title = document.createElementNS(NS, "title");
      title.textContent = k + "  " + label + (where(id) ? "  -  " + where(id) : "");
      g.appendChild(title);
      makeFocusable(g, kindOf(id) + " " + label,
        function () { select(id); }, function () { grow(id); }, "n" + id);
      g.onpointerdown = function (ev) {
        pendingClick = { select: function () { select(id); }, open: function () { grow(id); } };
        startDrag(ev, id);
      };
      gNodes.appendChild(g);
    }
    svg.appendChild(gEdges); svg.appendChild(gLabels); svg.appendChild(gNodes);
    drawLegend();
    hint.textContent = live.size
      ? live.size + " node(s), " + es.length + " edge(s)  -  click to select, double-click to expand, drag to move, scroll to zoom"
      : "";
  }


  // ── the map ───────────────────────────────────────────────────────────────────────
  //
  // What the graph opens on, and what it is FOR: how data moves between the services. Sixty
  // thousand functions is not a picture of that; twenty-nine services, the tables they share
  // and the queues between them is.
  //
  // Zoom is the level of detail, the way it is on a real map. Zoomed out you see services and
  // the calls between them. Zoom in and the tables they share appear, then the columns of
  // those tables. Nothing is hidden that the detailed graph would not also show - the map is
  // an aggregate of the same edges, and clicking anything drops into them.
  const MAP = P.mp || { sv: [], ca: [], tb: [], tc: [], tp: [], ev: [] };
  const ENVS = MAP.ev || [];
  /**
   * The environment the map is being read THROUGH, or null for "everything that exists".
   *
   * Every other layer of the map is the same in every environment. This is the one that is
   * not, and turning it on changes the question from "what exists" to "what is running".
   */
  let envFilter = null;
  function envOf(key) {
    for (const e of ENVS) if (e.n + "@" + e.ref === key) return e;
    return null;
  }
  /** Is this service NOT run by the environment currently being read through? */
  function offEnv(i) {
    if (envFilter === null) return false;
    const e = envOf(envFilter);
    return !!e && e.sv.indexOf(i) < 0;
  }
  let mode = MAP.sv.length ? "map" : "graph";

  // How wide the viewBox has to be before a level of detail is dropped. Wider means further
  // away, so bigger numbers are coarser.
  /**
   * How far in you have zoomed, as a FRACTION of the whole estate — not in pixels.
   *
   * These were absolute widths (2600, 900, 420), which said that every organisation's map
   * happens to be the size of this one. An estate of five services lays out in a small span
   * and would have opened already zoomed into its tables; one of five hundred spans a huge
   * area and could never have reached them. Worse, the fit had to hold the view DELIBERATELY
   * wider than the content so the level would not change underneath it, which is why the map
   * opened as an unreadable cluster in the middle of an empty canvas.
   *
   * A fraction of the fitted width has neither problem: it means the same thing on any
   * estate, and the fit is then free to actually fit.
   */
  // The same thresholds the absolute widths encoded (2600, 900 and 420 against the 2704 the
  // old fit was forced to), expressed as the fractions they always were.
  const ZOOM_TABLES = 0.96;
  const ZOOM_COLUMNS = 0.333;
  const ZOOM_FUNCTIONS = 0.155;
  /** The width at which the whole estate is on screen. Set by the first fit. */
  let mapBaseW = 0;

  function mapLevel() {
    if (!mapBaseW) return 0;
    const seen = view.w / mapBaseW;
    if (seen > ZOOM_TABLES) return 0;
    if (seen > ZOOM_COLUMNS) return 1;
    if (seen > ZOOM_FUNCTIONS) return 2;
    return 3;
  }

  /** How many functions one column may bring in. A hot column has four hundred readers. */
  const FUNCTIONS_PER_COLUMN = 4;
  const FUNCTIONS_TOTAL = 90;

  /** Tables worth drawing: the ones more than one service touches. */
  const sharedTables = (function () {
    const by = new Map();
    for (const tc of MAP.tc) {
      const set = by.get(tc[1]) || by.set(tc[1], new Set()).get(tc[1]);
      set.add(tc[0]);
    }
    return [...by.entries()].filter(function (e) { return e[1].size > 1; })
      .sort(function (a, b) { return b[1].size - a[1].size; })
      .map(function (e) { return e[0]; });
  })();

  const liveServices = (function () {
    const live2 = new Set();
    for (let i = 0; i < MAP.sv.length; i++) {
      if (MAP.sv[i].f > 0 || MAP.sv[i].e > 0) live2.add(i);
    }
    for (const c of MAP.ca) { live2.add(c[0]); live2.add(c[1]); }
    for (const t of MAP.tp) live2.add(t[0]);
    return live2;
  })();
  const quietServices = MAP.sv.length - liveServices.size;

  const mapPos = new Map();
  function mapKey(kind, i) { return kind + ":" + i; }

  function seedMap() {
    // Services on a ring, ordered by how much data they touch. Deterministic: the same
    // estate always opens on the same picture, so two people can point at the same thing.
    const order = MAP.sv.map(function (s, i) { return i; })
      .filter(function (i) { return liveServices.has(i); })
      .sort(function (a, b) { return MAP.sv[b].f - MAP.sv[a].f; });
    const R = 420;
    order.forEach(function (i, k) {
      const a = (k / order.length) * Math.PI * 2 - Math.PI / 2;
      mapPos.set(mapKey("sv", i), { x: Math.cos(a) * R, y: Math.sin(a) * R, vx: 0, vy: 0, pinned: false });
    });
    sharedTables.forEach(function (t, k) {
      const a = (k / Math.max(1, sharedTables.length)) * Math.PI * 2;
      const r = 120 + (k % 5) * 26;
      mapPos.set(mapKey("tb", t), { x: Math.cos(a) * r, y: Math.sin(a) * r, vx: 0, vy: 0, pinned: false });
    });
  }

  /** The nodes and edges the map shows at the current zoom. */
  /** What is currently on the canvas, so an animation frame can move it instead of rebuilding. */

  /**
   * Keyboard access for a graph node.
   *
   * The simpler service map further up this page gives its nodes a tab stop and an Enter
   * handler; the explorer — the surface that actually matters — had neither, so the whole
   * graph was mouse-only. Enter selects, and the shortcut for opening is the same key with
   * a modifier rather than a double-click nobody can perform from a keyboard.
   */
  /** The node that had keyboard focus, so a redraw can hand it back. */
  let focusedKey = null;

  function makeFocusable(g2, label, onSelect, onOpen, key) {
    g2.setAttribute("tabindex", "0");
    g2.onfocus = function () { focusedKey = key; };
    if (key !== undefined && key === focusedKey && typeof g2.focus === "function") {
      // Restored after the redraw that replaced it. Without this, pressing Enter destroyed
      // the element holding focus and the reader was dropped back to the top of the page.
      setTimeout(function () { g2.focus(); }, 0);
    }
    g2.setAttribute("role", "button");
    g2.setAttribute("aria-label", label);
    g2.onkeydown = function (ev) {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      if ((ev.shiftKey || ev.metaKey || ev.ctrlKey) && onOpen) onOpen();
      else onSelect();
    };
  }

  const mapNodeEls = new Map();
  let mapEdgeEls = [];

  let columnsFor = 0, functionsHidden = 0;
  /** The last path segment, unless another service shares it. */
  const mapLabel = (function () {
    const short = function (n) { const at = n.indexOf("/"); return at > 0 ? n.slice(at + 1) : n; };
    const count = {};
    for (const s2 of MAP.sv) count[short(s2.n)] = (count[short(s2.n)] || 0) + 1;
    return function (n) { const sh = short(n); return count[sh] > 1 ? n : sh; };
  })();

  function mapView() {
    const level = mapLevel();
    columnsFor = 0;
    functionsHidden = 0;
    const nodes = [];
    const edges = [];
    // A repository with no data facts, no routes and no calls has nothing to do with how data
    // moves. Drawn anyway it is a ring of grey dots around the services that matter, and the
    // count is reported below so nothing has quietly vanished.
    for (let i = 0; i < MAP.sv.length; i++) {
      if (!liveServices.has(i)) continue;
      /**
       * On the map a deployable is its APP NAME: manual-rider-payout-worker, not
       * misc-services/manual-rider-payo… — the repo prefix ate the whole label budget and
       * fifty-six nodes read as one truncated smudge. The repo returns only where two repos
       * name an app identically, because then the short name stops identifying.
       */
      nodes.push({ k: "sv", i: i, label: mapLabel(MAP.sv[i].n) });
    }
    for (const c of MAP.ca) {
      edges.push({ a: mapKey("sv", c[0]), b: mapKey("sv", c[1]), kind: c[2] + " route(s)", cls: "http" });
    }
    if (level >= 1) {
      const shown = new Set(sharedTables.slice(0, level >= 2 ? 44 : 24));
      for (const t of shown) nodes.push({ k: "tb", i: t, label: MAP.tb[t].n });
      for (const tc of MAP.tc) {
        if (!shown.has(tc[1])) continue;
        edges.push({
          a: mapKey("sv", tc[0]), b: mapKey("tb", tc[1]),
          kind: tc[2].toLowerCase(), cls: tc[2] === "WRITES" || tc[2] === "DEFINES" ? "write" : "read",
        });
      }
      if (level >= 2) {
        // The columns themselves, on the most-shared tables only. Drawing every column of
        // forty-four tables is four hundred dots and no information — so the hint below says
        // how many tables actually got them, rather than promising columns for all of them.
        columnsFor = Math.min(12, shown.size);
        const drawnColumns = [];
        for (const t of sharedTables.slice(0, 12)) {
          for (const node of MAP.tb[t].cn) {
            nodes.push({ k: "cl", i: node, label: P.L[node], table: t });
            edges.push({ a: mapKey("tb", t), b: mapKey("cl", node), kind: "", cls: "col" });
            drawnColumns.push(node);
          }
        }

        /**
         * The last level: the FUNCTIONS that do the reading and writing.
         *
         * A service touching a table is an aggregate — true, and one step short of useful.
         * The thing that actually reads the column is a function, and until it appeared here
         * the map could never finish the sentence it started: this service, through THIS
         * function, reads that column.
         *
         * Only the functions of columns already on screen, best-connected first, capped and
         * disclosed: a column like trips.id has several hundred readers.
         */
        if (level >= 3) {
          const seenFn = new Set();
          for (const col of drawnColumns) {
            if (seenFn.size >= FUNCTIONS_TOTAL) break;
            const touching = links(col)
              .filter(function (e) {
                return (e.kind === "reads" || e.kind === "writes") && e.dir === "in"
                  && (kindOf(e.j) === "function" || kindOf(e.j) === "method");
              })
              .sort(function (a, b) { return degree(b.j) - degree(a.j); })
              .slice(0, FUNCTIONS_PER_COLUMN);
            functionsHidden += Math.max(0, links(col).filter(function (e) {
              return (e.kind === "reads" || e.kind === "writes") && e.dir === "in";
            }).length - touching.length);
            for (const e of touching) {
              if (!seenFn.has(e.j)) {
                if (seenFn.size >= FUNCTIONS_TOTAL) break;
                seenFn.add(e.j);
                nodes.push({ k: "fn", i: e.j, label: P.L[e.j] });
              }
              edges.push({
                a: mapKey("fn", e.j), b: mapKey("cl", col),
                kind: e.kind, cls: e.kind === "writes" ? "write" : "read",
              });
            }
          }
        }
      }
    }
    return { level: level, nodes: nodes, edges: edges };
  }

  function tickMap() {
    const v = mapView();
    const ids = v.nodes.map(function (n) { return mapKey(n.k, n.i); });
    for (const id of ids) {
      if (!mapPos.has(id)) mapPos.set(id, { x: (Math.cos(ids.indexOf(id)) * 200), y: 0, vx: 0, vy: 0, pinned: false });
    }
    for (let x = 0; x < ids.length; x++) {
      const A = mapPos.get(ids[x]);
      for (let y = x + 1; y < ids.length; y++) {
        const B = mapPos.get(ids[y]);
        let dx = B.x - A.x, dy = B.y - A.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = 1; dy = 1; d2 = 2; }
        const f = 26000 / d2, d = Math.sqrt(d2);
        A.vx -= dx / d * f; A.vy -= dy / d * f;
        B.vx += dx / d * f; B.vy += dy / d * f;
      }
    }
    for (const e of v.edges) {
      const A = mapPos.get(e.a), B = mapPos.get(e.b);
      if (!A || !B) continue;
      const dx = B.x - A.x, dy = B.y - A.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - 230) * 0.012;
      A.vx += dx / d * f; A.vy += dy / d * f;
      B.vx -= dx / d * f; B.vy -= dy / d * f;
    }
    for (const id of ids) {
      const p = mapPos.get(id);
      if (p.pinned) { p.vx = 0; p.vy = 0; continue; }
      p.vx -= p.x * 0.003; p.vy -= p.y * 0.003;
      p.vx *= 0.82; p.vy *= 0.82;
      p.x += p.vx; p.y += p.vy;
    }
  }

  /** Arrow markers, one per edge colour, so direction is visible without hovering. */
  function defs() {
    const d = mk("defs", {});
    for (const kind of ["http", "read", "write", "col", "hot"]) {
      const m = mk("marker", {
        id: "ar-" + kind, viewBox: "0 0 10 10", refX: "10", refY: "5",
        markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse",
      });
      m.appendChild(mk("path", { d: "M0 0L10 5L0 10z", class: "arrow a-" + kind }));
      d.appendChild(m);
    }
    return d;
  }

  /** An edge is dimmed when either end is a service the chosen environment does not run. */
  function edgeOffEnv(e) {
    if (envFilter === null) return false;
    for (const end of [e.a, e.b]) {
      if (end.slice(0, 3) !== "sv:") continue;
      if (offEnv(Number(end.slice(3)))) return true;
    }
    return false;
  }

  function drawMap() {
    const v = mapView();
    svg.innerHTML = "";
    svg.appendChild(defs());
    mapNodeEls.clear();
    mapEdgeEls = [];
    /**
     * The whole chain through the selection, not the one hop touching it.
     *
     * Clicking a service used to light only the edges with that service at one end, which
     * answers "who do I talk to" and stops there. The question a reader is actually asking is
     * where this thing sits in the flow: everything that reaches it, and everything it
     * reaches, at the level currently on screen. Both are walked, and everything off those
     * paths is dimmed rather than removed, so the shape of the estate is still visible around
     * the answer.
     */
    const down = new Set(), up = new Set();
    if (mapSel) {
      const out = new Map(), inn = new Map();
      for (const e of v.edges) {
        if (!out.has(e.a)) out.set(e.a, []);
        out.get(e.a).push(e.b);
        if (!inn.has(e.b)) inn.set(e.b, []);
        inn.get(e.b).push(e.a);
      }
      const walk = function (adj, seen) {
        const queue = [mapSel];
        seen.add(mapSel);
        while (queue.length) {
          const cur = queue.shift();
          for (const nxt of adj.get(cur) || []) {
            if (seen.has(nxt)) continue;
            seen.add(nxt);
            queue.push(nxt);
          }
        }
      };
      walk(out, down);
      walk(inn, up);
    }
    const onPath = function (a, b) {
      return (down.has(a) && down.has(b)) || (up.has(a) && up.has(b));
    };

    const gE = mk("g", {}), gL = mk("g", {}), gN = mk("g", {});
    for (const e of v.edges) {
      const A = mapPos.get(e.a), B = mapPos.get(e.b);
      if (!A || !B) continue;
      const hot = mapSel ? onPath(e.a, e.b) : false;
      // Stop the line short of the target so the arrowhead sits outside the circle rather
      // than under it — an arrow hidden by the node it points at is not a direction.
      const dx = B.x - A.x, dy = B.y - A.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      const back = (e.cls === "col" ? 6 : 20) / len;
      const line = mk("path", {
        d: "M" + A.x + " " + A.y + "L" + (B.x - dx * back) + " " + (B.y - dy * back),
        class: "ge m-" + e.cls + (hot ? " hot" : "") + (mapSel && !hot ? " faded" : "")
          + (edgeOffEnv(e) ? " offenv" : ""),
        "marker-end": "url(#ar-" + (hot ? "hot" : e.cls) + ")",
      });
      gE.appendChild(line);
      let lab = null;
      if (hot || v.level === 0) {
        lab = mk("text", { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 - 3, "text-anchor": "middle", class: "ge-lab" });
        lab.textContent = e.kind;
        gL.appendChild(lab);
      }
      mapEdgeEls.push({ a: e.a, b: e.b, path: line, label: lab, back: e.cls === "col" ? 6 : 20 });
    }
    for (const nd of v.nodes) {
      const id = mapKey(nd.k, nd.i);
      const p = mapPos.get(id);
      if (!p) continue;
      const isSv = nd.k === "sv", isCol = nd.k === "cl", isFn = nd.k === "fn";
      const meta = isSv ? MAP.sv[nd.i] : (isCol || isFn) ? null : MAP.tb[nd.i];
      /**
       * Zooming in changes the SUBJECT, so the sizes change hands.
       *
       * At the services level a service is sized by what it holds — the monolith is huge
       * because it is huge. One level down the TABLES are the subject, and keeping the
       * monolith's bulk made it sit beside its own contents as their biggest sibling: a node
       * that "contains everything else" cannot share a canvas with the things it contains.
       * Zoomed, every service is the same small anchor at the edge of its data.
       */
      const r = isSv ? (v.level >= 1 ? 9
                       : 14 + Math.min(16, Math.round(Math.log2(1 + meta.f) * 2.2)))
                     : isCol ? 4
                     : isFn ? 6
                     : 7 + Math.min(10, Math.round(Math.log2(1 + meta.c) * 1.6));
      const g2 = mk("g", {
        class: "gn" + (mapSel === id ? " sel" : "")
          + (mapSel && !down.has(id) && !up.has(id) ? " faded" : "")
          + (isSv && offEnv(nd.i) ? " offenv" : ""),
      });
      const circle = mk("circle", {
        cx: p.x, cy: p.y, r: r,
        stroke: isSv ? "var(--accent)" : isFn ? "var(--f)" : isCol ? "var(--muted)" : "var(--d)",
        fill: mapSel === id ? "var(--accent-soft)" : "var(--panel)",
      });
      g2.appendChild(circle);
      const t = mk("text", { x: p.x, y: p.y - r - 6, "text-anchor": "middle" });
      // A column's label is table.column; on a map that already shows the table, the column
      // alone is what the reader needs.
      // A column's label is table.column; on a map already showing the table, the column
      // alone is what the reader needs. A method's label is Class.method, and there the
      // class IS the useful half, so it is kept.
      t.textContent = isCol ? nd.label.slice(nd.label.lastIndexOf(".") + 1)
        : nd.label.length > 28 ? nd.label.slice(0, 27) + "…" : nd.label;
      if (isCol || isFn) t.setAttribute("class", "ge-lab");
      g2.appendChild(t);
      let sub = null;
      if (isSv && v.level === 0) {
        sub = mk("text", { x: p.x, y: p.y + r + 13, "text-anchor": "middle", class: "ge-lab" });
        sub.textContent = meta.f.toLocaleString() + " facts · " + meta.e + " routes";
        g2.appendChild(sub);
      }
      mapNodeEls.set(id, { circle: circle, text: t, sub: sub, r: r });
      const title = document.createElementNS(NS, "title");
      title.textContent = isSv
        ? meta.n + " — " + meta.f.toLocaleString() + " data facts, " + meta.e + " routes"
        : isCol ? nd.label
        : isFn ? kindOf(nd.i) + "  " + nd.label + "  ·  " + where(nd.i)
        : meta.n + " — " + meta.c + " column(s) the index knows";
      g2.appendChild(title);
      makeFocusable(g2, (isSv ? "service " : isFn ? "function " : isCol ? "column " : "table ") + nd.label,
        function () { selectMap(id, nd); }, function () { enterGraph(nd); }, id);
      g2.onpointerdown = function (ev) {
        pendingClick = { select: function () { selectMap(id, nd); },
          open: function () { enterGraph(nd); } };
        startMapDrag(ev, id);
      };
      gN.appendChild(g2);
    }
    svg.appendChild(gE); svg.appendChild(gL); svg.appendChild(gN);
    drawLegend();
    const names = ["services and the calls between them", "services and the tables they share",
                   "services, shared tables, and the columns of the " + columnsFor + " most shared",
                   "down to the functions that read and write those columns"];
    hint.textContent = v.nodes.length + " node(s)  ·  " + names[v.level]
      + (v.level >= 3 && functionsHidden
          ? "  ·  " + functionsHidden.toLocaleString() + " further function(s) not drawn" : "")
      + (quietServices ? "  ·  " + quietServices + " repo(s) with nothing indexed are not drawn" : "")
      + envNote()
      + "  ·  scroll to zoom, double-click to open";
  }


  /**
   * What the environment lens is and is not showing.
   *
   * A thin environment has two possible causes and they are opposite: it really runs little,
   * or the index does not cover what it runs. Saying which is the whole point.
   */
  function envNote() {
    if (envFilter === null) return "";
    const e = envOf(envFilter);
    if (!e) return "";
    // Which branch this reading came from, said once, here — rather than on every option.
    const others = ENVS.filter(function (x) { return x.n === e.n && x.ref !== e.ref; });
    return "  ·  " + e.n + " runs " + e.sv.length + " of the " + MAP.sv.length
      + " indexed service(s), as the " + e.ref + " branch describes it"
      + (others.length ? " (" + others.map(function (x) { return x.ref; }).join(", ")
          + " describes it differently)" : "")
      + (e.u ? "  ·  " + e.u + " app(s) across all environments come from repositories this "
             + "index does not cover, so they are on no map" : "");
  }

  const legendEl = document.getElementById("legend");
  function drawLegend() {
    if (!legendEl) return;
    legendEl.innerHTML = "";
    const items = mode === "map"
      ? [["var(--http)", "calls over HTTP"], ["var(--write)", "writes"], ["var(--read)", "reads"],
         ["var(--accent)", "selected"]]
      : [["var(--accent)", "service"], ["var(--d)", "table / column"],
         ["var(--stream)", "route"], ["var(--f)", "function"], ["var(--w)", "class"]];
    for (const it of items) {
      const w = el("span", "");
      const bar = el("i", "");
      bar.style.borderTopColor = it[0];
      if (mode !== "map") {
        bar.style.cssText = "width:9px;height:9px;border-radius:50%;border:2px solid " + it[0]
          + ";display:inline-block;margin-right:5px;vertical-align:0";
      }
      w.appendChild(bar);
      w.appendChild(document.createTextNode(it[1]));
      legendEl.appendChild(w);
    }
  }

  let mapSel = null, mapDrag = null;

  /** Back to the estate map, from wherever the canvas happens to be. */
  function toMap() {
    // Showing the map is this function's job. Leaving it to the caller meant the page booted
    // into the map with the panel still carrying its hidden attribute from the markup: the
    // map was built, laid out and drawn, into a container nobody could see.
    expEl.hidden = false;
    answerEl.hidden = true;
    mapSel = null;
    selected = null;
    if (!mapPos.size) seedMap();
    // Forget the previous baseline. Carried over from a session that drilled into functions,
    // it made the map re-open already zoomed in, under a message promising the overview.
    mapBaseW = 0;
    view = { x: -1500, y: -1500, w: 3000, h: 3000 };
    apply();
    settleMap();
    drawBar();
    drawMapDetail(null);
    say("Scroll to zoom in: shared tables appear, then their columns. Double-click to open one.");
  }

  /**
   * What a map node actually contains.
   *
   * Clicking a service used to change its outline and nothing else — the panel below still
   * showed whatever the detailed graph had last selected, which reads as "clicking does
   * nothing". A service here is a real thing with routes, tables and topics, and every one
   * of them is a link into the graph.
   */
  function drawMapDetail(nd) {
    detail.innerHTML = "";
    if (!nd) {
      detail.appendChild(el("p", "empty",
        "Click a service to see the tables it touches and the routes it serves. "
        + "Scroll to zoom in: shared tables appear, then their columns."));
      return;
    }
    const head = el("div", "exp-head");
    const left = el("div", "");
    const h = el("h3", "");
    const isSv = nd.k === "sv", isCol = nd.k === "cl";
    const isFn2 = nd.k === "fn";
    const what = isSv ? "service" : isFn2 ? kindOf(nd.i) : isCol ? "column" : "table";
    h.appendChild(el("span", "kind n-" + what, what));
    h.appendChild(document.createTextNode(
      isSv ? MAP.sv[nd.i].n : (isCol || isFn2) ? P.L[nd.i] : MAP.tb[nd.i].n));
    left.appendChild(h);
    head.appendChild(left);
    const open = el("button", "btn", "Open in the graph");
    open.type = "button";
    open.onclick = function () { enterGraph(nd); };
    const acts = el("div", "exp-acts");
    acts.appendChild(open);
    head.appendChild(acts);
    detail.appendChild(head);

    const group = function (title, count) {
      const g2 = el("div", "relgrp");
      const hd = el("h4", "");
      hd.appendChild(document.createTextNode(title));
      hd.appendChild(el("b", "", String(count)));
      g2.appendChild(hd);
      return g2;
    };
    const row = function (text, sub, onClick) {
      const b = el("button", "rel");
      b.type = "button";
      b.appendChild(el("span", "", text));
      if (sub) b.appendChild(el("span", "ev", sub));
      if (onClick) b.onclick = onClick; else b.disabled = true;
      return b;
    };

    if (isFn2) {
      detail.appendChild(el("p", "ev", where(nd.i)));
      const touches = links(nd.i).filter(function (e) {
        return e.kind === "reads" || e.kind === "writes" || e.kind === "defines";
      });
      const g3 = group("columns it touches", touches.length);
      for (const e of touches.slice(0, 20)) {
        g3.appendChild(row(P.L[e.j], e.kind + (e.where ? "  ·  " + e.where : "")));
      }
      if (touches.length > 20) g3.appendChild(el("p", "ev", "and " + (touches.length - 20) + " more"));
      detail.appendChild(g3);
      return;
    }
    if (isCol) {
      detail.appendChild(el("p", "ev",
        "Open it in the graph to see every function that reads or writes it."));
      return;
    }
    if (isSv) {
      const svc = MAP.sv[nd.i];
      const tables = MAP.tc.filter(function (t) { return t[0] === nd.i; })
        .sort(function (a, b) { return b[3] - a[3]; });
      const streams = MAP.tp.filter(function (t) { return t[0] === nd.i; });
      const calls = MAP.ca.filter(function (c) { return c[0] === nd.i; });
      const called = MAP.ca.filter(function (c) { return c[1] === nd.i; });

      const facts = el("p", "ev", svc.f.toLocaleString() + " data fact(s) · " + svc.e + " route(s)");
      detail.appendChild(facts);
      if (MAP.co && MAP.co.length) {
        const mine = MAP.co.filter(function (t) { return t.indexOf(svc.n.replace(" (shared)", "")) !== -1; });
        if (mine.length) {
          detail.appendChild(el("p", "ev",
            mine.length + " call edge(s) could not be drawn (endpoint is not a service on this map): " +
            mine.slice(0, 3).join("; ")));
        }
      }

      if (calls.length) {
        const g2 = group("calls", calls.length);
        for (const c of calls) {
          g2.appendChild(row(MAP.sv[c[1]].n, c[2] + " route(s)",
            function () { selectMap(mapKey("sv", c[1]), { k: "sv", i: c[1] }); }));
        }
        detail.appendChild(g2);
      }
      if (called.length) {
        const g2 = group("is called by", called.length);
        for (const c of called) {
          g2.appendChild(row(MAP.sv[c[0]].n, c[2] + " route(s)",
            function () { selectMap(mapKey("sv", c[0]), { k: "sv", i: c[0] }); }));
        }
        detail.appendChild(g2);
      }
      if (tables.length) {
        const g2 = group("tables it touches", tables.length);
        for (const t of tables.slice(0, 20)) {
          g2.appendChild(row(MAP.tb[t[1]].n, t[2].toLowerCase() + " · " + t[3] + " site(s)",
            function () { selectMap(mapKey("tb", t[1]), { k: "tb", i: t[1] }); }));
        }
        if (tables.length > 20) {
          g2.appendChild(el("p", "ev", "and " + (tables.length - 20) + " more"));
        }
        detail.appendChild(g2);
      }
      if (streams.length) {
        const g2 = group("topics", streams.length);
        for (const t of streams.slice(0, 12)) g2.appendChild(row(t[1], t[2]));
        if (streams.length > 12) g2.appendChild(el("p", "ev", "and " + (streams.length - 12) + " more"));
        detail.appendChild(g2);
      }
      return;
    }

    const tb = MAP.tb[nd.i];
    const svc = MAP.tc.filter(function (x) { return x[1] === nd.i; })
      .sort(function (a, b) { return b[3] - a[3]; });
    detail.appendChild(el("p", "ev", tb.c + " column(s) the index knows"));
    const g2 = group("touched by", svc.length);
    for (const x of svc) {
      g2.appendChild(row(MAP.sv[x[0]].n, x[2].toLowerCase() + " · " + x[3] + " site(s)",
        function () { selectMap(mapKey("sv", x[0]), { k: "sv", i: x[0] }); }));
    }
    detail.appendChild(g2);
  }


  function startMapDrag(ev, id) {
    ev.stopPropagation(); ev.preventDefault();
    const p = toGraph(ev), node = mapPos.get(id);
    mapDrag = { id: id, dx: node.x - p.x, dy: node.y - p.y };
    svg.setPointerCapture(ev.pointerId);
  }

  function selectMap(id, nd) {
    mapSel = id;
    // Re-fit before drawing. The layout keeps settling after the map opens, so a click a
    // second later drew the new selection against a view fitted to where the nodes USED to
    // be — the canvas went blank with the graph pushed off the bottom edge, which reads as
    // "there is no graph" rather than "the view is stale".
    fitMap();
    drawMap();
    drawMapDetail(nd);
    const isSv = nd.k === "sv";
    if (nd.k === "cl") {
      say(P.L[nd.i] + " — double-click to see every function that reads or writes it.");
      return;
    }
    if (nd.k === "fn") {
      const touches = links(nd.i).filter(function (e) {
        return e.kind === "reads" || e.kind === "writes";
      });
      say(P.L[nd.i] + "  ·  " + where(nd.i) + "  ·  touches " + touches.length
        + " column(s). Double-click to open it in the graph.");
      return;
    }
    if (isSv) {
      const s = MAP.sv[nd.i];
      const tables = MAP.tc.filter(function (t) { return t[0] === nd.i; })
        .sort(function (a, b) { return b[3] - a[3]; });
      const streams = MAP.tp.filter(function (t) { return t[0] === nd.i; });
      say(s.n + " — " + s.f.toLocaleString() + " data fact(s), " + s.e + " route(s), "
        + tables.length + " table(s)"
        + (streams.length ? ", " + streams.length + " topic(s)" : "")
        + ". Double-click to open it.");
    } else {
      const t = MAP.tb[nd.i];
      const svc = MAP.tc.filter(function (x) { return x[1] === nd.i; })
        .sort(function (a, b) { return b[3] - a[3]; })
        .map(function (x) { return MAP.sv[x[0]].n + " (" + x[2].toLowerCase() + ", " + x[3] + ")"; });
      say(t.n + " — " + t.c + " column(s), touched by " + svc.length + " service(s): "
        + svc.join(", ") + ". Double-click to open it.");
    }
  }

  /** Leave the map for the detailed graph, centred on what was double-clicked. */
  function enterGraph(nd) {
    const node = nd.k === "sv" ? MAP.sv[nd.i].node
      : (nd.k === "cl" || nd.k === "fn") ? nd.i : MAP.tb[nd.i].node;
    if (node === undefined || node < 0) { say("That is not in the detailed graph."); return; }
    mode = "graph";
    clear();
    add(node);
    selected = node;
    expand(node, 14);
    view = { x: -500, y: -300, w: 1000, h: 600 };
    settle();
    drawBar(); drawDetail(); drawList();
    say("Opened " + P.L[node] + ". Back to the map with the Map button.");
  }

  /**
   * Move what is already drawn, instead of rebuilding it.
   *
   * A full redraw per frame recreates every circle, label, path and event handler — thousands
   * of DOM nodes, thirty times over, for an animation that only changes coordinates.
   */
  function nudge() {
    for (const [id, p] of mapPos) {
      const g2 = mapNodeEls.get(id);
      if (!g2) continue;
      const c = g2.circle, t = g2.text, sub = g2.sub;
      c.setAttribute("cx", p.x); c.setAttribute("cy", p.y);
      t.setAttribute("x", p.x); t.setAttribute("y", p.y - g2.r - 6);
      if (sub) { sub.setAttribute("x", p.x); sub.setAttribute("y", p.y + g2.r + 13); }
    }
    for (const e of mapEdgeEls) {
      const A = mapPos.get(e.a), B = mapPos.get(e.b);
      if (!A || !B) continue;
      const dx = B.x - A.x, dy = B.y - A.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      const back = e.back / len;
      e.path.setAttribute("d", "M" + A.x + " " + A.y + "L" + (B.x - dx * back) + " " + (B.y - dy * back));
      if (e.label) {
        e.label.setAttribute("x", (A.x + B.x) / 2);
        e.label.setAttribute("y", (A.y + B.y) / 2 - 3);
      }
    }
  }

  function settleMap(steps) {
    if (mode !== "map") { mode = "map"; drawBar(); }
    if (anim) { cancelAnimationFrame(anim); anim = null; }
    let i = 0;
    const total = steps || (reduceMotion ? 1 : 34);
    // Settle MOST of the way synchronously and paint once, so the map is on screen
    // immediately. Animating from a random scatter meant staring at a cloud resolving for
    // several seconds before the picture existed.
    for (let k = 0; k < 90; k++) tickMap();
    fitMap();
    drawMap();
    if (reduceMotion) return;
    const step = function () {
      for (let k = 0; k < 3; k++) tickMap();
      i++;
      if (i % 8 === 0) fitMap();
      nudge();
      if (i < total) anim = requestAnimationFrame(step); else { anim = null; drawMap(); }
    };
    anim = requestAnimationFrame(step);
  }

  function fitMap() {
    const v = mapView();
    /**
     * Measured from the SERVICES, whatever level is on screen.
     *
     * Measuring the drawn node set made the baseline depend on the level, and the level
     * depend on the baseline: zooming in added tables, the tables widened the extent, the
     * wider extent made the view look more zoomed in still, and one scroll notch ratcheted
     * through two levels. The services are the estate, they are present at every level, and
     * their extent is therefore a constant of the layout rather than of the view.
     */
    const bounds = function (onlyServices) {
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      for (const nd of v.nodes) {
        if (onlyServices && nd.k !== "sv") continue;
        const p = mapPos.get(mapKey(nd.k, nd.i));
        if (!p) continue;
        a = Math.min(a, p.x); b = Math.min(b, p.y);
        c = Math.max(c, p.x); d = Math.max(d, p.y);
      }
      return { x0: a, y0: b, x1: c, y1: d };
    };
    // Services first, because their extent does not move when the level changes. If a filter
    // leaves none on screen, fall back to whatever IS drawn — a fit that silently does
    // nothing while content sits off-screen is worse than one measured from the wrong set.
    let bb = bounds(true);
    if (!isFinite(bb.x0)) bb = bounds(false);
    if (!isFinite(bb.x0)) return;
    const x0 = bb.x0, y0 = bb.y0, x1 = bb.x1, y1 = bb.y1;
    const pad = 110;
    const w = Math.max(360, x1 - x0 + pad * 2);
    const h = Math.max(420, y1 - y0 + pad * 2);
    /**
     * The estate's extent and the reader's viewport are two different things.
     *
     * mapBaseW is a property of the LAYOUT — how wide the whole estate is — so it tracks
     * the layout as it settles, zoomed in or not. The view is only moved when the reader has
     * not zoomed in, because refitting under them would undo the zoom. Updating both together
     * made the ratio snap back to 1 after every refit, so zooming never reached the tables.
     */
    const zoomedIn = mapBaseW > 0 && view.w <= mapBaseW * ZOOM_TABLES;
    mapBaseW = w;
    if (zoomedIn) return;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    view = { x: cx - w / 2, y: cy - h / 2, w: w, h: h };
    apply();
  }

  // ── interaction ───────────────────────────────────────────────────────────────────
  let drag = null, pan = null;
  function toGraph(ev) {
    const r = svg.getBoundingClientRect();
    return {
      x: view.x + (ev.clientX - r.left) / r.width * view.w,
      y: view.y + (ev.clientY - r.top) / r.height * view.h
    };
  }
  function startDrag(ev, id) {
    ev.stopPropagation(); ev.preventDefault();
    const p = toGraph(ev), node = live.get(id);
    drag = { id: id, dx: node.x - p.x, dy: node.y - p.y };
    svg.setPointerCapture(ev.pointerId);
  }
  svg.onpointerdown = function (ev) {
    if (drag) return;
    pressedAt = { x: ev.clientX, y: ev.clientY };
    movedPointer = false;
    pan = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y };
    svg.classList.add("dragging");
    svg.setPointerCapture(ev.pointerId);
  };
  svg.onpointermove = function (ev) {
    if (pressedAt) {
      const far = Math.abs(ev.clientX - pressedAt.x) + Math.abs(ev.clientY - pressedAt.y) > 4;
      if (far) movedPointer = true;
    }
    if (mapDrag) {
      const p = toGraph(ev), node = mapPos.get(mapDrag.id);
      node.x = p.x + mapDrag.dx; node.y = p.y + mapDrag.dy; node.pinned = true;
      node.vx = 0; node.vy = 0;
      drawMap();
      return;
    }
    if (drag) {
      const p = toGraph(ev), node = live.get(drag.id);
      // Dragging pins the node: a person moving something means it to stay there.
      node.x = p.x + drag.dx; node.y = p.y + drag.dy; node.pinned = true;
      node.vx = 0; node.vy = 0;
      draw();
      return;
    }
    if (pan) {
      const r = svg.getBoundingClientRect();
      view.x = pan.vx - (ev.clientX - pan.x) / r.width * view.w;
      view.y = pan.vy - (ev.clientY - pan.y) / r.height * view.h;
      apply();
    }
  };
  /**
   * Whether the pointer actually MOVED between press and release.
   *
   * Not whether a drag was in progress: a pan begins on every background press, so a flag set
   * from that was true for every click and nothing could be deselected at all — the opposite
   * of the bug it replaced. Distance is the only thing that separates a click from a drag.
   */
  let movedPointer = false;
  let pressedAt = null;
  /** What the press began on — the click, if the pointer never travels, belongs to it. */
  let pendingClick = null;
  svg.onpointerup = function () {
    drag = null; mapDrag = null; pan = null;
    svg.classList.remove("dragging");
  };
  svg.onpointercancel = svg.onpointerup;
  /**
   * EVERY click lands here, including the ones that began on a node.
   *
   * Grabbing pointer capture on pointerdown (for dragging) retargets the whole gesture —
   * click included — to the svg, so a node's own onclick NEVER fires on a real mouse. The
   * synthetic tests called the handlers directly and sailed past it, which is exactly the
   * stub-shaped blindness they existed to prevent. The node handlers now only RECORD what was
   * pressed; this one decides what the gesture meant: moved = a drag, detail 2 = open or
   * expand, otherwise select — and nothing pressed means the background, which clears.
   */
  svg.onclick = function (ev) {
    pressedAt = null;
    const pending = pendingClick;
    pendingClick = null;
    if (movedPointer) { movedPointer = false; return; }
    if (pending) {
      if (ev.detail >= 2) pending.open();
      else pending.select();
      return;
    }
    if (mode === "map") { mapSel = null; drawMap(); drawMapDetail(null); return; }
    select(null);
  };
  svg.onwheel = function (ev) {
    ev.preventDefault();
    const p = toGraph(ev);
    const f = ev.deltaY > 0 ? 1.12 : 0.89;
    view.x = p.x - (p.x - view.x) * f;
    view.y = p.y - (p.y - view.y) * f;
    view.w *= f; view.h *= f;
    apply();
    // On the map the zoom level decides what is drawn, so zooming has to redraw.
    if (mode === "map") { settleMap(18); }
  };

  function where(i) {
    const f = fileOf(i), r = repoOf(i);
    if (!r) return "";
    return r + (f ? "/" + f + (P.N[i] ? ":" + P.N[i] : "") : "");
  }
  function kindPill(i) { return el("span", "kind n-" + kindOf(i), kindOf(i)); }

  function grow(id) {
    const r = expand(id);
    settle();
    say(r.added
      ? "Added " + r.added + " neighbour(s) of " + P.L[id]
        + (r.skipped ? "; " + r.skipped + " more not shown - select it and use Expand again" : "")
      : "Everything " + P.L[id] + " connects to is already on the canvas.");
  }

  function select(id) {
    // "Show all" belongs to the node it was pressed on. Keyed by edge kind alone and reset
    // only by Clear, it followed the reader to every node afterwards and silently expanded
    // groups nobody asked to see.
    if (selected !== id) expanded = {};
    selected = id;
    draw();
    drawDetail();
    // The bar narrates the selection — Path from <name>, Expand enabled — so a selection
    // change without a bar redraw leaves it describing the previous click.
    drawBar();
    drawHits(search(q.value));
  }

  function focusOnly(i) {
    clear(); add(i); selected = i;
    expand(i, 10);
    settle();
    drawDetail(); drawHits(search(q.value));
  }

  // ── the questions, which are the MCP tools asked of the page ──────────────────────
  const VERB = {
    calls: ["calls", "is called by"], reads: ["reads", "is read by"],
    writes: ["writes", "is written by"], defines: ["defines", "is defined by"],
    handles: ["handled by", "handles"], requests: ["requests", "is requested by"],
    serves: ["serves", "served by"], produces: ["produces", "produced by"],
    consumes: ["consumes", "consumed by"], mirrors: ["mirrors", "is mirrored by"],
    implements: ["implements", "is implemented by"], contains: ["contains", "is in"],
    imports: ["imports", "is imported by"]
  };

  let note = "";
  function say(s) { note = s; drawBar(); }

  /** Everything that would feel a change to this node, two hops out, services highlighted. */
  function blastRadius(i) {
    // The REACH is computed in full - every service that would feel the change is counted -
    // and only the DRAWING is budgeted. Counting what is drawn would understate the answer.
    const seen = new Set([i]);
    let frontier = [i];
    const services = new Set();
    const reached = [];
    for (let hop = 0; hop < 2; hop++) {
      const next = [];
      for (const cur of frontier) {
        for (const e of links(cur)) {
          if (e.kind === "contains") continue;
          if (repoOf(e.j)) services.add(repoOf(e.j));
          if (seen.has(e.j)) continue;
          seen.add(e.j); next.push(e.j); reached.push({ j: e.j, from: cur });
        }
      }
      frontier = next;
    }
    reached.sort(function (a, b) { return degree(b.j) - degree(a.j); });
    let drawn = 0;
    for (const r of reached) { if (add(r.j, r.from)) drawn++; }
    settle();
    say("Changing " + P.L[i] + " would be felt in " + services.size + " service(s): "
      + [...services].sort().join(", ") + ". " + reached.length
      + " node(s) are within two hops"
      + (drawn < reached.length
          ? "; the " + drawn + " most-connected are drawn - use the command line for the full list"
          : ", all drawn") + ".");
  }

  /** Who calls this, transitively, up to three hops - the callers question. */
  function callersOf(i) {
    const seen = new Set([i]);
    let frontier = [i], found = 0, drawn = 0;
    for (let hop = 0; hop < 3; hop++) {
      const next = [];
      for (const cur of frontier) {
        for (const e of links(cur)) {
          if (e.dir !== "in" || e.kind !== "calls" || seen.has(e.j)) continue;
          seen.add(e.j); next.push(e.j); found++;
          if (add(e.j, cur)) drawn++;
        }
      }
      frontier = next;
    }
    settle();
    say(found
      ? found + " caller(s) of " + P.L[i] + ", up to three hops out."
        + (drawn < found ? " The canvas is full, so " + drawn + " are drawn." : "")
      : "Nothing in the index calls " + P.L[i] + ". That is NOT proof it is dead - an "
        + "unresolved call breaks the chain, and the page below says how many there are.");
  }

  /** Every column this function touches, and the tables they belong to. */
  function dataOf(i) {
    // A class or a service holds no column itself - its METHODS do. Asking a class what data
    // it touches and being told "none" is true of the node and false of the thing.
    const holders = [i];
    const k = kindOf(i);
    if (k === "class" || k === "service") {
      for (const e of links(i)) if (e.kind === "contains" && e.dir === "out") holders.push(e.j);
    }
    const cols = new Set();
    for (const h of holders) {
      for (const e of links(h)) {
        if (e.kind !== "reads" && e.kind !== "writes" && e.kind !== "defines") continue;
        if (kindOf(e.j) !== "column" && kindOf(e.j) !== "table") continue;
        cols.add(e.j);
        if (h !== i) add(h, i);
        add(e.j, h);
        const t = tblOf.get(P.L[e.j].slice(0, P.L[e.j].lastIndexOf(".")));
        if (t !== undefined) add(t, e.j);
      }
    }
    settle();
    say(cols.size
      ? P.L[i] + " touches " + cols.size + " column(s)"
        + (holders.length > 1 ? " through " + (holders.length - 1) + " of its own functions" : "")
        + (live.size >= BUDGET ? "; the canvas is full, so not all are drawn" : "") + "."
      : P.L[i] + " touches no column the index could see.");
  }

  let pathStart = null;
  function pathTo(i) {
    if (pathStart === null || pathStart === i) { pathStart = i; say("Path start: " + P.L[i] + ". Now pick the other end and press Path again."); drawBar(); return; }
    const chain = findPath(pathStart, i);
    if (!chain) {
      say("No chain of six hops or fewer connects " + P.L[pathStart] + " to " + P.L[i]
        + ", going through real relationships only.");
      pathStart = null; drawBar(); return;
    }
    add(pathStart);
    for (const step of chain) { add(step.from); add(step.to, step.from); }
    settle();
    say(P.L[pathStart] + " to " + P.L[i] + ": " + chain.length + " hop(s) - "
      + chain.map(function (s) {
          const v = VERB[s.e.kind] || [s.e.kind, s.e.kind];
          return P.L[s.from] + " " + (s.e.dir === "out" ? v[0] : v[1]) + " " + P.L[s.to];
        }).join("; "));
    pathStart = null;
  }

  // ── the toolbar, the hit list and the detail panel ────────────────────────────────
  const EDGE_KINDS = ["calls", "reads", "writes", "handles", "requests", "produces",
    "consumes", "serves", "defines", "implements", "mirrors", "contains"];

  function btn(label, title, fn, on, enabled) {
    const b = el("button", "btn" + (on ? " on" : ""), label);
    b.type = "button";
    b.title = title || label;
    b.onclick = fn;
    // A button that quietly does nothing is worse than one that is visibly unavailable —
    // these six did exactly that whenever no node was selected, which is always, on the map.
    if (enabled === false) {
      b.disabled = true;
      b.title = title + " — select a node first";
    }
    return b;
  }

  function drawBar() {
    bar.innerHTML = "";
    const has = selected !== null;
    bar.appendChild(btn("Map", "The estate: services, the tables they share, and what flows between",
      toMap, mode === "map"));

    // The environment lens, in map mode only: the other layers are identical in every
    // environment and the control would do nothing. A select rather than chips — an estate
    // can have a dozen environments and a dozen chips is a wall, not a control.
    if (mode === "map" && ENVS.length) {
      bar.appendChild(el("span", "sep"));
      // Named for what it DOES, not for what it is. "Running in" was a label only someone
      // who had read the deployment layer could decode; a control that needs explaining is
      // the wrong control.
      const envLbl = el("span", "lbl", "Environment");
      envLbl.title = "Pick one to dim everything that does not run there.";
      bar.appendChild(envLbl);
      const sel = el("select", "envsel");
      sel.title = "Pick an environment and the services it does not run are dimmed, as that "
        + "branch of the deployment repository describes it. Nothing is hidden.";
      const anywhere = document.createElement("option");
      anywhere.value = "";
      anywhere.textContent = "show everything";
      sel.appendChild(anywhere);
      // One entry per ENVIRONMENT, not per environment-and-branch.
      //
      // Several branches of a deploy repository each describe every environment, so the rows
      // arrive as a cross product and the menu read "gcp-dev @ argo-master", "gcp-dev @
      // argo-dev", "gcp-production @ argo-dev" — as if those were six more environments than
      // exist. They are one environment described twice. The reader picks a place things run;
      // which branch the description was read from is not a choice they can make sense of,
      // and on an estate with one deploy branch it is noise on every row. Where the branches
      // disagree, the detail panel says so.
      for (const e of ENVS) {
        if (!e.p) continue;
        const o = document.createElement("option");
        o.value = e.n + "@" + e.ref;
        o.textContent = e.n;
        if (envFilter === o.value) o.selected = true;
        sel.appendChild(o);
      }
      sel.onchange = function () {
        envFilter = sel.value || null;
        drawBar();
        drawMap();
      };
      bar.appendChild(sel);
    }

    /**
     * Only controls that can DO something in this mode.
     *
     * The map showed Path, Expand, Remove and "back to the answer" — all of which act on the
     * diagram's selection, which the map does not have. Five buttons that silently did
     * nothing taught the reader that buttons here do nothing.
     */
    if (mode === "map") {
      bar.appendChild(el("span", "sep"));
      bar.appendChild(btn("Reset view", "Fit the whole estate on screen again", function () {
        mapSel = null;
        mapBaseW = 0;
        settleMap(20);
        drawMapDetail(null);
      }));
      return;
    }

    bar.appendChild(btn("← back to the answer", "Leave the diagram and read the answer again",
      function () { if (selected !== null) openAnswer(selected); else showAsk(); }));
    bar.appendChild(el("span", "sep"));
    // The label narrates the two-step flow: it names the armed start, then names the press
    // that finishes it. "Path from here / Path to here" assumed the reader already knew the
    // dance; a button that teaches its own next step does not need explaining.
    bar.appendChild(btn(
      pathStart === null
        ? (has ? "Path from " + (P.L[selected] || "here") : "Path (select a node first)")
        : (has ? "Path to " + (P.L[selected] || "here") : "Path: now select the other end"),
      "Select a node, press this, select the destination, press again: the shortest chain of " +
      "real relationships between the two is drawn and everything else dims",
      function () { if (has) pathTo(selected); }, pathStart !== null, has));
    bar.appendChild(btn("Expand", "Pull in this node's neighbours",
      function () { if (has) grow(selected); }, false, has));
    bar.appendChild(btn("Expand all", "One more hop from everything on the canvas",
      function () {
        const ids = [...live.keys()];
        const before = live.size;
        let added = 0;
        for (const id of ids) added += expand(id, 6).added;
        settle();
        say(live.size >= BUDGET
          ? "Added " + added + " node(s). The canvas is full at " + BUDGET
            + " - remove something, or narrow the question."
          : added ? "Added " + added + " node(s), one hop from everything already here."
                  : "Nothing new within one hop.");
      }));
    bar.appendChild(btn("Remove", "Take the selected node off the canvas",
      function () { if (has) { live.delete(selected); selected = null; settle(20); drawDetail(); } },
      false, has));
    bar.appendChild(btn("Clear", "Empty the canvas and go back to the map", function () {
      clear();
      pathStart = null;
      toMap();
    }));
    // Eleven edge-kind chips, permanently on screen, were a filter nobody opened the page
    // to use. Behind one control they are still there for whoever wants them.
    const hiddenCount = hiddenKinds.size;
    const filters = el("details", "filters");
    const sum = el("summary", null,
      hiddenCount ? "Edges  (" + hiddenCount + " hidden)" : "Edges");
    filters.appendChild(sum);
    for (const k of EDGE_KINDS) {
      const on = !hiddenKinds.has(k);
      const c = el("button", "chip" + (on ? "" : " off"));
      c.type = "button";
      const dot = el("span", "legend-dot");
      dot.style.borderColor = k === "contains" ? "var(--muted)" : "var(--accent)";
      c.appendChild(dot);
      c.appendChild(document.createTextNode(k));
      c.title = on ? "Hide " + k + " edges" : "Show " + k + " edges";
      c.onclick = function () {
        if (hiddenKinds.has(k)) hiddenKinds.delete(k); else hiddenKinds.add(k);
        settle(20); drawBar();
      };
      filters.appendChild(c);
    }
    bar.appendChild(el("span", "sep"));
    bar.appendChild(filters);
    if (note) {
      const p = el("p", "note", note);
      p.style.cssText = "flex-basis:100%;margin:6px 0 0;font-size:12.5px";
      bar.appendChild(p);
    }
  }

  // ── the answer ────────────────────────────────────────────────────────────────────
  //
  // One thing, explained. Everything a reader would have had to press a button for is
  // computed when the page opens it, because a button that needs explaining is the wrong
  // control and a disabled one is worse — every "Ask" button on the old toolbar acted on a
  // selection the opening view could not make, so none of them ever did anything.
  const askEl = document.getElementById("ask");
  const answerEl = document.getElementById("answer");
  const expEl = document.getElementById("exp");

  /**
   * What a change here would reach, as services rather than as nodes.
   *
   * DIRECT and INDIRECT are kept apart because they are different claims. A service that
   * reads this column feels a change to it; a service two hops away feels it only through
   * whatever sits in between, and counting the two together produced rows like
   * "CALLS 63 places" against a database column, which is not a thing that can happen.
   */
  function reach(i) {
    const container = kindOf(i) === "table" || kindOf(i) === "class";
    // A service is reached through its ROUTES, not through its two thousand symbols. Walking
    // all of them would be slow and would still miss the thing that matters, which is who
    // calls it; walking only the endpoints finds exactly that.
    const isService = kindOf(i) === "service";
    const direct = new Map();
    const seen = new Set([i]);
    const first = [];
    // Hop one: the real relationships, plus a descent into a container's own parts, whose
    // edges are the container's edges.
    const take = function (from) {
      for (const e of links(from)) {
        if (e.kind === "contains") {
          const descend = from === i
            && (container || (isService && kindOf(e.j) === "endpoint"));
          if (descend && !seen.has(e.j)) { seen.add(e.j); first.push(e.j); }
          continue;
        }
        const r = repoOf(e.j);
        if (r) {
          const cur = direct.get(r) || new Map();
          cur.set(e.kind, (cur.get(e.kind) || 0) + 1);
          direct.set(r, cur);
        }
        if (!seen.has(e.j)) { seen.add(e.j); first.push(e.j); }
      }
    };
    take(i);
    for (const j of [...first]) if (container || isService) take(j);

    // Hop two: which further services are reachable at all. Counted as a number of services,
    // never as a number of "places", because a place two hops away is not a place this
    // changes.
    const indirect = new Set();
    for (const j of first) {
      for (const e of links(j)) {
        if (e.kind === "contains" || seen.has(e.j)) continue;
        const r = repoOf(e.j);
        if (r && !direct.has(r)) indirect.add(r);
      }
    }
    return { direct: direct, indirect: indirect };
  }

  /** The strongest relationship in a set, which is the one that decides how loudly it breaks. */
  const RANK = ["writes", "defines", "filters", "joins", "projects", "star", "calls", "serves"];
  function strongest(kinds) {
    const all = [...kinds];
    for (const k of RANK) for (const got of all) if (got.toLowerCase().indexOf(k) >= 0) return got;
    return all[0] || "";
  }

  function row(label, tag, sub, onClick, hard) {
    const r = el("div", "a-row");
    r.appendChild(el("span", "nm", label));
    if (tag) {
      const t = el("span", "tag" + (hard ? " hard" : ""), tag);
      r.appendChild(t);
    }
    if (sub) r.appendChild(el("span", "sub", sub));
    if (onClick) { r.onclick = onClick; r.tabIndex = 0;
      r.onkeydown = function (ev) { if (ev.key === "Enter") onClick(); }; }
    else r.style.cursor = "default";
    return r;
  }

  function section(title, rows, moreText) {
    if (!rows.length) return null;
    const s = el("div", "a-sec");
    s.appendChild(el("h3", null, title));
    const box = el("div", "a-rows");
    for (const r of rows) box.appendChild(r);
    if (moreText) box.appendChild(el("div", "a-more", moreText));
    s.appendChild(box);
    return s;
  }

  function openAnswer(i) {
    selected = i;
    askEl.hidden = true;
    expEl.hidden = true;
    answerEl.hidden = false;
    answerEl.innerHTML = "";

    const back = el("button", "a-back", "←  ask something else");
    back.type = "button";
    back.onclick = showAsk;
    answerEl.appendChild(back);

    const head = el("div", "a-head");
    head.appendChild(el("span", "a-name", P.L[i]));
    head.appendChild(el("span", "a-kind", kindOf(i)));
    const w = where(i);
    if (w) head.appendChild(el("span", "a-where", w + (refOf(i) ? "  ·  " + refOf(i) : "")));
    answerEl.appendChild(head);

    // The headline: what happens if you change it. Said in a sentence, before any list.
    /**
     * What somebody KNOWS about this, before anything the code says about it.
     *
     * A reader who misses this makes a change that looks right and breaks a rule nobody wrote
     * down, so it goes above the lede rather than in a panel further down.
     */
    for (const n of (P.nt || [])) {
      if (n.i !== i) continue;
      const box = el("div", "known");
      box.appendChild(el("h4", null, "What the team knows"));
      box.appendChild(el("p", null, n.note));
      const who = [n.tags && n.tags.length ? n.tags.join(", ") : "", n.by || "", n.source || ""]
        .filter(Boolean).join("  ·  ");
      if (who) box.appendChild(el("div", "who", who));
      answerEl.appendChild(box);
    }

    const r = reach(i);
    // A service does not "feel" its own change — saying so put the thing you asked about at
    // the top of the list of things it affects, which answers nothing.
    if (kindOf(i) === "service") r.direct.delete(P.L[i]);
    const total = function (m) { let t = 0; for (const v of m.values()) t += v; return t; };
    const svcRows = [...r.direct.entries()]
      .sort(function (a, b) { return total(b[1]) - total(a[1]); })
      .map(function (e) {
        // Every relationship it has, strongest first — "writes 12 · reads 3,936" says what a
        // single tag and a single number could not, and nothing has to be decoded.
        const kinds = [...e[1].entries()].sort(function (a, b) {
          return RANK.indexOf(a[0].toLowerCase()) - RANK.indexOf(b[0].toLowerCase());
        });
        const k = strongest(e[1].keys());
        const j = svcOf.get(e[0]);
        return row(e[0], k, kinds.map(function (x) {
          return x[0] + " " + x[1].toLocaleString();
        }).join("  ·  "), j === undefined ? null : function () { openAnswer(j); },
          /write|define/i.test(k));
      });

    const lede = el("p", "a-lede");
    if (svcRows.length) {
      // For a SERVICE these are the services it shares tables and routes with, which is
      // coupling in both directions — saying they "would feel a change to it" claims a
      // direction the graph does not establish.
      const svc = kindOf(i) === "service";
      lede.appendChild(document.createTextNode(svc ? "This service is coupled to " : "Change this and "));
      lede.appendChild(el("b", null, svcRows.length
        + (svc ? " other service" : " service") + (svcRows.length === 1 ? "" : "s")));
      lede.appendChild(document.createTextNode(svc
        ? ", through the tables they share and the routes they call."
        : " would feel it directly"
          + (r.indirect.size
              ? ", and " + r.indirect.size + " more through the code that uses it."
              : ".")));
    } else {
      lede.appendChild(document.createTextNode(
        "Nothing indexed depends on this. That is not the same as nothing using it — it may "
        + "live in a repository or a branch this index does not cover."));
    }
    answerEl.appendChild(lede);

    const who = section(kindOf(i) === "service" ? "Coupled to" : "Who would feel it", svcRows);
    if (who) answerEl.appendChild(who);

    // One row per THING, not per statement. A function that reads a column on six lines of
    // two branches was six rows that looked identical; what a reader wants is the function,
    // once, with how many places and which branches.
    const group = function (list) {
      const by = new Map();
      for (const e of list) {
        const key = e.label + "\u0000" + e.kind;
        const g = by.get(key) || { label: e.label, kind: e.kind, n: 0, refs: new Set(), at: e.at, j: e.j };
        g.n++;
        if (e.ref) g.refs.add(e.ref);
        by.set(key, g);
      }
      return [...by.values()].sort(function (a, b) {
        return RANK.indexOf(a.kind.toLowerCase()) - RANK.indexOf(b.kind.toLowerCase()) || b.n - a.n;
      });
    };

    const ins = [], outs = [], parts = [];
    for (const e of links(i)) {
      const isPart = e.kind === "contains";
      // When the other end is a SERVICE its name is already the headline, so the FILE is the
      // information; otherwise the thing's own name is.
      const toService = kindOf(e.j) === "service" && !!e.where;
      const item = {
        j: e.j, kind: isPart ? "" : e.kind,
        label: toService ? (e.where || "").replace(/:\d+$/, "") : P.L[e.j],
        at: e.where || where(e.j) || "",
        ref: isPart ? "" : refOf(e.j),
      };
      if (isPart) parts.push(item); else if (e.dir === "out") outs.push(item); else ins.push(item);
    }

    const CAP = 14;
    const rowsOf = function (list) {
      return group(list).map(function (gp) {
        const refs = [...gp.refs].sort();
        const sub = (gp.n > 1 ? gp.n + " places" : gp.at)
          + (refs.length ? "  ·  " + refs.join(", ") : "");
        return row(gp.label, gp.kind, sub,
          (function (j) { return function () { openAnswer(j); }; })(gp.j),
          /write|define/i.test(gp.kind));
      });
    };
    const sect = function (title, list) {
      const all = rowsOf(list);
      if (!all.length) return null;
      return section(title + "  (" + all.length + ")", all.slice(0, CAP),
        all.length > CAP ? all.length - CAP + " more, not shown" : "");
    };

    /**
     * The FUNCTIONS that touch this thing — by name, not by file and line.
     *
     * A table's readers hang off its COLUMNS, not off the table, so a table's page could show
     * services and a list of file:line sites and never once name a function. Nobody remembers
     * code by line number; they remember the handler name. Descend one step into
     * the columns, collect the callables on the other side, and name them.
     *
     * For a service, the same section answers a different question — what it contains — so it
     * is built from what the service holds rather than from what it reads.
     */
    const CALLABLE_KINDS = { "function": 1, "method": 1 };
    const touchers = function () {
      const by = Object.create(null);
      const note = function (j, via) {
        if (!CALLABLE_KINDS[kindOf(j)]) return;
        const k = P.L[j] + "|" + (repoOf(j) || "");
        const got = by[k] || (by[k] = { j: j, n: 0, kinds: Object.create(null), via: Object.create(null) });
        got.n++;
        got.kinds[via] = 1;
      };
      if (kindOf(i) === "service") {
        for (const e of links(i)) if (e.kind === "contains") note(e.j, "in it");
      } else {
        // Descending into what a node CONTAINS is right for a table — its readers hang off
        // its columns — and wrong for a class, where it pulls every caller of every method
        // into one 3,000-row list that answers nothing. Containers of data descend; code
        // symbols answer with their own direct relationships.
        const descend = kindOf(i) === "table" || kindOf(i) === "column" || kindOf(i) === "topic";
        for (const e of links(i)) {
          if (e.kind === "contains" && descend) { for (const e2 of links(e.j)) note(e2.j, e2.kind); }
          else if (e.kind !== "contains") note(e.j, e.kind);
        }
      }
      return Object.keys(by).map(function (k) { return by[k]; })
        .sort(function (a, b) { return b.n - a.n; });
    };
    const fnRows = touchers().map(function (t) {
      const kinds = Object.keys(t.kinds).join(", ");
      return row(P.L[t.j], kinds, (repoOf(t.j) || "") + "  ·  " + t.n
        + (t.n === 1 ? " place" : " places"),
        (function (j) { return function () { openAnswer(j); }; })(t.j),
        /write|define/.test(kinds));
    });
    /**
     * What a service holds, by kind, before any list of it.
     *
     * "674 functions" is a list; "674 functions, 71 classes, 12 enums" is an answer to what
     * this service IS. The breakdown goes above the names so the shape is read first.
     */
    if (kindOf(i) === "service") {
      const byKind = Object.create(null);
      for (const e of links(i)) {
        if (e.kind !== "contains") continue;
        const k = kindOf(e.j);
        byKind[k] = (byKind[k] || 0) + 1;
      }
      const parts2 = Object.keys(byKind)
        .filter(function (k) { return k !== "param" && k !== "binding"; })
        .sort(function (a, b) { return byKind[b] - byKind[a]; })
        .map(function (k) {
          const n = byKind[k];
          // "classs". A word ending in s, x or z takes -es, not -s.
          const plural = /[sxz]$/.test(k) ? k + "es" : k + "s";
          return n.toLocaleString() + " " + (n === 1 ? k : plural);
        });
      if (parts2.length) {
        const p2 = el("p", "a-lede", "It holds " + parts2.join(" · ") + ".");
        answerEl.appendChild(p2);
      }
    }

    const fnSection = fnRows.length
      ? section((kindOf(i) === "service" ? "Functions it contains" : "Functions that touch it")
          + "  (" + fnRows.length + ")", fnRows.slice(0, CAP),
          fnRows.length > CAP ? fnRows.length - CAP + " more — search for one by name" : "")
      : null;

    // A service "contains" every symbol in its repository — two thousand rows that answer
    // nothing. What it USES and what USES it are the questions; its parts are reached by
    // searching for one.
    const secs2 = [fnSection, sect("It uses", outs), sect("Used by", ins),
      kindOf(i) === "service" ? null : sect("What it contains", parts)];
    for (const sc of secs2) if (sc) answerEl.appendChild(sc);

    const acts = el("div", "a-act");
    const diagram = el("button", null, "See it as a diagram");
    diagram.type = "button";
    diagram.onclick = function () {
      answerEl.hidden = true;
      expEl.hidden = false;
      clear();
      add(i);
      expand(i, 10);
      selected = i;
      settle();
      drawDetail();
      drawBar();
      say("Double-click a node to pull in its neighbours. Clear goes back to the map.");
    };
    acts.appendChild(diagram);
    const copy = el("button", null, "Copy the command line for this");
    copy.type = "button";
    copy.onclick = function () {
      const k = kindOf(i);
      const cmd = k === "table" || k === "column" ? "strata affects " + P.L[i]
        : k === "service" ? "strata endpoints --repo " + P.L[i]
        : "strata callers " + P.L[i];
      navigator.clipboard.writeText(cmd).then(function () {
        copy.textContent = "copied: " + cmd;
      }, function () { copy.textContent = cmd; });
    };
    acts.appendChild(copy);
    answerEl.appendChild(acts);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function showAsk() {
    // The search bar is always on the page now, so "ask something else" means: put the graph
    // back and move the cursor to the box. It never leaves the reader on a blank screen.
    answerEl.hidden = true;
    askEl.hidden = false;
    askEl.classList.add("compact");
    if (expEl.hidden) toMap();
    expEl.hidden = false;
    q.focus();
    q.select();
  }

  function drawHits(res) {
    const rows = res.rows;
    hits.innerHTML = "";
    if (!rows.length) {
      if (q.value.trim()) {
        hits.appendChild(el("p", "empty",
          "Nothing matches that on the branches indexed. Try part of the name — a column "
          + "without its table, or a service without its prefix."));
      }
      return;
    }
    for (const row of rows) {
      const b = el("button", "hit");
      b.type = "button";
      if (live.has(row.i)) b.setAttribute("aria-current", "true");
      const nm = el("span", "nm");
      nm.appendChild(kindPill(row.i));
      nm.appendChild(document.createTextNode(P.L[row.i]));
      b.appendChild(nm);
      // The pill already says what kind it is; repeating it as the subtitle was the same
      // word twice on every row.
      const extra = row.refs.length > 1 ? "  -  " + row.refs.length + " branches" : "";
      const w2 = where(row.i);
      if (w2 || extra) b.appendChild(el("span", "sub", w2 + extra));
      b.onclick = (function (j) { return function () { openAnswer(j); }; })(row.i);
      hits.appendChild(b);
    }
    if (res.total > rows.length) {
      hits.appendChild(el("p", "ev", "showing " + rows.length + " of "
        + res.total.toLocaleString() + " matches - narrow the search to see the rest"));
    }
  }

  let expanded = {};
  function drawDetail() {
    detail.innerHTML = "";
    if (selected === null) {
      detail.appendChild(el("p", "empty",
        "Pick a node on the canvas to see what it touches, with the file and line each "
        + "relationship was read from."));
      return;
    }
    const head = el("div", "exp-head");
    const left = el("div", "");
    const h = el("h3", "");
    h.appendChild(kindPill(selected));
    h.appendChild(document.createTextNode(P.L[selected]));
    left.appendChild(h);
    const w = where(selected);
    if (w) left.appendChild(el("div", "where", w + (refOf(selected) ? "  -  " + refOf(selected) : "")));
    head.appendChild(left);
    detail.appendChild(head);

    const all = links(selected);
    const groups = new Map();
    for (const e of all) {
      const key = e.dir + "|" + e.kind;
      let g = groups.get(key); if (!g) groups.set(key, g = []);
      g.push(e);
    }
    if (!groups.size) {
      detail.appendChild(el("p", "empty", "Nothing in the index links to this, on the branches indexed."));
      return;
    }
    const order = [...groups.keys()].sort(function (a, b) {
      const w2 = function (k) { return k.indexOf("contains") >= 0 ? 1 : 0; };
      return w2(a) - w2(b) || groups.get(b).length - groups.get(a).length;
    });
    for (const key of order) {
      const g = groups.get(key);
      const parts = key.split("|"), dir = parts[0], kind = parts[1];
      const v = VERB[kind] || [kind, kind];
      const grp = el("div", "relgrp");
      // One row per THING, with how many places. Eleven rows all reading "pidge_backend"
      // and differing only in a path were the reader doing the grouping by eye — and the
      // count in the heading has to be the number of ROWS, or it contradicts the list.
      const byTarget = new Map();
      for (const e of g) {
        const cur = byTarget.get(e.j) || { j: e.j, n: 0, where: e.where || where(e.j) };
        cur.n++;
        byTarget.set(e.j, cur);
      }
      const uniq = [...byTarget.values()]
        .sort(function (a, b) { return b.n - a.n || degree(b.j) - degree(a.j); });
      const hd = el("h4", "");
      hd.appendChild(document.createTextNode(dir === "out" ? v[0] : v[1]));
      hd.appendChild(el("b", "", String(uniq.length)));
      grp.appendChild(hd);
      const cap = expanded[key] ? uniq.length : Math.min(uniq.length, 10);
      for (let x = 0; x < cap; x++) {
        const e = uniq[x];
        const b = el("button", "rel");
        b.type = "button";
        const line = el("span", "");
        line.appendChild(kindPill(e.j));
        line.appendChild(document.createTextNode(P.L[e.j]));
        if (live.has(e.j)) line.appendChild(el("span", "ev", " on the canvas"));
        b.appendChild(line);
        const ev = (e.n > 1 ? e.n + " places  ·  " : "") + (e.where || "");
        if (ev.trim()) b.appendChild(el("span", "ev", ev));
        b.onclick = function () {
          add(e.j, selected);
          if (selected !== e.j) expanded = {};
          selected = e.j;
          settle(); drawDetail(); drawHits(search(q.value));
        };
        grp.appendChild(b);
      }
      if (uniq.length > cap) {
        const m = el("button", "more", "show all " + uniq.length);
        m.type = "button";
        m.onclick = function () { expanded[key] = true; drawDetail(); };
        grp.appendChild(m);
      }
      if (kind === "contains" && kindOf(selected) === "service") {
        const d = (P.drop || {})[P.L[selected]] || 0;
        if (d) {
          grp.appendChild(el("p", "ev", d.toLocaleString()
            + " unreferenced constants are not in this page; strata node service:"
            + P.L[selected] + " lists them."));
        }
      }
      detail.appendChild(grp);
    }
  }


  // ── regions and flows: somewhere to start ─────────────────────────────────────────
  // The graph opens on these rather than on an empty canvas and a search box. Both were
  // computed when the page was built, over the same edges everything else here uses.
  const REGIONS = P.rg || [], FLOWS = P.fl || [];
  // The page has one search box and one answer. The tab strip that used to switch a sidebar
  // between Regions, Flows and Search went with the sidebar; the variable survives only
  // because the region and flow views still read it to know they are showing.
  let tab = "search";
  function drawTabs() { /* no tab strip: there is one way in */ }

  /** Draw a region: its best-connected members and the calls between them. */
  function showRegion(r) {
    clear();
    // Most-connected first - a region's hubs are what it is ABOUT, and the budget is small
    // enough that taking them in file order would show its least interesting corner.
    const ranked = r.m.slice().sort(function (a, b) { return degree(b) - degree(a); });
    for (const i of ranked) if (!add(i)) break;
    selected = ranked[0];
    settle();
    drawDetail();
    say(r.l + " - " + r.m.length + " function(s) in " + r.r
      + ", " + Math.round(r.c * 100) + "% of their calls stay inside this part"
      + (live.size < r.m.length ? "; the " + live.size + " best-connected are drawn" : "") + ".");
  }

  /** Draw a flow: the chain from a route to the data it reaches. */
  function showFlow(f) {
    clear();
    let prev;
    for (const i of f.s) { add(i, prev); prev = i; }
    selected = f.s[0];
    settle();
    drawDetail();
    const names = f.s.map(function (i) { return P.L[i]; });
    say(names.join("  →  "));
  }

  /**
   * The list, kept short on purpose.
   *
   * 240 regions and 400 flows in one scroll is not a menu, it is a wall — finding anything
   * meant dragging a scrollbar past hundreds of rows. A filter and a page of 40 turn it back
   * into something you read, and the count is always on screen so nothing looks complete
   * when it is not.
   */
  const PAGE = 40;
  let listFilter = "", listShown = PAGE;
  const filterEl = el("input", "filter");
  filterEl.type = "search";
  filterEl.setAttribute("autocomplete", "off");

  function matches(row) {
    if (!listFilter) return true;
    const f = listFilter.toLowerCase();
    return (row.l || "").toLowerCase().indexOf(f) >= 0
      || (row.r || "").toLowerCase().indexOf(f) >= 0;
  }

  function drawList() {
    if (tab === "search") { drawHits(search(q.value)); return; }
    hits.innerHTML = "";
    const all = tab === "regions" ? REGIONS : FLOWS;
    if (!all.length) {
      hits.appendChild(el("p", "empty", "Nothing here — this page was built without the symbol layer."));
      return;
    }
    const head = el("div", "side-head");
    head.appendChild(el("p", "note", tab === "regions"
      ? "Parts of the system that call themselves more than anything else."
      : "A request followed through the code until it reaches data."));
    filterEl.placeholder = tab === "regions" ? "Filter regions or services…" : "Filter routes…";
    filterEl.value = listFilter;
    filterEl.oninput = function () {
      listFilter = filterEl.value;
      listShown = PAGE;
      drawList();
      filterEl.focus();
    };
    head.appendChild(filterEl);
    hits.appendChild(head);

    const rows = all.filter(matches);
    if (!rows.length) {
      hits.appendChild(el("p", "empty", "Nothing matches that."));
      return;
    }
    for (const r of rows.slice(0, listShown)) {
      const b = el("button", "hit");
      b.type = "button";
      const nm = el("span", "nm");
      if (tab === "flows") nm.appendChild(el("span", "flow-end " + r.e));
      nm.appendChild(document.createTextNode(r.l));
      b.appendChild(nm);
      b.appendChild(el("span", "sub", tab === "regions"
        ? r.r + "  ·  " + r.m.length + " functions  ·  " + Math.round(r.c * 100) + "% internal"
        : r.s.length + " steps"));
      b.onclick = tab === "regions"
        ? function () { showRegion(r); }
        : function () { showFlow(r); };
      hits.appendChild(b);
    }
    if (rows.length > listShown) {
      const more = el("button", "more-row",
        "show " + Math.min(PAGE, rows.length - listShown) + " more  ·  "
        + (rows.length - listShown) + " of " + rows.length + " not shown");
      more.type = "button";
      more.onclick = function () { listShown += PAGE; drawList(); };
      hits.appendChild(more);
    }
  }

  let timer = null;
  q.oninput = function () {
    clearTimeout(timer);
    timer = setTimeout(function () { tab = "search"; drawTabs(); drawHits(search(q.value)); }, 90);
  };

  // ── what the page opens on ────────────────────────────────────────────────────────
  //
  // A question, and a handful of real things to try. The old opening — a settled
  // force-directed cloud of twenty-nine services with a node list beside it — showed
  // everything and therefore nothing, and left no answer to "what do I do with this".
  //
  // The examples are taken from THIS estate, biggest first, so they are things the reader
  // recognises rather than placeholders.
  // The reader's own clock. "16:22 UTC" made a fresh build read as hours stale to anyone
  // not doing timezone arithmetic in their head — including the person who built it.
  (function () {
    const elAt = document.getElementById("builtAt");
    const at = new Date(elAt.getAttribute("data-at"));
    if (!isNaN(at.getTime())) {
      elAt.textContent = at.toLocaleString(undefined,
        { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
    }
  })();

  const egs = document.getElementById("egs");
  function examples() {
    const pick = function (kind, howMany) {
      const out = [];
      for (let i = 0; i < n && out.length < howMany; i++) {
        if (kindOf(i) === kind) out.push(i);
      }
      return out.sort(function (a, b) { return degree(b) - degree(a); }).slice(0, howMany);
    };
    const best = function (kind, howMany) {
      const all = [];
      for (let i = 0; i < n; i++) if (kindOf(i) === kind) all.push(i);
      all.sort(function (a, b) { return degree(b) - degree(a); });
      return all.slice(0, howMany);
    };
    void pick;
    return best("table", 3).concat(best("service", 2));
  }
  for (const i of examples()) {
    const b = el("button", "eg", P.L[i]);
    b.type = "button";
    b.onclick = (function (j) { return function () { openAnswer(j); }; })(i);
    egs.appendChild(b);
  }

  if (mode === "map") {
    seedMap();
    view = { x: -1500, y: -1500, w: 3000, h: 3000 };
    apply();
    settleMap();
  } else {
    apply();
    draw();
  }
  drawBar();
  drawList();
  /**
   * Open on the GRAPH.
   *
   * The page is the estate graph, and it used to open on a search box with the graph hidden
   * behind it — "there is no graph" was the first thing a reader said about it, and they were
   * right. The map is what the page is for; the search sits above it as a bar, so nothing is
   * one click further away than it was.
   */
  askEl.classList.add("compact");
  askEl.hidden = false;
  answerEl.hidden = true;
  toMap();
}

</script>
</body>
</html>`;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
