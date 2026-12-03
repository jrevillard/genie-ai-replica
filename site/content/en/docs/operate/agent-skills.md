---
title: "Agent skills"
weight: 47
description: The deployment-owned procedure layer — SKILL.md files the run loads on demand through two catalogued tools.
---

# Agent skills

The agent service can serve the deployment's **procedures** to a run: a
skill directory of `SKILL.md` files the model loads when a task calls for
one. The format is the [Agent Skills standard](https://agentskills.io/specification)'s
— one directory per skill, a YAML frontmatter (`name`, `description`) and
a markdown body, optional `scripts/`, `references/` and `assets/` files
alongside. Skills are **guidance, never capability**: a skill can tell the
model how to use the deployment's tools; it cannot introduce one. The
design record is ADR agentic-012 (`docs/adr/`).

The three disclosure tiers of the standard land on two catalogued tools:

| Tier | What the run loads | Where it lands |
|---|---|---|
| 1 | the catalogue (name + description per skill) | the `activate_skill` tool's description — resident on every run |
| 2 | the skill's body | the `activate_skill` result, wrapped in the standard's identifying tags |
| 3 | the skill's resources | the `read_skill_resource` result, **confined to the activated skill's directory** |

## Enabling it

Two deliberate steps, both fail-closed:

1. **Point at the directory** — set `AGENT_SKILLS_DIR` for the
   agent-service to the deployment's skill directory (the bytes are image
   content, read once at startup). Unset or empty = **no catalogue and no
   tool**: the skill layer does not exist. The Kubernetes chart carries
   the knob (empty by default).
2. **Expose the tools** — add the entries to the deployment's tool
   catalog (`AGENT_TOOL_CATALOG_PATH`). A catalog entry naming `skills`
   on a host that declared no skill source costs the entry (a loud
   startup ERROR names it), the same discipline as every other source.

## The catalog entry pack

```json
{ "name": "activate_skill",      "source": "skills", "server": null, "tool": null, "allow": true, "risk": "read", "requires_approval": false, "egress": "internal", "scopes": [] },
{ "name": "read_skill_resource", "source": "skills", "server": null, "tool": null, "allow": true, "risk": "read", "requires_approval": false, "egress": "internal", "scopes": [] }
```

Both tools are read-only over the deployment's own content — no approval
fact, no egress. (The standard's permission allowlisting is replaced by
the confinement: the resource read refuses a resolved path that escapes
the activated skill's directory, fail-closed.)

## Writing a skill

One directory per skill under `AGENT_SKILLS_DIR`:

```
skills/
└── triage-checklist/
    ├── SKILL.md
    └── references/
        └── scores.md
```

`SKILL.md`:

```markdown
---
name: triage-checklist
description: When the task is triaging permit applications, load this procedure.
---

Read the permits table first, then run the triage steps in order.
See references/scores.md for the scoring rubric.
```

The reader is **strict** and the posture is fail-closed: a skill the
reader cannot serve honestly is **hidden** — logged once with the reason,
never half-served. The limits:

- the frontmatter must be **flat `key: value` lines** — rich YAML (folded
  scalars, nested maps, indented anything) hides the skill;
- `name` and `description` are required plain one-line scalars;
- the frontmatter `name` must **match the directory name**;
- the body must be non-empty;
- a subdirectory without a `SKILL.md` is not a skill (and a stray
  `SKILL.md` at the ROOT of the skills directory is not one either).

The deployment's bytes are the deployment's review: skills are deployed
content, versioned with the image, read-only at runtime. **The agent never
writes a skill** — that would move the procedural layer into the
self-written trust tier, the injection surface the memory model exists to
close.

## What a run sees

- Every run's tool list carries `activate_skill` whose description IS the
  catalogue (each served skill's name and description) — the tier-1
  resident cost, ~50–100 tokens per skill.
- An activation returns the body inside the standard's tags, with the
  `<skill_resources>` listing and the directory note — the model reads
  resources only when the body references them.
- **The dedup is real**: activating a skill already in the run's context
  returns a short note, never a second injection.
- The budget holds every tier: the catalogue rides the tool description, a
  body costs what the standard recommends, and a resource read is cut at
  the tool's `max_result_bytes` bound. Nothing in the layer prunes or
  evades the budget — a load that would breach it fails closed, like
  every other limit.

## What it is not

- **Not executable**: `scripts/` files are READ, never run — the tool
  catalog remains the only executable surface.
- **Not memory**: a skill is the deployment's procedure; the memory store
  is the agent's own record. The skill layer never touches the memory.
- **Not a prompt patch**: the body enters as a tool result (a message),
  never the system prompt; the deployed prompt stays byte-stable.
- **Not discoverable**: no MCP skills server yet — the deployment ships
  the bytes it serves. The standard's MCP distribution is a later step
  and keeps the governance ours either way.
