"""The venue client the acceptance probes share: the realm-token mint.

The temp-ROPC dance (enable direct grants on the web client, mint, REVERT)
is security-critical and exists ONCE — the demo-seed's ``mint_token()``,
which carries the retry-once revert, the loud failure on a revert that
still failed, and the realm-role claim check. These probes import it
instead of keeping a copy: a copy of a revert dance drifts, and a drifted
revert leaves password grants enabled on the web client.

Importing the seed module runs its env gate: KC_ADMIN_USER, KC_ADMIN_PASS
and DEMO_ADMIN_PASS (or a fresh GENIE_TOKEN) must be set — the same
contract ``run_rows.sh`` already satisfies when it extracts the
credentials from the cluster's secrets.
"""
import importlib.util
import pathlib

SEED_PATH = pathlib.Path(__file__).resolve().parents[2] / 'deploy' / 'demo-seed' / 'genie-demo-seed.py'


def load_seed_module():
    spec = importlib.util.spec_from_file_location('genie_demo_seed', SEED_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def mint():
    """A fresh realm token for genie-admin through the seed's temp-ROPC dance."""
    return load_seed_module().mint_token()
