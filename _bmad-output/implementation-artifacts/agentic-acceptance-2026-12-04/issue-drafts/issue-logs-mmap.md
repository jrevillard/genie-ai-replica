## The defect

`observability.traces.extraArgs` defaults to `fs.disableMmap: "true"`,
and the chart's own `values.yaml` records why — live-verified on a venue
where BOTH tmpfs and disk storage failed to mmap:

> The traces tier DEFAULTS to the binary's own mmap remedy
> (`fs.disableMmap` → `-fs.disableMmap=true`): on a node whose
> filesystems cannot back the mmap of the trace index files
> (live-verified on a venue where BOTH the tmpfs-backed and the
> disk-backed StorageClasses failed with "cannot mmap … no such
> device"), VictoriaTraces crashloops in a restart loop that no
> StorageClass choice fixes, and the flag is the remedy the binary
> itself names in that panic.

`observability.logs.extraArgs` defaults to `{}` — **the same binary, the
same class of venue, the same remedy, one tier away, missing.**

## Live evidence (forge k3s, 2026-12-04, chart 0.2.199)

The logs tier was enabled on a deployment whose filesystem cannot back the
mmap. VictoriaLogs crashlooped with exactly the failure the traces tier
was hardened against:

    FATAL: cannot mmap "/victoria-logs-data/partitions/20261204/indexdb/18EE042EB9C470C7/index.bin":
    cannot mmap file with size 4096 bytes; already memory mapped files: 0:
    no such device; try increasing /proc/sys/vm/max_map_count or passing
    -fs.disableMmap command-line flag to the application

With `observability.logs.extraArgs.fs.disableMmap: "true"` set, the same
binary on the same volume came up and stayed up.

## The second defect in the same template

`charts/genieai-umbrella/templates/observability/vlsingle.yaml` rendered
the `extraArgs` key **twice inside the same YAML mapping** — once from a
quoted-keys block, once from an unquoted-keys block.

This is not cosmetic: **helm's post-render unmarshal is strict** and a
duplicate mapping key fails the INSTALL ("mapping key "extraArgs" already
defined at line 27"). Kubernetes' own YAML→JSON conversion keeps the last
occurrence, but the installer never gets that far.

The defect was **invisible in every render**: with the shipped default
(`extraArgs: {}`), both blocks are guarded by `with` and neither renders,
so the rendered manifest carried no duplicate key at all — and the
pipeline's strict-YAML gate, which DOES refuse a duplicate key, had
nothing to refuse. The duplicate only exists once an operator sets the
knob — which is exactly what a venue whose filesystem cannot back the mmap
has to do.

## The fix

- the logs tier's default carries the same `fs.disableMmap: "true"` the
  traces tier carries;
- the vlsingle template renders `extraArgs` **once**.

The default ALSO closes the gate's blind spot: with the knob populated by
default, the pipeline's existing strict-YAML gate now fails on the
pre-fix template and passes on the fixed one — proven on the base, full,
prod and in-cluster renders.

A chart change → the version bump gate applies (`charts/genieai-umbrella/**`
touched → bump `Chart.yaml` + the deploy-repo overlays).
