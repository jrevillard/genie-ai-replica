# GENIE.AI documentation site (Hugo + Docsy)

Published to GitLab Pages: <https://international-telecommunications-union.gitlab.io/genie-ai/>

## Prerequisites

- **Hugo extended** (≥ 0.146.0; CI runs 0.154.5 via `hugomods/hugo:exts`) — Docsy needs
  the extended SCSS pipeline. Check: `hugo version` must contain `+extended`.
- **Go** ≥ 1.21 — resolves the Docsy Hugo Module.
- **Node.js** ≥ 18 + npm — Docsy PostCSS/PurgeCSS asset pipeline.

> **Note:** CI uses the `hugomods/hugo:exts` image. That image currently ships Hugo
> 0.154.5 (the maintainer lags upstream Hugo releases), so Docsy is pinned to a `/theme`
> commit compatible with 0.154.5 rather than the latest HEAD (which needs Hugo ≥ 0.158).

## Local preview

```bash
cd site
npm install               # Docsy PostCSS/PurgeCSS deps (first run only)
hugo server -D               # http://127.0.0.1:1313  (-D includes drafts)
```

## Link check

Internal links are checked by a dependency-free script that runs in CI
(`config:docs-links`, stage `config`):

```bash
cd site
node scripts/check-links.mjs            # report broken / redirect-only links
node scripts/check-links.mjs --fix      # rewrite repairable links, relocate repairable pin claims
node --test scripts/check-links.test.mjs
```

It fails on:

- a link whose target does not exist — Markdown link, raw-HTML `href`, or
  reference-style definition;
- a link that only resolves through a redirect: the reader lands on a
  redirect hop and the URL bar shows a path that is not the page's address;
- a link whose anchor does not exist on the target page (the heading was
  renamed) — the checker reproduces Hugo's own anchor algorithm;
- a `relref` shortcode that points at a page that does not exist;
- a section that declares a `slug:` — a section slug makes the published URL
  family depend on the Hugo version, and CI builds from a floating Hugo image;
- a site configuration the checker cannot model (`permalinks`, `uglyURLs`, a
  non-default anchor style, more than one language) — a configuration file
  that is missing or not a file fails the run instead of skipping this check;
- a source path in prose that does not exist in the repository tree —
  `components/gov-chat-backend/...`, `components/shared/lib/...` or a
  backend-relative `src/{host,domain,adapters,ports}/...` — or an invalid line pin
  (`0`, a reversed range, a line past the end of the file, or a pin attached
  to a directory). The checker resolves the recognized `components/...` paths against the
  repo root, `src/...` against `components/gov-chat-backend`, and a bare
  `shared/lib/...` against `components`. It skips paths inside fenced code
  blocks, under `node_modules` and placeholders. Another component's `src/`
  or `shared/lib/` is skipped too, unless the path carries a line pin: a
  path written from the repository root is checked with its pin, whatever
  the component;
- the same invalid line pin on any other path written from the repository
  root, whatever the root — `docker-compose.yaml:2779`, `env:519`,
  `genie-ai-overlay/core/model_cache.py:56` — or named by a GitLab blob link
  to this repository. The path that follows the link's ref is read as a path
  of this repository; a backend or shared-library path is still read wherever
  it appears, a link to another repository included, as it always has been.
  The pin of a blob link is checked against the checkout, so the link should
  name `main`; its ref is read as one segment (`release/x` would shift the
  path, so the pin is checked against the wrong file or not at all). The
  path's first segment must be an entry of the repository root, the path must
  exist and the pin must fit the file. A pin on a bare name that is not an
  entry of the repository root (`kong_config.json:497`) is not checked; nor
  is a bare name in prose that is a directory of the root (`site:1313`,
  `charts:0.2.149`) — a port or a version, never a line reference. `.env*`
  files of the root, `...` placeholders and paths under `node_modules` are
  left out.

`--repo-root <dir>` overrides the repo root (used by the tests with their fixture tree); a root that is missing or not a directory fails the run.

Hugo rewrites a Markdown link that points at a content path, but never
rewrites a raw-HTML `href` — that is why both forms are checked.

The scripts are formatted with Prettier by `lint:site-scripts` (stage
`lint`), using the Prettier version pinned in `components/shared/lib`.

## How docs are sourced

The published doc content is curated and committed directly under
`content/en/docs/`, grouped by section (`core/`, `frontend/`, `backend/`,
`mobile/`, `architecture/`, `deployment/`, `configuration/`, …).

- **To publish a new doc:** create `content/en/docs/<section>/<name>.md` with
  the front matter Docsy needs (`title`, `weight`, `description`).
- The repo-root `docs/` directory holds the developer-internal references
  (E2E procedures, release process, triage records). It is not published.

## Interactive presentations

Use the [Reveal.js and Mermaid authoring workflow](../docs/presentations/README.md)
for new decks. Commit each generated HTML file under
`static/presentations/<deck>/index.html` and link to
`/presentations/<deck>/index.html` from the relevant documentation page. Hugo
copies the file into the built site. Verify both the link and the deck in the
local preview.

The GENIE.AI walkthrough is introduced from the Get started Welcome page, linked
from `content/en/docs/get-started/presentation.md` and listed in the main
menu. It is served at `/presentations/genie-ai/`, with a 30-minute version at
`/presentations/genie-ai-30/`. Its editable sources and build commands are in the
[overview README](../docs/presentations/genie-ai-overview/README.md).

## i18n

English only at launch (`defaultContentLanguage = "en"`). To add a language:
add a `[languages.<code>]` block in `hugo.toml`, mirror `content/en/` to
`content/<code>/`, and translate. The English tree is untouched.
