## What

The `observability.logs` tier of the umbrella chart carried two defects,
both found live on a venue whose filesystem cannot back the mmap.

### 1. The `extraArgs` key was rendered twice, in the same mapping

`charts/genieai-umbrella/templates/observability/vlsingle.yaml` rendered
the `extraArgs` key twice inside one YAML mapping — once from a
quoted-keys block, once from an unquoted-keys block.

This is **not** cosmetic. Helm's post-render unmarshal is strict: a
duplicate mapping key fails the INSTALL.

    mapping key "extraArgs" already defined at line 27

Kubernetes' own YAML→JSON conversion keeps the last occurrence and works,
but the installer never gets that far.

The defect was invisible in every render: with the shipped default
(`extraArgs: {}`), both blocks are guarded by `with` and neither renders,
so the rendered manifest carried no duplicate key at all — and the
pipeline's strict-YAML gate, which does refuse a duplicate key, had
nothing to refuse. The duplicate only exists once an operator sets the
knob — which is exactly what a venue whose filesystem cannot back the
mmap has to do.

### 2. The logs tier lacked the remedy the traces tier carries

`observability.traces.extraArgs` defaults to `fs.disableMmap: "true"`:
on a node whose filesystems cannot back the mmap of the index files,
VictoriaTraces crashloops in a restart loop that no StorageClass choice
fixes, and the flag is the remedy the binary itself names in that panic.
`observability.logs.extraArgs` defaulted to `{}` — the same binary, the
same class of venue, the same remedy, one tier away, missing.

The live failure:

    FATAL: cannot mmap "/victoria-logs-data/partitions/20261204/indexdb/…/index.bin":
    cannot mmap file with size 4096 bytes; already memory mapped files: 0:
    no such device; try increasing /proc/sys/vm/max_map_count or passing
    -fs.disableMmap command-line flag to the application

## The fix

- the template renders `extraArgs` **once**, with the flag NAME quoted
  like the `vmsingle` and `vtsingle` templates (an unquoted key that
  reads like a YAML scalar — `true:`, `123:` — parses as a bool or an
  int, and the operator decodes `spec.extraArgs` as a map of strings);
- the logs tier's default carries the same `fs.disableMmap: "true"`.

The default also closes the gate's blind spot: with the knob populated by
default, the pipeline's existing strict-YAML gate now **fails on the
pre-fix template and passes on the fixed one** — proven on the base, full,
prod and in-cluster renders.

The Compose surface deliberately does NOT set the flag: the mmap failure
was proven on a Kubernetes node whose StorageClass cannot back the mmap,
and the Compose volume (a Docker volume on the host's own filesystem) has
never shown it. The two surfaces may differ here — the same class of
difference as the storage class itself.

## Verification

| check | result |
|---|---|
| strict-YAML gate on the pre-fix template + the new default | FAIL — `duplicate key 'extraArgs'` |
| strict-YAML gate on the fixed chart, 4 renders (base, full, prod, in-cluster) | PASS — 74 / 128 / 129 / 141 documents |
| `helm lint --strict` | PASS |
| `scripts/ci/chart-version-check.py` | PASS — the version moved with its content |
| live CR → pod | the CR carries `extraArgs: {fs.disableMmap: "true"}`, the pod runs `-fs.disableMmap=true` |

Chart `0.2.199` → `0.2.200`. The deploy-repo overlays that install this
chart carry the same number.

## Closes

- the logs tier's mmap remedy (the crashloop above)
- the duplicate `extraArgs` key (the install failure above)
