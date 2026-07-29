#!/usr/bin/env python3
"""
Static systemd dependency parser for OpenBMC built images.

Parses an assembled built-image rootfs and emits a node/edge graph as JSON. This is the
complete-and-accurate source: walk_image() applies systemd's real load semantics --
  * /etc > /run > /usr/lib PRECEDENCE (a higher-dir unit replaces the lower one),
  * MASKING (a unit symlinked to /dev/null is inert, no edges),
  * ALIAS resolution (dbus.service -> dbus-broker.service),
  * ENABLEMENT from the MATERIALIZED .wants/.requires symlinks (NOT [Install] text), and
  * IMPLICIT default-dependencies systemd auto-injects (in no file) so the graph matches
    `systemctl list-dependencies` rather than a naive file-only parse.

Pass --source-tree DIR (a local OpenBMC checkout) to recover the NVIDIA vendor/sub-layer
provenance the flattened image drops -- read for labels only; the graph stays image-based.

Usage:
    python3 parse_units.py --image <rootfs> [--source-tree <openbmc>] -o graph.json

Output schema (graph.json):
    {
      "nodes": [ {"id","kind","template","instances","files","meta"} ... ],
      "edges": [ {"source","target","type","origin","raw"
                  [,"via_mapper_wait","mapper_path"]} ... ],
      "stats": { ... }
    }

edge.type   : requires | wants | after | before | conflicts | binds_to
              (PartOf is dropped; the [Install] section is not parsed -- enablement is
              the materialized .wants/.requires symlinks)
edge.origin : inline | symlink | dropin | implicit
              implicit = a default dependency systemd auto-injects by unit type
              (DefaultDependencies=yes) that is in no unit file.
edge.via_mapper_wait : true when the edge came from an After=/Wants=/Requires= on a
                 mapper-wait@<path>.service unit. The edge KEEPS its real ordering/
                 requirement type, but its target is the synthetic obj://<path> node
                 (kind=dbus-object), because unit files never say which service
                 publishes that path -- that's a runtime D-Bus fact. mapper_path is the
                 decoded object path (depquery who-owns matches it to a BusName= owner).

node.meta (all optional, absent = unknown):
    vendor, layer, sub_layers, recipes - NVIDIA provenance (from --source-tree).
    description, service_type, bus_name, exec_start, restart - from [Unit]/[Service].
    is_oneshot, is_dbus_service - derived booleans.
    masked   - True if the unit is masked (-> /dev/null).
    aliases  - other names that alias this unit (e.g. dbus.service for dbus-broker).

Reading guide (the pipeline, in the order main() runs it):
  1. Vocabulary & name helpers .... UNIT_KEYS; unit_kind / is_template / template_of;
                                    decode_mapper_wait; split_values
  2. Read one unit file ........... parse_unit_file  -> {section: [(key, value), ...]}
  3. Storage ...................... class Graph (add_node / add_edge, with dedup)
  4. Directive -> edge ............ edge_from_directive (picks direction + mapper-wait),
                                    ingest_sections (loops a unit's [Unit] directives)
  5. THE PARSE: walk_image(rootfs)
       Pass A  classify each entry by precedence -> winner / masked / alias / instance /
               enable-dir (.wants/.requires) / drop-in (.d)
       Pass B  parse the winning unit files -> inline edges + node metadata
       Pass C  merge .d drop-ins (adds edges, overrides metadata)
       Pass D  enablement edges from the materialized .wants/.requires symlinks
       then    inject_default_deps (implicit) -> resolve_aliases (fold) -> find boot root
  6. Provenance (optional) ........ build_source_index + apply_source_provenance (NVIDIA labels)
  7. Enrich ....................... finalize_meta (flags) + collapse_templates (instance counts)
  8. Analyze ...................... analyze (degree, communities, betweenness, cycles,
                                    boot hubs/anchors, ordering-without-pull)
  9. Output ....................... build_stats + main writes graph.json
"""

import argparse
import json
import os
import re
import sys
from collections import defaultdict

# ===========================================================================
# STAGE 1 — Vocabulary & unit-name helpers
#   Shared building blocks used by every later stage: the directive->edge-type
#   table, unit-name suffix/kind/template/mapper-wait helpers, and value splitting.
#   (Pure functions, no graph state -- see the pipeline in the module docstring.)
# ===========================================================================

# [Unit] dependency directives we treat as edges, mapped to a normalized type. Direction is
# always source -> target meaning "source depends on / orders after target", except Before=
# which is reversed so the arrow still means "needs / comes after".
# PartOf is intentionally not modeled (lifecycle grouping, not a useful dependency edge).
# The [Install] section (WantedBy=/RequiredBy=) is intentionally NOT parsed: on a built image
# enablement is the materialized .wants/.requires symlinks (see walk_image), not [Install] text.
UNIT_KEYS = {
    "Requires": ("requires", False),
    "Requisite": ("requires", False),
    "Wants": ("wants", False),
    "BindsTo": ("binds_to", False),
    "Conflicts": ("conflicts", False),
    "After": ("after", False),
    "Before": ("before", True),       # reverse: A Before=B  => B after A
}

UNIT_SUFFIXES = (".service", ".target", ".socket", ".mount", ".timer",
                 ".path", ".device", ".slice", ".automount", ".swap")

MAPPER_WAIT_RE = re.compile(r"^mapper-wait@(.+)\.service$")


def unit_kind(name):
    for suf in UNIT_SUFFIXES:
        if name.endswith(suf):
            return suf[1:]  # drop the dot
    return "unknown"


def is_template(name):
    return "@." in name


def is_instance(name):
    return "@" in name and not is_template(name)


def template_of(name):
    """Return the template form of an instance, e.g. foo@0.service -> foo@.service."""
    if not is_instance(name):
        return None
    base, _, rest = name.partition("@")
    # rest looks like "0.service" -> keep the suffix
    suffix = rest[rest.find("."):] if "." in rest else ""
    return f"{base}@{suffix}"


def instance_specifier(name):
    """The instance part of a templated unit name: foo@0.service -> '0',
    foo@%i.service -> '%i', the bare template foo@.service -> '' (empty),
    a non-instance (no '@') -> None."""
    if "@" not in name:
        return None
    rest = name.partition("@")[2]
    return rest[:rest.find(".")] if "." in rest else rest


def decode_mapper_wait(name):
    """mapper-wait@-xyz-openbmc_project-state-host0.service -> /xyz/openbmc_project/state/host0"""
    m = MAPPER_WAIT_RE.match(name)
    if not m:
        return None
    inst = m.group(1)
    # systemd escaping: '-' is path separator; '\x2d' would be a literal dash, ignore for now.
    return "/" + inst.replace("-", "/")


def split_values(raw):
    """systemd allows space-separated lists and repeated keys."""
    return [v for v in raw.replace(",", " ").split() if v]


# ===========================================================================
# STAGE 2 — Read one unit file
#   parse_unit_file() turns a .service/.target/... into {section: [(key,value)]},
#   plus the per-node metadata helpers (extract_meta / merge_meta) and path-based
#   NVIDIA provenance. Descriptive info only -- no edges or graph state yet.
# ===========================================================================

