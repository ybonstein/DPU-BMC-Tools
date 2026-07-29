# dep-graph — OpenBMC service dependency map

An offline, interactive map of the **systemd** service/target dependency graph for an OpenBMC
**built image**. It answers "where does my service fit, what starts before/after it, and what
depends on it?" — which `systemd-analyze` can't at our scale. Strictly built-image based: no live
BMC, no git fetch, no network.

**This README is in four parts:**
1. **Command-line usage** — running `depgraph` (browser UI) and `depquery` (headless).
2. **UI features** — what the interactive map lets you do.
3. **Parser logic** — how the graph is reconstructed from a built image.
4. **AI agent** — the bundled skill that lets an agent query the graph.

## Quick start
Point the tool at your **build directory** — the Yocto build dir that holds `tmp/work` (where the
image is assembled). That's all it needs:

```sh
cd dep-graph
./depgraph --builddir <build-dir>
```

Example:
```sh
./depgraph --builddir /data/openbmc-2410/build
```
`depgraph` finds the image rootfs under that build dir
(`tmp*/work/<machine>-openbmc-*/obmc-phosphor-image/*/rootfs`), reads it, and opens the interactive
map in your browser — offline, on `127.0.0.1` (needs `python3` + a browser).

- **`--builddir`** = the build dir holding `tmp/work`. A different branch/build is a different dir.
- **`--machine`** = the board (`lupine`, `moonraker`, …). Optional — needed only when several boards
  are built under the same build dir; otherwise it's auto-detected.

NVIDIA vendor/layer provenance labels are recovered automatically from the OpenBMC source tree found
by walking up from the build dir to a `meta-nvidia` clone (override with `--openbmc`).

## Commands
```sh
./depgraph --builddir <build-dir>                     # open the graph
./depgraph --builddir <build-dir> --machine <board>   # pick the board when several are built
./depgraph --builddir <build-dir> <service>           # open focused on a service (fuzzy name)
./depgraph --stop                                     # stop the server
```
`./depgraph -h` lists the full flag set (`--image`, `--host`, `--dataset`, `-p/--port`, …), including
how to expose the UI on the network or point it at a specific rootfs directly.

## UI features
`depgraph` serves an interactive map showing every unit of the specific machine/image you launched
it against. With no service focused, it can look overwhelming and messy — that's just what
systemd's dependency graph looks like at full scale. The best first step is to focus on one
service/target:

1. Click directly on a node in the graph, **or**
2. Use the top search bar (press `/` to focus it) to find a unit by name.

Selecting a unit focuses the canvas on its 1st-degree direct dependencies. From there, the top bar
and the two side panels let you orient, filter, and drill in.

### Top bar
- **Title / brand** — `meta·nvidia — service dependency map`.
- **Source chip** — which image this graph came from: the **machine** (e.g. `moonraker`) plus a
  short content hash of the rootfs. It's labeled like a "branch," but it's really
  machine + rootfs-hash, not a git ref — there's no git involved anywhere in this tool.
- **Search bar** — jump to any service, target, or socket by name (`/` to focus it); picking a
  result focuses the graph on that unit.
- **Stats readout** — quick totals for the loaded image:
  - **nvidia svcs** — units attributed to NVIDIA.
  - **repos** — number of `meta-nvidia` child repos (sub-layers) present.
  - **cross-repo** — dependency edges that cross from one child repo to another.
  - **issues** — clickable; opens the Issues page (see below). Never shown automatically.

### Left sidebar (filtering & scope)
- **Focus a child repo** — limit the view to one `meta-nvidia` sub-layer plus its direct neighbors
  (so cross-repo edges stay visible, just faded).
- **Neighborhood depth** (important) — how many "hops" out from the focused service the graph
  draws. A hop is one dependency edge counted in *either* direction (what the unit needs, and what
  needs it); the graph walks outward breadth-first from the focused node — itself is the center,
  anything one edge away is 1st-degree, their new connections are 2nd-degree, and so on. Drag it to
  the end for **all**, showing the whole connected neighborhood.
- **NVIDIA services only** — show only units explicitly created/modified under `meta-nvidia` in
  your build; hides upstream units that only show up as context.
- **Hide convergence hubs** — hides the big "everything attaches to it" targets and anchors
  (`multi-user.target`, `sockets.target`, boot-complete, logging, …). These hubs wire up to almost
  every node, so hiding them strips the noise and lets real service-to-service relationships show
  through.
- **Show dependency lines** — master on/off for the static systemd edges (ordering +
  requirements). Turn it off to see the nodes on their own, or back on to trace how units pull in
  and sequence each other.
- **Relationship types** — per-type toggles for each edge kind (Requires, Wants, BindsTo, After,
  Before, Conflicts). Filter down to a single relationship — e.g. show only After/Before — to study
  boot ordering without the requirement edges layered on top.
- **Encoding** (collapsed by default) — controls layout and styling: **Layout** picks the shape
  (force-directed clusters, layered left→right or top→bottom, or concentric with anchors in the
  center) and **Spacing** stretches nodes apart; **Color nodes by** recolors by child repo,
  subsystem cluster, unit kind, or cycle membership, while **Size nodes by** scales each node by
  how depended-on it is.

