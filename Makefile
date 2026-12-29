# GENIE.AI — convenience targets for Python dependency management.
#
# The overlay carries ONE lock now: dataprep's requirements-slim.in,
# compiled by `make lock-dataprep-slim` into the hash-pinned
# requirements-slim.txt the slim dataprep image installs with
# `pip install --require-hashes`. (The retriever/reranker lock families
# retired with the legacy-query family, #3143 — wave W-A288's constraints
# mirror (#3284-#3287) migrated locks that this MR then deleted; the git
# history keeps both layers.)
#
# Note: dataprep's requirements.in was retired on the v1.5 bump (issue-834 lock
# pipeline no longer needed — OPEA v1.5 ships a compiled requirements-cpu.txt
# that the dataprep Dockerfile consumes directly).
#
# SLIM locks (issue #2000): the slim lock is the runtime versions, minus the
# packages the service never imports. The local-model stacks (torch and
# friends) are GONE from the slim lock (dataprep has carried zero torch pins
# since the remote-endpoint delegation); the slim image is the one a
# deployment without a GPU runs.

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

.PHONY: lock-dataprep-slim keycloak-theme chart-dashboards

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


# Slim lock — the external-GPU (no-GPU) variant of the one model-serving
# image the CI builds: dataprep. Dataprep's slim lock carries no torch: the
# service delegates the model calls to the external endpoints, so it has no
# local-model path to preserve.

lock-dataprep-slim:
	cd genie-ai-overlay/dataprep && $(UV) pip compile requirements-slim.in \
	  --generate-hashes \
	  --python-version 3.11.5 \
	  --python-platform x86_64-manylinux_2_31 \
	  $(TORCH_CPU_INDEX) \
	  --output-file requirements-slim.txt
	@echo "Lock written to genie-ai-overlay/dataprep/requirements-slim.txt"
	@echo "Commit it alongside any requirements-slim.in change."