# [Service] keys we surface as node metadata (value kept verbatim).
SERVICE_META_KEYS = {
    "Type": "service_type",
    "BusName": "bus_name",
    "ExecStart": "exec_start",
    "Restart": "restart",
}


def provenance_from_path(path):
    """Derive where a unit/recipe came from, at the granularity the NVIDIA-focused
    view needs: which *child repo* (sub-layer) and which *recipe* (mini-project).

    Returns dict {vendor, layer, sub_layer, recipe} (any value may be None).

      .../meta-nvidia/meta-bluesphere/recipes-networking/lldpd/files/x.service
          -> vendor=nvidia layer=meta-nvidia sub_layer=meta-bluesphere recipe=lldpd
      .../meta-nvidia/recipes-nvidia/power-manager/files/x.service
          -> sub_layer=meta-nvidia (top-level core recipe)  recipe=power-manager
      .../meta-prime/recipes-phosphor/state/phosphor-state-manager/x.service
          -> sub_layer=meta-prime  recipe=phosphor-state-manager

    The "sub_layer" is the meta-nvidia *child* (the repo), not meta-nvidia itself,
    so the UI can colour/filter/focus by repo. For trees outside meta-nvidia we
    fall back to the first meta-* component (old behaviour) so the parser still
    works on arbitrary layers and built images."""
    res = {"vendor": None, "layer": None, "sub_layer": None, "recipe": None}
    if not path:
        return res
    parts = path.replace("\\", "/").split("/")
    if "upstream-layers" in parts:
        res.update(vendor="upstream", layer="upstream-layers")
    elif "meta-nvidia" in parts:
        ni = parts.index("meta-nvidia")
        res.update(vendor="nvidia", layer="meta-nvidia")
        rest = parts[ni + 1:]
        if rest and rest[0].startswith("meta-"):
            res["sub_layer"] = rest[0]        # a child BSP layer == a repo
        elif rest:
            res["sub_layer"] = "meta-nvidia"  # top-level recipes-* live in core
    else:
        for p in parts:                       # other trees: first meta-* component
            if p.startswith("meta-"):
                res.update(vendor=p[len("meta-"):], layer=p, sub_layer=p)
                break
    # recipe = the package dir just under recipes-<category>/, ignoring files/.
    # Derived from the whole path so it works regardless of the layer anchor above.
    ridx = next((i for i, p in enumerate(parts) if p.startswith("recipes-")), None)
    if ridx is not None:
        segs = [s for s in parts[ridx + 1:-1] if s != "files"]  # drop unit + files/
        if segs:
            res["recipe"] = segs[-1]
    return res


def extract_meta(sections):
    """Pull descriptive metadata out of parsed unit sections (not edges).
    Returns only present fields; absence means unknown."""
    meta = {}
    for key, val in sections.get("Unit", []):
        if key == "Description" and val and "description" not in meta:
            meta["description"] = val
    for key, val in sections.get("Service", []):
        field = SERVICE_META_KEYS.get(key)
        if field and val and field not in meta:
            meta[field] = val
    return meta


def merge_meta(dst, src, strong=False):
    """Merge src into dst. strong=True (drop-in) overrides existing values;
    strong=False (inline) only fills absent/empty fields. Either way a drop-in
    wins on overridable keys like Type, regardless of directory walk order."""
    for k, v in src.items():
        if v in (None, ""):
            continue
        if strong or not dst.get(k):
            dst[k] = v


