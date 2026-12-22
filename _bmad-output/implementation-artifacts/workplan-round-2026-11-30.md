# Work round — 2026-11-30 — the ten immediate fixes + the queued sidebar defect

David's plan (2026-11-30), plus the defect he reported live on the local
build the same day. Every item is a separate MR, squash-merged into `main`
after its pipeline is green and the local build has served it.

## The round

| # | Item | Size | Wave | State |
|---|---|---|---|---|
| 2225 | head-suite bind — the unscoped scan binds only what its query declares | XS | 0 | **done** — MR !1116 |
| 2227 | stale PII verdict — the concepts are invalidated when the scan completes | XS | 0 | queued |
| 2229 | SVG strip — an embedded `<svg>` in a concept body renders | XS | 0 | **in flight** (this MR) |
| 2226 | translations replace-all — merge by default, `replaceTranslations` flag | M | 1 | queued |
| 2228 | crawler charset — `arraybuffer` + `iconv-lite` | M | 1 | queued (the re-crawl is an ops item, blocked on network egress) |
| 2223 | drain-burn — gate on the armed set, then a scoped scan and an idle backoff | M | 2 | queued |
| 2224 | dashboard truncation — one cursor-following helper in `repoOkfService.list` | S | 3 | queued (shares the fix with #2200) |
| 2230 | concept delete — defines the cascade contract | M | 4 | queued (built first) |
| 2231 | concept rename | M | 4 | queued (depends on #2230) |
| 2232 | bulk dedup | L | 4 | queued (depends on #2230; reuses #2223's yield pattern) |
| **2233** | **both sidebars unreachable below a 1400 CSS-px viewport** | **S** | **5 (queued last)** | **backlog — filed 2026-11-30** |

David's ranking, verbatim: *"if this is a bug then just log it and add it to the
work list... the other items on the work list are more important."* #2233 is
therefore **queued behind the ten**, not scheduled into a wave.

---

## #2233 — both sidebars disappear when the browser zooms in

**Reported live** (2026-11-30, the local build at `https://localhost/`):
zooming the browser in makes the left AND right sidebars disappear; zooming
out brings them back. The screenshot shows the centre column taking the full
width, with no panel handles at either edge.

### The mechanism (measured, not inferred)

The app has a hard **1400 CSS-px** in-flow breakpoint
(`SIDEBAR_INFLOW_MIN_WIDTH` in `components/gov-chat-frontend/src/composables/sidebarLayout.js`).
Below it, three things happen at once, and they compound:

1. **The CSS pushes both panels off-canvas.**
   `SideBarComponent.vue`'s `@media (max-width: 1399px)` sets
   `.side-bar { position: fixed; transform: translateX(-100%) }`;
   `RightSideBarComponent.vue`'s does the mirror
   (`.sidebar { transform: translateX(100%) }`).
2. **The handles — the panels' ONLY opener — are suppressed.**
   `App.vue`'s `showLeftHandle` and `ChatBotComponent.vue`'s `showRightHandle`
   both return `viewportWidth >= SIDEBAR_INFLOW_MIN_WIDTH`. Below the
   breakpoint, no handle is rendered at all.
3. **The left panel is force-collapsed, and the right panel's "visible" class
   is never applied.**
   `App.vue` sets `isSidebarOpen = false` whenever the viewport is below the
   breakpoint, and the right panel's CSS has a `.sidebar.visible { transform:
   translateX(0) }` rule that **no code ever applies** — the string `visible`
   appears in that component only inside the CSS.

So below 1400 CSS px the sidebars are not "collapsed", they are
**unreachable**: no handle, and for the right panel no state that could ever
bring it back.

### The measurement

Chromium against the local build, logged in as the e2e fixture user:

```
w=1920  LEFT flex/visible/x:0/w:450     | RIGHT flex/visible/x:1600/w:320
w=1600  LEFT flex/visible/x:0/w:450     | RIGHT flex/visible/x:1280/w:320
w=1440  LEFT flex/visible/x:0/w:450     | RIGHT flex/visible/x:1120/w:320
w=1400  LEFT flex/visible/x:0/w:450     | RIGHT flex/visible/x:1080/w:320
w=1399  LEFT x:-24/w:24/OFF-CANVAS      | RIGHT x:1399/w:480/OFF-CANVAS
w=1280  LEFT x:-24/w:24/OFF-CANVAS      | RIGHT x:1280/w:480/OFF-CANVAS
w=1100  LEFT x:-24/w:24/OFF-CANVAS      | RIGHT x:1100/w:480/OFF-CANVAS
w=900   LEFT x:-24/w:24/OFF-CANVAS      | RIGHT x:900/w:480/OFF-CANVAS
w=768   LEFT x:-24/w:24/OFF-CANVAS      | RIGHT x:768/w:480/OFF-CANVAS
```

At 1280 px the handle query returns `[]` — **zero handles for either side**.
The left panel's box is `x:-24, width:24`: entirely off-screen, not even its
handle edge showing. The right panel sits at `x == viewportWidth`: entirely
off-screen to the right.

The browser zoom is the multiplier: a 1600 px window at 125 % zoom is 1280
CSS px, which is below the breakpoint. That is why it "works on other
builds" — a zoom is per-origin, and the other deployments were not zoomed.

### Why CI never saw it

The Playwright suite runs at 1920 (the config carries no narrower viewport),
and the only narrow-width spec — `tests/e2e/chatbot/chat-composer.spec.js` —
exercises **1400 exactly**, the one width where the panels are still in flow.
Nothing renders the layout below the breakpoint.

### The fix, when it is picked up

- Render the handles **below** the breakpoint as well: `showLeftHandle` /
  `showRightHandle` must be true when the panel is off-canvas, because that
  is the only opener it has.
- Stop force-collapsing the left panel on the narrow path (`App.vue`'s
  `isSidebarOpen = false` under the breakpoint) — a drawer starts closed, but
  it must be *openable*.
- Apply the `visible` class the right panel's CSS already expects (or drop
  the rule and give the right panel the same handle-driven open state the
  left one has).
- Pin it: a Playwright spec at 1280 px that asserts both handles are
  reachable and that clicking one brings its panel into view.

The reproduction scripts are in the tooling directory:
`diag-sidebar-widths.js` (the sweep above) and `diag-sidebar-shots.js`
(the before/after screenshots).

### Files that own the behaviour

- `components/gov-chat-frontend/src/composables/sidebarLayout.js` — the
  breakpoint constant and the persistence keys.
- `components/gov-chat-frontend/src/App.vue` — `showLeftHandle`,
  `isSidebarOpen`, the force-collapse on the narrow path.
- `components/gov-chat-frontend/src/components/SideBarComponent.vue` — the
  left panel's off-canvas CSS.
- `components/gov-chat-frontend/src/components/ChatBotComponent.vue` —
  `showRightHandle`, the right panel's collapsed state.
- `components/gov-chat-frontend/src/components/RightSideBarComponent.vue` —
  the right panel's off-canvas CSS and the unused `.visible` rule.
