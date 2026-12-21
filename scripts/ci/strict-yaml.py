#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Refuse duplicate mapping keys in rendered chart manifests.

A duplicate key is invisible to the pipeline's other YAML readers:
Helm's own parser and a default ``yaml.safe_load`` both keep the LAST
occurrence silently, and the rendered output is then valid. The one
reader that refuses it is the installer's manifest decode
(helm-controller, yaml.v2→JSON: ``mapping key "x" already defined at
line N``) — which is exactly the reader this repo's production install
runs through. This gate is that reader, at CI time.

Usage::

    strict-yaml.py <values-or-render> [<render> ...]

Every file must parse, and every mapping in every document must carry
each key at most once. Exit 0 = clean; exit 1 = a duplicate key (named,
with its line); exit 2 = a file could not be read.
"""

import sys

import yaml


class Strict(yaml.SafeLoader):
    """A SafeLoader whose mappings refuse a second occurrence of a key."""


def _no_duplicate_keys(loader, node, deep=False):
    seen = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in seen:
            raise ValueError(
                "duplicate key %r at line %s"
                % (key, key_node.start_mark.line + 1)
            )
        seen.add(key)
    return yaml.SafeLoader.construct_mapping(loader, node, deep)


Strict.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _no_duplicate_keys
)


def main(argv):
    if not argv:
        print("usage: strict-yaml.py <file> [<file> ...]", file=sys.stderr)
        return 2
    for path in argv:
        try:
            stream = open(path, encoding="utf-8")
        except OSError as error:
            print(f"cannot read {path}: {error}", file=sys.stderr)
            return 2
        with stream:
            try:
                documents = [
                    document
                    for document in yaml.load_all(stream, Loader=Strict)
                    if document
                ]
            except (ValueError, yaml.YAMLError) as error:
                print(f"{path}: {error}", file=sys.stderr)
                return 1
        print(f"{path}: {len(documents)} documents, strict parse OK")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
