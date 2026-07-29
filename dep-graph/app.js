/* =========================================================================
 * app.js — the zero-build UI for the OpenBMC dependency graph.
 *
 * TWO SURFACES:
 *   1. The GRAPH is drawn by Cytoscape onto <canvas id="cy">. Its node/edge styling lives in the
 *      cy stylesheet (the `style:` array in buildGraph) — in JS, NOT styles.css (a canvas has no
 *      DOM to style).
 *   2. The CHROME is plain DOM. The left rail of controls is STATIC in index.html; the right-rail
 *      inspector (#inspBody) and the top-bar readouts/filters/legend start EMPTY there and are
 *      filled at runtime by the render… / show… functions below.
 *   graph.json is read-only input — nothing here writes it back.
 *
 * LIFECYCLE:
 *   boot() -> load(dataset): fetch graph.json (+ optional D-Bus sidecar) -> buildRepoColors ->
 *   render chrome (renderReadouts / renderFilters / renderLegend / renderRepoFocus) -> buildGraph
 *   (the canvas) -> applyStyles -> applyVisibility -> showOverview. Deep links via #dataset=/#select=.
 *
 * INTERACTION FLOWS (what calls what — the part worth knowing up front):
 *   click a node (cy tap) ...... selectNode -> branch() walk + applyVisibility -> showDetail
 *   toggle a filter/declutter .. refreshView -> applyVisibility (or re-selectNode)
 *                                + updateFilterCounts (left rail) + refreshInspectorCounts (right)
 *   search a unit .............. runSearch -> pickResult -> selectNode
 *   top-bar "issues" chip ...... openIssues -> showIssues;  an issue card -> focusOrderingIssue
 *   pick a repo / move depth ... focusRepo / depth handler -> applyVisibility or re-selectNode
 *
 * SECTION MAP (file order): palette & module state · load + deep-links · top-bar readouts ·
 *   relationship filters · legend · build Cytoscape (+ canvas stylesheet) · encoding (color/size) ·
 *   layouts · traversal & selection · inspector panels (overview / issues / cycle / node detail /
 *   list-deps tree) · visibility & repo focus ("Filters / hubs") · search · helpers · wiring + boot.
 * ========================================================================= */

/* ===== Semantic palette (tuned for a light canvas) ===================== */
// Six edge types, six well-separated hues. Tuned so each reads clearly BOTH as a thin
// edge on the white canvas AND as bold pill text in the inspector (the old amber/orange
// were too light to read as text). Semantics: warm = a "pull" dependency (requires/binds/
// wants), cool = ordering only (after/before), magenta = mutual exclusion.
const EDGE_COLORS = {
  requires:"#E03131",  // red    — hard dependency (matches the danger token; critical)
  binds_to:"#C2410C",  // rust   — fate-shared (stronger than requires; kept distinct from amber)
  wants:"#C77A0A",     // amber  — soft / optional dependency
  after:"#1F6FD0",     // blue   — ordering, forward (starts after)
  before:"#6741D9",    // violet — ordering, reverse (starts before)
  conflicts:"#C2255C"  // magenta— mutual exclusion (pulled away from red so it never reads as "requires")
};
const EDGE_LABEL = {
  requires:"Requires (hard)", wants:"Wants (soft)", after:"After (order)",
  before:"Before (order)", conflicts:"Conflicts", binds_to:"BindsTo"
};
const ORDERING = new Set(["after","before"]);              // animated as boot-flow
const KIND_COLORS = {
  service:"#3B5BDB", target:"#E8590C", socket:"#2F9E44",
  "dbus-object":"#9C36B5", timer:"#7048E8", mount:"#1098AD",
  device:"#495057", path:"#5F3DC4", slice:"#343A40", unknown:"#868E96"
};
const communityColor = c => `hsl(${(c*47)%360} 58% 52%)`;
const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* Categorical palette for child repos (meta-nvidia sub-layers), tuned for a
   light canvas. Assigned deterministically by sorted repo name at load. */
const REPO_PALETTE = [
  "#2F5BEA","#E8590C","#2F9E44","#9C36B5","#1098AD","#E03131","#6741D9","#0C8599",
  "#D6336C","#5C940D","#1971C2","#E8950C","#087F5B","#7048E8","#C2255C","#0B7285",
  "#A61E4D","#5F3DC4","#2B8A3E","#D9480F","#3B5BDB","#9C2BAD","#0CA678","#C92A2A"];
let REPO_COLOR = {};                       // repo name -> color (built in load())
const repoColor = r => REPO_COLOR[r] || "#AAB2C0";

let cy, GRAPH, NODE={}, CURRENT_ROOT=null, flowRAF=null, flowOffset=0;
let REPO_FOCUS = "";                        // "" = all repos
let CURRENT_DATASET = "data/graph.json";    // dataset file currently loaded (per-branch or default)

/* ===== Shared helpers (DOM access + the declutter predicates everything reuses) ====== */
const $ = id => document.getElementById(id);
// The single "Hide convergence hubs" toggle walls BOTH generic boot hubs and app anchors.
// branch(), updateFilterCounts(), showDetail() and hiddenNodeSet() all gate on this one rule.
const isWalled = o => $("hideHubs").checked && (o.data("hub")===1 || o.data("anchor")===1);
// Are dependency lines drawn? (the "Show dependency lines" toggle; absent => shown.)
const showDepLines = () => !$("depToggle") || $("depToggle").checked;

/* ===== Load ============================================================ */
async function load(file){
  CURRENT_DATASET = file;
  GRAPH = await (await fetch(file,{cache:"no-store"})).json();
  NODE={}; GRAPH.nodes.forEach(n => NODE[n.id]=n);
  renderSource();
  buildRepoColors(); renderRepoFocus();
  // A built image carries no layer info -> nothing is NVIDIA-tagged; don't let the
  // NVIDIA-only filter hide the whole graph.
  const nvEl=document.getElementById("nvOnly");
  const hasNv=(GRAPH.stats.nvidia_node_count||0)>0;
  nvEl.disabled=!hasNv; if(!hasNv) nvEl.checked=false;
  renderReadouts(); buildGraph(); renderFilters(); applyStyles(); applyVisibility(); renderLegend();
  showOverview();
  flashHint();
  applyHashSelection();
}

function buildRepoColors(){
  REPO_COLOR = {};
  (GRAPH.stats.sublayers||[]).forEach((r,i)=>{ REPO_COLOR[r]=REPO_PALETTE[i%REPO_PALETTE.length]; });
}

/* Repo of a node for colouring/membership (primary + full membership list). */
const nodeRepo  = n => (NODE[n] && NODE[n].meta && NODE[n].meta.sub_layer) || null;
const nodeRepos = n => (NODE[n] && NODE[n].meta && NODE[n].meta.sub_layers) || (nodeRepo(n)?[nodeRepo(n)]:[]);
const inRepo    = (n,r) => !r || nodeRepos(n).includes(r);

function renderRepoFocus(){
  const sel=document.getElementById("repoFocus");
  const counts=GRAPH.stats.nodes_by_sublayer||{};
  const repos=Object.keys(counts);            // already sorted by size desc
  sel.innerHTML=`<option value="">All NVIDIA repos · ${repos.length}</option>`+
    repos.map(r=>`<option value="${esc(r)}">${esc(r)} · ${counts[r]}</option>`).join("");
  sel.value=REPO_FOCUS;
}

/* Deep links: #dataset=<file> chooses the graph (per-branch file from `depgraph
   <branch>`); #branch=/#sha= label its origin; #repo=<sub-layer> focuses a child repo;
   #select=<unit-id> opens straight to a service's neighborhood. They compose. */
function hashParam(key){
  const m=new RegExp("[#&]"+key+"=([^&]+)").exec(location.hash||"");
  return m ? decodeURIComponent(m[1]) : null;
}
/* Update the URL hash while PRESERVING the dataset/branch/sha (which identify the branch graph).
   Without this, selecting a node would clobber the hash to just #select=… and a refresh would
   fall back to the committed default graph (develop). parts: {select, repo} (falsy = omit). */
function setHash(parts){
  const h={};
  ["dataset","branch","sha"].forEach(k=>{ const v=hashParam(k); if(v) h[k]=v; });
  Object.entries(parts||{}).forEach(([k,v])=>{ if(v) h[k]=v; });
  const q=Object.entries(h).map(([k,v])=>k+"="+encodeURIComponent(v)).join("&");
  history.replaceState(null,"", q ? "#"+q : location.pathname+location.search);
}
function applyHashSelection(){
  const r=hashParam("repo");
  if(r && (GRAPH.stats.sublayers||[]).includes(r)) focusRepo(r);
  const s=hashParam("select");
  if(s){
    const node=cy.getElementById(s);
    if(node.length){ selectNode(node); focusBranch(node); }
  }
}

/* Branch/commit provenance chip in the top bar. The launcher passes #branch=/#sha= when
   the graph was generated from a git ref; absent for the committed default / manual pick. */
function renderSource(){
  const el=document.getElementById("srcChip");
  if(!el) return;
  const br=hashParam("branch"), sha=hashParam("sha");
  if(br){
    el.style.display="";
    el.innerHTML=
      `<svg width="11" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">`+
      `<circle cx="4.5" cy="3" r="1.7" stroke="currentColor" stroke-width="1.4"/>`+
      `<circle cx="4.5" cy="13" r="1.7" stroke="currentColor" stroke-width="1.4"/>`+
      `<circle cx="11.5" cy="4.5" r="1.7" stroke="currentColor" stroke-width="1.4"/>`+
      `<path d="M4.5 4.7v6.6M11.5 6.2c0 2.4-2 3-4 3.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`+
      `<span class="br">${esc(br)}</span>`+(sha?`<span class="sha">${esc(sha)}</span>`:"");
    el.title=`graph generated from ${br}${sha?" @ "+sha:""} — meta-nvidia source tree`;
    document.title=`${br} · meta-nvidia deps`;
  }else{
    el.style.display="none";
    document.title="NVIDIA Service Dependency Map · meta-nvidia";
  }
}

function flashHint(){
  const h=document.getElementById("hint"); h.classList.add("show");
  setTimeout(()=>h.classList.remove("show"), 4200);
}

/* ===== Top-bar readouts ================================================ */
function renderReadouts(){
  const s=GRAPH.stats;
  const box=document.getElementById("readouts");
  // The top-bar "issues" chip is the entry point: high-risk ordering gaps + ordering cycles +
  // circular requirements. Clicking it opens the Issues panel on the right rail (even at 0).
  const high=(s.ordering_no_pull||[]).filter(r=>r.severity==="high").length;
  const issues=high + (s.cycles||[]).length + (s.requirement_cycles||[]).length;
  const nv=s.nvidia_node_count;
  box.innerHTML =
    stat(nv!=null?nv:s.node_count,"nvidia svcs") +
    stat((s.sublayers||[]).length,"repos") +
    stat(s.cross_sublayer_edges!=null?s.cross_sublayer_edges:s.edge_count,"cross-repo") +
    `<div class="stat alert click ${issues?"":"zero"}" id="issuesStat"><div class="n">${issues}</div><div class="l">issues</div></div>`;
  document.getElementById("issuesStat").onclick=openIssues;
}
/* Open the Issues panel on the right rail: drop any selection, restore the filtered graph, show
   the overview (Issues lead it), and scroll the inspector to the top. */
