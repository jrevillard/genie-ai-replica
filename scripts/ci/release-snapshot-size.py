#!/usr/bin/env python3
"""Weigh a Helm release's stored snapshot (the 1 MiB Secret cap's budget).

Why this exists
---------------
helm-controller persists every Helm release into ONE Kubernetes Secret
(`sh.helm.release.v1.<release>.v<rev>`, type `helm.sh/release.v1`) whose
decoded `release` value must stay under kube-apiserver's hard
`core.MaxSecretSize` of 1,048,576 bytes — over it, the upgrade fails with
`data: Too long` and the release freezes on its last good revision
(#3051, #3061). Nothing else in the repo can answer "does this chart
change still fit", so this script measures it.

What it measures
----------------
`--from-secret NAMESPACE/NAME` reads a LIVE release Secret through
kubectl, double-decodes it (the API's base64, then Helm's
base64(gzip(release JSON))) and reports the exact stored size — the same
number the API server validates. `--patch-doc NAME --patch-template NAME`
then re-encodes the SAME release object with matching rendered documents
and template sources removed, and prints the freed delta. The re-encode
of the untouched object is reproduced first, so the printed before/after
comes from one internally consistent encoding (the Python gzip -9 differs
from Go's flate by ~0.4% on this payload — the ABSOLUTE sizes carry that
bias and are marked as such; the DELTA between two encodings of the same
object does not, because the removed bytes are identical in both).

`--model CHART --values FILE [--render FILE]` builds the release object
from a chart directory and a rendered manifest instead of a live Secret
(no cluster needed): chart metadata/values/schema/files/templates from
the chart tree, user config from the values file, manifest and hooks from
the render. It is the same approximation the live path calibrates
against — use the live numbers for verdicts whenever a release Secret is
readable, and the model only for scales without one.

Usage
-----
  # The live release the venue runs, and what removing the theme
  # ConfigMap does to it (#3061). helm-controller stores release Secrets
  # in the HelmRelease's storageNamespace — flux-system on the laptop
  # venue (measured), NOT the target namespace the chart renders into:
  python3 scripts/ci/release-snapshot-size.py \
    --from-secret flux-system/sh.helm.release.v1.genieai.v56 \
    --patch-doc keycloak-theme --patch-template keycloak-theme-configmap.yaml

  # A scale with no live release (the CI fixture render):
  helm template test charts/genieai-umbrella -n genieai \
    --kube-version "$(cat charts/ci/kube-version)" \
    $(cat charts/ci/render-base-flags) $(cat charts/ci/render-full-flags) \
    > /tmp/rendered.yaml
  python3 scripts/ci/release-snapshot-size.py \
    --model charts/genieai-umbrella --values <values-file> --render /tmp/rendered.yaml

Every COMPLETED measurement exits 0 (this is a measurement tool, not a
gate — the verdict is the reader's); an unreadable Secret or a bad
invocation exits non-zero like any tool that could not run.
"""

import argparse
import base64
import gzip
import json
import os
import subprocess
import sys

CAP = 1_048_576  # core.MaxSecretSize — what ValidateSecret sums against


def kubectl_secret_value(ref):
    """The double-decoded release JSON bytes of one release Secret."""
    ns, _, name = ref.partition("/")
    args = ["kubectl", "get", "secret", *(["-n", ns] if ns else []), name]
    out = subprocess.run(
        args + ["-o", "jsonpath={.data.release}"],
        capture_output=True,
    )
    if out.returncode != 0:
        sys.exit(f"cannot read release Secret {ref}: {out.stderr.decode().strip()}")
    if not out.stdout:
        # kubectl answers exit 0 with EMPTY stdout when the Secret exists
        # but carries no `release` key (a wrong name/revision, or a
        # non-helm Secret): decoding would die with a gzip traceback
        # instead of this tool's own error.
        sys.exit(f"cannot read release Secret {ref}: the Secret has no .data.release key (wrong name/revision, or not a helm release Secret)")
    api_decoded = base64.b64decode(out.stdout)
    return gzip.decompress(base64.b64decode(api_decoded))


def go_marshal(obj):
    """JSON bytes the way Go's json.Marshal (Helm's encoder) writes them:
    compact separators, raw UTF-8, HTML escaping ON."""
    s = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
    return (
        s.replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    ).encode("utf-8")


def stored_size(release_obj):
    """The bytes ValidateSecret counts: len(base64(gzip -9(marshal)))."""
    return len(base64.b64encode(gzip.compress(go_marshal(release_obj), 9)))


