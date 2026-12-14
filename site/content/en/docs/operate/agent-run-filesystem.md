---
title: "Agent run filesystem"
weight: 46
description: The governed scratch workspace an agent run may use — opt-in by knob, exposed by the tool catalog.
---

# The agent run filesystem

The agent service can give a run a **scratch workspace**: seven tools the
model may call to write, read, list, glob, grep, edit and delete notes in
the run's own memory. The workspace exists for ONE run — it dies with the
run, holds nothing on disk, and every limit refusal comes back to the
model as structured tool data.

It is **governed like every other tool**: each call rides the budget
monitor, each write family call carries the approval fact and pauses the
run BEFORE the tool executes (the operator approves; the resume carries
the decision), and every call emits the same wire events the BFF projects.

## Enabling it

Two deliberate steps, both fail-closed:

1. **Declare the source** — set `AGENT_RUN_FS_ENABLED=1` for the
   agent-service (unset or anything but `1` = the source does not exist).
   The Kubernetes chart carries the knob (empty by default); set it in the
   service's env overrides.
2. **Expose the tools** — add the entries to the deployment's tool catalog
   (`AGENT_TOOL_CATALOG_PATH`). An entry naming `run_fs` on a host that
   did not declare the source costs the entry (a loud startup ERROR names
   it; the run answers on the remaining tools). A write entry without
   `requires_approval` is refused the same way — the workspace's writes
   are always approval-gated.

## The catalog entry pack

Copy the entries you want into the deployment's catalog:

```json
{ "name": "runfs_write",  "source": "run_fs", "server": null, "tool": null, "allow": true, "risk": "write", "requires_approval": true,  "egress": "internal", "scopes": [] },
{ "name": "runfs_read",   "source": "run_fs", "server": null, "tool": null, "allow": true, "risk": "read",  "requires_approval": false, "egress": "internal", "scopes": [] },
{ "name": "runfs_ls",     "source": "run_fs", "server": null, "tool": null, "allow": true, "risk": "read",  "requires_approval": false, "egress": "internal", "scopes": [] },
{ "name": "runfs_glob",   "source": "run_fs", "server": null, "tool": null, "allow": true, "risk": "read",  "requires_approval": false, "egress": "internal", "scopes": [] },
{ "name": "runfs_grep",   "source": "run_fs", "server": null, "tool": null, "allow": true, "risk": "read",  "requires_approval": false, "egress": "internal", "scopes": [] },
{ "name": "runfs_edit",   "source": "run_fs", "server": null, "tool": null, "allow": true, "risk": "write", "requires_approval": true,  "egress": "internal", "scopes": [] },
{ "name": "runfs_delete", "source": "run_fs", "server": null, "tool": null, "allow": true, "risk": "write", "requires_approval": true,  "egress": "internal", "scopes": [] }
```

You may expose a subset — `runfs_read`, `runfs_ls`, `runfs_glob` and
`runfs_grep` alone give the model a read-only workspace (empty unless
something wrote to it, which without `runfs_write` is nothing).

## The limits

The backend refuses, per run, before the state grows:

| Limit | Default |
|---|---|
| Characters per file | 64 000 |
| Characters across the workspace | 512 000 |
| Files in the workspace | 128 |

Names are normalized to a canonical virtual POSIX form (backslashes, dot
segments and leading slashes all resolve to one canonical key). A name
whose normalized form still carries a leading parent segment (`../notes`)
is refused: it would name a file outside the workspace. The absolute form
of the same walk still clamps to the root (`/../notes` is `notes`). Glob
patterns follow shell semantics: `*.md` matches the workspace root's
files only — it does not walk the tree; `**` as a whole segment walks it
(`notes/**` is every file below `notes`); a bracket expression (`[ab]`,
`[a-z]`, `[!a]`, `[:alpha:]`) names a set of characters, never a `/`
(`[^/]*` is the root's names), an inverted range (`[z-a]`) is
dropped — `[z-a]` names no character and `[!z-a]` excludes none — and a
literal `[` is written `[[]`. A pattern that cannot name
something inside the workspace is refused too, and the refusal says it was
a pattern — the model is never told it named a file when it named a glob.

## What it is not

- **Not a durable store**: the state dies with the run. A run that needs
  its notes later writes them through a governed external tool.
- **Not an escape hatch**: there is no filesystem to escape into — every
  name is a key in the run's memory, and no executor touches the host.
- **Not a fact or a retrieval**: the tools declare the `scratch` kind —
  the verification ledger ignores them; their results are never cited as
  corpus evidence.
