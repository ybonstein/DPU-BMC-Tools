---
name: openbmc-deps
description: >-
  Answer OpenBMC/systemd service dependency questions by querying a precomputed graph with
  the depquery tool instead of grepping unit files. Use when asked what starts before/after a
  service, what needs it, boot-order cycles, bare After= traps, or which service owns a D-Bus
  object path (mapper-wait) on an OpenBMC built image. Trigger terms: OpenBMC, systemd, unit,
  service, .wants/.requires, After=/Before=/Requires=/Wants=, BindsTo, mapper-wait, boot order,
  boot race, dependency cycle, D-Bus object owner.
---

# OpenBMC service-dependency queries

Use the `depquery` tool to answer systemd dependency questions about an OpenBMC image. It
queries a **precomputed, authoritative** dependency graph (built from a real image rootfs by
`parse_units.py`).

## Why query depquery instead of reading unit files
Grepping `*.service` files by hand misses what the parser already resolved correctly:
- **implicit default-deps** systemd injects that exist in **no file** (`After=basic.target`,
  `sysinit.target`, `Conflicts=shutdown.target`) — ~919 edges on a lupine image.
- **`/etc` > `/usr/lib` precedence** and `lib -> usr/lib` dedup (which unit file actually wins).
- **alias folding** (`dbus.service` -> `dbus-broker.service`, `Control.Host` -> `phosphor-ipmi-host`).
- **enablement from materialized `.wants`/`.requires` symlinks**, not `[Install]` text.
- **mapper-wait decoding** (`After=mapper-wait@-xyz-...-host0-boot` is really a wait on the
  D-Bus object path `/xyz/openbmc_project/control/host0/boot`).

So: for any non-trivial OpenBMC dependency question, prefer `depquery` over manual file reading.

## Zero setup — it self-bootstraps
`depquery` auto-discovers the OpenBMC build and **generates the graph on first use**, then caches
it. No manual `./depgraph` step. The cache is keyed by the image rootfs mtime, so after a **new
build** the next query **regenerates automatically** (always current). It shares the cache with
`depgraph`, so either tool warms it for the other.

The OpenBMC tree is found via `--openbmc`, `$DEPGRAPH_OPENBMC`, a `.depgraph-openbmc` file, or a
surrounding clone. If several boards are built, pass `--machine <name>` (e.g. `lupine`). Other
overrides: `--refresh` (force regen), `--no-generate` (CI: use existing cache only),
`--image <rootfs>` / `--dataset <file>` (explicit). Run `depquery` from the `dep-graph` directory.

## Commands
```
./depquery deps <svc>          # what <svc> needs / is ordered after        (outgoing)
./depquery rdeps <svc>         # what needs <svc> / is ordered before it     (incoming)
./depquery info <svc>          # kind, Type=, BusName=, nvidia, files, flags
./depquery path <A> <B>        # a shortest forward dependency path A -> B
./depquery why-ordered <A> <B> # the direct directive(s) between A and B
./depquery who-owns <objpath>  # static owner of a D-Bus object path (mapper-wait target)
./depquery tree <unit>         # `systemctl list-dependencies` equivalent (recursive tree), offline
./depquery tree <unit> --reverse  # what pulls <unit> in;  --after / --before for the ordering tree
./depquery cycles              # ordering cycles (boot races) + circular hard requirements
./depquery bare-after          # app-level After=/Before= with NO Requires=/Wants= (a trap)
./depquery issues              # boot issues: ordering-without-pull (graded) + cycle counts
./depquery orphans             # mapper-wait object paths + static owner (or unresolved)
./depquery find <substr>       # fuzzy-list unit names
./depquery stats               # graph summary
```

Add `--json` to any command for machine-readable output. The service name is fuzzy (a unique
substring works, e.g. `mctpd`, `ipmi-host`); an ambiguous name prints candidates to stderr.

## Reading the output
- Edge direction is always **source depends on / is ordered after target**.
- Each `deps`/`rdeps` row is `TYPE  ORIGIN  OTHER  [via-dbus=<path>]`.
- **type**: `requires`/`requisite` (hard — failure propagates), `wants` (soft — optional),
  `binds_to` (fate-shared), `after`/`before` (ordering only, NOT a dependency),
  `conflicts` (mutual exclusion; hidden unless `--include-conflicts`).
- **origin**: `inline` (unit file), `symlink` (`.wants`/`.requires`), `dropin` (`.d/*.conf`),
  `implicit` (systemd default-dep, in no file). Mention origin when it matters.
- A `via-dbus=<path>` edge is a **mapper-wait**: the real dependency is on whoever publishes
  that D-Bus object path at runtime, not on a systemd unit.

## who-owns / mapper-wait caveat (important)
`who-owns` resolves a path **only** when the path root EXACTLY equals a unit's `BusName=`
(instance-normalized), e.g. `/xyz/openbmc_project/state/host0` -> `State.Host@.service`. It does
**not** guess by prefix: `/xyz/openbmc_project/control/host0/boot` is owned by the settings
daemon, not by `Control.Host`, and cannot be derived statically. Unresolved paths are a
**runtime fact** — say they need a live `busctl`/ObjectMapper capture rather than guessing.

## Examples
- "What must start before phosphor-ipmi-host?" -> `./depquery deps ipmi-host`
- "What breaks if I stop the mapper?" -> `./depquery rdeps ObjectMapper`
- "Any boot-order cycles on lupine?" -> `./depquery cycles`
- "Who owns /xyz/openbmc_project/state/chassis0?" -> `./depquery who-owns /xyz/openbmc_project/state/chassis0`
- "Is service X just After= with no Wants= (a silent no-op)?" -> `./depquery bare-after | grep X`