function openIssues(){
  if(!cy) return;
  CURRENT_ROOT=null;
  cy.elements().removeClass("faded hi root flow ctx");
  applyVisibility();
  showIssues();
  const insp=document.getElementById("inspector"); if(insp) insp.scrollTop=0;
}
const stat=(n,l)=>`<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`;

/* ===== Relationship-type filters ====================================== */
/* Count edges by relationship type, one count per drawn edge. A folded After (a Requires/Wants
   that also carries ordering, drawn as an ordered pull edge) counts as its pull type only, so
   the "after" count reflects standalone ordering-only deps -- matching the after lines drawn. */
function edgeTypeCounts(eds){
  const c={};
  eds.forEach(e=>{ const t=e.data("etype"); c[t]=(c[t]||0)+1; });
  return c;
}
/* Left "Relationship types" counts. Fluid: they follow the CURRENTLY VISIBLE subgraph, so
   toggling NVIDIA-only / hide-hubs / hide-anchors raises or lowers them in step with what's
   actually drawn. Counted by ENDPOINT visibility, NOT by the per-type checkbox -- so a type's
   own count doesn't drop to 0 when you uncheck it; it still says how many such edges are in view.
   Overview: an edge counts when neither endpoint is structurally hidden. A selected service is
   always drawn with its branch (which overrides NVIDIA-only but WALLS hubs/anchors), so count its
   edges the same way -- mirror branch()'s hub/anchor walls, and don't apply NVIDIA-only there. */
function updateFilterCounts(node){
  if(typeof cy==="undefined"||!cy) return;
  let eds;
  if(node){
    eds=node.connectedEdges().filter(e=>{
      const o=e.source().id()===node.id()?e.target():e.source();
      return !isWalled(o);
    });
  }else{
    const hidden=hiddenNodeSet(repoSets());
    eds=cy.edges().filter(e=>!hidden.has(e.source().id()) && !hidden.has(e.target().id()));
  }
  const c=edgeTypeCounts(eds);
  document.querySelectorAll('#filters .ef').forEach(lab=>{
    const inp=lab.querySelector('input'), ct=lab.querySelector('.ct');
    if(inp&&ct) ct.textContent=c[inp.dataset.t]||0;
  });
}
function renderFilters(){
  const box=document.getElementById("filters"); box.innerHTML="";
  // Gate + initial counts from the DRAWN edges (so labels match the canvas, not raw parser
  // stats). updateFilterCounts() later swaps in the selected node's own counts.
  const haveCy=(typeof cy!=="undefined"&&cy);
  const total=haveCy?edgeTypeCounts(cy.edges()):null;
  Object.keys(EDGE_COLORS).forEach(t=>{
    const n=total?(total[t]||0):(GRAPH.stats.edges_by_type[t]||0);
    const lab=document.createElement("label");
    lab.className="ef"+(n?"":" off");
    lab.innerHTML=`<input type="checkbox" data-t="${t}" ${n?"checked":""} ${n?"":"disabled"}/>
      <span class="sw" style="border-top-color:${EDGE_COLORS[t]}"></span>
      <span>${EDGE_LABEL[t]}</span><span class="ct">${n}</span>`;
    if(n) lab.querySelector("input").addEventListener("change",onFilterChange);
    box.appendChild(lab);
  });
}

/* ===== Legend (explains current encoding in plain language) =========== */
function renderLegend(){
  const cm=document.getElementById("colorMode").value;
  const sm=document.getElementById("sizeMode").value;
  let rows="";
  if(cm==="repo"){
    const counts=GRAPH.stats.nodes_by_sublayer||{};
    const top=Object.keys(counts).slice(0,10);
    rows = top.map(r=>`<div class="lg-row"><span class="swd" style="background:${repoColor(r)}"></span>${esc(r)}</div>`).join("");
    const more=Object.keys(counts).length-top.length;
    if(more>0) rows+=`<div class="lg-row" style="color:var(--faint)">+${more} more repos</div>`;
  } else if(cm==="kind"){
    rows = Object.entries(KIND_COLORS)
      .filter(([k])=>GRAPH.nodes.some(n=>n.kind===k))
      .map(([k,c])=>`<div class="lg-row"><span class="swd" style="background:${c}"></span>${k}</div>`).join("");
  } else if(cm==="cycle"){
    rows = `<div class="lg-row"><span class="swd" style="background:${EDGE_COLORS.requires}"></span>In a dependency cycle</div>`+
           `<div class="lg-row"><span class="swd" style="background:#C3CAD6"></span>Not in a cycle</div>`;
  } else {
    rows = `<div class="lg-row"><span class="swd" style="background:${communityColor(0)}"></span>Each hue = one subsystem cluster</div>`;
  }
  const sizeText = sm==="betweenness" ? "Bigger = connects more subsystems (bridge)"
                  : sm==="in_degree"  ? "Bigger = more units depend on it"
                  : "All nodes the same size";
  // Label the diamond only when mapper-wait object paths are actually on the canvas (a hidden
  // dependency on a D-Bus object path, decoded from After=mapper-wait@... in the unit files).
  const haveCy=(typeof cy!=="undefined"&&cy);
  const objNodes = haveCy ? cy.nodes('[kind = "dbus-object"]').length
                          : GRAPH.nodes.filter(n=>n.kind==="dbus-object").length;
  const shapes = `
    <div class="lg-cap">Shapes</div>`+
    (objNodes?`<div class="lg-row lg-shape">◆ D-Bus object · mapper-wait path (dependency on a bus object)</div>`:"")+`
    <div class="lg-row lg-shape">▢ has template instances</div>
    <div class="lg-row lg-shape">⬡ generic boot hub</div>
    <div class="lg-row lg-shape" style="color:${EDGE_COLORS.requires}">◯ red ring = in a cycle</div>`;
  document.getElementById("legendBody").innerHTML =
    `<div class="lg-cap">Color</div>${rows}`+
    `<div class="lg-cap">Size</div><div class="lg-row" style="color:var(--muted)">${sizeText}</div>`+
    shapes;
}

