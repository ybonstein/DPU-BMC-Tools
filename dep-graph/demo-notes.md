# dep-graph — Demo Notes

# Introduction

**The problem:** Constant integration and modification of BMC has rapidly increased the complexity of dependencies between said service. Moreover, current tools do not provide an intuitive explanation of these depencies. That complexity often leads to enablement mistakes, cyclic dependencies, and boot-time inefficiencies.

**Product:** A service dependency graph built from a BMC image that gives the team an easy-to-understand, feature-rich view of every service in that build. Beyond visualization, it includes automated analysis — cyclic dependencies, ordering-without-pull gaps, and related boot issues — plus a Claude/Cursor skill that queries the same parser for accurate dependency data without grepping unit files by hand.

# Applications

1. **Development & design prep** — Before implementing a new service, use the graph to brainstorm what “sibling” dependencies it will have and get early visibility into potential ordering issues or cycles.

2. **Onboarding acceleration** — For junior developers, students, or validators joining the BMC team, the tool offers a low-friction way to explore how services connect and where a unit fits in the overall boot picture.

3. **Boot-issue triage** — Use the Issues page / `depquery issues` to catch ordering cycles and bare `After=` traps before flashing a board.

# Launching the tool

**Assumption:** Run from the command line on a VM where `dep-graph` is already downloaded.

1. `cd` into the `dep-graph` folder.
2. Run:

```sh
./depgraph --builddir <your_build_dir> [<service_name>]
```

- **`--builddir`** — your Yocto build directory (the one that contains `tmp/work` and the assembled image).
- **`service_name`** *(optional)* — open the UI focused on a specific unit (fuzzy match on the name).

**Example:**

```sh
./depgraph --builddir /data/openbmc/build/moonraker_debug config.image.init
```

Opens the graph for the `moonraker` image and jumps straight to that service’s neighborhood.

**What happens under the hood (talking point):**

When you pass `--builddir`, the tool automatically finds the **rootfs** for that build — the fully assembled BMC image under `tmp/work/.../obmc-phosphor-image/.../rootfs`. That matters because enablement is already baked in: `.wants` / `.requires` symlinks are real on disk, so the parser sees the same dependency picture systemd will at boot — not a guess from source files.

On first run for that image, the parser walks the rootfs, builds the graph JSON, and **caches** it (keyed on the rootfs so a rebuild refreshes automatically). Then it starts a small **local HTTP server** on `127.0.0.1`, serves the UI, and opens your browser with the graph loaded. Re-runs against the same image hit the cache and open much faster.

# The parser (high level)

**Goal:** Rebuild what systemd actually sees on the BMC — not a quick grep of unit files in source.

**Why that matters:** A naive read of `.service` files misses masking, aliases, drop-in overrides, which units are really enabled, and the default dependencies systemd adds automatically. The parser applies those same rules to the **built image**, so the graph aligns much closer to `systemctl list-dependencies` than reading files by hand.

**What it does, in order:**

1. **Walk the image** — The parser starts from the assembled rootfs and scans the systemd unit directories in the same priority order systemd uses (`/etc`, then `/run`, then `/usr/lib`). This is important because the final image may contain multiple definitions or overrides for the same service, and only one of them is the version systemd actually loads.

   During this walk, it classifies what each entry means:

   - **Winning unit file:** the real service/target/socket definition that should be parsed.

   **Winning unit file — the logic:**

   Systemd can see the same unit name in more than one place on the image. Only one definition is actually loaded; that is the **winner**. The parser walks directories in systemd’s priority order (highest first):

   1. `/etc/systemd/system` — local / admin overrides
   2. `/run/systemd/system` — runtime-generated (transient; empty on a static image)
   3. `/usr/lib/systemd/system` — what packages/recipes shipped (vendor default)

   The first directory that defines a given name decides the outcome. A file in `/etc` **replaces** the `/usr/lib` copy for that unit — it does not merge two full unit files together.

   **Why this order makes sense:** `/usr/lib` is the factory default; `/etc` is an intentional override; `/run` is for the current boot only. Deliberate config should beat shipped defaults.

   **Drop-ins are different:** `foo.service.d/*.conf` files are merged *on top of* the winning unit — they patch settings rather than replace the whole file.

   **Demo phrasing:** “We don’t grep random unit files in source — we read the image the way systemd does, including which definition wins when several exist.”

   Other classifications from the same walk:

   - **Masked unit:** a symlink to `/dev/null`, meaning the unit exists but is intentionally disabled.
   - **Alias:** another name that points to the real unit, such as `dbus.service` resolving to `dbus-broker.service`.
   - **Template instance:** generated service instances like `foo@0.service`.
   - **Drop-ins:** `.d/*.conf` overrides that add or replace settings.
   - **Enablement links:** `.wants` / `.requires` symlinks that show what is actually enabled in the image.

   **Demo phrasing:** “This first pass is basically reconstructing the image’s systemd inventory: what units exist, which definitions win, what is disabled, what names are aliases, and what is really enabled to start.”

