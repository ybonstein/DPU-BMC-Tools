---
name: systemd-openbmc-parser
description: Use when modifying parse_units.py, graph.json generation, systemd dependency parsing, mapper-wait handling, or OpenBMC unit-file analysis.
---

# systemd OpenBMC Parser

Use this skill when modifying parse_units.py or graph.json generation. The parser is **strictly
built-image based** (`walk_image` on an assembled rootfs); there is no source-tree/recipe or git
mode. Do not re-add one unless explicitly asked.

Rules:
- Preserve correctness over visual convenience.
- Parse inline `[Unit]` directives, the materialized `.wants`/`.requires` symlinks (NOT `[Install]`
  text — enablement is the symlink), `.d` drop-ins, template instances, and the implicit
  default-deps systemd injects (so the graph matches `systemctl list-dependencies`).
- Honor real load semantics: `/etc > /usr/lib` precedence, masking (`-> /dev/null`), aliases.
- Treat mapper-wait@ as a hidden dependency on a D-Bus object path (decode to an `obj://` node);
  this stays — it's a dependency. Owner matching is static (BusName=), best-effort.
- `--source-tree` is read for NVIDIA provenance labels only; the graph stays image-based.
- Explain edge direction explicitly.
- Keep `tests/test_parser.py` passing (it's self-contained; builds a tempdir image fixture).

Dependency types to preserve:
- ordering edges (after / before)
- requirement edges (requires / binds_to)
- soft edges (wants)
- conflict edges
- mapper-wait edges (via_mapper_wait -> obj:// node)
- implicit default-dependency edges (origin=implicit)

