# GENIE.AI agentic-migration briefing

An engineering briefing on the agentic query path — why it exists, how it is
built, what it costs, and what remains open. The house shape is the
[GENIE.AI walkthrough](../genie-ai-overview/README.md): Reveal.js + Mermaid,
one standalone HTML embedding everything, two lengths from one source,
speaker notes. This deck ships in English (the walkthrough is six-language;
this one need not start there — the slot machinery is intact, so a
translation is a `slides/<lang>.txt` + `i18n/<lang>.json` pair away).

| Variant | Sections | Length | Published at |
| --- | --- | --- | --- |
| full | 28 (22 slides + 6 chapter dividers) | ~50 minutes | `/presentations/agentic-migration/index.html` |
| light | 20 (14 slides + 6 chapter dividers) | ~30 minutes | `/presentations/agentic-migration-30/index.html` |

## Chapters

1. **Why a governed agent** — the two query paths, the deltas, the E02
   campaign verdict (issue-tracked, artifact-backed) and the honest costs.
2. **The architecture** — BFF → agent-service → adapters over one seam; zero
   OPEA comps; the governance machinery; the wire frames; the pause
   round-trip.
3. **The three harnesses** — `custom-minimal-loop` (default), `pydantic-ai`
   (variant image), `deep-agents` (variant image); fail-closed selection; the
   comparison ledger from the S7 spike.
4. **The configuration** — the agent knobs; the RAG→agentic knob parity
   (issue #2360; the site's
   [agent runtime page](/docs/operate/agent-runtime/) carries the full
   table).
5. **The operations** — venue provisioning, the E2E executed set,
   observability, the OPEA retirement profile split (issue #2359).
6. **The open question** — pause-data ownership, presented from ADR
   agentic-015 (the follow-up it files is issue #2369).

## Diagram tiers

Per the operator's ruling on issue #2361, the deck uses two evidence-backed
tiers:

- **Mermaid in the deck** for simple flows — the four diagrams here
  (`src/diagrams/*.mmd`, rendered to committed SVG by
  `npm run build:diagrams`): the adapter topology, the pause round-trip,
  venue provisioning, the profile split.
- **Archify standalone export, linked** for the explorable topology: the
  §2 slide links the committed, repo-evidence-backed
  [`src/assets/archify/agentic-runtime-architecture.html`](src/assets/archify/agentic-runtime-architecture.html)
  export (27 components, repositoryReferences verified at revision
  a47706888). Every diagram — Mermaid or archify — traces to repository
  evidence; no invented edges.

## Sources and facts

Every slide's footer links the artifacts its claims rest on (the S4 exit
checklist, the completion plan, the ADRs, the acceptance report, the
issues). The numbers quoted are the committed artifacts' numbers — the deck
adds no measurement of its own. `src/build_deck.py`'s `SOURCES` table is
the link registry; `~` lines in the slide source name the keys.

## Build

Same toolchain as the walkthrough (Node.js, npm, Python 3.10+):

```bash
npm install
PLAYWRIGHT_BROWSERS_PATH=<browsers> npm run build:diagrams   # after editing src/diagrams/*.mmd
python3 src/build_deck.py                                    # writes both published HTML files
PLAYWRIGHT_BROWSERS_PATH=<browsers> npm run check            # browser checks, both variants
python3 src/check_language.py en                             # the structure gate, one language
```

`npm run check` runs `docs/presentations/agentic-migration/tests/verify-deck.cjs` against both built decks:
slide counts, positions, guided stages, idle motion, pause motion, speaker
notes, offline assets (no external request), reduced-motion bounds and
Mermaid label overflow. Point it at a served file with the optional path
argument, and at a specific Chromium with `GENIE_MIGRATION_CHROMIUM`.

The published HTML under `site/static/presentations/` is committed —
that IS the publication. The docs page
`site/content/en/docs/get-started/presentation.md` links both lengths.
