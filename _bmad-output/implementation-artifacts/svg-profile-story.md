# #2229 — an embedded SVG in a concept body renders

**Story:** an OKF concept body that carries an `<svg>` figure lost the figure —
silently, with no error anywhere. The reader saw a missing graphic and had no
way to tell the source had one.

## The defect

The corpus renderer sanitized the rendered body with DOMPurify's **html-ONLY**
profile:

```js
// ConceptBrowserDialog.vue (and, identically, OkfMarkdownEditor.vue)
DOMPurify.sanitize(this.md.render(body), { USE_PROFILES: { html: true } });
```

`USE_PROFILES: { html: true }` **replaces** DOMPurify's default allowed-tag set
with the html profile alone — and the SVG namespace is not in it. Measured on
the pinned DOMPurify 3.4.18:

| profile | input | output |
|---|---|---|
| `{ html: true }` | `<svg …><circle/></svg>` | `""` — the figure is **gone** |
| `{ html: true, svg: true }` | same | `<svg …><circle/></svg>` |
| `{ html: true, svg: true, svgFilters: true }` | same | `<svg …><circle/></svg>` |

DOMPurify's own **default** profile (which the chat and sidebar surfaces
already use — `DOMPurify.sanitize(html)` with no `USE_PROFILES`) allows this
same SVG set. The OKF surfaces were the only ones that excluded it, so a
concept body was the one place in the app where a figure could not render.

## The fix — ONE decision, in ONE place

The profile lived in two components, each with its own copy of the literal.
That duplication is what let the two halves disagree — the same failure shape
as #2200's catalogue, where the server and the client each carried their own
copy of the contract. The decision now lives in the library:

- **new:** `components/gov-chat-frontend/src/utils/okfSanitize.js` — the
  profile (`{ html: true, svg: true, svgFilters: true }`) and
  `sanitizeOkfHtml(html)`.
- `ConceptBrowserDialog.vue` and `OkfMarkdownEditor.vue` both call
  `sanitizeOkfHtml(...)`; neither imports DOMPurify any more.

### Why `svgFilters` too

With `svg` alone, the `<filter>` element survives but its **primitive is
emptied** — measured: `svg` only gives
`<svg><filter></filter><rect …></svg>` (the `<feGaussianBlur>` is gone), and
`+ svgFilters` gives `<svg><filter><feGaussianBlur …></feGaussianBlur></filter>…`.
A half-enabled filter renders a visibly wrong figure — the same class of
silent mangling as the defect itself, one level down.

### Why the EDITOR gets it too (the scope question this story had to answer)

The plan flagged this as "decide OkfMarkdownEditor scope at review". Decided:
**both**, and the reason is that the two surfaces render the *same* content
under the *same* trust level — a steward-curated concept body.

- The editor is where a curator **authors** a body. If the preview stripped a
  figure the browser renders, the curator cannot see the figure they wrote —
  the preview would lie about the published result.
- The editor's three consumers are all concept surfaces (`ConceptEditor`,
  `AddConceptModal`, and the browser itself); `DsTable.vue` mentions the
  editor only in a comment. So this does not widen the surface to unrelated
  content.

### The security half — measured, not assumed

Enabling the SVG profile must not open the SVG-borne XSS vectors. On the
pinned DOMPurify 3.4.18:

| input | output |
|---|---|
| `<svg onload="alert(1)"><script>alert(2)</script><circle/></svg>` | `<svg><circle/></svg>` — the handler and the script are **stripped**, the benign shape survives |
| `<svg><foreignObject><div onclick="x()">hi</div></foreignObject></svg>` | `<svg></svg>` — the foreignObject's HTML is **gone**, so SVG cannot smuggle HTML back into the page |

The profile allows MARKUP, never code. And it is not wider than what the app
already renders elsewhere: the chat and sidebar surfaces use DOMPurify's
default profile, which allows this same SVG set.

## The pin — RED → GREEN

`components/gov-chat-frontend/src/__tests__/components/okf/concept-body-svg.test.js`

**The real sanitizer is the contract**: dompurify is NOT mocked in this file.
A mock would prove only that the component called the function — not what the
sanitizer keeps, which is the whole defect.

Three cases:

1. the concept browser **keeps** the figure (the html-only profile dropped it
   silently);
2. the editor preview **keeps** it too (one shared decision, one rendering);
3. the SVG-borne vectors stay **out** — the `<script>` element and the
   `onload` handler are gone, the benign part of the hostile svg survives.

RED (the pre-fix tree): **3 failed / 3** — the browser rendered
`<p>Before</p><p></p><p>After</p>` with the figure missing. GREEN (the fix):
**3 passed / 3**.

The editor case awaits the render: `renderNow()` is async (a macrotask per
chunk), so the preview's content is not on screen on the tick after the
mount. The test waits for the content with a **bounded** wait-for-condition —
a fixed sleep would be a flake, an unbounded one would hang the suite.

## The coverage bar

Measured on the same tree, with and without the change (the fix reverted in
place, the suite run, the fix restored):

| metric | baseline | after | delta |
|---|---|---|---|
| statements | 89.94 % | 89.94 % | +0.00 |
| branches | 78.12 % | 78.12 % | +0.00 |
| functions | 70.49 % | 70.51 % | **+0.02** |
| lines | 90.25 % | 90.25 % | +0.00 |

Statements covered: 7883 → 7885 (the util's two covered statements). The
coverage never decreases.

The util carries no input guard: DOMPurify itself coerces every non-string
input to `""` (measured — `undefined`, `null`, `0` and `false` all come back
as `""`), so a guard would have been an uncovered branch doing work the
sanitizer already does.

## The full suite

164 suites / 4726 tests, all passing.

## Files

| file | change |
|---|---|
| `components/gov-chat-frontend/src/utils/okfSanitize.js` | **new** — the profile and `sanitizeOkfHtml` |
| `components/gov-chat-frontend/src/components/okf/ConceptBrowserDialog.vue` | calls `sanitizeOkfHtml` |
| `components/gov-chat-frontend/src/components/ds/OkfMarkdownEditor.vue` | calls `sanitizeOkfHtml` |
| `components/gov-chat-frontend/src/__tests__/components/okf/concept-body-svg.test.js` | **new** — the pin |
| `_bmad-output/implementation-artifacts/workplan-round-2026-11-30.md` | the round's work list |
