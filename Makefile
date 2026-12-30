# GENIE.AI — convenience targets for Python dependency management.
#
# The overlay adopts OPEA v1.5's compiled-lock layout: `uv pip compile`
# produces the hash-pinned requirements-slim.txt the slim dataprep Dockerfile
# installs with `pip install --require-hashes`. Dataprep is the one module
# that still ships locks; since #3155 it ships BOTH halves of its fat pair
# (requirements-cpu.in -> requirements-cpu.txt — the .in was reconstructed
# from the inherited OPEA v1.5 lock's dependency-graph roots), while the
# legacy-query family's module locks were deleted with the family, #3143).
#
# SLIM lock (issue #2000): the slim requirements-slim.txt is the runtime
# versions minus the packages the service never imports. It carries zero
# torch pins — the remote-endpoint delegation removed the local-model stack
# — so the slim image is the one a deployment without a GPU runs, and the
# fat one keeps the GPU path alive for the deployments that attach a GPU.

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

.PHONY: lock-dataprep-slim lock-dataprep-cpu keycloak-theme chart-dashboards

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

# The resolver inputs BOTH lock targets share — one definition, so the
# two locks cannot drift onto different resolver inputs (the coupling the
# fat target's comment states). Same unquoted-on-purpose rule as
# TORCH_CPU_INDEX above: make does not word-split, the shell does when
# the recipe expands it, and each flag must reach uv as one argument.
UV_COMPILE_FLAGS=--generate-hashes --python-version 3.11.5 --python-platform x86_64-manylinux_2_31

lock-dataprep-slim:
	cd genie-ai-overlay/dataprep && $(UV) pip compile requirements-slim.in \
	  $(UV_COMPILE_FLAGS) \
	  $(TORCH_CPU_INDEX) \
	  --output-file requirements-slim.txt
	@echo "Lock written to genie-ai-overlay/dataprep/requirements-slim.txt"
	@echo "Commit it alongside any requirements-slim.in change."

# FAT lock — the dataprep variant that carries the local-model stack
# (docling + easyocr over the CUDA torch build) and the OPEA v1.5
# ecosystem the slim lock strips. It is the Dockerfile's DEFAULT
# REQUIREMENTS_FILE. No torch CPU index here: the fat lock's torch
# resolves from PyPI. Same uv pin and resolver flags as the slim target.
lock-dataprep-cpu:
	cd genie-ai-overlay/dataprep && $(UV) pip compile requirements-cpu.in \
	  $(UV_COMPILE_FLAGS) \
	  --output-file requirements-cpu.txt
	@echo "Lock written to genie-ai-overlay/dataprep/requirements-cpu.txt"
	@echo "Commit it alongside any requirements-cpu.in change."