### Right sidebar (Inspector)
Fills in when you select a node, describing that unit and its relationships.
- **Identity header** — unit kind, full name, its `Description=`, and quick chips (NVIDIA layer,
  masked, oneshot, D-Bus service, …) — what the unit is and where it came from, at a glance.
- **Action buttons** — *Fit branch* frames the selected node's neighborhood in the canvas,
  *Expand* pulls in one more hop of dependencies, *Reset* returns to the full overview.
- **Dependency tiles** (needed by / depends on) — two count tiles; click one to expand the exact
  list of relationships underneath it.
- **Relationship cards** — one card per related unit, with a plain-English note per edge (hard vs.
  soft dependency, fate-shared, ordering-only, "once its D-Bus object appears", …). Hovering a card
  isolates just that edge in the graph so you can see it in context.
- **Conflicts with** — a small collapsible listing units that can never be active at the same time
  as this one (`Conflicts=`). Mutual exclusion, not a dependency, so it's kept separate.
- **`systemctl list-dependencies` (static)** — a collapsible recursive tree of what this unit pulls
  in (Requires/Wants/BindsTo), computed offline from the built image. Only target units expand
  recursively (matching real `systemctl` without `--all`); because the graph includes the implicit
  default-deps systemd injects, this matches the live output far better than reading unit files by
  hand — the only thing missing is live runtime status (active/failed) dots.

### Issues page
Opened only from the **issues** chip in the top bar (it's never shown automatically). This is
where the tool goes beyond visualization and surfaces problems it found automatically:
- **Ordering without pull** — `After=`/`Before=` only defines *sequence*; it doesn't start
  anything. If nothing actually pulls the target into boot (`Requires`/`Wants`/`BindsTo`), the
  ordering silently does nothing. Findings are graded: **high** (nothing pulls the target in — the
  ordering never takes effect, the real bug), **activated** (target starts on demand via
  socket/path/timer/template — no static puller expected, informational), **effective** (something
  else pulls the target into boot — the ordering does apply, fine).
- **Ordering cycles** — real `After=`/`Before=` loops, i.e. boot races. Each cycle card opens a
  dedicated ring diagram of the loop with the directive creating each hop, so the edge to break is
  obvious. `Requires`/`Wants` loops are **not** flagged here — those impose no start order, so
  systemd just starts the units in parallel; flagging them would be a false alarm. Note that
  systemd itself silently breaks a true ordering cycle at boot by dropping one edge (arbitrarily) so
  the system still comes up — this page surfaces the race *before* systemd papers over it.
- **Circular requirements** — `Requires`/`BindsTo` loops, listed separately as a coupling smell
  (not a boot-order race).
- **Static blind spots** — dependencies resolved only at runtime (D-Bus mapper-wait paths) or
  generated at boot (fstab → `.mount`) don't exist in the image, so a cycle running through them
  can't be seen by an offline parse.

## Headless / AI queries (`depquery`)
`depgraph` opens the browser UI; `depquery` answers the same dependency questions on **stdout** (no server), for scripts, CI, and AI agents. It **self-bootstraps**: it auto-discovers the newest
built image and generates the graph on first use (sharing `depgraph`'s mtime-keyed cache), so the first call after a build just works and a rebuild regenerates automatically.
```sh
./depquery deps ipmi-host        # what it needs / is ordered after (type, origin, mapper-wait)
./depquery rdeps ObjectMapper    # what needs it
./depquery info ipmi-host        # node metadata: kind, D-Bus name, provenance, files, flags
./depquery path A B              # a shortest dependency path A -> B
./depquery why-ordered A B       # the direct directive(s) between A and B, both directions
./depquery tree ipmi-host        # `systemctl list-dependencies` equivalent (recursive), offline
./depquery cycles                # ordering cycles (boot races) + circular hard requirements
./depquery bare-after            # After=/Before= with no Requires=/Wants= (a silent no-op trap)
./depquery issues                # ordering-without-pull (graded) + cycle counts -- the Issues page, headless
./depquery who-owns /xyz/openbmc_project/state/chassis0   # static owner of a mapper-wait path
./depquery orphans               # mapper-wait object paths with no statically resolvable owner
./depquery find mctp             # fuzzy-list matching unit names
./depquery stats                 # graph summary (node/edge counts, cycles, …)
./depquery --machine lupine --json deps mctpd            # pick a board; machine-readable
```
## How the parser works (the pipeline)
A built image is an **assembled rootfs**, so the graph can be *complete and accurate*: instead of
reading what unit files *say*, `parse_units.py` re-applies systemd's own load rules to the image to
reconstruct what PID 1 actually resolves — so the result matches `systemctl list-dependencies`, not
a naive file scan. It runs as a pipeline (the same `STAGE` banners label the source):

1. **Read unit files.** `parse_unit_file` turns each `.service`/`.target`/… into its
   `[section] key=value` directives. Name helpers (`unit_kind`, the `@`-template helpers,
   `decode_mapper_wait`) classify what each unit *is*. — *Goal: get raw directives + identity.*

2. **Build the graph.** `class Graph` uses Step 1's helper tools to de-duplicate dependencies and store nodes/edges . `edge_from_directive` turns one
   `[Unit]` directive into an arrow — normalizing direction so every arrow means "**needs / comes
   after**"  `ingest_sections` loops a unit's directives. — *Goal: directives → edges.*
   
3. **The parse — `walk_image` (the heart).** Reconstructing systemd's resolved view takes a few
   walks over the rootfs, because the rules need the whole picture before edges can be drawn:
    - **Pass A — classify.** Read every unit dir + symlink and sort each entry: real unit
      ("winner"), `masked` (symlink → `/dev/null`, inert), `alias` (symlink to a *different* unit,
      e.g. `dbus.service → dbus-broker.service`), template `instance`, `.wants`/`.requires`
      enable-dir, or `.d` drop-in. Masks and aliases are *discovered* here, by reading the links.
    - **Pass B — parse winners.** Use Graph Class from Step 2 on each "winner", enriching the nodes and edges array accordingly 

    - **Pass C — merge drop-ins.** Fold `.d/*.conf` overrides in (adds edges, overrides metadata).
    
    - **Pass D — enablement.** Add edges from the materialized `.wants`/`.requires` symlinks — i.e.
      what's actually enabled to start (not `[Install]` text).

   Then it completes systemd's picture: `inject_default_deps` (the implicit `After=basic.target` /
   `Requires=sysinit.target` / … that live in no file), `resolve_aliases` (fold alias arrows onto
   the real unit), and resolves the **boot root** by following the `default.target` symlink (on
   lupine → `multi-user.target`). — *Goal: reconstruct systemd's resolved edge set.*
4. **Provenance (optional).** `build_source_index` + `apply_source_provenance` read the OpenBMC
   `--source-tree` to label nodes with their **NVIDIA vendor/sub-layer/recipe** (the flattened
   image drops this). Labels only — *the graph stays image-based.* — *Goal: "which repo shipped this?"*
5. **Enrich.** `finalize_meta` derives convenience flags (`is_oneshot`, `is_dbus_service`, a stable
   primary repo); `collapse_templates` attaches instance counts to template nodes. — *Goal: clean metadata.*
6. **Analyze.** `analyze` computes degree, clusters (communities), bridges (betweenness), ordering
   vs requirement **cycles**, **boot-hub/anchor** classification, and the **ordering-without-pull**
   issue grading — stamped onto each node + a summary. — *Goal: turn structure into insight.*
7. **Output.** `build_stats` rolls everything into a `stats` summary and `main` writes `nodes` +
   `edges` + `stats` to `data/graph.json`. Output is deterministic (sorted), so re-parses diff
   cleanly. — *Goal: one JSON artifact the CLI + UI read.*

## AI agent
A bundled **Cursor Agent Skill** (`.cursor/skills/openbmc-deps/`) teaches an agent *when* and *how*
to use `depquery`, so it answers OpenBMC dependency questions from this authoritative graph instead
of grepping unit files by hand. The skill's description lists the trigger terms (`After=`/`Before=`,
`mapper-wait`, boot order, cycles, D-Bus object owner, …); when a request matches, the agent loads
the skill on demand and runs the right `depquery` command, reading edge `type`/`origin` correctly.
(A parallel `.claude/skills/` set documents the parser/UI internals for agents working *on* the tool.)

