# OpenBMC Service Dependency Visualizer

An offline, interactive map of the **systemd** service/target dependency graph for an OpenBMC
**built image**. Strictly built-image-based: no live BMC, no git fetch, no D-Bus runtime layer.

## Important files
- `parse_units.py` -- the parser. Reads a built-image rootfs (`--image ROOTFS`) with real systemd
  load semantics (`/etc > /usr/lib` precedence, masking, alias resolution, enablement from the
  materialized `.wants`/`.requires` symlinks, implicit default-deps, mapper-wait decoding). Emits
  `data/graph.json`. `--source-tree DIR` is read for NVIDIA provenance labels only.
- `depgraph` -- launcher: finds the image rootfs, (re)generates the graph cache, serves the
  offline UI on `127.0.0.1`.
- `depquery` -- headless CLI over the graph (deps/rdeps/path/cycles/tree/who-owns/issues/...),
  for scripts and AI agents. Auto-generates the graph on first use.
- `index.html` + `app.js` + `styles.css` -- zero-build Cytoscape.js UI.
- `data/graph.json` -- committed fallback graph; per-run caches live in `data/graphs/`.

## Before editing
- UI code (`app.js`/`index.html`/`styles.css`): read `.claude/skills/openbmc-graph-ui/SKILL.md`.
- Parser code (`parse_units.py`): read `.claude/skills/systemd-openbmc-parser/SKILL.md`.

## Project rules
- Keep Cytoscape.js unless explicitly asked to migrate.
- Keep `graph.json` schema compatible unless explicitly asked to change it.
- Do not add a build system unless asked.
- Keep the UI self-contained/offline (vendored JS under `vendor/`).
- **Strictly built-image only.** The image is the accurate, complete source (walk_image). Do not
  re-add source-tree/recipe parsing, git-fetch/branch mode, `--remote`, or a live D-Bus capture
  layer unless explicitly asked. Mapper-wait decoding/matching stays -- it's a dependency.
