# DPU-BMC-Tools

Debug and on-boarding tools for the DPU-BMC team.

## Tools

### [`dep-graph`](./dep-graph/)

Offline interactive map of the **systemd** service/target dependency graph for an OpenBMC built image.
Answers where a service fits, what starts before/after it, and what depends on it — at a scale where
`systemd-analyze` is not useful.

```sh
cd dep-graph
./depgraph --builddir <yocto-build-dir>          # open the UI
./depquery --machine lupine deps <service>       # headless queries
```

See [`dep-graph/README.md`](./dep-graph/README.md) for full usage.