## Known limitations
- **Boot-time generator units** (e.g. fstab → `.mount`) exist in *no* file on the image, so a
  static parse can't see them.
- **Provenance is best-effort**: a unit is attributed to its NVIDIA layer only if its name appears
  in the `--source-tree`; units built from a fetched repo stay unattributed.
- **Mapper-wait owner resolution is static**: `who-owns` resolves only paths whose root equals a
  unit's `BusName=` (e.g. `state/host0`); paths like `control/host0/boot` are a runtime fact and
  stay unresolved (flagged by `depquery orphans`).
- **Ordering cycles** flag real `After=`/`Before=` loops (boot races). Requirement-only loops
  (`Requires`/`Wants`) are intentionally not flagged — systemd starts those in parallel.

## Repo layout
```
depgraph                       launcher (entrypoint) — generates the graph + serves the UI
depquery                       headless query CLI (scripts / CI / AI) — self-bootstrapping
parse_units.py                 the built-image systemd parser  -> data/graph.json
index.html  app.js  styles.css zero-build Cytoscape.js UI (served at the tool root)
vendor/                        pinned offline JS libs
tests/                         parser tests (self-contained)
.cursor/skills/openbmc-deps/   Cursor Agent Skill wrapping depquery
data/                          generated (not source):
  graph.json                     committed default graph (image-based fallback)
  graphs/                        per-image graphs generated on demand (cached by rootfs mtime)
```

## For contributors
`parse_units.py` builds the graph (`python3 tests/test_parser.py` to run its checks);
`index.html` + `app.js` + `styles.css` are the zero-build Cytoscape.js UI. See `CLAUDE.md` and
`.claude/skills/` for the parser and UI conventions.
