# Bug 5 — OKF repository browser silently strips embedded SVG from concept bodies

**Component:** gov-chat-frontend (`OkfConceptBrowserDialog` render pipeline) ·
**Severity:** low/medium (content fidelity + an answered product question) ·
**Status:** fixed upstream as #2229 (`59c70f37`), local duplicate
`abe8a5c5` dropped in the 2026-12-01 rebase · Found 2026-11-30 (Belarus demo)

## Summary

The repository browser renders concept bodies through
`MarkdownIt({ html: true })` + `DOMPurify.sanitize(…, { USE_PROFILES: { html: true } })`.
The **html-only profile excludes the SVG namespace**: any embedded
`<svg>…</svg>` in a concept body is removed without a trace — the reader sees a
silently missing figure and cannot tell whether the source had a graphic.

## Fact-check of the "SVG in crawled content" report (2026-11-30)

Queried all three repositories (`okf_concepts_meta`, bodies + summaries) and both
crawl source markdown files in the document repository:

- **Zero embedded `<svg>` elements exist** in any stored content today — not in the
  MFA crawl, not in president/tourism. (What the crawl *does* carry, in 105 of 107
  MFA concepts, are remote **`.svg` image references** such as
  `[image](https://mfa.gov.by/img_new/vk_logo.svg)`; those render as `<img src>`,
  which the html profile allows, so they display correctly.)
- So nothing visible is broken today; this bug is the latent behavior, and it is the
  answer to the demo requirement: **"embedded SVG is tolerable as long as the
  repository browser can render it" — it could not.**

## Fix (applied locally, built + deployed 2026-11-30)

`ConceptBrowserDialog.vue` `renderedHtml()`:

```js
return DOMPurify.sanitize(this.md.render(body), {
  USE_PROFILES: { html: true, svg: true, svgFilters: true }
});
```

DOMPurify remains the sanitizer — the svg profile still strips `<script>`,
`foreignObject`, event handlers and other SVG-borne XSS vectors; enabling the
profile only stops the wholesale removal of benign SVG markup. Verified the new
bundle (`js/app.bfc8ff00.js`) is served and the container healthy.

## Notes for upstream

- The same html-only recipe exists in `OkfMarkdownEditor` (steward-facing editor
  preview) — left unchanged here for surface separation, but upstream may want one
  shared decision. Chat answers are plain text + citation cards, not HTML, and are
  unaffected.
- Alternative worth considering upstream: keep html-only and instead document that
  crawls must convert inline SVG to a hosted image reference — then this fix is the
  fallback, not the policy.

## Resolution (2026-12-01, updated)

**Fixed upstream as #2229** — `59c70f37 fix(frontend): an embedded SVG in
a concept body renders again (#2229)`, merged into `release/belarus` in
`4394d13`. Upstream went one step further than our local `abe8a5c5`:
the html+svg+svgFilters profiles now live in a shared
`utils/okfSanitize.js` used by BOTH the concept browser and the
OkfMarkdownEditor (our fix had deliberately left the editor alone),
with measured DOMPurify 3.4.18 evidence in the file header. Our local
change is superseded; the dialog now calls `sanitizeOkfHtml(...)`.
