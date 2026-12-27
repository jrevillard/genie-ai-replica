---
title: "UI Component Inventory"
description: "Canonical catalogue of the 110 Vue components in gov-chat-frontend — DS primitives, views, layout, chat, admin, OKF studio, services, files, settings, and shared widgets."
weight: 1
mode: reference
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-27
---

> **For frontend developers.** The single source of truth for which `.vue` files exist, where they live, and which one to reach for when you need a pattern. The headline counts and the Design System group are recomputed from the source tree by CI (#3231); the per-group rows are held by their arithmetic only.

## When to use this page

- You need to **find an existing component** before writing a new one (DS primitives first, then shared widgets, then feature components).
- You need to **locate the file** that owns a UI behaviour (search the section, then `grep` the file).
- You are **onboarding to the codebase** and want a one-page map of every screen and dialog.

Counts in the tables below come from `find components/gov-chat-frontend/src -name '*.vue' -not -path '*/__tests__/*' | wc -l` and add up to **110** files. CI verifies them against the TRACKED tree (`git ls-files`), so an untracked scratch file is not part of the count. Tests live under `src/__tests__/` and are intentionally not part of this inventory.

## Summary

| Group | Count | Where |
|-------|-------|-------|
| Root app shell | 1 | `src/App.vue` |
| Router views | 2 | `src/views/` |
| Design System primitives | 21 | `src/components/ds/` |
| Chart components | 5 | `src/components/charts/` |
| Admin dashboard & panels | 6 | `src/components/AdminDashboard.vue`, `src/components/admin/` |
| OKF studio | 48 | `src/components/okf/` |
| Chat interface | 7 | `src/components/Chat*.vue`, `RightSideBarComponent.vue`, `WeatherPanel.vue` |
| Layout / navigation | 4 | `src/components/{NavBarComponent,SideBarComponent,SidebarHandle,SplashScreen}.vue` |
| Analytics | 1 | `src/components/UnifiedAnalytics.vue` |
| User profile | 1 | `src/components/UserProfileComponent.vue` |
| Settings | 2 | `src/components/{SettingsComponent,LanguageSelector}.vue` |
| File management | 4 | `src/components/{FileUploadComponent,UploadFilesDialog,AddFromLinkDialog,FileDetailsDialog}.vue` |
| Service / context | 2 | `src/components/{ServiceTreePanelComponent,ServiceCategoryPanelComponent}.vue` |
| Shared widgets | 6 | `src/components/{ConfirmDialog,ModalDialog,ContextMenu,OperationResultsModal,LogSearchDialog,SearchableCountryDropdown}.vue` |
| **Total** | **110** | |

> The legacy `src/components/UsageTrendChart.vue` is still on disk (raw ApexCharts) but has been superseded by the wrapper at `src/components/charts/UsageTrendChart.vue`. New code uses the wrapper only.

---

## Design System primitives — `src/components/ds/`

All visual primitives. **Always use these first.** Component-level rules, variant tables, and the DS token reference live in [`components/gov-chat-frontend/CLAUDE.md`](https://github.com/) (in-repo). What follows is the file map.

| Component | File | Variants | Used for |
|-----------|------|----------|----------|
| `DsButton` | `ds/Button.vue` | primary, secondary, ghost, danger | Every button. `tag="a"` for link styling. |
| `DsCard` | `ds/Card.vue` | default, flat, elevated, outline | Panels, metric cards, list items. `hoverable` for clickable surfaces. |
| `DsCombobox` | `ds/Combobox.vue` | sm, md, lg | Searchable dropdowns (country picker, filter selects). |
| `DsDialog` | `ds/Dialog.vue` | sm, md, lg, xl, auto (sizes) | Dialog with typed footer `actions`, persistent option and loading overlay (built on DsModal). |
| `DsFormGroup` | `ds/FormGroup.vue` | — | Label + input wrapper; handles error display. |
| `DsHealthRing` | `ds/HealthRing.vue` | ok, warn, fail, muted (states) | Circular score ring. |
| `DsInfoTip` | `ds/InfoTip.vue` | — | Inline info icon with a tooltip; optional link. |
| `DsInput` | `ds/Input.vue` | sm, md, lg + textarea | Text inputs, search, textareas. Pairs with `DsFormGroup`. |
| `DsModeSwitch` | `ds/ModeSwitch.vue` | basic, expert | Basic/expert mode toggle. |
| `DsModal` | `ds/Modal.vue` | sm, md, lg, xl, auto | Dialogs and confirmations. `isTranslationKey` treats `title` as an i18n key. |
| `DsOkfMarkdownEditor` | `ds/OkfMarkdownEditor.vue` | preview, split, source (modes) | Markdown editor with frontmatter and format toolbar (OKF concept documents). |
| `DsPill` | `ds/Pill.vue` | accent, success, warning, danger, info, neutral | Status labels, badges. |
| `DsProgress` | `ds/Progress.vue` | accent, success, warning, danger | Progress bar, determinate or `indeterminate`. |
| `DsSelect` | `ds/Select.vue` | sm, md, lg | Native dropdowns. |
| `DsSpinner` | `ds/Spinner.vue` | sm, md, lg + `overlay` mode | Loading states. `overlay=true` for full-area spinners. |
| `DsStateDisplay` | `ds/StateDisplay.vue` | empty, loading, error | Empty/error/loading placeholders. |
| `DsStatusTag` | `ds/StatusTag.vue` | success, error, warning, info, pending | Document/crawl status mapping. |
| `DsStepper` | `ds/Stepper.vue` | — | Step navigation for wizards (`steps`, `orientation`, `locked`). |
| `DsTable` | `ds/Table.vue` | — | Data table with typed `columns`, sorting, striped/hoverable styles. |
| `DsTabs` | `ds/Tabs.vue` | default, fill | Tab navigation. `fill` for full-width tabs. |
| `DsTag` | `ds/Tag.vue` | neutral, accent, success, warning, danger, info | Tag/chip, optionally `removable`. |

**Rule:** DS components do not perform i18n internally. Consumers pass translated strings via props or slots. See the `i18n` section below.

**Patterns that intentionally do NOT have a DS component:** layout panels (sidebar, navbar), specialised widgets (thumb buttons, skin-tone selectors), chart-library tooltips (ECharts/ApexCharts), and large complex dialogs (`FileDetailsDialog`, `UserProfileComponent` — domain logic is too entangled to safely refactor). See the in-repo `CLAUDE.md` for the full list.

---

## Chart components — `src/components/charts/`

All charts use **ApexCharts** through the `vue3-apexcharts` Vue plugin. The legacy raw-ApexCharts `src/components/UsageTrendChart.vue` is deprecated — migrate to the wrapper under `charts/`.

| Component | Purpose |
|-----------|---------|
| `UsageTrendChart.vue` | Line chart — query volume over time. |
| `CategoryDistributionChart.vue` | Donut chart — distribution of chats across service categories. |
| `SatisfactionGauge.vue` | Gauge chart — aggregate user-satisfaction score. |
| `SatisfactionHeatmap.vue` | Heatmap — satisfaction by time × category. |
| `TopQueriesChart.vue` | Horizontal bar — most frequent queries. |

---

## Layout / navigation

| Component | Purpose |
|-----------|---------|
| `App.vue` | Root shell. Binds `:data-theme="theme"` on `<div id="app">`, owns the global notification toast (no `NotificationSystem.vue` — the toast markup and its auto-dismiss timer are inline in `App.vue`). Mounts `NavBarComponent`, `SideBarComponent`, and `<router-view>`. |
| `NavBarComponent.vue` | Top bar — logo, user menu, language selector, logout. |
| `SideBarComponent.vue` | Left sidebar — services tree + saved chats (see [Sidebar & Navigation](/docs/frontend/sidebar-and-navigation/)). |
| `SidebarHandle.vue` | Collapse/expand handle for the sidebar. |
| `SplashScreen.vue` | Initial loading screen — logo + progress indicator. |

---

## Chat interface

| Component | Purpose |
|-----------|---------|
| `ChatBotComponent.vue` | Main chat window — message list, input, streaming indicator, status pill, context pills, confidence chip, grounding warning. See [Chat UX](/docs/frontend/chat-ux/). |
| `ChatComposer.vue` | Shared composer — the input used on the welcome screen and in the chat window. |
| `ChatFolders.vue` | Folder CRUD UI (create/rename/delete) for the saved-chats sidebar. |
| `ChatHistoryComponent.vue` | Conversation list — search, filter, sort. |
| `ChatResponseFeedbackDialog.vue` | Two-column feedback dialog — thumbs + 1–5 rating + comment. See [Chat UX → Feedback](/docs/frontend/chat-ux/#feedback-dialog). |
| `RightSideBarComponent.vue` | Right column — related documents + FAQ. See [Sidebar & Navigation → Right sidebar](/docs/frontend/sidebar-and-navigation/#right-sidebar--rightsidebarcomponentvue). |
| `WeatherPanel.vue` | Contextual weather widget (right sidebar). Optional — see [Sidebar & Navigation → Weather](/docs/frontend/sidebar-and-navigation/#weather-panel--weatherpanelvue). |

---

## Admin dashboard & panels — `AdminDashboard.vue` + `src/components/admin/`

| Component | Purpose |
|-----------|---------|
| `AdminDashboard.vue` | 8-tab admin surface (overview / hierarchy / documents / database / logs / query inspector / users / security). See [Admin Dashboard](/docs/frontend/admin-dashboard/). |
| `admin/AdminStatePanel.vue` | `DsStateDisplay` wrapper with a retry action for admin panels. |
| `admin/OperationWaitOverlay.vue` | Non-blocking corner panel for long-running operations (#2195). |
| `admin/QueryInspector.vue` | Top-level inspector — list + detail side-by-side. See [Admin Dashboard → Query Inspector](/docs/frontend/admin-dashboard/#tab-query-inspector-queryinspector). |
| `admin/QueryInspectorList.vue` | Filterable list of recent queries. |
| `admin/QueryInspectorDetail.vue` | Per-query detail (request, retrieved chunks, response, metadata). |

---

## OKF studio — `src/components/okf/`

The OKF Studio: the import wizard, the repository editor, retrieval testing and the studio shell. Component purposes are not itemized per file here; the directory names and [Documents to OKF](/docs/knowledge-base/documents-to-okf/) are the map.

| Group | Count | Contents |
|-------|-------|---------|
| `okf/` (root) | 11 | Studio shell and panels: `StudioDashboard`, `StudioTab`, `StudioWizard`, `ArtifactsView`, `ConceptBrowserDialog`, `ConformanceDebtPanel`, `DedupLoadNotice`, `FrontmatterPanel`, `LabelEditor`, `Narrative`, `RetrievalCard`. |
| `okf/editor/` | 26 | Repository editor: `RepoEditor`/`RepoEditorShell`, `ConceptEditor`, `ConceptList`, `RepoGraphView`, `VersionsDialog`, the access/build/dedup/eval/label/model/PII/RAGAS/testing panels and dialogs. |
| `okf/steps/` | 10 | Import wizard steps, Entry → Publish: `Entry`, `Choose`, `Input`, `LabelOnboard`, `Curate`, `Review`, `Validate`, `Autocorrect`, `Produce`, `Publish`. |
| `okf/wizard/` | 1 | `OkfSourceDialog` — import source picker. |

---

## Analytics

| Component | Purpose |
|-----------|---------|
| `UnifiedAnalytics.vue` | Combined view merging multiple metric panels. |

---

## User profile

| Component | Purpose |
|-----------|---------|
| `UserProfileComponent.vue` | Profile view + edit (name, email, language). |

Auth flow details live in [Auth Flow](/docs/frontend/auth-flow/).

---

## Settings

| Component | Purpose |
|-----------|---------|
| `SettingsComponent.vue` | Settings panel — theme, font size, language overrides. |
| `LanguageSelector.vue` | Standalone locale dropdown (also embedded in the navbar). |

---

## File management

| Component | Purpose |
|-----------|---------|
| `FileUploadComponent.vue` | Drag-and-drop upload widget (single file). |
| `UploadFilesDialog.vue` | Multi-file upload dialog — drag-and-drop, allowed extensions, progress. |
| `AddFromLinkDialog.vue` | URL crawl dialog — single page vs full-site async, depth setting. |
| `FileDetailsDialog.vue` | File detail modal — metadata tab + ingestion dashboard tab with live-dot crawl indicator. |

---

## Service / context

| Component | Purpose |
|-----------|---------|
| `ServiceTreePanelComponent.vue` | Hierarchical tree of service categories (sidebar tab). |
| `ServiceCategoryPanelComponent.vue` | Single-category detail panel (children + descriptions). |

Locale-aware labels are loaded via `serviceTreeService.getAllCategories(locale)`. See [Sidebar & Navigation → Service tree](/docs/frontend/sidebar-and-navigation/#service-tree--servicetreepanelcomponentvue).

---

## Shared widgets

| Component | Purpose |
|-----------|---------|
| `ConfirmDialog.vue` | Generic confirmation dialog (confirm/cancel). |
| `ModalDialog.vue` | Generic modal wrapper (used when `DsModal` does not fit the use case). |
| `ContextMenu.vue` | Right-click context menu with custom actions. |
| `OperationResultsModal.vue` | Bulk-operation result display (success/failure + per-operation detail). |
| `LogSearchDialog.vue` | Search interface for system logs. |
| `SearchableCountryDropdown.vue` | Country selector with text search. |

---

## Views — `src/views/`

| Component | Purpose |
|-----------|---------|
| `DashboardView.vue` | Default authenticated view — composes the chat UI. |
| `CallbackView.vue` | OIDC callback target — completes the auth code flow and redirects. |

---

## Component organization (file tree)

```
src/
├── App.vue                          # Root shell (data-theme, notifications, router-view)
├── views/                           # Router-level views (2)
│   ├── CallbackView.vue
│   └── DashboardView.vue
├── components/
│   ├── ds/                          # DS primitives (21)
│   ├── charts/                      # ApexCharts wrappers (5)
│   ├── admin/                       # Admin panels + query inspector (5)
│   ├── okf/                         # OKF studio (48: root 11, editor/ 26, steps/ 10, wizard/ 1)
│   └── (top-level application + shared widgets, 28)
└── i18n/locales/                    # vue-i18n messages
```

The full file map with descriptions is in the tables above.

---

## Notes

- **Vue 3 Options API only.** Options API = component logic declared in `data / computed / methods / watch` blocks. Vue 3 supports this alongside Composition API's `setup()` function. The GENIE.AI codebase uses Options API as the project convention — do not introduce `<script setup>` blocks in new code.
- **State**: Vuex 4. See [State Management](/docs/frontend/state-management-frontend/).
- **Charts**: ApexCharts via [`vue3-apexcharts`](https://apexcharts.com/) (Vue 3 wrapper). Internal usage is via the per-chart components above — call them, do not import ApexCharts directly.
- **Routing**: Vue Router. Routes in `src/router/`; views live in `src/views/`.
- **i18n**: [`vue-i18n`](https://vue-i18n.intlify.dev/) with translations in `src/i18n/locales/`. Whitelist is config-driven — see `VUE_APP_AVAILABLE_LOCALES` in [Locale whitelist](/docs/configure/locale-whitelist/) and the i18n system overview.
- **Icons**: [Lucide](https://lucide.dev/) — `<LucideIcon name="chevron-right" />` style. The styling system and color tokens are defined in `public/config/theme-variables.css` and described in [Theme System](/docs/frontend/theme-system/).

## Related

- [State Management](/docs/frontend/state-management-frontend/)
- [Theme System](/docs/frontend/theme-system/)
- [Auth Flow](/docs/frontend/auth-flow/)
- [Chat UX](/docs/frontend/chat-ux/)
- [Sidebar & Navigation](/docs/frontend/sidebar-and-navigation/)
- [Admin Dashboard](/docs/frontend/admin-dashboard/)
- `components/gov-chat-frontend/CLAUDE.md` — DS rules, when to extract a new primitive, the per-primitive variant/props table.