2. **Build the graph** — Turn `Requires`, `Wants`, `After`, `Before`, etc. into directed edges between services/targets. Merge drop-in overrides. Add the implicit boot wiring systemd injects (e.g. ordering after `basic.target`) even when it never appears in a file.

3. **Label NVIDIA ownership** *(optional)* — Cross-reference unit names against the OpenBMC / `meta-nvidia` source tree so nodes can show which child repo and recipe shipped them. Labels only — the dependency structure still comes entirely from the image.

4. **Analyze** — Flag things worth reviewing: ordering cycles, circular hard requirements, “convergence hubs” that clutter the view, and **ordering without pull** (you ordered after a unit nothing actually starts — a common silent boot trap).

5. **Output** — One JSON file (`nodes`, `edges`, `stats`) that feeds both the browser UI and `depquery` for scripts/agents.

**What it does *not* do:** No live BMC, no runtime status, and no boot-time generator units that only exist after the system is running (e.g. some `.mount` units from fstab).

# The graph UI — Top bar

The top bar orients you before you touch the graph:

- **Title / brand** — `meta·nvidia — service dependency map`.
- **Source chip** — which image this graph came from: the **machine** (e.g. `moonraker`) plus a short image hash. *(Note: it’s labeled like a “branch,” but it’s really the machine name + a content hash of the rootfs, not a git branch.)*
- **Search bar** — jump to any service, target, or socket by name (press `/` to focus it). Selecting a result focuses the graph on that unit’s neighborhood.
- **Stats readout** — quick totals for this image:

  - **nvidia svcs** — how many units are attributed to NVIDIA.
  - **repos** — number of `meta-nvidia` child repos present.
  - **cross-repo** — dependency edges that cross from one child repo to another.
  - **issues** — clickable; opens ordering/cycle findings.

# The graph UI — Left rail

The left rail is mostly about filtering and controlling how much of the graph is visible at once.

**Neighborhood depth** is the main scope control. After selecting a service, depth decides how far outward the graph expands:

- **Depth 1** — direct relationships only: what this service depends on, and what directly depends on it.
- **Higher depth** — expands another hop at a time, showing dependencies-of-dependencies and reverse-dependency chains.
- **All** — shows the full connected neighborhood, useful for deep dives but often too noisy for a first explanation.

**Demo phrasing:** “The graph is intentionally local-first. Start with the selected service, then increase neighborhood depth to zoom out on the dependency story only as much as needed.”

**Relationship-type filters** — the rest of the rail is mostly toggling *which kinds of edges* are drawn, so you can isolate one type of relationship at a time:

- **Requires** — hard dependency (must start, or this unit fails).
- **Wants** — soft dependency (nice to have; failure doesn’t block).
- **BindsTo** — fate-shared (stops if the other stops).
- **After / Before** — ordering only (sequence, not a start trigger).
- **Conflicts** — mutual exclusion (can’t both be active).

**Why it’s useful:** e.g. show only `After`/`Before` to study **boot ordering** without requirement edges layered on top, or show only `Requires`/`BindsTo` to see the hard dependency backbone.

**A few other left-rail toggles** (mention only if asked):