/* ===== Build Cytoscape ================================================= */
function buildGraph(){
  const els=[];
  GRAPH.nodes.forEach(n=>{
    els.push({data:{
      id:n.id, label:shortName(n.id), kind:n.kind, community:n.community,
      bet:n.betweenness, indeg:n.in_degree, cyc:n.in_cycle?1:0, hub:n.is_boot_hub?1:0,
      anchor:n.is_app_anchor?1:0,
      inst:(n.is_template?1:0), nv:n.is_nvidia?1:0, repo:(n.meta&&n.meta.sub_layer)||""
    }});
  });
  // Merge parallel edges sharing source+target+type into ONE drawn arrow. The parser keeps
  // per-origin variants as separate records, which otherwise render as identical stacked arrows.
  // We collapse them for rendering and keep the variant list (origin) for the inspector.
  // A mapper-wait edge keeps its real ordering/requirement type but points at the synthetic
  // obj://<path> node (a hidden dependency on a D-Bus object path); it's tagged `mw` so the
  // inspector and the diamond can show the decoded path. Legacy "mapper_wait"-typed edges
  // default the lost directive to After.
  const objPath = id => id.replace(/^obj:\/\//,"/");
  const byKey=new Map();
  GRAPH.edges.forEach(e=>{
    const etype = e.type==="mapper_wait" ? "after" : e.type;   // legacy graphs: lost directive -> after
    const k=e.source+" "+e.target+" "+etype;
    let d=byKey.get(k);
    if(!d){ d={source:e.source,target:e.target,etype,origin:e.origin,variants:[],ordered:false,mw:false,mwPath:null}; byKey.set(k,d); }
    d.variants.push((e.origin||"")+(e.condition?(" · "+e.condition):""));
    if(e.via_mapper_wait || e.type==="mapper_wait"){ d.mw=true; d.mwPath=e.mapper_path||objPath(e.target); }
  });

  // Fold a same-direction After= into the co-located pull dependency (Requires/Wants/BindsTo).
  // `After=X` alongside `Requires=X` is the standard systemd idiom; drawing both is the single
  // biggest source of redundant near-duplicate arrows. Keep ONE arrow (the pull edge), tag it
  // `ordered` (so it still animates as boot-flow and the inspector can say so), and drop the
  // After edge. A *bare* After= (ordering with no pull dep) stays its own edge.
  const PULL=["requires","wants","binds_to"];
  let i=0;
  byKey.forEach(d=>{
    if(d.etype==="after"){
      const pull=PULL.map(p=>byKey.get(d.source+" "+d.target+" "+p)).find(Boolean);
      if(pull){ pull.ordered=true; if(d.mw){ pull.mw=true; pull.mwPath=pull.mwPath||d.mwPath; } return; }   // fold: skip emitting this After edge
    }
    d.id="e"+(i++);
    els.push({data:d});
  });

  cy=cytoscape({
    container:document.getElementById("cy"), elements:els, wheelSensitivity:0.2, minZoom:0.05, maxZoom:4,
    style:[
      {selector:"node", style:{
        "label":"data(label)","color":"#37415A","font-size":"6px","font-family":"var(--mono)",
        "text-wrap":"wrap","text-max-width":"86px","text-margin-y":3,
        "width":11,"height":11,"border-width":0,
        "text-background-color":"#F6F7F9","text-background-opacity":0,
        "text-halo-color":"#F6F7F9","text-halo-width":1.4,"text-halo-opacity":1}},
      {selector:'node[cyc = 1]', style:{"border-width":2,"border-color":EDGE_COLORS.requires}},
      {selector:'node[inst > 0]', style:{"shape":"round-rectangle"}},
      {selector:'node[kind = "dbus-object"]', style:{"shape":"diamond"}},
      {selector:'node[hub = 1]', style:{"shape":"hexagon","opacity":0.42}},
      {selector:"edge", style:{
        "width":1.3,"line-color":ele=>EDGE_COLORS[ele.data("etype")]||"#AAB2C0",
        "target-arrow-color":ele=>EDGE_COLORS[ele.data("etype")]||"#AAB2C0",
        "target-arrow-shape":"triangle","arrow-scale":1.0,"curve-style":"bezier","opacity":0.5}},
      {selector:".faded", style:{"opacity":0.07}},
      {selector:"node.faded", style:{"opacity":0.12}},
      {selector:"node.ctx", style:{"opacity":0.32,"color":"#97A1B3"}},
      {selector:"edge.ctx", style:{"opacity":0.13}},
      {selector:".hi", style:{"opacity":1}},
      {selector:"edge.hi", style:{"width":2.6,"opacity":1,"arrow-scale":1.3,"z-index":99}},
      {selector:"edge.flow", style:{"line-style":"dashed","line-dash-pattern":[6,4]}},
      {selector:"node.hi", style:{"font-size":"9px","color":"var(--ink)","z-index":99}},
      {selector:"node.root", style:{
        "font-size":"12px","color":"#19212E","z-index":100,"text-halo-width":2}},
      /* Hover-peek overlay (inspector relationship cards). Listed LAST so it overrides the
         faded/hi selection styles while the cursor is on a card. */
      {selector:".relpeek-dim", style:{"opacity":0.05}},
      {selector:"node.relpeek-dim", style:{"opacity":0.08}},
      {selector:"node.relpeek", style:{"opacity":1,"font-size":"11px","color":"var(--ink)","z-index":120}},
      {selector:"edge.relpeek", style:{"width":3,"opacity":1,"arrow-scale":1.4,"z-index":121}},
    ],
    layout:layoutOpts("cose",160)
  });
  // A single press selects the node AND fits its branch -- same as clicking a result in search
  // or a row in the inspector. selectNode resets depth to 1 first, so focusBranch fits exactly
  // the depth-1 neighbourhood that just lit up (not a stale wider branch).
  cy.on("tap","node",e=>{ selectNode(e.target); focusBranch(e.target); });
  cy.on("dblclick","node",e=>focusBranch(e.target));
  cy.on("tap",e=>{ if(e.target===cy) resetView(); });
}

function shortName(n){ return n.replace(/^obj:\/\//,"obj:").replace(/\.(service|target|socket|timer|mount|path|device|slice)$/,""); }

/* ===== Encoding (color + size) ======================================== */
function applyStyles(){
  const cm=document.getElementById("colorMode").value;
  const sm=document.getElementById("sizeMode").value;
  cy.batch(()=>{
    cy.nodes().forEach(n=>{
      let color;
      if(cm==="repo") color=n.data("repo")? repoColor(n.data("repo")) : "#C3CAD6";
      else if(cm==="kind") color=KIND_COLORS[n.data("kind")]||"#868E96";
      else if(cm==="cycle") color=n.data("cyc")? EDGE_COLORS.requires : "#C3CAD6";
      else color=communityColor(n.data("community"));
      let size=12;
      if(sm==="betweenness") size=9+Math.sqrt(n.data("bet"))*120;
      else if(sm==="in_degree") size=9+Math.sqrt(n.data("indeg"))*4.5;
      size=Math.max(9,Math.min(size,58));
      n.style({"background-color":color,"width":size,"height":size});
    });
  });
}

/* ===== Layouts ========================================================= */
function layoutOpts(kind,spread){
  const s=+spread;
  switch(kind){
    case "dagre-tb": return {name:"dagre",rankDir:"TB",nodeSep:s*0.2,rankSep:s,edgeSep:12,ranker:"network-simplex",animate:false};
    case "dagre-lr": return {name:"dagre",rankDir:"LR",nodeSep:s*0.2,rankSep:s,edgeSep:12,ranker:"network-simplex",animate:false};
    case "concentric": return {name:"concentric",minNodeSpacing:s*0.4,padding:40,animate:false,
        concentric:n=>n.data("bet")*1000+n.data("indeg"),levelWidth:()=>3};
    case "cose": default: return {name:"cose",animate:false,randomize:true,
        nodeRepulsion:()=>s*9000,idealEdgeLength:()=>s,gravity:0.15,numIter:1200,componentSpacing:s*1.4,padding:40};
  }
}
function runLayout(){ cy.layout(layoutOpts(document.getElementById("layoutSel").value,document.getElementById("spread").value)).run(); }

/* ===== Traversal ======================================================= */
function currentDepth(){ const v=+document.getElementById("depth").value; return v>=8?Infinity:v; }
/* Set the depth slider + its readout without firing the input handler (avoids
   re-entrant selectNode). */
function setDepth(v){
  document.getElementById("depth").value=v;
  document.getElementById("depthVal").textContent = v>=8 ? "all" : v;
}
function branch(root, maxDepth){
  maxDepth = maxDepth || Infinity;
  // Hidden mega-connectors act as traversal WALLS, not just invisible nodes. A
  // relationship that exists only because two services both touch boot-complete /
  // Logging / multi-user.target isn't a meaningful connection, so when a hide toggle is
  // on we refuse to route through those nodes -- they stop the BFS instead of relating
  // their neighbours to each other. The selected root itself is never walled.
  const on=new Set([...document.querySelectorAll('#filters input:checked')].map(i=>i.dataset.t));
  const acc=new Set([root.id()]);
  const walk=(dir)=>{ const seen=new Set([root.id()]); let f=[root]; let d=0;
    while(f.length && d<maxDepth){ const nx=[]; f.forEach(nd=>{
      const es=dir==="out"?nd.outgoers("edge"):nd.incomers("edge");
      es.forEach(e=>{ const et=e.data("etype");
        if(et==="conflicts" || !on.has(et)) return;   // Conflicts is mutual-exclusion, not a dependency; honour type filters too
        const o=dir==="out"?e.target():e.source();
        if(isWalled(o)) return;                // don't relate things through a hidden hub/anchor
        acc.add(e.id());
        if(!seen.has(o.id())){seen.add(o.id());acc.add(o.id());nx.push(o);} }); });
      f=nx; d++; } };
  walk("out"); walk("inc");
  // Conflicts aren't a dependency path, so the BFS above never routes THROUGH them. But the
  // selected node's OWN conflicts are part of its picture and were left dim — light up its
  // direct conflict edges + partners (depth-1 from the root only), honouring the hub/anchor
  // walls. Plain data check (not a selector string) so it can't silently no-match. We do NOT
  // gate on the Conflicts type toggle: selecting a node always reveals its own conflicts, the
  // same way the focused branch is always drawn even past the declutter filters.
  root.connectedEdges().forEach(e=>{
    if(e.data("etype")!=="conflicts") return;
    const o=e.source().id()===root.id()?e.target():e.source();
    if(!isWalled(o)){ acc.add(e.id()); acc.add(o.id()); }
  });
  return acc;
}
function selectNode(node, keepDepth){
  hideCycleOverlay();          // leaving the cycle context when focusing a specific unit
  CURRENT_ROOT=node;
  // A fresh click on a service starts focused on its immediate neighbours; widen with
  // the depth slider or "Expand". keepDepth=true is the slider/expand re-render path.
  if(!keepDepth) setDepth(1);
  const ids=branch(node, currentDepth());
  applyVisibility();   // reset to the filtered base first, so shrinking depth re-hides what
                       // left the branch and we start from a known display state
  cy.batch(()=>{
    cy.elements().addClass("faded").removeClass("hi root flow ctx");
    // The focused branch is ALWAYS drawn: the declutter filters (NVIDIA-only, hide
    // hubs/anchors) must not hide the very neighbourhood you asked to focus on. Forcing
    // display here is what fixes "no arrows until I toggle a filter" — selectNode used to
    // only un-fade (a class), leaving branch edges whose endpoint was filtered out at
    // display:none. branch() already walls hubs/anchors and honours the type filters, so
    // this reveals exactly the focused subgraph and nothing more.
    const showDeps = showDepLines();
    ids.forEach(id=>{ const el=cy.getElementById(id); el.removeClass("faded").addClass("hi");
      if(el.isNode() || showDeps) el.style("display","element"); });   // don't force dep lines when toggled off
    node.removeClass("faded").addClass("root").style("display","element");
  });
  if(!keepDepth){ showDetail(node); updateFilterCounts(node); }   // inspector + left counts are depth-independent
  setHash({select:node.id(), repo:REPO_FOCUS||undefined});   // keep dataset/branch so refresh stays on this branch
}
function focusBranch(node){
  const ids=branch(node, currentDepth()); const col=cy.collection();
  ids.forEach(id=>col.merge(cy.getElementById(id)));
  cy.animate({fit:{eles:col,padding:60},duration:REDUCED?0:300});
}
/* Put an "ordering without pull" finding in view WITHOUT opening the service's detail page: keep
   the Issues list on the right rail, just isolate the two units + the edge between them in the
   graph (force them visible past any filter, dim the rest) and fit to them. */
function focusOrderingIssue(src, tgt){
  if(!cy) return;
  const s=cy.getElementById(src); if(!s.length) return;
  const t=cy.getElementById(tgt);
  const keep = t.length ? s.union(t).union(s.edgesWith(t)) : s;
  cy.batch(()=>{
    cy.elements().addClass("faded").removeClass("hi root");
    keep.removeClass("faded").addClass("hi");
    keep.forEach(el=>el.style("display","element"));   // reveal even if a filter hid them
  });
  cy.animate({fit:{eles:keep,padding:140},duration:REDUCED?0:300});
}
function resetView(){
  hideCycleOverlay();
  stopFlow();
  CURRENT_ROOT=null;
  cy.elements().removeClass("faded hi root flow");
  applyVisibility();
  if(REPO_FOCUS) fitRepo(); else cy.animate({fit:{padding:40},duration:REDUCED?0:300});
  showOverview();
  setHash({repo:REPO_FOCUS||undefined});   // clear selection but keep dataset/branch
}

function stopFlow(){ if(flowRAF){ cancelAnimationFrame(flowRAF); flowRAF=null; } }

/* ===== Inspector: overview state ====================================== */
function showOverview(){
  const s=GRAPH.stats;
  const list=(arr,valFn,cls="")=>arr.map(n=>
    `<div class="item ${cls}" data-go="${esc(n)}"><span class="nm">${shortName(n)}</span><span class="v">${valFn(n)}</span></div>`).join("");
  let html=`<p class="ov-lead">How NVIDIA's <b>meta-nvidia</b> services depend on one another.
    Focus a child repo on the left, or search a unit — then click it to light up everything it
    depends on and everything that needs it.</p>`;

  const repos=Object.entries(s.nodes_by_sublayer||{}).slice(0,12);
  if(repos.length){
    html+=`<div class="ins-h">Child repos <span class="badge">${(s.sublayers||[]).length}</span></div>`
      + repos.map(([r,c])=>
        `<div class="item" data-repo="${esc(r)}"><span class="dt-kind" style="margin:0"><span class="dot" style="background:${repoColor(r)}"></span></span>`
        + `<span class="nm">${esc(r)}</span><span class="v">${c}</span></div>`).join("");
  }

  // Drop entries that aren't on the canvas — e.g. a D-Bus object path that got resolved to its
  // owning service and removed. Its waiters now point at that service, which earns its own row.
  const onCanvas = id => !cy || cy.getElementById(id).length>0;
  html+=`<div class="ins-h">Most depended-on <span class="badge">anchors</span></div>`
      + list(s.top_depended_on.filter(onCanvas), n=>NODE[n]?NODE[n].in_degree:"");

  const box=document.getElementById("inspBody"); box.innerHTML=html;
  box.querySelectorAll("[data-go]").forEach(el=>el.onclick=()=>{
    const n=cy.getElementById(el.dataset.go); if(n.length){selectNode(n);focusBranch(n);} });
  box.querySelectorAll("[data-repo]").forEach(el=>el.onclick=()=>focusRepo(el.dataset.repo));
  updateFilterCounts(null);   // overview / no selection -> graph totals on the left
}

/* Issues panel — opened ONLY from the top-bar "issues" chip (never auto-shown). Ordering-without-
   pull leads, then ordering cycles + circular requirements. Cards mirror the dependency cards;
   clicking one frames that relationship in the graph, clicking a cycle opens its loop view. */
function showIssues(){
  const s=GRAPH.stats;
  const onp = s.ordering_no_pull;                 // undefined on older datasets -> section skipped
  const high = (onp||[]).filter(r=>r.severity==="high");
  const act  = (onp||[]).filter(r=>r.severity==="activated");
  const eff  = (onp||[]).filter(r=>r.severity==="effective");
  const cyc = s.cycles||[];
  const rcyc = s.requirement_cycles||[];
  const issueTotal = high.length + cyc.length + rcyc.length;
  const chev = `<svg class="chev" width="11" height="11" viewBox="0 0 10 10"><path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  // Issue cards mirror the dependency relationship cards (.rel): a headline sentence with a
  // severity-coloured verb pill, a plain-English note, and a meta row.
  const SEVC = {high:"#E03131", activated:"#C77700", effective:"#97A1B3"};
  const overb = t => t==="before" ? "starts before" : "starts after";
  const onote = {
    high:      t=>`nothing pulls <b>${shortName(t)}</b> into boot — this ordering never takes effect`,
    activated: t=>`<b>${shortName(t)}</b> starts on demand (socket / template) — no static puller expected`,
    effective: t=>`holds — <b>${shortName(t)}</b> is pulled into boot by another unit`,
  };
  const issueRow = r => {
    const c=SEVC[r.severity]||"#97A1B3";
    return `<div class="rel" data-isrc="${esc(r.source)}" data-itgt="${esc(r.target)}" style="border-left-color:${c}">`
      + `<div class="rel-line"><span class="rel-foc">${shortName(r.source)}</span>`
      + `<span class="rel-verb" style="color:${c};background:${c}14;border-color:${c}33">${overb(r.type)}</span>`
      + `<b class="rel-other">${shortName(r.target)}</b></div>`
      + `<div class="rel-note">${onote[r.severity](r.target)}</div>`
      + `<div class="rel-meta"><span class="rel-sem">${r.severity}</span>`
      + `${r.target_kind?`<span class="rel-og">${esc(r.target_kind)}</span>`:""}`
      + `${(r.source_nvidia||r.target_nvidia)?`<span class="rel-og">nvidia</span>`:""}</div></div>`;
  };
  const cards = rows => `<div class="rels">${rows.map(issueRow).join("")}</div>`;
  const fold = (id,label,rows) => rows.length
    ? `<div class="ov-fold" data-fold="${id}">${chev}<span>${label}</span><span class="ct">${rows.length}</span></div>`
      + `<div class="ov-fold-body" id="fold-${id}" hidden>${cards(rows)}</div>`
    : "";

  let html=`<div class="dt-top"><div class="dt-kind" style="color:${issueTotal?'var(--danger)':'var(--ok)'}">
      <span class="dot" style="background:${issueTotal?'var(--danger)':'var(--ok)'}"></span>Boot issues · ${issueTotal}</div>
    <div class="dt-desc">Ordering &amp; dependency problems found in this image. Click a card to frame it in the graph.</div></div>`;

  if(onp){   // Ordering without pull — first
    html+=`<div class="sub-h">Ordering without pull <span class="badge ${high.length?'warn':''}">${high.length}</span></div>`
      + `<div class="ov-note">Ordered <code>After=</code>/<code>Before=</code> a unit that <b>nothing pulls into boot</b> — the ordering silently voids.</div>`
      + (high.length ? cards(high) : `<div class="none">No high-risk ordering gaps. 🎉</div>`)
      + fold("act","Likely activated elsewhere",act)
      + fold("eff","Effective — pulled in elsewhere",eff);
  }

  const cpaths = s.cycle_paths||[];
  html+=`<div class="sub-h">Ordering cycles <span class="badge ${cyc.length?'warn':''}">${cyc.length}</span></div>`;
  if(cyc.length){
    html+=cyc.slice(0,10).map((c,i)=>{
      const p=cpaths[i];
      const loopLen=p&&p.edges?p.edges.length:c.length;     // real loop vs SCC membership
      const nm=p&&p.nodes?`${shortName(p.nodes[0])} — ${loopLen}-unit loop`:`${shortName(c[0])} +${c.length-1}`;
      const badge=(p&&p.scc_size>loopLen)?`SCC ${p.scc_size}`:`${c.length}`;
      return `<div class="item cyc" data-cycle="${i}" ${i===0?'id="firstCycle"':''}>
        <span class="nm">${nm}</span><span class="v">${badge}&nbsp;▶</span></div>`;
    }).join("");
  } else {
    html+=`<div class="none">No ordering cycles — boot ordering is acyclic. 🎉</div>`;
  }
  if(rcyc.length){
    html+=`<div class="sub-h">Circular requirements <span class="badge warn">${rcyc.length}</span></div>`
      +`<div class="ov-note">Requires/BindsTo loops — not a boot-order race, but a circular dependency worth reviewing.</div>`
      +rcyc.slice(0,10).map((c,i)=>
        `<div class="item cyc" data-reqcycle="${i}">
          <span class="nm">${shortName(c[0])} +${c.length-1}</span><span class="v">${c.length}&nbsp;▶</span></div>`).join("");
  }

  html+=`<div class="actrow"><button class="btn" id="issuesBack">Back to overview</button></div>`;

  const box=document.getElementById("inspBody"); box.innerHTML=html;
  box.querySelectorAll("[data-cycle]").forEach(el=>{
    el.onclick=()=>showCycle(+el.dataset.cycle);
    el.addEventListener("mouseenter",()=>peekCycle(+el.dataset.cycle));      // hover lights the whole loop
    el.addEventListener("mouseleave",clearPeek);
  });
  box.querySelectorAll("[data-reqcycle]").forEach(el=>{
    el.onclick=()=>showCycle(+el.dataset.reqcycle,"req");
    el.addEventListener("mouseenter",()=>peekCycle(+el.dataset.reqcycle,"req"));
    el.addEventListener("mouseleave",clearPeek);
  });
  box.querySelectorAll("[data-isrc]").forEach(el=>el.onclick=()=>focusOrderingIssue(el.dataset.isrc, el.dataset.itgt));
  box.querySelectorAll(".ov-fold[data-fold]").forEach(h=>h.onclick=()=>{   // collapse/expand lower-severity tiers
    const b=document.getElementById("fold-"+h.dataset.fold); if(!b) return;
    const open=b.hasAttribute("hidden"); b.toggleAttribute("hidden",!open); h.classList.toggle("open",open);
  });
  const back=document.getElementById("issuesBack"); if(back) back.onclick=showOverview;
  updateFilterCounts(null);
}

function showCycle(i, kind){
  const req = kind==="req";
  const groups = req ? (GRAPH.stats.requirement_cycles||[]) : GRAPH.stats.cycles;
  const c=groups[i]; if(!c) return;
  const path = (!req && GRAPH.stats.cycle_paths) ? GRAPH.stats.cycle_paths[i] : null;

  // Preferred view: the actual elementary loop (ordered, with the directive per hop) rather
  // than the SCC membership blob. Every ordering edge means "source starts after target"
  // (Before= is stored reversed), so we phrase each hop uniformly as "after" and note the
  // authoring directive as provenance.
  if(path && path.edges && path.edges.length){
    stopFlow();
    cy.elements().addClass("faded").removeClass("hi root flow");
    const loopIds=[...new Set(path.nodes||[])];
    const col=cy.collection();
    loopIds.forEach(id=>{const n=cy.getElementById(id); if(n.length){n.removeClass("faded").addClass("hi"); col.merge(n);}});
    // Highlight exactly the loop arrows (each directed hop), not every edge among the nodes.
    path.edges.forEach(e=>{
      const s=cy.getElementById(e.source), t=cy.getElementById(e.target);
      if(s.length&&t.length){ let ed=s.edgesTo(t); if(ed.empty()) ed=s.edgesWith(t);
        ed.removeClass("faded").addClass("hi"); col.merge(ed); }
    });
    if(col.length) cy.animate({fit:{eles:col,padding:80},duration:REDUCED?0:300});
    CURRENT_ROOT=null;
    const loopLen=path.edges.length, scc=path.scc_size||loopLen;
    const chev=`<svg class="chev" width="11" height="11" viewBox="0 0 10 10"><path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linecap="round"/></svg>`;
    let html=`<div class="dt-top"><div class="dt-kind" style="color:var(--danger)">
        <span class="dot" style="background:${EDGE_COLORS.after}"></span>Ordering cycle · ${loopLen}-unit loop</div>
        <div class="dt-desc">These ${loopLen} units form a boot-ordering loop — each starts <b>after</b> the next, so it can never satisfy and systemd drops one job to boot (a race). Step through the hops with ◀ ▶ (they revolve), or read the ring on the canvas.${scc>loopLen?` ${scc-loopLen} more units are only entangled via shared hubs and clear once the loop is broken.`:""}</div></div>`
      + `<div class="edgelist-h"><span>Step through the loop</span><span class="ct" id="cycStepPos">1 / ${loopLen}</span></div>`
      + `<div class="cyc-stepper">`
      +   `<button class="cyc-nav" id="cycPrev" title="Previous hop (←)" aria-label="Previous hop">◀</button>`
      +   `<div class="cyc-step" id="cycStep"></div>`
      +   `<button class="cyc-nav" id="cycNext" title="Next hop (→)" aria-label="Next hop">▶</button>`
      + `</div>`
      + `<div class="cyc-dots" id="cycDots">`
      +   path.edges.map((e,k)=>`<button class="cyc-dot" data-k="${k}" title="hop ${k+1}" aria-label="hop ${k+1}"></button>`).join("")
      + `</div>`;
    if(scc>loopLen){                       // entangled units: collapsed by default (don't auto-open)
      html+=`<div class="ov-fold" data-fold="scc">${chev}<span>All entangled units</span><span class="ct">${c.length}</span></div>`
        + `<div class="ov-fold-body" id="fold-scc" hidden>`
        + c.map(id=>`<div class="edge-item" data-go="${esc(id)}"><span class="nm">${shortName(id)}</span></div>`).join("")
        + `</div>`;
    }
    html+=`<div class="actrow"><button class="btn" onclick="resetView()">Back to overview</button></div>`;
    const box=document.getElementById("inspBody"); box.innerHTML=html;
    _cycStepState={path, i, scc, step:0};
    document.getElementById("cycPrev").onclick=()=>renderCycleStep(_cycStepState.step-1);
    document.getElementById("cycNext").onclick=()=>renderCycleStep(_cycStepState.step+1);
    box.querySelectorAll(".cyc-dot").forEach(d=>d.onclick=()=>renderCycleStep(+d.dataset.k));
    const foldH=box.querySelector('.ov-fold[data-fold="scc"]');
    if(foldH) foldH.onclick=()=>{ const b=document.getElementById("fold-scc"); if(!b) return;
      const open=b.hasAttribute("hidden"); b.toggleAttribute("hidden",!open); foldH.classList.toggle("open",open); };
    // Entangled units (only reachable once the fold is opened) may navigate away for exploration.
    box.querySelectorAll("#fold-scc .edge-item[data-go]").forEach(el=>el.onclick=()=>{
      hideCycleOverlay();
      const n=cy.getElementById(el.dataset.go); if(n.length){selectNode(n);focusBranch(n);} });
    openCycleOverlay(path, {scc});         // big ring diagram over the canvas
    renderCycleStep(0);                    // start on the first hop
    return;
  }
  stopFlow();
  cy.elements().addClass("faded").removeClass("hi root flow");
  const col=cy.collection();
  c.forEach(id=>{const n=cy.getElementById(id); n.removeClass("faded").addClass("hi"); col.merge(n);});
  const ce=col.connectedEdges().filter(e=>col.contains(e.source())&&col.contains(e.target()));
  ce.removeClass("faded").addClass("hi");
  cy.animate({fit:{eles:col,padding:80},duration:REDUCED?0:300});
  CURRENT_ROOT=null;
  // The actual directives that close the loop — so you can see WHY it cycles
  // (e.g. one unit declaring both After= and Before= the same service).
  const want = req ? ["requires","binds_to"] : ["after","before"];
  const set=new Set(c);
  const loop=(GRAPH.edges||[]).filter(e=>want.includes(e.type)&&set.has(e.source)&&set.has(e.target));
  const desc = req
    ? "These units depend on each other via Requires/BindsTo. systemd starts them in parallel (no boot-order race), but the circular hard dependency is worth reviewing."
    : "These units form a loop in the boot ordering. systemd must break it to start, which can mean a unit starts before its data is ready — a common source of boot races.";
  let html=`<div class="dt-top"><div class="dt-kind" style="color:var(--danger)">
      <span class="dot" style="background:${EDGE_COLORS.requires}"></span>${req?"Circular requirement":"Dependency cycle"} · ${c.length} units</div>
      <div class="dt-desc">${desc}</div></div>`
    + `<div class="edgelist-h"><span>Loop members</span><span class="ct">${c.length}</span></div>`
    + c.map(id=>`<div class="edge-item" data-go="${esc(id)}" style="border-left-color:${EDGE_COLORS.requires}">
        <span class="nm">${shortName(id)}</span></div>`).join("");
  if(loop.length){
    html+=`<div class="edgelist-h"><span>Forming directives</span><span class="ct">${loop.length}</span></div>`
      + loop.map(e=>`<div class="edge-item"><span class="nm">${shortName(e.source)}</span>`
          + `<span class="ty" style="margin:0 6px;color:${EDGE_COLORS[e.type]||'#868E96'}">${(EDGE_LABEL[e.type]||e.type)}${e.origin?" · "+e.origin:""}</span>`
          + `<span class="nm">${shortName(e.target)}</span></div>`).join("");
  }
  html+=`<div class="actrow"><button class="btn" onclick="resetView()">Back to overview</button></div>`;
  document.getElementById("inspBody").innerHTML=html;
  document.getElementById("inspBody").querySelectorAll("[data-go]").forEach(el=>el.onclick=()=>{
    const n=cy.getElementById(el.dataset.go); if(n.length){selectNode(n);focusBranch(n);} });
}

/* Static `systemctl list-dependencies` tree for a unit, rebuilt from the graph. It mirrors real
   systemctl as closely as a static graph allows -- the only thing missing is the runtime status
   column (the live `*` active / `x` failed dots), which is not knowable without a running system.
   Everything else matches default systemctl:
     - the "pulls in" set: Requires=/Wants=/BindsTo=
     - ONLY target units are expanded recursively; every other unit is shown as a leaf (real
       systemctl behaves the same -- `--all` is needed to expand non-targets)
     - sort order: non-targets first, then targets, each case-insensitive
     - print-once: a target already expanded is listed again but not re-expanded
   Read-only monospace; capped so a huge root can't lock the panel. */
function depTreeHTML(rootId){
  const PULL=new Set(["requires","wants","binds_to"]);
  const out={};
  (GRAPH.edges||[]).forEach(e=>{
    if(PULL.has(e.type)){ (out[e.source]=out[e.source]||[]).push(e.target); }
  });
  // systemctl's list_dependencies_compare(): targets sort AFTER non-targets; otherwise
  // case-insensitive ASCII order (strcasecmp), which -- unlike localeCompare -- keeps '-'/'.'
  // ordering so e.g. var-volatile-cache precedes var-volatile.mount, matching the BMC output.
  const isTarget=u=>u.endsWith(".target");
  const cmp=(a,b)=>{
    if(isTarget(a)!==isTarget(b)) return isTarget(a)?1:-1;
    const la=a.toLowerCase(), lb=b.toLowerCase();
    return la<lb?-1:la>lb?1:0;
  };
  const childrenOf=u=>[...new Set((out[u]||[]).filter(t=>t!==u))].sort(cmp);
  const seen=new Set([rootId]);   // only targets are tracked/expanded; non-targets repeat as leaves
  const lines=[]; let count=0; const CAP=600;
  // Tree art matches systemctl exactly: each ancestor column is "| " (branch continues) or "  "
  // (last), and the item connector is "|-" / "`-" with the FULL unit name right after it.
  (function walk(u, prefix){
    const ch=childrenOf(u);
    ch.forEach((o,i)=>{
      if(count>=CAP) return;
      const last=i===ch.length-1, conn=last?"`-":"|-";
      count++;
      lines.push(esc(prefix+conn+o));
      if(isTarget(o) && !seen.has(o)){ seen.add(o); walk(o, prefix+(last?"  ":"| ")); }
    });
  })(rootId, "");
  if(!lines.length) return `<div class="none">no Requires/Wants dependencies</div>`;
  let body=esc(rootId)+"\n"+lines.join("\n");
  if(count>=CAP) body+="\n\u2026 (truncated)";
  return `<div class="tree">${body}</div>`;
}

/* Hover-peek: isolate ONE relationship in the graph while the cursor is over its card.
   Highlights the two units + the edge(s) between them and dims the rest, using dedicated
   classes (relpeek / relpeek-dim) so it overlays the persistent faded/hi selection state
   and fully restores it on mouse-out. */
function peekRel(focusedId, otherId, dir){
  if(!cy) return;
  const a=cy.getElementById(focusedId), b=cy.getElementById(otherId);
  if(!a.length || !b.length) return;
  let edges=(dir==="out")?a.edgesTo(b):b.edgesTo(a);
  if(edges.empty()) edges=a.edgesWith(b);            // conflicts / merged edges: any direction
  const keep=a.union(b).union(edges);
  cy.batch(()=>{ cy.elements().addClass("relpeek-dim"); keep.removeClass("relpeek-dim").addClass("relpeek"); });
}
function clearPeek(){ if(cy) cy.batch(()=>cy.elements().removeClass("relpeek relpeek-dim")); }

/* Hover-peek for a whole cycle: light up every unit AND every arrow that forms the loop
   (dimming the rest) while the cursor is over its issue row. Ordering cycles use the
   extracted elementary loop (cycle_paths) so only the real loop arrows glow; requirement
   cycles (no ordered path) fall back to the SCC members + the hard-dependency edges among
   them. Uses the same relpeek/relpeek-dim overlay as peekRel so it restores cleanly. */
function peekCycle(i, kind){
  if(!cy) return;
  const req = kind==="req";
  const path = (!req && GRAPH.stats.cycle_paths) ? GRAPH.stats.cycle_paths[i] : null;
  let keep = cy.collection();
  if(path && path.edges && path.edges.length){
    path.edges.forEach(e=>{
      const s=cy.getElementById(e.source), t=cy.getElementById(e.target);
      if(s.length) keep=keep.union(s);
      if(t.length) keep=keep.union(t);
      if(s.length && t.length){ let ed=s.edgesTo(t); if(ed.empty()) ed=s.edgesWith(t); keep=keep.union(ed); }
    });
  } else {
    const groups = req ? (GRAPH.stats.requirement_cycles||[]) : (GRAPH.stats.cycles||[]);
    const c = groups[i]; if(!c) return;
    const set = new Set(c);
    let nodescol = cy.collection();
    c.forEach(id=>{const n=cy.getElementById(id); if(n.length) nodescol=nodescol.union(n);});
    const edges = nodescol.connectedEdges().filter(e=>set.has(e.source().id())&&set.has(e.target().id()));
    keep = nodescol.union(edges);
  }
  if(keep.empty()) return;
  cy.batch(()=>{ cy.elements().addClass("relpeek-dim"); keep.removeClass("relpeek-dim").addClass("relpeek"); });
}

/* ===== Big cycle overlay — a full-canvas ring diagram of one ordering loop ==============
   Opened from an Issues cycle card. Draws the loop as a ring of unit cards with directed
   arcs (each "─after→" the next), so the cycle is large and immediately legible instead of a
   cramped side list. Self-contained (SVG arcs + absolutely-positioned HTML cards); does not
   move the underlying graph. */
let _cycOvPath=null, _cycOvMeta=null, _cycOvWired=false, _cycStepState=null;
const CYC_OV_COL={after:"#1F6FD0", before:"#6741D9"};
function hideCycleOverlay(){ const ov=document.getElementById("cycleOv"); if(ov) ov.hidden=true; _cycOvPath=null; if(typeof clearPeek==="function") clearPeek(); }
function pulseRingNode(id){
  document.querySelectorAll("#cycOvStage .cyc-nodebox").forEach(el=>{
    if(el.dataset.id===id){ el.classList.remove("pulse"); void el.offsetWidth; el.classList.add("pulse"); }
  });
}
function openCycleOverlay(path, meta){
  const ov=document.getElementById("cycleOv");
  if(!ov || !path || !path.edges || !path.edges.length) return;
  _cycOvPath=path; _cycOvMeta=meta||{};
  if(!_cycOvWired){
    const cb=document.getElementById("cycOvClose"); if(cb) cb.onclick=hideCycleOverlay;
    document.addEventListener("keydown",e=>{
      if(/^(INPUT|TEXTAREA|SELECT)$/.test((e.target&&e.target.tagName)||"")) return;
      if(e.key==="Escape" && ov && !ov.hidden){ hideCycleOverlay(); return; }
      // ◀ ▶ walk the loop whenever the stepper is on screen (overlay open or not)
      if(_cycStepState && document.getElementById("cycStep")){
        if(e.key==="ArrowRight"){ renderCycleStep(_cycStepState.step+1); e.preventDefault(); }
        else if(e.key==="ArrowLeft"){ renderCycleStep(_cycStepState.step-1); e.preventDefault(); }
      }
    });
    window.addEventListener("resize",()=>{ if(ov && !ov.hidden && _cycOvPath) renderCycleOverlay(_cycOvPath,_cycOvMeta); });
    _cycOvWired=true;
  }
  ov.hidden=false;
  renderCycleOverlay(path, _cycOvMeta);   // measure after unhide so the stage has a size
}
function renderCycleOverlay(path, meta){
  const stage=document.getElementById("cycOvStage");
  const svg=document.getElementById("cycOvSvg");
  const titleEl=document.getElementById("cycOvTitle");
  const footEl=document.getElementById("cycOvFoot");
  if(!stage || !svg) return;
  const loopLen=path.edges.length, scc=(meta&&meta.scc)||loopLen;
  if(titleEl) titleEl.innerHTML=`<span class="dot" style="background:var(--danger)"></span>Ordering cycle`
    + `<span class="cyc-ov-sub">${loopLen}-unit loop${scc>loopLen?` · ${scc} units entangled`:""} — each unit must start <b>after</b> the next, so it can never resolve</span>`;
  if(footEl) footEl.innerHTML=`<span class="lk"><span class="sw" style="border-color:${CYC_OV_COL.after}"></span>After=</span>`
    + `<span class="lk"><span class="sw" style="border-color:${CYC_OV_COL.before}"></span>Before= (reversed)</span>`
    + `<span>Each arrow points from a unit to the one it must start <b>after</b>; follow them around to see why it can never satisfy.</span>`;
  const W=stage.clientWidth||900, H=stage.clientHeight||600;
  const nodes=path.edges.map(e=>e.source), N=nodes.length;
  const cx=W/2, cyc=H/2, R=Math.max(130, Math.min(W,H)*0.33);
  const pos=nodes.map((id,i)=>{ const a=-Math.PI/2 + i*2*Math.PI/N;
    return {id, x:cx+R*Math.cos(a), y:cyc+R*Math.sin(a)}; });
  let defs=`<defs>`;
  Object.entries(CYC_OV_COL).forEach(([k,c])=>{
    defs+=`<marker id="cyc-arw-${k}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="${c}"/></marker>`;
  });
  defs+=`</defs>`;
  let bodySvg="";
  path.edges.forEach((e,k)=>{
    const a=pos[k], b=pos[(k+1)%N], c=CYC_OV_COL[e.type]||CYC_OV_COL.after;
    const dx=b.x-a.x, dy=b.y-a.y, len=Math.hypot(dx,dy)||1, ux=dx/len, uy=dy/len, pad=Math.min(92,len*0.32);
    const x1=a.x+ux*pad, y1=a.y+uy*pad, x2=b.x-ux*pad, y2=b.y-uy*pad;
    const mx=(x1+x2)/2, my=(y1+y2)/2, ox=mx-cx, oy=my-cyc, ol=Math.hypot(ox,oy)||1, bow=Math.min(42,len*0.12);
    const qx=mx+(ox/ol)*bow, qy=my+(oy/ol)*bow;
    bodySvg+=`<path class="cyc-arc" data-k="${k}" d="M${x1} ${y1} Q ${qx} ${qy} ${x2} ${y2}" fill="none" stroke="${c}" stroke-width="2.5" marker-end="url(#cyc-arw-${e.type==='before'?'before':'after'})"/>`;
    const dir=e.type==='before'?'Before=':'After=';
    bodySvg+=`<g><rect class="cyc-arclabel-bg" x="${qx-34}" y="${qy-11}" width="68" height="22" rx="6" stroke="${c}" stroke-opacity="0.45"/>`
      + `<text x="${qx}" y="${qy+4}" text-anchor="middle" font-size="11.5" fill="${c}" style="font-family:var(--mono);font-weight:600">${dir}</text></g>`;
  });
  svg.setAttribute("viewBox",`0 0 ${W} ${H}`);
  svg.innerHTML=defs+bodySvg;
  stage.querySelectorAll(".cyc-nodebox").forEach(n=>n.remove());
  pos.forEach((p,i)=>{
    const box=document.createElement("div");
    box.className="cyc-nodebox"; box.dataset.id=p.id; box.dataset.i=i; box.title=p.id;
    box.style.left=p.x+"px"; box.style.top=p.y+"px";
    box.innerHTML=`<span class="cyc-nb-num">${i+1}</span><span class="cyc-nb-name">${esc(p.id)}</span>`;
    box.onclick=()=>{ if(_cycStepState) renderCycleStep(i); };   // stay in the cycle; drive the stepper
    stage.appendChild(box);
  });
  if(_cycStepState) renderCycleStep(_cycStepState.step);         // keep emphasis in sync after re-render
}

/* Revolving stepper: walk the loop one hop at a time as an "ordering" .rel card (the same card
   component the "ordering without pull" issues use). Advancing wraps around, so it revolves. Also
   emphasizes the current node + arc in the ring and isolates the edge in the graph behind. */
function renderCycleStep(k){
  const st=_cycStepState; if(!st || !st.path || !st.path.edges.length) return;
  const N=st.path.edges.length; st.step=((k%N)+N)%N;
  const e=st.path.edges[st.step];
  const col=CYC_OV_COL[e.type]||CYC_OV_COL.after;
  const dir=e.type==="before"?"Before=":"After=";
  const org=e.origin==="implicit"?"systemd default":(e.origin||"");
  const auth=e.origin && e.origin!=="implicit";
  const nv=((NODE[e.source]||{}).is_nvidia)||((NODE[e.target]||{}).is_nvidia);
  const note=auth
    ? `Authored ordering directive (<b>${esc(org)}</b>). Removing this one edge breaks the loop here.`
    : `Injected by systemd's default dependencies — not authored in any unit file.`;
  const card=`<div class="rel" style="border-left-color:${col}">`
    + `<div class="rel-line"><span class="rel-foc">${esc(e.source)}</span>`
    + `<span class="rel-verb" style="color:${col};background:${col}14;border-color:${col}33">starts after</span>`
    + `<b class="rel-other">${esc(e.target)}</b></div>`
    + `<div class="rel-note">${note}</div>`
    + `<div class="rel-meta"><span class="rel-sem" style="color:${col}">${dir}</span>`
    + `<span class="rel-og">${esc(org)}</span>${nv?`<span class="rel-og">nvidia</span>`:""}`
    + `<span class="rel-og">hop ${st.step+1} of ${N}</span></div></div>`;
  const stepEl=document.getElementById("cycStep"); if(stepEl) stepEl.innerHTML=card;
  const posEl=document.getElementById("cycStepPos"); if(posEl) posEl.textContent=`${st.step+1} / ${N}`;
  const dotsEl=document.getElementById("cycDots");
  if(dotsEl) dotsEl.querySelectorAll(".cyc-dot").forEach((d,di)=>d.classList.toggle("on",di===st.step));
  const svg=document.getElementById("cycOvSvg");
  if(svg) svg.querySelectorAll("path.cyc-arc").forEach(p=>p.classList.toggle("cur",+p.dataset.k===st.step));
  document.querySelectorAll("#cycOvStage .cyc-nodebox").forEach(b=>{
    const bi=+b.dataset.i; b.classList.toggle("cur", bi===st.step || bi===(st.step+1)%N);
  });
  if(cy) peekRel(e.source, e.target, "out");   // isolate this edge in the graph (visible if overlay closed)
}

/* ===== Inspector: node detail ========================================= */
function showDetail(node){
  const id=node.id(), nd=NODE[id]||{}, m=nd.meta||{};
  const kind=node.data("kind");
  const kc=KIND_COLORS[kind]||"#868E96";
  clearPeek();                                         // drop any stale hover-peek from the previous panel

  const repos=m.sub_layers||(m.sub_layer?[m.sub_layer]:[]);
  const chips=[];
  if(nd.is_nvidia) chips.push(`<span class="chip ok">NVIDIA</span>`);
  else chips.push(`<span class="chip">upstream / context</span>`);
  if(m.is_dbus_service) chips.push(`<span class="chip b">D-Bus service</span>`);
  if(m.is_oneshot) chips.push(`<span class="chip">oneshot</span>`);
  if(m.service_type && !m.is_oneshot && !m.is_dbus_service) chips.push(`<span class="chip">${esc(m.service_type)}</span>`);
  if(nd.is_template) chips.push(`<span class="chip">template</span>`);
  if(nd.is_boot_hub) chips.push(`<span class="chip">boot hub</span>`);
  if(nd.is_app_anchor) chips.push(`<span class="chip">convergence anchor</span>`);
  if(nd.in_cycle) chips.push(`<span class="chip warn">in cycle</span>`);
  if(nd.in_req_cycle) chips.push(`<span class="chip warn">circular requirement</span>`);
  // Repo chips are clickable -> focus that repo.
  repos.forEach(r=>chips.push(
    `<span class="chip b repochip" data-repo="${esc(r)}" style="cursor:pointer">
      <span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${repoColor(r)};vertical-align:middle;margin-right:4px"></span>${esc(r)}</span>`));
  (m.recipes||(m.recipe?[m.recipe]:[])).forEach(rc=>chips.push(`<span class="chip">recipe: ${esc(rc)}</span>`));

  // origin string folds the merged edge's variants (origin · condition) into one label.
  const ostr=e=>{const v=e.data("variants");return v&&v.length?[...new Set(v)].join(", "):(e.data("origin")||"");};
  const isConf=e=>e.data("etype")==="conflicts";
  const mwOf=e=>({mw:!!e.data("mw"),mwp:e.data("mwPath")});
  // The declutter toggles (hide hubs / hide anchors) wall off those neighbours in the graph the
  // same way branch() does, so a service's dependency arrows appear and disappear with the toggles.
  // Mirror that wall here so the count tiles + lists below report exactly the deps that are actually
  // drawn -- "6 arrows visible -> show 6" -- and recompute (refreshInspectorCounts) when a toggle flips.
  // NVIDIA-only is intentionally NOT applied: a focused service always draws its full neighbourhood,
  // so those arrows stay visible and must keep counting.
  const deps=node.outgoers("edge").filter(e=>!isConf(e)&&!isWalled(e.target())).map(e=>({n:e.target().id(),t:e.data("etype"),o:ostr(e),ord:!!e.data("ordered"),...mwOf(e)}));
  const rdeps=node.incomers("edge").filter(e=>!isConf(e)&&!isWalled(e.source())).map(e=>({n:e.source().id(),t:e.data("etype"),o:ostr(e),ord:!!e.data("ordered"),...mwOf(e)}));
  // Conflicts is mutual exclusion (not a dependency) -- list separately, deduped across directions.
  const confSet=new Set();
  node.connectedEdges().filter(isConf).forEach(e=>{const o=e.source().id()===id?e.target():e.source(); if(!isWalled(o)) confSet.add(o.id());});
  const confs=[...confSet].map(n=>({n,t:"conflicts",o:""}));

  // mapper-wait marker: this dependency was resolved from `…=mapper-wait@<path>` to the
  // service that publishes <path>. It IS a normal After/Wants, just mediated by the bus.
  const mwShort=p=>p?p.split("/").filter(Boolean).slice(-2).join("/"):"";

  // Each relationship renders as a plain-English sentence with the systemd direction baked in.
  //   dir "out" = THIS unit depends on the other (this → other): focused unit is the subject.
  //   dir "in"  = the OTHER unit depends on this (other → this): the other is the subject.
  // Either way the OTHER unit is the bold, clickable part and the focused unit is muted, so a
  // row reads e.g. "foo  requires  bar" or "bar  starts after  foo".
  const REL_ORDER={requires:0,binds_to:1,wants:2,after:3,before:4,conflicts:5};
  const relVerb=(t,ord)=>{
    if(t==="requires") return ord?"requires & starts after":"requires";
    if(t==="wants")    return ord?"wants & starts after":"wants";
    if(t==="binds_to") return "is bound to";
    if(t==="after")    return "starts after";
    if(t==="before")   return "starts before";
    if(t==="conflicts")return "conflicts with";
    return t;
  };
  // The trailing consequence, phrased so the whole row reads as one sentence about boot.
  const relNote=(t,dir,mw)=>{
    let s;
    switch(t){
      case "requires": s=dir==="out"?"it must boot first, or this unit fails to start"
                                    :"it can’t boot unless this unit is running"; break;
      case "binds_to": s=dir==="out"?"and is stopped automatically if it stops"
                                    :"and it is stopped automatically if this unit stops"; break;
      case "wants":    s=dir==="out"?"if it’s available — this unit still boots if it fails"
                                    :"if available — it still boots if this unit fails"; break;
      case "after":    s="boot-order only — this is sequence, not a dependency"; break;
      case "before":   s="boot-order only — this is sequence, not a dependency"; break;
      case "conflicts":s="the two can never be active at the same time"; break;
      default: s="";
    }
    if(mw) s="once its D-Bus object appears on the bus — "+s;
    return s;
  };
  const SEM={requires:"hard dependency",binds_to:"fate-shared",wants:"soft dependency",
             after:"ordering",before:"ordering",conflicts:"mutual exclusion"};
  const verbPill=x=>{
    const col=EDGE_COLORS[x.t]||'#AAB2C0';
    return `<span class="rel-verb" style="color:${col};background:${col}14;border-color:${col}33">${relVerb(x.t,x.ord)}</span>`;
  };
  // ONE card per related unit: if there are several edges to the same unit (e.g. Requires=
  // AND a bare After=, or Requires + Wants), they're combined into a single card -- the verbs
  // appear together in the headline and each gets its own note line, so a unit never produces
  // two near-duplicate cards.
  const relCard=(g,dir)=>{
    const rels=g.rels.slice().sort((a,b)=>(REL_ORDER[a.t]??9)-(REL_ORDER[b.t]??9));
    const col0=EDGE_COLORS[rels[0].t]||'#AAB2C0';
    const other=`<b class="rel-other">${shortName(g.n)}</b>`;
    const foc=`<span class="rel-foc">${shortName(id)}</span>`;
    const pills=rels.map(verbPill).join("");
    const sentence=(dir==="out")?`${foc} ${pills} ${other}`:`${other} ${pills} ${foc}`;
    const notes=rels.map(x=>`<div class="rel-note">${relNote(x.t,dir,x.mw)}</div>`).join("");
    const mwRel=rels.find(x=>x.mw);
    const meta=[...new Set(rels.map(x=>SEM[x.t]).filter(Boolean))].map(s=>`<span class="rel-sem">${s}</span>`)
      .concat([...new Set(rels.map(x=>x.o).filter(Boolean))].map(o=>`<span class="rel-og">${esc(o)}</span>`))
      .concat(mwRel?[`<span class="og mw" title="mapper-wait on ${esc(mwRel.mwp||'')}">via D-Bus · ${esc(mwShort(mwRel.mwp))}</span>`]:[])
      .join("");
    return `<div class="rel" data-go="${esc(g.n)}" data-dir="${dir}" style="border-left-color:${col0}">
      <div class="rel-line">${sentence}</div>
      ${notes}
      <div class="rel-meta">${meta}</div>
    </div>`;
  };
  const relRows=(arr,dir)=>{
    if(!arr.length) return `<div class="none">none</div>`;
    const groups=new Map();
    for(const x of arr){ if(!groups.has(x.n)) groups.set(x.n,{n:x.n,rels:[]}); groups.get(x.n).rels.push(x); }
    const ord=g=>Math.min(...g.rels.map(x=>REL_ORDER[x.t]??9));
    return [...groups.values()].sort((a,b)=>ord(a)-ord(b)||a.n.localeCompare(b.n))
      .map(g=>relCard(g,dir)).join("");
  };

  // SECTION 1 — identity + actions: what this unit is, and the controls that act on it.
  let html=`<div class="dt-top">
    <div class="dt-kind"><span class="dot" style="background:${kc}"></span>${kind}</div>
    <div class="dt-name">${esc(id)}</div>
    ${m.description?`<div class="dt-desc">${esc(m.description)}</div>`:""}
    ${chips.length?`<div class="chips">${chips.join("")}</div>`:""}
  </div>`;
  html+=`<div class="actrow">
    <button class="btn primary" id="focusAct">Fit branch</button>
    <button class="btn" id="expandAct" title="Show one more hop">＋ Expand</button>
    <button class="btn" id="resetAct">Reset</button>
  </div>`;

  // SECTION 2 — Dependencies (static systemd). The count tiles are the triggers: click
  // "depended-on" / "depends-on" to reveal the exact list (hidden by default).
  html+=`<div class="sec-cap dep"><span class="dot"></span>Dependencies</div>`;
  html+=`<div class="metrics">
    <div class="metric click" data-sec="rdeps"><div class="n">${rdeps.length}</div><div class="l">needed by ▾</div></div>
    <div class="metric click" data-sec="deps"><div class="n">${deps.length}</div><div class="l">depends on ▾</div></div>
  </div>`;
  html+=`<div class="edgelist-body rels" id="sec-rdeps" hidden>${relRows(rdeps,"in")}</div>`;
  html+=`<div class="edgelist-body rels" id="sec-deps" hidden>${relRows(deps,"out")}</div>`;

  // Conflicts (mutual exclusion, not a real dependency) still belongs to the systemd
  // relationship picture, so it stays inside the Dependencies section as a small collapsible.
  if(confs.length) html+=`<div class="edgelist-h toggle-h" data-sec="confs"><span class="arr">⊘</span><span>Conflicts with</span><span class="ct">${confs.length}</span>`
    + `<svg class="chev" width="11" height="11" viewBox="0 0 10 10"><path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linecap="round"/></svg></div>`
    + `<div class="edgelist-body rels" id="sec-confs" hidden>${relRows(confs,"out")}</div>`;

  // tree — the static `systemctl list-dependencies` view (recursive Requires/Wants), collapsible.
  html+=`<div class="edgelist-h toggle-h treehdr" data-sec="tree"><span class="arr mono">systemctl list-dependencies</span><span class="static-tag">(Static)</span>`
    + `<svg class="chev" width="12" height="12" viewBox="0 0 10 10"><path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linecap="round"/></svg></div>`
    + `<div class="edgelist-body" id="sec-tree" hidden>${depTreeHTML(id)}</div>`;

  const box=document.getElementById("inspBody"); box.innerHTML=html;
  document.getElementById("focusAct").onclick=()=>focusBranch(node);
  document.getElementById("resetAct").onclick=resetView;
  document.getElementById("expandAct").onclick=()=>{
    const dEl=document.getElementById("depth");
    dEl.value=Math.min(8,(+dEl.value)+1); dEl.dispatchEvent(new Event("input"));
  };
  box.querySelectorAll("[data-go]").forEach(el=>el.onclick=()=>{
    const n=cy.getElementById(el.dataset.go); if(n.length){selectNode(n);focusBranch(n);} });
  // Hovering a relationship card isolates just that edge in the graph (and restores on leave).
  box.querySelectorAll(".rel[data-go]").forEach(el=>{
    el.addEventListener("mouseenter",()=>peekRel(id, el.dataset.go, el.dataset.dir));
    el.addEventListener("mouseleave",clearPeek);
  });
  box.querySelectorAll(".repochip[data-repo]").forEach(el=>el.onclick=()=>focusRepo(el.dataset.repo));
  box.querySelectorAll("[data-sec]").forEach(h=>h.onclick=()=>{   // metric tiles + conflicts header
    const body=document.getElementById("sec-"+h.dataset.sec); if(!body) return;
    const willOpen=body.hasAttribute("hidden");
    body.toggleAttribute("hidden", !willOpen); h.classList.toggle("open", willOpen);
  });
}

/* Re-render the open inspector after a declutter toggle so its dependency tiles + lists track the
   currently drawn arrows (showDetail now walls hubs/anchors the same way the graph does). Preserve
   which collapsible sections were expanded so toggling a filter doesn't fold them shut underfoot. */
function refreshInspectorCounts(){
  if(!CURRENT_ROOT) return;
  const box=document.getElementById("inspBody"); if(!box) return;
  const open=[...box.querySelectorAll("[data-sec]")]
    .filter(h=>{ const b=document.getElementById("sec-"+h.dataset.sec); return b && !b.hasAttribute("hidden"); })
    .map(h=>h.dataset.sec);
  showDetail(CURRENT_ROOT);
  open.forEach(sec=>{
    const b=document.getElementById("sec-"+sec); const h=box.querySelector(`[data-sec="${sec}"]`);
    if(b){ b.removeAttribute("hidden"); if(h) h.classList.add("open"); }
  });
}

/* ===== Filters / hubs ================================================= */
/* Hard hides: NVIDIA-only + generic boot hubs + app convergence anchors.
   Edges follow endpoint + type filters. */
/* Repo focus membership: the focused repo's nodes (members) plus their direct
   neighbours (context, often other repos -- the cross-repo dependencies we want
   to keep visible). null when no repo is focused. */
function repoSets(){
  if(!REPO_FOCUS) return null;
  const members=new Set();
  cy.nodes().forEach(n=>{ if(inRepo(n.id(),REPO_FOCUS)) members.add(n.id()); });
  const context=new Set();
  members.forEach(id=>cy.getElementById(id).neighborhood("node").forEach(nb=>{
    if(!members.has(nb.id())) context.add(nb.id());
  }));
  return {members,context};
}

/* Hard hides: NVIDIA-only + generic boot hubs + app convergence anchors + (when a
   repo is focused) everything that isn't a member or a direct neighbour. Members
   render full; context renders faded so the repo is clearly the subject while its
   cross-repo links stay readable. */
/* Which nodes are hidden, computed from data + toggles (NOT from rendered style).
   Shared by node and edge visibility so the two never disagree, and so edge
   visibility doesn't depend on reading back a display value that the renderer may
   not have committed yet (the cause of edges not drawing until the first filter
   toggle on a fresh focused load). */
function hiddenNodeSet(rs){
  const nvOnly=$("nvOnly").checked;
  const hidden=new Set();
  cy.nodes().forEach(n=>{
    const id=n.id();
    let hide=(nvOnly && n.data("nv")!==1) || isWalled(n);
    if(rs && !rs.members.has(id) && !rs.context.has(id)) hide=true;
    if(hide) hidden.add(id);
  });
  return hidden;
}
function applyVisibility(){
  const rs=repoSets();
  const hidden=hiddenNodeSet(rs);
  cy.batch(()=>{
    cy.nodes().forEach(n=>{
      const id=n.id();
      n.style("display",hidden.has(id)?"none":"element");
      n.toggleClass("ctx", !!(rs && !rs.members.has(id) && rs.context.has(id)));
    });
  });
  applyFilters(rs, hidden);
}
function applyFilters(rs, hidden){
  if(!rs || !rs.members) rs=repoSets();   // also handles the Event from a filter checkbox
  if(!hidden) hidden=hiddenNodeSet(rs);   // standalone call (filter toggle): derive, don't read style
  const on=new Set([...document.querySelectorAll('#filters input:checked')].map(i=>i.dataset.t));
  const showDeps = showDepLines();
  cy.batch(()=>{
    cy.edges().forEach(e=>{
      const ep=!hidden.has(e.source().id()) && !hidden.has(e.target().id());
      e.style("display",(showDeps && ep && on.has(e.data("etype")))?"element":"none");
      e.toggleClass("ctx", !!(rs && !(rs.members.has(e.source().id()) && rs.members.has(e.target().id()))));
    });
  });
}

/* Choosing a repo: filter to it, relayout just the visible subset so the repo's
   own structure is legible (force-directed otherwise scatters it across the whole
   canvas), then fit. Passing "" clears the focus and restores the full graph. */
function focusRepo(r){
  REPO_FOCUS=r||"";
  document.getElementById("repoFocus").value=REPO_FOCUS;
  CURRENT_ROOT=null;
  cy.elements().removeClass("faded hi root flow");
  applyVisibility();
  showOverview();
  setHash({repo:REPO_FOCUS||undefined});   // keep dataset/branch when focusing a repo
  if(REPO_FOCUS) relayoutVisibleThenFit();
  else cy.animate({fit:{padding:40},duration:REDUCED?0:300});
}
function relayoutVisibleThenFit(){
  const vis=cy.elements(":visible");
  if(!vis.length) return;
  const l=vis.layout(layoutOpts(document.getElementById("layoutSel").value,
                                document.getElementById("spread").value));
  l.one("layoutstop",fitRepo);
  l.run();
}
function fitRepo(){
  const col=cy.nodes().filter(n=>n.style("display")!=="none" && !n.hasClass("ctx"));
  if(col.length) cy.animate({fit:{eles:col,padding:60},duration:REDUCED?0:300});
}

/* ===== Search (type-ahead) ============================================ */
const searchEl=document.getElementById("search"), resultsEl=document.getElementById("results");
let activeRes=-1, matches=[];
// Show a generous slice and let the dropdown scroll (CSS max-height + overflow-y). A 1300-unit
// graph can match hundreds on a short query, so cap the DOM and tell the user to keep typing
// rather than render the whole list.
const MAX_RESULTS=50;
function runSearch(){
  const q=searchEl.value.trim().toLowerCase();
  if(!q){ closeResults(); return; }
  const all=GRAPH.nodes.filter(n=>n.id.toLowerCase().includes(q));
  matches=all.slice(0,MAX_RESULTS);
  activeRes=-1;
  if(!matches.length){ resultsEl.innerHTML=`<div class="res-empty">No unit matches “${esc(q)}”.</div>`; resultsEl.classList.add("open"); return; }
  resultsEl.innerHTML=matches.map((n,i)=>
    `<div class="res" data-i="${i}"><span class="dot" style="background:${KIND_COLORS[n.kind]||'#868E96'}"></span>
      <span class="nm">${shortName(n.id)}</span><span class="kd">${n.kind}</span></div>`).join("")
    + (all.length>matches.length?`<div class="res-more">+${all.length-matches.length} more — keep typing to narrow</div>`:"");
  resultsEl.classList.add("open");
  resultsEl.scrollTop=0;
  resultsEl.querySelectorAll(".res").forEach(el=>el.onclick=()=>pickResult(+el.dataset.i));
}
function pickResult(i){
  const n=matches[i]; if(!n) return;
  const node=cy.getElementById(n.id);
  if(node.length){ selectNode(node); focusBranch(node); }
  closeResults(); searchEl.blur();
}
function closeResults(){ resultsEl.classList.remove("open"); resultsEl.innerHTML=""; activeRes=-1; }
function moveActive(d){
  const items=resultsEl.querySelectorAll(".res"); if(!items.length) return;
  activeRes=(activeRes+d+items.length)%items.length;
  items.forEach((el,i)=>el.classList.toggle("active",i===activeRes));
  items[activeRes].scrollIntoView({block:"nearest"});
}

/* ===== Helpers ======================================================== */
function esc(s){ return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }

/* ===== Wiring ========================================================= */
document.getElementById("layoutSel").addEventListener("change",runLayout);
document.getElementById("spread").addEventListener("input",e=>document.getElementById("spreadVal").textContent=e.target.value);
document.getElementById("spread").addEventListener("change",runLayout);
document.getElementById("colorMode").addEventListener("change",()=>{applyStyles();renderLegend();});
document.getElementById("sizeMode").addEventListener("change",()=>{applyStyles();renderLegend();});
// Re-apply visibility, then re-derive whatever view is active: a selected branch
// (hubs/anchors are traversal walls) or just the filtered graph.
function refreshView(){
  if(CURRENT_ROOT) selectNode(CURRENT_ROOT,true);   // selectNode re-applies the filtered base itself
  else applyVisibility();
  updateFilterCounts(CURRENT_ROOT);                 // left rail: relationship-type counts track the now-visible subgraph
  refreshInspectorCounts();                         // right rail: selected service's dep tiles track it too (no-op when nothing selected)
}
// A relationship-type toggle must re-derive the focused branch (which depends on the enabled
// types), not just re-filter edge display — otherwise the focus and the filters disagree.
function onFilterChange(){ refreshView(); }
document.getElementById("hideHubs").addEventListener("change",refreshView);
document.getElementById("nvOnly").addEventListener("change",refreshView);
document.getElementById("depToggle").addEventListener("change",refreshView);   // turn dep lines on/off

document.getElementById("repoFocus").addEventListener("change",e=>focusRepo(e.target.value));
// Coalesce depth-slider drags to one re-render per animation frame — selectNode is heavy
// (full visibility pass + branch walk). The readout updates every tick; the graph re-renders
// at the latest slider value when the frame fires.
let depthRAF=null;
document.getElementById("depth").addEventListener("input",()=>{
  const v=+document.getElementById("depth").value;
  document.getElementById("depthVal").textContent = v>=8 ? "all" : v;
  if(!CURRENT_ROOT || depthRAF) return;
  depthRAF=requestAnimationFrame(()=>{ depthRAF=null; selectNode(CURRENT_ROOT, true); });
});

document.getElementById("railBtn").onclick=()=>{
  document.getElementById("rail").classList.toggle("collapsed");
  setTimeout(()=>cy.resize(),0);
};
document.getElementById("zoomIn").onclick=()=>cy.zoom({level:cy.zoom()*1.3,renderedPosition:{x:cy.width()/2,y:cy.height()/2}});
document.getElementById("zoomOut").onclick=()=>cy.zoom({level:cy.zoom()/1.3,renderedPosition:{x:cy.width()/2,y:cy.height()/2}});
document.getElementById("fitBtn").onclick=()=>cy.animate({fit:{padding:40},duration:REDUCED?0:300});

document.getElementById("legendH").onclick=()=>document.getElementById("legend").classList.toggle("closed");
document.getElementById("encH").onclick=()=>document.getElementById("encGrp").classList.toggle("closed");

document.getElementById("dataset").addEventListener("change",e=>{
  closeResults(); stopFlow(); REPO_FOCUS="";
  // Manual pick: reset the fragment to just the dataset (drops any branch/select chip).
  history.replaceState(null,"","#dataset="+encodeURIComponent(e.target.value));
  if(cy) cy.destroy();
  load(e.target.value);
});

searchEl.addEventListener("input",runSearch);
searchEl.addEventListener("focus",()=>{ if(searchEl.value.trim()) runSearch(); });
searchEl.addEventListener("keydown",e=>{
  if(e.key==="ArrowDown"){ e.preventDefault(); moveActive(1); }
  else if(e.key==="ArrowUp"){ e.preventDefault(); moveActive(-1); }
  else if(e.key==="Enter"){ e.preventDefault(); pickResult(activeRes>=0?activeRes:0); }
  else if(e.key==="Escape"){ closeResults(); searchEl.blur(); }
});
document.addEventListener("click",e=>{ if(!e.target.closest(".search")) closeResults(); });

document.addEventListener("keydown",e=>{
  if(e.key==="/" && document.activeElement!==searchEl){ e.preventDefault(); searchEl.focus(); searchEl.select(); }
  else if(e.key==="Escape" && document.activeElement!==searchEl){
    resetView();
  }
});

// Ensure the dataset picker has an option for `file` (per-branch graphs aren't in the
// static list) and select it. Labels the option by branch when known.
function ensureDatasetOption(file){
  const sel=document.getElementById("dataset");
  if(!sel) return;
  if(![...sel.options].some(o=>o.value===file)){
    const o=document.createElement("option");
    const br=hashParam("branch");
    o.value=file; o.textContent = br ? ("branch · "+br) : file;
    sel.insertBefore(o, sel.firstChild);
  }
  sel.value=file;
}

// Re-target when the URL fragment changes — the launcher reopening an already-open tab.
// If the dataset itself changed (a different `depgraph <branch>`), reload it; otherwise
// just re-apply the node/repo focus. In-app navigation uses replaceState (no hashchange),
// so this never fires on normal clicking.
window.addEventListener("hashchange", ()=>{
  const ds=hashParam("dataset")||"data/graph.json";
  if(ds!==CURRENT_DATASET){
    closeResults(); stopFlow(); REPO_FOCUS="";
    ensureDatasetOption(ds);
    if(cy) cy.destroy();
    load(ds);                 // load() ends with applyHashSelection()
  }else{
    applyHashSelection();
  }
});

// Boot: honor a #dataset= deep link (per-branch graph from `depgraph <branch>`), else the
// committed default. Reflect the choice in the picker so the dropdown stays in sync.
(function boot(){
  const ds=hashParam("dataset")||"data/graph.json";
  ensureDatasetOption(ds);
  load(ds);
})();
