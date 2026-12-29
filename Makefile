# GENIE.AI — convenience targets for Python dependency management.
#
# The overlay modules adopt OPEA v1.5's compiled-lock layout: each module's
# requirements.in is a GENIE.AI fork of OPEA's, and `uv pip compile` produces
# the hash-pinned requirements-cpu.txt that the module Dockerfiles install
# with `pip install --require-hashes`. See genie-ai-overlay/<module>/requirements.in.
#
# Note: dataprep's requirements.in was retired on the v1.5 bump (issue-834 lock
# pipeline no longer needed — OPEA v1.5 ships a compiled requirements-cpu.txt
# that the dataprep Dockerfile consumes directly).
#
# SLIM locks (issue #2000): each model-serving module ALSO ships a
# requirements-slim.txt — the runtime versions, minus the packages the
# service never imports. The local-model stacks (torch and friends) are
# GONE from every slim lock today (dataprep/reranker/retriever all carry
# zero torch pins since the remote-endpoint delegation); the slim images
# are the ones a deployment without a GPU runs; the fat ones keep the GPU
# path alive for the deployments that attach a GPU.
#
# FAT locks regenerate under CONSTRAINTS since wave W-A288
# (#3284/#3285/#3286/#3287): `make lock-retriever` / `make lock-reranker`
# compile against the module's `requirements-cpu.constraints.txt`, which
# MIRRORS the committed lock (every package held at its committed
# version), so a regen reproduces the lock byte-for-byte regardless of
# upstream index drift. To move a family next wave: delete its lines from
# the constraints file, pin the family in requirements.in (with the CVE
# comment), re-run the target, then regenerate the mirror from the new
# lock and commit both files. Model + rationale: the retriever
# requirements.in header; the unconstrained-regeneration path is tracked
# in #3286 / #3155.

# uv pinned to CI's version (verify:overlay-locks uses uv==0.10.6) so a local
# regen produces a lock CI's pinned uv accepts. Override with `make UV=uv ...`.
UV ?= uvx --from uv==0.10.6 uv

# The PyTorch CPU index, for the slim locks. `--index-strategy
# unsafe-best-match` is REQUIRED: uv's default `first-index` stops at the
# first index that has the package, and PyPI has torch — so it would never
# reach the CPU index's 2.13.0+cpu and the resolution would fail. The lock is
# hash-pinned, so a mirror cannot substitute a different build.
# UNQUOTED on purpose: make does not word-split, but the shell does when the
# recipe expands $(TORCH_CPU_INDEX) unquoted — the three flags must reach uv as
# three arguments. Quoting this value made `make lock-*` fail with "unexpected
# argument '--index-url ... unsafe-best-match'" (one giant flag), caught on
# 2026-12-23 when the first real regeneration through this target ran (#3154).
TORCH_CPU_INDEX=--index-url https://download.pytorch.org/whl/cpu --extra-index-url https://pypi.org/simple --index-strategy unsafe-best-match

.PHONY: lock-retriever lock-reranker lock-retriever-slim lock-reranker-slim \
        lock-dataprep-slim keycloak-theme chart-dashboards

# Repack charts/genieai-assets/files/keycloak-themes.tgz from
# configs/keycloak/themes. Run after ANY theme edit; CI (chart:lint)
# fails the pipeline when the committed tarball drifts from the source
# tree.
keycloak-theme:
	./scripts/regen-keycloak-theme.sh

# Copy the Grafana dashboards and the alert rules from
# configs/grafana/provisioning into the chart, which inlines them into
# GrafanaDashboard / GrafanaAlertRule CRs. Run after ANY dashboard edit;
# CI (chart:lint) fails the pipeline when the committed copy drifts from
# the source tree, or when the template's dashboard list no longer
# matches the files on disk.
chart-dashboards:
	./scripts/sync-chart-dashboards.sh

lock-retriever:
	cd genie-ai-overlay/retriever && $(UV) pip compile requirements.in \
	  --generate-hashes \
	  --python-version 3.11.5 \
	  --python-platform x86_64-manylinux_2_31 \
	  -c requirements-cpu.constraints.txt \
	  --output-file requirements-cpu.txt
	@python3 scripts/overlay-lock-mirror.py genie-ai-overlay/retriever
	@echo "Lock written to genie-ai-overlay/retriever/requirements-cpu.txt"
	@echo "The constraints mirror was regenerated from it."
	@echo "Commit it alongside any requirements.in change."

lock-reranker:
	cd genie-ai-overlay/reranker && $(UV) pip compile requirements.in \
	  --generate-hashes \
	  --python-version 3.11 \
	  --python-platform x86_64-manylinux_2_31 \
	  -c requirements-cpu.constraints.txt \
	  --output-file requirements-cpu.txt
	@python3 scripts/overlay-lock-mirror.py genie-ai-overlay/reranker
	@echo "Lock written to genie-ai-overlay/reranker/requirements-cpu.txt"
	@echo "The constraints mirror was regenerated from it."
	@echo "Commit it alongside any requirements.in change."

# Slim locks — the external-GPU (no-GPU) variant of each model-serving
# image. The reranker's slim lock has NO torch: the service is a pure
# TEI/OVMS client, so it has no local-model path to preserve.
lock-reranker-slim:
	cd genie-ai-overlay/reranker && $(UV) pip compile requirements-slim.in \
	  --generate-hashes \
	  --python-version 3.11 \
	  --python-platform x86_64-manylinux_2_31 \
	  $(TORCH_CPU_INDEX) \
	  --output-file requirements-slim.txt
	@echo "Lock written to genie-ai-overlay/reranker/requirements-slim.txt"
	@echo "Commit it alongside any requirements-slim.in change."

lock-retriever-slim:
	cd genie-ai-overlay/retriever && $(UV) pip compile requirements-slim.in \
	  --generate-hashes \
	  --python-version 3.11 \
	  --python-platform x86_64-manylinux_2_31 \
	  $(TORCH_CPU_INDEX) \
	  --output-file requirements-slim.txt
	@echo "Lock written to genie-ai-overlay/retriever/requirements-slim.txt"
	@echo "Commit it alongside any requirements-slim.in change."

lock-dataprep-slim:
	cd genie-ai-overlay/dataprep && $(UV) pip compile requirements-slim.in \
	  --generate-hashes \
	  --python-version 3.11.5 \
	  --python-platform x86_64-manylinux_2_31 \
	  $(TORCH_CPU_INDEX) \
	  --output-file requirements-slim.txt
	@echo "Lock written to genie-ai-overlay/dataprep/requirements-slim.txt"
	@echo "Commit it alongside any requirements-slim.in change."