- **Focus on child repo** — limit the view to one `meta-nvidia` sub-layer (plus its direct neighbors).
- **NVIDIA services only** — hide upstream/context units so only our services show.
- **Hide convergence hubs** — hide the big “everything attaches here” targets/anchors so real service-to-service links stand out.
- **Show dependency lines** — master on/off for the edges themselves.
- **Encoding** — layout, spacing, and how nodes are colored/sized.

# The graph UI — Right rail (Inspector)

The right rail is most useful once you’ve honed in on a **specific service** — it describes that unit and its relationships in plain language.

**It splits the unit’s dependencies into two directions:**

- **Depends on** — what this service needs / is ordered after.
- **Needed by** — what depends on this service (the reverse direction).

**How you interact with it:**

- Click the **count tiles** (“needed by” / “depends on”) to expand the exact list of relationships.
- Each relationship is a **card** written as a plain-English sentence (e.g. “X requires Y — it must boot first, or this unit fails to start”).
- **Hover a card** to highlight just that one relationship in the graph (dims everything else), so you can see that specific edge in context.

**Demo phrasing:** “The inspector turns raw `After=` / `Requires=` lines into a readable, two-directional summary — what this service leans on, and what leans on it — and lets you spotlight any single relationship by hovering its card.”

## `systemctl list-dependencies` (Static)

The inspector also has a collapsible tree that reproduces the `systemctl list-dependencies` command the dev team uses on a **live BMC** — except here it’s rebuilt offline from the built image.

- **What a line/branch means:** a parent “pulls in” its children — i.e. the child is connected via **Requires / Wants / BindsTo**. Indentation shows depth: the recursive chain of what starting the root unit drags in with it.
- **Only targets expand:** like real `systemctl`, target units expand recursively while other units are shown as leaves (matching default behavior without `--all`).
- **Matches the real command:** same “pulls in” set, same sort order, same tree art (`|-`, `` `- ``). The **only** thing missing is the live runtime status dots (active/failed), which aren’t knowable without a running system.

**Why it’s valuable:** it gives developers the familiar live-BMC view *before* anything boots — the same tree they’d get from `systemctl`, straight from the image.

# The graph UI — Issues page

Opened from the **issues** chip in the top bar. This is where the tool goes beyond visualization and flags problems automatically.

## Cyclic dependencies

**How we detect them:** run a strongly-connected-components pass over the graph — any loop is a cycle. The key choice is **which edges** we run it on:

- **Ordering cycles (`After` / `Before`)** — the real signal. A loop here is a **boot race**.
- **Circular requirements (`Requires` / `BindsTo`)** — flagged *separately* as a coupling smell, not a boot-order race.

**Why we deliberately don’t flag some loops:**

- **`Requires` / `Wants` loops aren’t deadlocks** — those impose no start *order*, so systemd just starts the units in **parallel**. Flagging them would be a false alarm.
- **systemd breaks true ordering cycles at boot** — it detects the loop and **deletes one edge** to proceed (so the system still boots). But the dropped edge is somewhat arbitrary, so a unit can start **before its data is ready** — exactly the latent race we surface *before* systemd papers over it.
- **Static blind spots** — dependencies resolved at runtime (D-Bus mapper-wait paths) or generated at boot (fstab → `.mount`) don’t exist in the image, so a cycle through them can’t be seen by an offline parse.

## Ordering without pull

**The core idea:** `After=X` only defines **sequence** — it does **not** start X. If nothing actually *pulls* X into boot (`Requires` / `Wants` / `BindsTo`), the ordering silently does nothing — a classic systemd footgun where you *think* you’ve sequenced against X but haven’t.

**How it’s graded** (by testing whether X actually reaches the boot transaction):

- **high** — nothing pulls the target into boot → the ordering never takes effect (the real bug).
- **activated** — target starts on demand (socket / template / timer) → no static puller expected (soft note).
- **effective** — something else pulls it into boot → the ordering *does* apply (fine).

**Demo phrasing:** “We catch cycles that cause boot races, and we catch ordering that quietly does nothing because the thing you ordered against never actually starts.”