def patch(release, doc_name, template_name):
    """Remove matching rendered docs + chart template sources, in place.

    doc_name matches a document whose parsed metadata.name IS the given
    name AND whose kind is a resource kind — exact identity, not a
    substring: a Deployment merely mounting a ConfigMap of that name
    must NOT be removed, or the printed delta overstates the payload's
    cost. (A head-window or line-regex match is how this broke twice:
    the huge base64 line pushes metadata past any window, and a Flux
    post-renderer indents `name:` under `metadata:`, so an
    anchored-at-line-start regex sees nothing.) template_name matches a
    chart template's path suffix (templates/...). Returns
    (removed_docs, removed_templates).
    """
    import yaml

    resource_kinds = {
        "ConfigMap", "Secret", "Job", "Deployment", "Service",
        "NetworkPolicy", "StatefulSet",
    }
    docs = release["manifest"].split("\n---\n")
    kept = []
    removed_docs = 0
    for d in docs:
        if doc_name and d.strip():
            try:
                parsed = yaml.safe_load(d)
            except yaml.YAMLError:
                parsed = None
            if (
                isinstance(parsed, dict)
                and parsed.get("kind") in resource_kinds
                and isinstance(parsed.get("metadata"), dict)
                and parsed.get("metadata", {}).get("name") == doc_name
            ):
                removed_docs += 1
                continue
        kept.append(d)
    release["manifest"] = "\n---\n".join(kept)
    templates = release["chart"].get("templates", [])
    before = len(templates)
    release["chart"]["templates"] = [
        t for t in templates if not (template_name and template_name in t.get("name", ""))
    ]
    removed_templates = before - len(release["chart"]["templates"])
    return removed_docs, removed_templates


def model_release(chart, values_path, render_path):
    """Build a release object from a chart tree + render (the approximated
    shape of what helm's Secret driver stores)."""
    import yaml

    def b64(path):
        with open(path, "rb") as h:
            return base64.b64encode(h.read()).decode()

    meta = yaml.safe_load(open(os.path.join(chart, "Chart.yaml")))
    chart_obj = {
        "metadata": {k: v for k, v in meta.items() if k != "dependencies"},
        "values": yaml.safe_load(open(os.path.join(chart, "values.yaml"))),
    }
    schema = os.path.join(chart, "values.schema.json")
    if os.path.exists(schema):
        chart_obj["schema"] = b64(schema)
    files = []
    for root, _dirs, names in os.walk(os.path.join(chart, "files")):
        for n in names:
            p = os.path.join(root, n)
            files.append(
                {"name": os.path.relpath(p, chart), "data": b64(p)}
            )
    if files:
        chart_obj["files"] = files
    templates = []
    troot = os.path.join(chart, "templates")
    for root, _dirs, names in os.walk(troot):
        for n in names:
            p = os.path.join(root, n)
            templates.append(
                {"name": os.path.relpath(p, chart), "data": b64(p)}
            )
    chart_obj["templates"] = templates

    docs = [d for d in yaml.safe_load_all(open(render_path)) if d]
    hooks = []
    plain = []
    import re

    for d in docs:
        anns = (
            d.get("metadata", {}).get("annotations", {})
            if isinstance(d, dict)
            else {}
        ) or {}
        if any(k.startswith("helm.sh/hook") for k in anns):
            hook_name = d.get("metadata", {}).get("name", "")
            hooks.append(
                {
                    "name": hook_name,
                    "kind": d.get("kind", ""),
                    "path": "",
                    # Whole-chunk match, the way patch() matches: a hook's
                    # metadata.name can sit behind long annotations, and a
                    # head-window match would rebuild an empty manifest.
                    "manifest": (
                        "---\n"
                        + "\n".join(
                            chunk
                            for chunk in open(render_path)
                            .read()
                            .split("\n---\n")
                            if re.search(
                                r"^name:\s*" + re.escape(hook_name) + r"\s*$",
                                chunk,
                                re.MULTILINE,
                            )
                        )
                    ),
                    "events": [],
                    "last_run": {},
                    "delete_policies": [],
                    "weight": 0,
                }
            )
        else:
            plain.append(d)
    manifest = yaml.safe_dump_all(plain, sort_keys=False)
    config = yaml.safe_load(open(values_path)) if values_path else {}
    return {
        "name": "test",
        "namespace": "genieai",
        "version": 0,
        "chart": chart_obj,
        "config": config,
        "manifest": manifest,
        "hooks": hooks,
        "info": {"description": "model", "status": "deployed"},
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--from-secret", help="NAMESPACE/NAME of a live release Secret")
    ap.add_argument(
        "--patch-doc", help="metadata.name of rendered docs to remove for the after-number"
    )
    ap.add_argument(
        "--patch-template", help="chart template path suffix to remove for the after-number"
    )
    ap.add_argument("--model", help="chart dir to model a release from (no cluster)")
    ap.add_argument("--values", help="the user values file the model config comes from")
    ap.add_argument("--render", help="the rendered manifest the model manifest comes from")
    args = ap.parse_args()

    if args.from_secret:
        raw = kubectl_secret_value(args.from_secret)
        release = json.loads(raw)
    elif args.model and args.render:
        # --values is optional for the model: the rendered manifest already
        # carries every value's EFFECT, and an omitted config understates
        # the stored size by only the config's own (few-KB) encoding.
        release = model_release(args.model, args.values, args.render)
    else:
        ap.error("need --from-secret REF, or --model CHART with --render")

    before = stored_size(release)
    print(f"stored before: {before:>9,} B  ({before / CAP:6.1%} of the {CAP:,} B cap)")

    if args.patch_doc or args.patch_template:
        import copy

        after_obj = copy.deepcopy(release)
        removed_docs, removed_templates = patch(
            after_obj, args.patch_doc, args.patch_template
        )
        after = stored_size(after_obj)
        print(f"removed: {removed_docs} rendered doc(s), {removed_templates} template source(s)")
        print(f"stored after : {after:>9,} B  ({after / CAP:6.1%} of the cap)")
        print(f"freed (model delta): {before - after:,} B")
        print(f"headroom after: {CAP - after:,} B  (model bias ~0.4% — treat as ±)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
