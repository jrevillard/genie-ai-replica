---
title: "Dev workflow"
weight: 3
description: "Set up a local dev environment — install, lint, test, debug, and iterate."
mode: how-to
persona: contributor
owner: docs-stewards
last_reviewed: 2026-09-18
---

## Goal

Set up a local GENIE.AI dev environment so **lint, test, and a backend hot
reload** all work.

## Prerequisites

| Tool | Version | Why |
|---|---|---|
| Node.js | 22.x | Backend, frontend, doc-repo |
| npm | 10.x | Bundled with Node 22 |
| Python | 3.11.5+ | OPEA overlay development (the retriever's lock recipe needs >= 3.11.5) |
| Docker Engine | 23+ with Compose v2 | Dependency stack (ArangoDB, Redis, Keycloak) |
| Flutter | 3.10+ | Mobile dev (optional) |
| git | 2.40+ | Branch / rebase |
| glab | latest | GitLab MR / CI |

## Backend (`components/gov-chat-backend/`)

```bash
cd components/gov-chat-backend
npm install
npm run dev          # nodemon src/host/main.js (hot-reloads on save)
npm test             # full Jest suite
npm run test:contract # route handlers only
```

Lint / format:

```bash
npm run lint
npm run format
```

## Frontend (`components/gov-chat-frontend/`)

```bash
cd components/gov-chat-frontend
npm install
npm run serve        # dev server with hot reload (vue-cli-service serve)
npm test
```

## Document repository (`components/document-repository/`)

```bash
cd components/document-repository
npm install
npm run dev
npm test
```

## OPEA overlay (`genie-ai-overlay/`)

```bash
cd genie-ai-overlay
python -m venv .venv && source .venv/bin/activate
pip install -e ".[test]"
pytest                                          # full suite (mocks comps)
pytest tests/test_retriever.py                  # one file
pytest contracts/                               # contract suite — real comps
```

{{< callout type="warning" >}}
The contract suite (`contracts/`) only works inside the built image where
the vendored `comps` library is real. From the host it is skipped.
{{< /callout >}}

Lint / format:

```bash
ruff check .
ruff format --check .
```

## Mobile (`mobile/genie_ai_mobile/`)

```bash
cd mobile/genie_ai_mobile
flutter pub get
flutter test
flutter run                                      # against a running backend
```

## E2E tests (`tests/e2e/`)

Multi-phase procedure documented in `docs/e2e-tests/`. Phase 0 (clean start)
must run first.

```bash
npm run test:e2e
npm run test:e2e:list  # what's available
```

## Config validator

```bash
cd tests/config-validator
npm install
npm test            # every required env var is documented in the site
```

## Debugging

- **Trace a request end-to-end** → enable the observability profile and
  query VictoriaTraces via Grafana. See
  [Operations → Tracing](/docs/operate/tracing-howto/).
- **Inspect a per-chunk ingestion log** → the `ingestion_log` collection in
  ArangoDB. See [Debugging with Tracing & Logs](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/.claude/rules/DEBUGGING-TRACING.md).
- **Reset the dependency stack** → `docker compose down -v && docker compose up -d`.

## Dependencies

GENIE.AI pins its Python dependencies per overlay module. The `dataprep/`
module ships TWO pairs: `requirements-slim.in` → `requirements-slim.txt`
(the external-GPU image) and `requirements-cpu.in` → `requirements-cpu.txt`
(the Dockerfile default, carrying the local-model stack; the `.in` was
reconstructed from the inherited OPEA v1.5 lock at #3155). The
`retriever/` and `reranker/` modules retired with the legacy-query
family, #3143 — their locks left with them. Update by running
`make lock-dataprep-slim` or `make lock-dataprep-cpu` from the **repo
root** — the Makefile lives at the project root and does the `cd` into
the module itself. The underlying `uv pip compile` invocation is (run it
through the `make lock-*` target — it carries the index flags the
committed lock was built with; the slim pair adds the PyTorch CPU index,
the fat pair resolves from plain PyPI):

```bash
uv pip compile requirements-slim.in \
  --generate-hashes \
  --python-version <FLOOR> \
  --python-platform x86_64-manylinux_2_31 \
  --output-file requirements-slim.txt
```

The floor differs per module: the retired **retriever** passed `3.11.5`, the
retired **reranker** `3.11`. The retriever's lock carried a `soupsieve` CVE
pin, and `soupsieve >= 3.0.2` requires Python `>= 3.11.5` — the runtime image
is `python:3.11-slim` (the current 3.11.x), so the floor was honest. The
dataprep's lock follows the same rule.

```bash
# From the repo root
make lock-dataprep-slim
git add genie-ai-overlay/dataprep/requirements-slim.txt

# or, for the fat pair:
make lock-dataprep-cpu
git add genie-ai-overlay/dataprep/requirements-cpu.txt
```

The committed locks are **hand-pinned** between waves: the CVE pins land as
surgical edits (the version plus the distribution's published hashes), not as
a re-resolve. A full `make lock-dataprep-slim` re-resolves the transitive set
and lands far from the committed lock — a regeneration is a reviewable change,
not a routine step.

The CI `verify:overlay-locks` job fails if a lock (slim or fat) is out of sync with
the corresponding `.in` file.

## Pre-push checklist

```bash
# JS
npm run lint
npm run format:check

# Python
npm run lint:py
npm run format:py:check

# Dart (if you touched the mobile app)
cd mobile/genie_ai_mobile
flutter analyze
dart format --set-exit-if-changed .
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `npm install` fails on `bcrypt` | Missing build tools | `apt install build-essential python3` |
| `pytest` can't import `comps` | venv missing the OPEA source | Tests stub `comps` in `sys.modules` via `genie-ai-overlay/tests/conftest.py` — no install needed. To run the real (unmocked) contract suite, use the in-image `pytest contracts/` workflow instead. |
| `flutter test` fails on `keycloak` mocks | Outdated fixtures | `flutter pub get` and re-run |
| Backend hot reload misses a file change | nodemon watcher glitch | `touch` the file or restart |

## Related

- [How to open a MR](/docs/contribute/how-to-mr/)
- [Repo layout](/docs/contribute/repo-layout/)
- [Style guide](/docs/contribute/style-guide/)
