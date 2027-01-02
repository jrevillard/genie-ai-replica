# Docs site — local development

The GENIE.AI docs site is a Hugo + Docsy project in `site/`, published to GitLab
Pages by the `pages:` job (`.gitlab-ci.yml`). The `pages` job runs **on `main`
only** — there is no MR build-check, so **verify locally before pushing**.

## Prerequisites

```bash
hugo version    # must be +extended (Docsy SCSS pipeline). Local: ~/.local/bin/hugo (0.163.3).
go version      # ≥ 1.21 — resolves the Docsy Hugo Module.
node --version  # ≥ 18 — Docsy PostCSS asset pipeline.
```

One-time, in `site/`: `npm install` (PostCSS deps) + ensure `package.json`
exists locally (`cp package.hugo.json package.json` if missing — it's gitignored).

## Run locally

```bash
cd site
hugo server -D                       # http://127.0.0.1:1313  (-D includes drafts)
```

Production-equivalent build:

```bash
cd site
hugo --gc --minify --destination /tmp/genie-build
```

## Where docs live

Docs are **curated and committed directly** under `site/content/en/docs/`,
grouped by section (`core/`, `frontend/`, `backend/`, `mobile/`, `architecture/`,
`deployment/`, `configuration/`). There is **no build-time copy script** —
`site/content/en/docs/` is the source for the site. (The repo-root `docs/`
remains the developer reference.)

### Add a doc

1. Create `site/content/en/docs/<section>/<name>.md`.
2. Front matter (required — Docsy needs it):
   ```yaml
   ---
   title: "Human Title"
   weight: 5          # order in the sidebar, within the section
   description: "One-line summary."
   ---
   ```
3. Internal links use the site path, not repo relative paths:
   `](/docs/<section>/<name>/)` — e.g. `](/docs/deploy/docker-compose-setup/)`.
4. Each section has an `_index.md` landing (weight sets section order:
   core=1 … configuration=7). The portal landing is `content/en/docs/_index.md`.

### Check the links

The internal-link checker runs in CI (`config:docs-links`, stage `config`) and
fails on a link whose target does not exist (Markdown link, raw-HTML `href` or
reference-style definition), on a link that only resolves through a redirect,
on a link whose anchor does not exist on the target page, on a `relref`
shortcode that points at nothing, on a section that declares a `slug:` — a
section slug makes the published URL family depend on the Hugo version, and
CI builds from a floating Hugo image — and on a site configuration the
checker cannot model (`permalinks`, `uglyURLs`, a non-default anchor style,
more than one language), and on a source path in prose that does not exist in
the repository tree (`components/gov-chat-backend/...`,
`components/shared/lib/...`, backend-relative `src/{host,domain,adapters,ports}/...`)
or on an invalid line pin (`0`, a reversed range, a line past the end of the
file, or a pin attached to a directory). The checker resolves the recognized
`components/...` paths against the repo root, `src/...` against
`components/gov-chat-backend`, and a bare `shared/lib/...` against
`components`; it skips paths inside fenced code blocks, under `node_modules`
and placeholders. Another component's `src/` or `shared/lib/` is skipped too,
unless the path carries a line pin: a path written from the repository root is
checked with its pin, whatever the component. The same pin rules apply to a
line pin on any other path written from the repository root
(`docker-compose.yaml:2785`, `env:519`) or named by a GitLab blob link to this
repository. The path that follows the link's ref is read as a path of this
repository; a backend or shared-library path is still read wherever it appears,
a link to another repository included, as it always has been. The pin of a blob
link is checked against the checkout, so the link should name `main`; its ref
is read as one segment (`release/x` would shift the path, so the pin is checked
against the wrong file or not at all). A pin on a bare name that is not an
entry of the repository root (`kong_config.json:497`) is not checked; nor is a
bare name in prose that is a directory of the root (`site:1313`,
`charts:0.2.149`) — a port or a version, never a line reference; nor a pin on a
`...` placeholder, a `.env*` file of the root or a path under `node_modules`. A
configuration file that is missing or not a file fails the run instead of
skipping the configuration check; so does a repository root that is missing or
not a directory.

`--repo-root <dir>` overrides the repo root (used by the tests).

```bash
cd site
node scripts/check-links.mjs            # report broken / redirect-only links
node scripts/check-links.mjs --fix      # rewrite repairable links, relocate repairable pin claims
node --test scripts/check-links.test.mjs
```

The scripts themselves are formatted with Prettier (`lint:site-scripts`, stage
`lint`); the gate's command and glob live in the repo-root package.json, and
the Prettier binary it invokes is installed by `components/shared/lib` (that
component's `npm ci` is a prerequisite). Run the same check locally with:

```bash
npm run format:site-scripts:check
```

## Interactive presentations

For new presentations, follow the [Reveal.js and Mermaid authoring
workflow](../../docs/presentations/README.md). The editable source lives under
`docs/presentations/`. Commit the generated standalone deck to
`site/static/presentations/<deck>/index.html` and link to
`/presentations/<deck>/index.html` from a page under `site/content/en/docs/`.

Before pushing, run the deck's browser checks and the site's link checker.
Build Hugo and open both the rendered documentation page and its deck. Hugo
copies the standalone HTML directly, so the Pages job uses that file as
committed.

## Theming

- Design tokens (OKLch, light + dark): `site/assets/scss/_tokens.scss`.
- Bootstrap SCSS overrides (hex, BS-color-safe): `site/assets/scss/_variables_project.scss`.
- Component restyle + landing: `site/assets/scss/_custom.scss`.
- Dark mode uses Bootstrap 5.3 color modes (`data-bs-theme`), bridged to the DS
  tokens via `--bs-body-*` mappings in `_tokens.scss`.
- Self-hosted fonts: `site/static/fonts/` (Inter, JetBrains Mono).

## Publish

Push to `main` → the `pages:` job builds + publishes to the GitLab Pages URL.
MRs do **not** trigger a build-check — run `hugo` locally before merge.