def parse_unit_file(path):
    """Return dict: section -> list of (key, value-string). Minimal INI, tolerant."""
    sections = defaultdict(list)
    cur = None
    try:
        with open(path, "r", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or line.startswith(";"):
                    continue
                if line.startswith("[") and line.endswith("]"):
                    cur = line[1:-1]
                    continue
                if cur is None or "=" not in line:
                    continue
                key, _, val = line.partition("=")
                sections[cur].append((key.strip(), val.strip()))
    except (IsADirectoryError, PermissionError, FileNotFoundError):
        # FileNotFoundError: a dangling symlink (a .wants/.requires link whose
        # target unit isn't present in this dump) -- normal on a real device.
        pass
    return sections


# ===========================================================================
# STAGE 3 — Storage: the graph model
#   class Graph holds nodes + edges with dedup. add_node/add_edge are the only
#   mutators; every later stage writes through them so de-duplication is uniform.
# ===========================================================================

class Graph:
    def __init__(self):
        self.nodes = {}            # id -> node dict
        self.edges = []            # list of edge dicts
        self._edge_seen = set()    # dedup (src, tgt, type, origin, condition)

    def add_node(self, name, path=None):
        if name not in self.nodes:
            self.nodes[name] = {
                "id": name,
                "kind": unit_kind(name),
                "template": template_of(name),
                "is_template": is_template(name),
                "files": [],
                "meta": {},
            }
        if path and path not in self.nodes[name]["files"]:
            self.nodes[name]["files"].append(path)
        return self.nodes[name]

    def add_edge(self, source, target, etype, origin, raw=None, condition=None,
                 via_mapper_wait=False, mapper_path=None):
        self.add_node(source)
        self.add_node(target)
        key = (source, target, etype, origin, condition)
        if key in self._edge_seen:
            return
        self._edge_seen.add(key)
        edge = {
            "source": source,
            "target": target,
            "type": etype,
            "origin": origin,
            "raw": raw or target,
        }
        if condition:
            edge["condition"] = condition   # platform/feature gate (recipe edges)
        if via_mapper_wait:
            # Came from a mapper-wait@<path> dependency: the type is the REAL directive
            # (after/wants/...), the target is the obj://<path> node. mapper_path is the
            # decoded path so a D-Bus capture can resolve it to the owning service.
            edge["via_mapper_wait"] = True
            if mapper_path:
                edge["mapper_path"] = mapper_path
        self.edges.append(edge)


# ===========================================================================
# STAGE 4 — Directive -> edge
#   Turn a parsed [Unit] directive into a graph edge: edge_from_directive picks
#   the direction (Before= is reversed) and decodes mapper-wait targets, and
#   ingest_sections loops a unit's [Unit] block emitting those edges.
# ===========================================================================

def edge_from_directive(g, owner, etype, reverse, value, origin, condition=None):
    """Create the right edge. A mapper-wait@<path> target is a hidden dependency on a
    D-Bus object PATH appearing on the bus. We KEEP the directive's real type
    (after/wants/requires/...) but point it at a synthetic obj://<path> node and tag the
    edge via_mapper_wait: `After=mapper-wait@X` is genuinely an ordering dependency, just
    on whoever publishes X. The unit files don't name that owner (it's a runtime D-Bus
    fact), so the static graph stops at the path node; a busctl capture later resolves the
    path to its owning service and the UI redraws the edge straight to that service."""
    target = value
    mw = decode_mapper_wait(value)
    if mw is not None:
        obj_node = f"obj:{mw}"
        g.add_node(obj_node)
        g.nodes[obj_node]["kind"] = "dbus-object"
        path = "/" + mw.lstrip("/")   # decoded object path: //xyz/.. -> /xyz/..
        if reverse:
            g.add_edge(obj_node, owner, etype, origin, raw=value, condition=condition,
                       via_mapper_wait=True, mapper_path=path)
        else:
            g.add_edge(owner, obj_node, etype, origin, raw=value, condition=condition,
                       via_mapper_wait=True, mapper_path=path)
        return
    if reverse:
        g.add_edge(target, owner, etype, origin, raw=value, condition=condition)
    else:
        g.add_edge(owner, target, etype, origin, raw=value, condition=condition)


def ingest_sections(g, unit_name, sections, origin, condition=None):
    """Emit edges from a unit's parsed [Unit] dependency directives. The [Install] section
    (WantedBy=/RequiredBy=) is intentionally NOT parsed: on a built image, enablement is the
    materialized .wants/.requires symlinks, so folding [Install] text would double-count and
    falsely enable units that ship disabled."""
    for key, val in sections.get("Unit", []):
        if key in UNIT_KEYS:
            etype, reverse = UNIT_KEYS[key]
            for v in split_values(val):
                edge_from_directive(g, unit_name, etype, reverse, v, origin, condition)


# ===========================================================================
# STAGE 5 — THE PARSE: walk the image  (the DEFAULT, complete-and-accurate path)
#   The core ingest. Its support code follows in pipeline sub-order: image unit
#   dirs + symlink/alias resolution (just below), then implicit default-deps, then
#   walk_image() which orchestrates Passes A-D + alias fold + boot-root discovery.
#
# A built OpenBMC image is an ASSEMBLED rootfs: every installed unit file is
# physically present under /usr/lib/systemd/system, and enablement is
# MATERIALIZED as real .wants/.requires symlinks. OpenBMC's rootfs is a
# read-only squashfs, so every enable/preset/mask decision is baked in at build
# time -- the symlinks ARE the final enablement set. walk_image() therefore
# models systemd's real load semantics, which the source-tree walk() does not:
#
#   * PRECEDENCE: /etc > /run > /usr/lib. A unit file in a higher dir REPLACES
#     the lower one (not a union). Drop-ins (.d) still MERGE across all levels.
#   * MASKING: a unit symlinked to /dev/null is masked -> node flagged
#     meta.masked, with no edges emitted from it.
#   * ALIASES: a top-level symlink whose target is a DIFFERENT unit (e.g.
#     dbus.service -> dbus-broker.service) is an alias; references to it resolve
#     to the canonical unit and the alias name is recorded under meta.aliases.
#     An instance symlinked to its OWN template (foo@0 -> foo@.) is an instance,
#     recorded as a node but not re-parsed.
#   * ENABLEMENT comes ONLY from the materialized .wants/.requires symlinks --
#     [Install] WantedBy=/RequiredBy= text is NOT parsed (ingest_sections reads [Unit] only).
#   * recipe recovery is OFF: those links are already real symlinks here.
# ---------------------------------------------------------------------------

IMAGE_UNIT_DIRS = (                  # systemd unit load path, HIGHEST precedence first
    "etc/systemd/system",
    "run/systemd/system",
    "usr/lib/systemd/system",
    "lib/systemd/system",            # usually a symlink to usr/lib; deduped by realpath
)


def _image_unit_dirs(rootfs):
    """Existing unit dirs under rootfs, highest systemd precedence first, deduped
    by real path (lib -> usr/lib is one tree)."""
    out, seen = [], set()
    for rel in IMAGE_UNIT_DIRS:
        d = os.path.join(rootfs, rel)
        if not os.path.isdir(d):
            continue
        rp = os.path.realpath(d)
        if rp in seen:
            continue
        seen.add(rp)
        out.append(d)
    return out


def _link_target(link_path):
    """Classify a top-level systemd entry that is a symlink:
        '/dev/null'        -> the unit is MASKED
        '<unit-basename>'  -> alias/instance pointing at another unit
        None               -> not a symlink, or points somewhere we don't model."""
    if not os.path.islink(link_path):
        return None
    tgt = os.readlink(link_path)
    if tgt == "/dev/null":
        return "/dev/null"
    base = os.path.basename(tgt)
    return base if base.endswith(UNIT_SUFFIXES) else None


def resolve_aliases(g, alias_map):
    """Fold alias units into their canonical unit: rewrite every edge endpoint
    through the alias map, merge any alias-named node into the target, and record
    the alias names under the target's meta.aliases. This keeps the graph free of
    phantom alias nodes while letting `After=dbus.service` resolve to the real
    dbus-broker.service."""
    if not alias_map:
        return

    def canon(n):
        seen = set()
        while n in alias_map and n not in seen:
            seen.add(n)
            n = alias_map[n]
        return n

    new_edges, seen = [], set()
    for e in g.edges:
        s, t = canon(e["source"]), canon(e["target"])
        if s == t:                       # self-loop manufactured by folding -> drop
            continue
        key = (s, t, e["type"], e["origin"], e.get("condition"))
        if key in seen:
            continue
        seen.add(key)
        new_edges.append(dict(e, source=s, target=t))
    g.edges = new_edges
    g._edge_seen = seen

    for alias in alias_map:
        tgt = canon(alias)
        node = g.add_node(tgt)
        node["meta"].setdefault("aliases", [])
        if alias not in node["meta"]["aliases"]:
            node["meta"]["aliases"].append(alias)
        old = g.nodes.pop(alias, None)   # an alias name may have become a node via references
        if old:
            for f in old.get("files", []):
                if f not in node["files"]:
                    node["files"].append(f)
    for node in g.nodes.values():
        if node["meta"].get("aliases"):
            node["meta"]["aliases"] = sorted(node["meta"]["aliases"])


def resolve_instance_specifiers(g):
    """Fold a literal '@%i' template placeholder ('foo@%i.target' -- an unresolved same-instance
    reference, NOT a real unit) onto a real node, so one service's edges stop being split across
    @%i / @0 / the template. Prefer the most concrete target:
      * exactly one concrete instance (foo@0)      -> fold onto that instance
      * no instance but the template (foo@.) exists -> fold onto the template
      * neither (ambiguous multi-instance, or not installed) -> leave the @%i placeholder
    obj:// D-Bus path nodes are untouched -- their %i is a path specifier, resolved by who-owns."""
    concrete = defaultdict(list)          # template id -> [concrete instance ids]
    placeholders = {}                     # placeholder id -> its template id
    for nid in g.nodes:
        tmpl = g.nodes[nid].get("template")
        if not tmpl:
            continue
        spec = instance_specifier(nid)
        if spec in ("%i", "%I"):
            placeholders[nid] = tmpl
        elif spec:
            concrete[tmpl].append(nid)
    remap = {}
    for p, t in placeholders.items():
        insts = concrete.get(t, [])
        if len(insts) == 1:
            remap[p] = insts[0]           # active family -> the single real instance
        elif not insts and t in g.nodes:
            remap[p] = t                  # dormant family -> the template (@.) node
        # else: ambiguous multi-instance, or template not installed -> leave the @%i placeholder
    if not remap:
        return

    # Rewrite edge endpoints through the map, dropping folded self-loops and dupes (mirrors
    # resolve_aliases so the two stay consistent).
    new_edges, seen = [], set()
    for e in g.edges:
        s = remap.get(e["source"], e["source"])
        t = remap.get(e["target"], e["target"])
        if s == t:
            continue
        key = (s, t, e["type"], e["origin"], e.get("condition"))
        if key in seen:
            continue
        seen.add(key)
        new_edges.append(dict(e, source=s, target=t))
    g.edges = new_edges
    g._edge_seen = seen

    for pid, cid in remap.items():
        old = g.nodes.pop(pid, None)      # merge any files the placeholder node accrued
        if old:
            dst = g.add_node(cid)
            for f in old.get("files", []):
                if f not in dst["files"]:
                    dst["files"].append(f)


# ---------------------------------------------------------------------------
# STAGE 5 (cont.) — Implicit default dependencies (origin="implicit").
#
# When DefaultDependencies=yes (the default), systemd auto-injects dependencies
# that appear in NO unit file, by deterministic rules tied to unit type -- this
# is exactly why `systemctl list-dependencies` shows more than a file-only parse.
# We replicate the documented service/socket/target rules from systemd.*(5) so
# the image graph matches systemd's resolved view. Tagged origin="implicit" so
# they stay separable (the UI can hide this boilerplate by default).
#
# Early-boot units opt out with DefaultDependencies=no (which we honour), and we
# additionally skip the sysinit/basic ordering for anything pulled INTO
# sysinit.target/basic.target -- both keep us from manufacturing ordering loops.
# ---------------------------------------------------------------------------
SYSINIT_TARGET = "sysinit.target"
BASIC_TARGET = "basic.target"
SOCKETS_TARGET = "sockets.target"
SHUTDOWN_TARGET = "shutdown.target"


def _defdeps_off(sections):
    """True if [Unit] DefaultDependencies= is false-y, False if explicitly true-y,
    None if unset (-> systemd's default of yes)."""
    val = None
    for k, v in sections.get("Unit", []):
        if k == "DefaultDependencies":
            val = v.strip().lower()
    if val is None:
        return None
    return val in ("no", "false", "0", "off")


def _implicit_edges_for(kind):
    """(etype, target, reverse, gated) systemd auto-adds for a unit of `kind`,
    per systemd.{service,socket,target}(5). `reverse` mirrors UNIT_KEYS
    (Before=B => B after A); `gated` marks the sysinit ordering we suppress for
    early-boot units. NOTE: only SERVICES get After=basic.target -- sockets are
    ordered Before=sockets.target (which basic.target pulls in), so giving a
    socket After=basic.target would manufacture a boot-ordering loop."""
    sysinit = [("requires", SYSINIT_TARGET, False, True),
               ("after", SYSINIT_TARGET, False, True)]
    shutdown = [("conflicts", SHUTDOWN_TARGET, False, False),
                ("after", SHUTDOWN_TARGET, True, False)]      # Before=shutdown.target
    if kind == "service":
        return sysinit + [("after", BASIC_TARGET, False, True)] + shutdown
    if kind == "socket":
        return sysinit + [("after", SOCKETS_TARGET, True, False)] + shutdown  # Before=sockets.target
    if kind == "target":
        return shutdown
    return []


def inject_default_deps(g, defined, defdeps_no, early):
    """Add implicit default-dependency edges (origin="implicit") for each defined
    (name, kind). Skips DefaultDependencies=no units, self-edges, and the early-boot
    set for the sysinit/basic ordering."""
    for name, kind in defined:
        if name in defdeps_no:
            continue
        for etype, target, reverse, gated in _implicit_edges_for(kind):
            if target == name:
                continue
            if gated and name in early:
                continue
            edge_from_directive(g, name, etype, reverse, target, "implicit")


def walk_image(rootfs, g, source_index=None):
    """Parse an assembled image rootfs with real systemd load semantics -- the
    default, complete-and-accurate mode (see the block comment above)."""
    dirs = _image_unit_dirs(rootfs)
    if not dirs:
        print("warning: no systemd unit dirs under %s (expected "
              "usr/lib/systemd/system)" % rootfs, file=sys.stderr)
        return

    alias_map = {}                       # alias name -> target unit (one hop)
    masked = set()                       # units masked to /dev/null
    winner = {}                          # unit name -> winning definition file (precedence)
    instances = {}                       # instance name -> path (materialized @-instance symlink)
    enable_dirs = []                     # (owner, etype, dirpath) for .wants/.requires
    dropins = defaultdict(list)          # owner -> [(dir_rank, conf_name, path)] across all levels
    defdeps_off = {}                     # unit -> True/False from DefaultDependencies= (if set)

    # Pass A: classify every top-level entry, applying precedence (first dir wins).
    for rank, d in enumerate(dirs):      # highest precedence first
        try:
            entries = sorted(os.listdir(d))
        except OSError:
            continue
        for name in entries:
            full = os.path.join(d, name)
            depkind = next((s for s in (".wants", ".requires") if name.endswith(s)), None)
            if depkind and os.path.isdir(full):
                owner = name[: -len(depkind)]
                etype = "wants" if depkind == ".wants" else "requires"
                enable_dirs.append((owner, etype, full))
                continue
            if name.endswith(".d") and name[:-2].endswith(UNIT_SUFFIXES):
                owner = name[:-2]
                try:
                    for fn in sorted(os.listdir(full)):
                        if fn.endswith(".conf"):
                            dropins[owner].append((rank, fn, os.path.join(full, fn)))
                except OSError:
                    pass
                continue
            if not name.endswith(UNIT_SUFFIXES):
                continue
            if name in winner or name in masked or name in alias_map or name in instances:
                continue                 # a higher-precedence dir already decided this unit
            at = _link_target(full)
            if at == "/dev/null":
                masked.add(name)
            elif at and at != name:
                if is_instance(name) and template_of(name) == at:
                    instances[name] = full       # foo@0 -> foo@. : an instance, not an alias
                else:
                    alias_map[name] = at         # true alias to a different unit
            else:
                winner[name] = full              # regular unit file

    # Pass B: parse winning unit files -- inline [Unit] edges ONLY (no [Install] fold).
    for name, path in winner.items():
        node = g.add_node(name, path)
        sec = parse_unit_file(path)
        ingest_sections(g, name, sec, "inline")
        merge_meta(node["meta"], extract_meta(sec), strong=False)
        dd = _defdeps_off(sec)
        if dd is not None:
            defdeps_off[name] = dd

    for name, path in instances.items():         # node only; edges come from its template
        g.add_node(name, path)

    for name in masked:                           # present but inert
        g.add_node(name)["meta"]["masked"] = True

    # Pass C: drop-ins, merged low->high precedence so a higher dir wins on metadata.
    for owner, confs in dropins.items():
        node = g.add_node(owner)
        for _rank, _fn, cpath in sorted(confs, key=lambda t: (-t[0], t[1])):
            sec = parse_unit_file(cpath)
            if cpath not in node["files"]:
                node["files"].append(cpath)
            ingest_sections(g, owner, sec, "dropin")
            merge_meta(node["meta"], extract_meta(sec), strong=True)
            dd = _defdeps_off(sec)
            if dd is not None:
                defdeps_off[owner] = dd          # a drop-in can flip DefaultDependencies

    # Pass D: enablement from MATERIALIZED symlinks only (the image's final truth).
    for owner, etype, dpath in enable_dirs:
        try:
            for fn in sorted(os.listdir(dpath)):
                if fn.endswith(UNIT_SUFFIXES):
                    g.add_edge(owner, fn, etype, "symlink", raw=fn)
        except OSError:
            pass

    # Implicit default dependencies: the edges systemd injects that appear in no file.
    defdeps_no = {n for n, off in defdeps_off.items() if off}
    early = set()                                 # units pulled into sysinit/basic -> don't order them after it
    for e in g.edges:
        if e["source"] in (SYSINIT_TARGET, BASIC_TARGET) and e["type"] in ("wants", "requires"):
            early.add(e["target"])
    defined = [(n, g.nodes[n]["kind"]) for n in winner
               if g.nodes[n]["kind"] in ("service", "socket", "target")]
    inject_default_deps(g, defined, defdeps_no, early)

    resolve_aliases(g, alias_map)
    resolve_instance_specifiers(g)                # fold '@%i' placeholders onto the concrete instance

    root = "default.target"                       # real boot root after precedence + aliasing
    seen = set()
    while root in alias_map and root not in seen:
        seen.add(root)
        root = alias_map[root]
    g._image_root = root

    if source_index:                              # recover NVIDIA provenance the image flattened
        apply_source_provenance(g, source_index)


# ===========================================================================
# STAGE 6 — Provenance (optional, --source-tree only)
#   build_source_index() scans an OpenBMC checkout BEFORE the parse to map unit
#   name -> NVIDIA vendor/layer; apply_source_provenance() (called at the end of
#   walk_image above) overlays those labels. Labels only -- never adds/changes edges.
# ===========================================================================

def build_source_index(tree):
    """Map unit BASENAME -> provenance, by scanning a source meta-layer tree for
    unit files and for unit names referenced by recipes. Used to recover the
    vendor/layer/sub_layer that a flattened image drops. Best-effort: units fetched
    at build time aren't in the tree and stay unattributed."""
    index = {}

    def remember(name, path):
        if not name.endswith(UNIT_SUFFIXES):
            return
        p = provenance_from_path(path)
        if not (p["vendor"] or p["sub_layer"]):
            return
        slot = index.setdefault(name, {"vendor": None, "layer": None,
                                        "sub_layers": set(), "recipes": set()})
        slot["vendor"] = slot["vendor"] or p["vendor"]
        slot["layer"] = slot["layer"] or p["layer"]
        if p["sub_layer"]:
            slot["sub_layers"].add(p["sub_layer"])
        if p["recipe"]:
            slot["recipes"].add(p["recipe"])

    unit_ref = re.compile(r'[\w@.+-]+\.(?:service|target|socket|timer|mount|path)')
    # Don't descend into build output / VCS / fetch caches -- we want the SOURCE
    # layers, not the multi-GB Yocto build tree that may sit beside them.
    prune = {"build", "tmp", ".git", "downloads", "sstate-cache",
             "node_modules", "__pycache__", ".cache"}
    for dirpath, dirs, files in os.walk(tree):
        dirs[:] = [d for d in dirs if d not in prune]
        for fn in files:
            full = os.path.join(dirpath, fn)
            if fn.endswith(UNIT_SUFFIXES):
                remember(fn, full)
            elif fn.endswith(".bb") or fn.endswith(".bbappend"):
                try:
                    with open(full, "r", errors="replace") as fh:
                        text = fh.read()
                except OSError:
                    continue
                for m in set(unit_ref.findall(text)):
                    remember(m, full)
    return index


def apply_source_provenance(g, index):
    """Fill vendor/layer/sub_layer/recipe on image nodes from the source index
    (matching by unit name, its template, or any alias), and mark NVIDIA nodes."""
    for name, node in g.nodes.items():
        keys = [name]
        if node.get("template"):
            keys.append(node["template"])
        keys.extend(node["meta"].get("aliases", []))
        hit = next((index[k] for k in keys if k in index), None)
        if not hit:
            continue
        meta = node["meta"]
        if hit["vendor"]:
            meta.setdefault("vendor", hit["vendor"])
        if hit["layer"]:
            meta.setdefault("layer", hit["layer"])
        if hit["sub_layers"]:
            meta["sub_layers"] = sorted(set(meta.get("sub_layers", [])) | hit["sub_layers"])
        if hit["recipes"]:
            meta["recipes"] = sorted(set(meta.get("recipes", [])) | hit["recipes"])
        if hit["vendor"] == "nvidia":
            node["is_nvidia"] = True


# ===========================================================================
# STAGE 7 — Enrich
#   Once every edge + label is in, derive convenience flags (finalize_meta) and
#   roll template instances up onto their template node (collapse_templates).
# ===========================================================================

def finalize_meta(g):
    """Derive convenience booleans + deterministic repo primaries once all
    metadata has been merged."""
    for node in g.nodes.values():
        node.setdefault("is_nvidia", False)
        meta = node.get("meta") or {}
        stype = meta.get("service_type")
        if stype is not None:
            meta["is_oneshot"] = (stype == "oneshot")
        if stype is not None or meta.get("bus_name"):
            meta["is_dbus_service"] = (stype == "dbus") or bool(meta.get("bus_name"))
        # A unit name can be authored across several repos/recipes; pick a stable
        # primary (sorted) for colouring, keep the full sorted list for filtering.
        for prim, plural in (("sub_layer", "sub_layers"), ("recipe", "recipes")):
            vals = meta.get(plural)
            if vals:
                meta[plural] = sorted(vals)
                meta[prim] = meta[plural][0]


def collapse_templates(g):
    """Attach instance counts to template nodes; leave instances as-is but tagged."""
    inst_by_template = defaultdict(list)
    for name, node in g.nodes.items():
        # '@%i' is an unresolved specifier placeholder, not a real instance -- never count it
        if node.get("template") and instance_specifier(name) not in ("%i", "%I"):
            inst_by_template[node["template"]].append(name)
    for tmpl, insts in inst_by_template.items():
        if tmpl in g.nodes:
            g.nodes[tmpl]["instances"] = sorted(insts)


# ===========================================================================
# STAGE 8 — Analyze
#   Graph analytics over the finished graph: degree, communities, betweenness,
#   ordering/requirement cycles, boot-hub & app-anchor classification, and the
#   ordering-without-pull issue list. The constants just below are analyze() inputs.
# ===========================================================================

# --- Generic systemd units that everything attaches to. Low information; flag them
# so the viewer can hide them by default. (We flag, we don't delete.)
BOOT_HUBS = {
    "multi-user.target", "sockets.target", "basic.target", "sysinit.target",
    "default.target", "graphical.target", "network.target", "network-online.target",
    "network-pre.target", "local-fs.target", "local-fs-pre.target", "remote-fs.target",
    "swap.target", "paths.target", "timers.target", "slices.target", "getty.target",
    "shutdown.target", "reboot.target", "poweroff.target", "halt.target",
    "rescue.target", "emergency.target", "final.target", "umount.target",
    "system.slice", "-.slice", "dbus.socket", "syslog.socket", "systemd-journald.socket",
    "time-sync.target", "time-set.target", "nss-lookup.target", "nss-user-lookup.target",
}

# OpenBMC app-level convergence anchors are NOT generic systemd boot hubs: they are
# application units (e.g. bmc-boot-complete.service, xyz.openbmc_project.Logging.service)
# that the rest of the system synchronizes on, so they visually dominate the layout the
# way a hub would. The UI uses is_app_anchor to offer an optional declutter toggle,
# parallel to "hide generic boot hubs". A node is an anchor if EITHER:
#   - it's a well-known convergence point by name (APP_ANCHOR_NAMES / boot-complete
#     family) -- this catches them even on a flat built-image graph where centrality is
#     low (boot-complete fans in to ~7 there, Logging to ~1); OR
#   - it dominates fan-in relative to the busiest non-hub node -- this auto-discovers
#     image-specific anchors we didn't name, and stays empty when nothing dominates.
APP_ANCHOR_NAMES = {
    "xyz.openbmc_project.Logging.service",
}
APP_ANCHOR_MIN_INDEG = 25   # absolute floor for the dominance rule: substantial fan-in
APP_ANCHOR_FRAC = 0.30      # and reach this fraction of the busiest non-hub node

# A *structural* boot hub: a generic convergence point (target/socket/slice) whose fan-in
# dominates the graph, detected even when it is NOT in the known-name BOOT_HUBS list -- so a
# future builds still classify novel hubs from one parse — no hand-maintained list required.
# Restricted to hub-y KINDS (never a service) with a high floor, so real app targets (which
# have modest fan-in) are never swept in. The name list keeps precision on the standard ones;
# this is the build-agnostic safety net on top.
HUB_KINDS = {"target", "socket", "slice"}
HUB_MIN_INDEG = 25          # absolute floor: well above app-target fan-in
HUB_FRAC = 0.10             # or this fraction of the single busiest node, whichever is higher


def is_named_app_anchor(name):
    """Well-known OpenBMC convergence anchors, matched by name so the declutter toggle
    works regardless of how a given image's centrality shakes out."""
    return (name in APP_ANCHOR_NAMES
            or name.endswith("-boot-complete.service")
            or name.endswith("boot-complete.target"))


def analyze(g):
    """Compute degree, community (label propagation), betweenness (Brandes),
    and ordering cycles (Tarjan SCC over After/Before only). Pure Python."""
    nodes = list(g.nodes.keys())
    idx = {n: i for i, n in enumerate(nodes)}
    N = len(nodes)

    # adjacency (directed) and undirected neighbor sets
    succ = [[] for _ in range(N)]
    pred = [[] for _ in range(N)]
    undirected = [set() for _ in range(N)]
    for e in g.edges:
        if e["type"] in ("conflicts",):  # conflicts aren't a flow dependency
            continue
        s, t = idx[e["source"]], idx[e["target"]]
        succ[s].append(t)
        pred[t].append(s)
        undirected[s].add(t)
        undirected[t].add(s)

    indeg = [len(pred[i]) for i in range(N)]
    outdeg = [len(succ[i]) for i in range(N)]
    deg = [len(undirected[i]) for i in range(N)]

    # --- Community detection: synchronous label propagation (deterministic order) ---
    label = list(range(N))
    order = sorted(range(N), key=lambda i: (-deg[i], nodes[i]))
    for _ in range(12):
        changed = False
        for i in order:
            if not undirected[i]:
                continue
            counts = defaultdict(int)
            for j in undirected[i]:
                counts[label[j]] += 1
            # pick most frequent neighbor label; tie-break by smallest label for stability
            best = min(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0]
            if label[i] != best:
                label[i] = best
                changed = True
        if not changed:
            break
    # renumber communities by size (0 = biggest)
    comm_sizes = collections_counter(label)
    ranked = [c for c, _ in sorted(comm_sizes.items(), key=lambda kv: (-kv[1], kv[0]))]
    comm_remap = {c: r for r, c in enumerate(ranked)}
    community = [comm_remap[label[i]] for i in range(N)]

    # --- Betweenness centrality (Brandes, unweighted, undirected) ---
    bet = [0.0] * N
    import collections as _c
    for s in range(N):
        S = []
        P = [[] for _ in range(N)]
        sigma = [0] * N
        sigma[s] = 1
        dist = [-1] * N
        dist[s] = 0
        Q = _c.deque([s])
        while Q:
            v = Q.popleft()
            S.append(v)
            for w in undirected[v]:
                if dist[w] < 0:
                    dist[w] = dist[v] + 1
                    Q.append(w)
                if dist[w] == dist[v] + 1:
                    sigma[w] += sigma[v]
                    P[w].append(v)
        delta = [0.0] * N
        while S:
            w = S.pop()
            for v in P[w]:
                if sigma[w]:
                    delta[v] += (sigma[v] / sigma[w]) * (1 + delta[w])
            if w != s:
                bet[w] += delta[w]
    norm = ((N - 1) * (N - 2)) if N > 2 else 1
    bet = [b / norm for b in bet]

    # --- Ordering cycles: the only kind that races at boot ------------------
    # A systemd cycle that matters is a loop in the ORDERING relation: After=/Before=
    # (both already normalized so source->target means "source starts after target").
    # Requirement edges (Requires/Wants/Requisite/BindsTo) impose NO start order, so a loop
    # through them is not a
    # deadlock -- systemd just starts those units in parallel. (mapper-wait After= edges ARE
    # ordering, but they target a sink obj://<path> node with no outgoing order, so they
    # can't close an ordering loop in the static graph.)
    # Running SCC over the mixed graph manufactured ~18 false cycles (mutual Wants and
    # template install edges); detecting on the ordering subgraph alone
    # matches what systemd itself reports ("Found ordering cycle ... deleted to break
    # ordering cycle") and is the actual boot-race signal we want.
    import sys as _sys
    _sys.setrecursionlimit(max(10000, 2 * N + 1000))   # scale to graph size (DFS depth <= N)

    def tarjan_sccs(succ):
        """Tarjan's strongly-connected components of directed adjacency `succ`
        (list-of-lists, indexed by node int). Shared by the ordering- and
        requirement-cycle passes so both use the same proven traversal."""
        index_arr = [-1] * N
        low = [0] * N
        on_stack = [False] * N
        stack = []
        ctr = [0]
        out = []

        def strongconnect(v):
            index_arr[v] = low[v] = ctr[0]
            ctr[0] += 1
            stack.append(v)
            on_stack[v] = True
            for w in succ[v]:
                if index_arr[w] == -1:
                    strongconnect(w)
                    low[v] = min(low[v], low[w])
                elif on_stack[w]:
                    low[v] = min(low[v], index_arr[w])
            if low[v] == index_arr[v]:
                comp = []
                while True:
                    w = stack.pop()
                    on_stack[w] = False
                    comp.append(w)
                    if w == v:
                        break
                out.append(comp)

        for v in range(N):
            if index_arr[v] == -1:
                strongconnect(v)
        return out

    def cycles_over(types):
        """(cycle_groups, in_cycle[]) for directed SCCs in the subgraph of the given edge
        `types`. A multi-node SCC is a cycle; a unit that references itself via one of these
        directives is a degenerate self-cycle."""
        succ = [[] for _ in range(N)]
        selfloop = [False] * N
        for e in g.edges:
            if e["type"] not in types:
                continue
            s, t = idx[e["source"]], idx[e["target"]]
            if s == t:
                selfloop[s] = True
            else:
                succ[s].append(t)
        inc = [False] * N
        groups = []
        for comp in tarjan_sccs(succ):
            if len(comp) > 1:
                for v in comp:
                    inc[v] = True
                groups.append(sorted(nodes[v] for v in comp))
        for v in range(N):
            if selfloop[v] and not inc[v]:
                inc[v] = True
                groups.append([nodes[v]])
        return groups, inc

    # Ordering cycles (After=/Before=): the boot-race signal systemd itself breaks
    # ("Found ordering cycle ... deleted to break ordering cycle"). The primary flag.
    cycle_groups, in_cycle = cycles_over(("after", "before"))
    # Circular HARD requirements (Requires=/Requisite=/BindsTo=, all typed requires/binds_to):
    # not a boot race -- systemd starts them in parallel -- but a real circular dependency /
    # coupling smell, flagged SEPARATELY so it never dilutes the ordering signal. Soft Wants=
    # loops are by-design grouping (mutual Wants) and intentionally ignored -- including them
    # manufactured ~19 benign "cycles" on the merged meta tree.
    req_cycle_groups, in_req_cycle = cycles_over(("requires", "binds_to"))

    # --- Representative elementary cycle (the actual traversable loop) -----------
    # cycles_over returns SCC *membership*: every unit tangled in the knot. When a loop
    # runs through convergence hubs (sysinit/basic/sockets/network-pre), the SCC balloons
    # to include every default-ordered socket that merely sits between those hubs -- so a
    # 10-unit boot race shows up as a 22-node blob. Membership answers "who is stuck", not
    # "what is the loop". For the latter we extract, per ordering SCC, the SHORTEST
    # elementary cycle (A after B after ... after A) plus the directive on each hop, so the
    # exact edge to cut is visible. BFS over the After/Before subgraph; deterministic
    # (nodes visited in name order). scc_size preserves the membership count.
    from collections import deque as _deque
    ord_succ = [[] for _ in range(N)]
    ord_edge = {}          # (s, t) -> (type, origin): representative directive per hop
    self_ord = {}          # v -> (type, origin): degenerate self-ordering edge
    for e in g.edges:
        if e["type"] not in ("after", "before"):
            continue
        s, t = idx[e["source"]], idx[e["target"]]
        ty = (e["type"], e.get("origin", ""))
        if s == t:
            self_ord.setdefault(s, ty)
        else:
            ord_succ[s].append(t)
            ord_edge.setdefault((s, t), ty)
    for _lst in ord_succ:
        _lst.sort(key=lambda w: nodes[w])          # deterministic traversal order

    def shortest_cycle(comp):
        """Shortest directed cycle within SCC index-set `comp` over ordering edges,
        returned closed as [i0, i1, ..., i0]. BFS from each node; keep the global min."""
        comp_set = set(comp)
        best = None
        for start in sorted(comp, key=lambda i: nodes[i]):
            prev = {start: None}
            dist = {start: 0}
            dq = _deque([start])
            closing = None
            while dq and closing is None:
                u = dq.popleft()
                for w in ord_succ[u]:
                    if w not in comp_set:
                        continue
                    if w == start:                  # edge back to start closes a cycle
                        closing = u
                        break
                    if w not in dist:
                        dist[w] = dist[u] + 1
                        prev[w] = u
                        dq.append(w)
            if closing is not None:
                path = []
                x = closing
                while x is not None:
                    path.append(x)
                    x = prev[x]
                path.reverse()                      # start .. closing (shortest for this start)
                if best is None or len(path) < len(best):
                    best = path
        return (best + [best[0]]) if best else None

    cycle_paths = []
    for grp in cycle_groups:               # grp = sorted SCC membership (names)
        comp = [idx[name] for name in grp]
        if len(comp) == 1:                 # degenerate self-loop
            v = comp[0]
            ty = self_ord.get(v, ("after", "self"))
            cycle_paths.append({
                "scc_size": 1,
                "nodes": [nodes[v], nodes[v]],
                "edges": [{"source": nodes[v], "target": nodes[v],
                           "type": ty[0], "origin": ty[1]}],
            })
            continue
        cyc = shortest_cycle(comp)
        if not cyc:
            continue
        edges = []
        for a, b in zip(cyc, cyc[1:]):
            ty = ord_edge.get((a, b), ("after", ""))
            edges.append({"source": nodes[a], "target": nodes[b],
                          "type": ty[0], "origin": ty[1]})
        cycle_paths.append({
            "scc_size": len(comp),
            "nodes": [nodes[i] for i in cyc],
            "edges": edges,
        })

    # App-anchor threshold: relative to the busiest non-hub node's fan-in, with an
    # absolute floor so flat graphs (no dominant node) flag nothing.
    max_nonhub_indeg = max((indeg[i] for i in range(N) if nodes[i] not in BOOT_HUBS),
                           default=0)
    anchor_threshold = max(APP_ANCHOR_MIN_INDEG, APP_ANCHOR_FRAC * max_nonhub_indeg)

    # Structural-hub threshold: catch a dominant generic target/socket/slice the name list
    # doesn't know (build-agnostic), without flagging modest-fan-in app targets.
    max_indeg = max(indeg, default=0)
    hub_threshold = max(HUB_MIN_INDEG, HUB_FRAC * max_indeg)

    def _structural_hub(i):
        return g.nodes[nodes[i]]["kind"] in HUB_KINDS and indeg[i] >= hub_threshold

    # attach to nodes
    for i, name in enumerate(nodes):
        nd = g.nodes[name]
        nd["in_degree"] = indeg[i]
        nd["out_degree"] = outdeg[i]
        nd["degree"] = deg[i]
        nd["community"] = community[i]
        nd["betweenness"] = round(bet[i], 5)
        nd["in_cycle"] = in_cycle[i]
        nd["in_req_cycle"] = in_req_cycle[i]
        boot_hub = (name in BOOT_HUBS) or _structural_hub(i)
        nd["is_boot_hub"] = boot_hub
        nd["is_app_anchor"] = (not boot_hub) and (
            is_named_app_anchor(name) or indeg[i] >= anchor_threshold)

    # --- Ordering-without-pull: After=/Before= with no matching pull on the same pair -----
    # Pure ordering imposes NO start. If nothing actually PULLS the target into the boot
    # transaction, the directive silently voids -- a latent boot bug. We grade severity by a
    # boot-reachability test from the default target over pull edges (requires/wants/binds_to),
    # which answers your question: "sure THIS unit doesn't pull it in -- but does ANYONE?":
    #   high      -- nobody pulls the target into boot  -> the ordering never takes effect
    #   activated -- target is on-demand (template / socket|path|device|timer-activated): no
    #                static puller is *expected*, so it's a soft note rather than a real bug
    #   effective -- someone else pulls the target into boot -> the ordering DOES apply (fine)
    # The 'moot' case (the SOURCE unit itself never boots) is dropped entirely as noise.
    PULL_T = ("requires", "wants", "binds_to")          # types that actually START a unit
    pull_succ = defaultdict(list)
    pull_pairs = defaultdict(set)
    for e in g.edges:
        if e["type"] in PULL_T:
            pull_succ[e["source"]].append(e["target"])
            pull_pairs[e["source"]].add(e["target"])
    seeds = []
    for cand in (getattr(g, "_image_root", None), "multi-user.target", "default.target",
                 "basic.target", "sysinit.target"):
        if cand and cand in g.nodes and cand not in seeds:
            seeds.append(cand)
    boot, stack = set(), list(seeds)
    while stack:                                        # forward pull-reachability = the boot set
        u = stack.pop()
        if u in boot:
            continue
        boot.add(u)
        stack.extend(v for v in pull_succ.get(u, ()) if v not in boot)

    node_set = set(nodes)

    def _unit_stem(n):
        for suf in (".service", ".socket", ".target", ".timer", ".path", ".device",
                    ".mount", ".swap", ".automount", ".slice", ".scope"):
            if n.endswith(suf):
                return n[:-len(suf)]
        return n
    ACT_KINDS = {"device", "socket", "path", "timer", "mount", "swap", "automount",
                 "slice", "scope"}

    def _on_demand(name):
        """True if the unit is normally activated on demand (so having no static puller is
        expected, not a bug): a template, an activatable kind, or it has a sibling
        .socket/.path/.timer/.device that can pull it in at runtime."""
        nd = g.nodes.get(name) or {}
        if nd.get("is_template") or nd.get("kind") in ACT_KINDS:
            return True
        st = _unit_stem(name)
        return any((st + suf) in node_set for suf in (".socket", ".path", ".timer", ".device"))

    SEV_RANK = {"high": 0, "activated": 1, "effective": 2}
    ordering_no_pull = []
    for e in g.edges:
        if e["type"] not in ("after", "before") or e.get("via_mapper_wait"):
            continue
        if e.get("origin") == "implicit":              # default-dep boilerplate, not authored
            continue
        s, t = e["source"], e["target"]
        if s not in g.nodes or t not in g.nodes:
            continue
        if t in pull_pairs.get(s, ()):                 # a matching Requires/Wants/BindsTo exists
            continue
        if g.nodes[t].get("is_boot_hub"):              # generic hubs are always present
            continue
        if s not in boot:                              # the source never boots -> moot, drop
            continue
        sev = "effective" if t in boot else ("activated" if _on_demand(t) else "high")
        ordering_no_pull.append({
            "source": s, "target": t, "type": e["type"], "origin": e.get("origin", ""),
            "severity": sev, "target_kind": g.nodes[t].get("kind"),
            "source_nvidia": bool(g.nodes[s].get("is_nvidia")),
            "target_nvidia": bool(g.nodes[t].get("is_nvidia")),
        })
    ordering_no_pull.sort(key=lambda r: (SEV_RANK.get(r["severity"], 9),
                                         r["source"], r["target"], r["type"]))

    g._analysis = {
        "communities": len(set(community)),
        "cycles": cycle_groups,
        "cycle_paths": cycle_paths,
        "requirement_cycles": req_cycle_groups,
        "ordering_no_pull": ordering_no_pull,
        "top_connectors": [nodes[i] for i in sorted(range(N), key=lambda i: -bet[i])[:12]],
        "top_depended_on": [nodes[i] for i in sorted(range(N), key=lambda i: -indeg[i])[:12]
                            if nodes[i] not in BOOT_HUBS][:12],
    }


# ===========================================================================
# STAGE 9 — Output
#   build_stats() rolls the per-node analysis + edge/kind tallies into the graph
#   summary; main() wires the whole pipeline together and writes graph.json.
# ===========================================================================

def collections_counter(seq):
    c = defaultdict(int)
    for x in seq:
        c[x] += 1
    return c


def build_stats(g):
    by_type = defaultdict(int)
    by_origin = defaultdict(int)
    for e in g.edges:
        by_type[e["type"]] += 1
        by_origin[e["origin"]] += 1
    by_kind = defaultdict(int)
    by_sublayer = defaultdict(int)     # repo MEMBERSHIP (a shared unit counts in
                                       # every repo that ships it -- matches the
                                       # UI's focus-by-repo filter)
    nvidia_nodes = 0
    for n in g.nodes.values():
        by_kind[n["kind"]] += 1
        if n.get("is_nvidia"):
            nvidia_nodes += 1
        for sl in (n.get("meta") or {}).get("sub_layers", []):
            by_sublayer[sl] += 1

    def _sl(name):                     # primary repo of a node id, or None
        return (g.nodes.get(name, {}).get("meta") or {}).get("sub_layer")
    cross = sum(1 for e in g.edges
                if _sl(e["source"]) and _sl(e["target"])
                and _sl(e["source"]) != _sl(e["target"]))

    stats = {
        "node_count": len(g.nodes),
        "edge_count": len(g.edges),
        "nvidia_node_count": nvidia_nodes,
        "masked_count": sum(1 for n in g.nodes.values()
                            if (n.get("meta") or {}).get("masked")),
        "default_target": getattr(g, "_image_root", None),
        "edges_by_type": dict(sorted(by_type.items())),
        "edges_by_origin": dict(sorted(by_origin.items())),
        "nodes_by_kind": dict(sorted(by_kind.items())),
        "nodes_by_sublayer": dict(sorted(by_sublayer.items(), key=lambda kv: (-kv[1], kv[0]))),
        "sublayers": sorted(by_sublayer.keys()),
        "cross_sublayer_edges": cross,
    }
    stats.update(getattr(g, "_analysis", {}))
    return stats


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--image", metavar="ROOTFS", required=True,
                    help="assembled built-image rootfs, parsed with real systemd load "
                         "semantics (precedence, masking, aliases, symlink enablement, "
                         "implicit default-deps). The complete-and-accurate mode.")
    ap.add_argument("--source-tree", metavar="DIR",
                    help="OpenBMC source tree (e.g. a checkout) used ONLY to recover "
                         "vendor/layer (NVIDIA) provenance for the --image units.")
    ap.add_argument("-o", "--out", default="data/graph.json", help="output JSON path")
    args = ap.parse_args()

    if not os.path.isdir(args.image):
        ap.error("--image: not a directory: %s" % args.image)

    # The pipeline, in order (see the STAGE banners / module docstring):
    g = Graph()                                       # STAGE 3  storage
    src_index = None
    if args.source_tree:                              # STAGE 6  provenance index (prep, runs first)
        if not os.path.isdir(args.source_tree):
            ap.error("--source-tree: not a directory: %s" % args.source_tree)
        src_index = build_source_index(args.source_tree)
    walk_image(args.image, g, src_index)              # STAGE 5  the parse (+ STAGE 6 overlay at its end)

    finalize_meta(g)                                  # STAGE 7  enrich
    collapse_templates(g)                             # STAGE 7  enrich
    analyze(g)                                        # STAGE 8  analyze
    stats = build_stats(g)                            # STAGE 9  output

    out = {
        "nodes": list(g.nodes.values()),
        "edges": g.edges,
        "stats": stats,
    }
    with open(args.out, "w") as fh:
        json.dump(out, fh, indent=2)

    print(json.dumps(stats, indent=2))
    print(f"\nwrote {args.out}")


if __name__ == "__main__":
    main()
