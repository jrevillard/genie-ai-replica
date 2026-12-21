<!--
  OkfConceptEditor.vue — Story #978 Studio editor center pane.

  Loads the selected concept's full meta row (frontmatter + body), composes it
  into markdown, and edits it in a DsOkfMarkdownEditor with a Source | Split |
  Rendered toggle (Rendered default since #1634). Save is debounced (1.5s after
  the last keystroke); the Save button forces it. Emits 'saved' with the server
  result so the parent can refresh the row.
-->
<template>
  <div class="okf-ce" data-test-id="okf-concept-editor">
    <div class="okf-ce__toolbar">
      <div class="okf-ce__view-toggle" role="tablist" :aria-label="translate('okf.editor.viewToggle', 'Editor view')">
        <DsButton
          :variant="view === 'source' ? 'primary' : 'secondary'"
          small
          data-test-id="okf-concept-view-source"
          @click="view = 'source'"
        >
          {{ translate('okf.editor.view.source', 'Source') }}
        </DsButton>
        <!-- THREE real modes (David, 2026-09-06): the old Source|Rendered
             pair left the DsOkfMarkdownEditor's Split dead. -->
        <DsButton :variant="view === 'split' ? 'primary' : 'secondary'" small @click="view = 'split'">
          {{ translate('okf.md.split', 'Split') }}
        </DsButton>
        <DsButton :variant="view === 'rendered' ? 'primary' : 'secondary'" small @click="view = 'rendered'">
          {{ translate('okf.editor.view.rendered', 'Rendered') }}
        </DsButton>
      </div>

      <span class="okf-ce__path">{{ pathLabel }}</span>

      <span
        class="okf-ce__save-status"
        :class="{ 'okf-ce__save-status--dirty': dirty }"
        data-test-id="okf-concept-save-status"
      >
        {{ saveStatusLabel }}
      </span>

      <DsButton
        variant="primary"
        small
        data-test-id="okf-concept-save"
        :disabled="readOnly || !dirty || saving"
        @click="saveNow"
      >
        {{ translate('okf.editor.save', 'Save') }}
      </DsButton>
    </div>

    <p v-if="loadError" class="okf-ce__error">
      {{ loadError }}
      <DsButton small variant="secondary" @click="loadConcept(loadedConceptId || conceptId)">{{
        translate('common.retry', 'Retry')
      }}</DsButton>
    </p>
    <div v-else-if="!markdownLoaded" class="okf-ce__loading">
      <div class="okf-ce__loading-row">
        <DsSpinner size="sm" /> {{ translate('okf.editor.loadingConcept', 'Loading concept…') }}
      </div>
      <!-- LOAD PROGRESS (David, 2026-09-13): real stage feedback while the
           concept loads — the user sees movement instead of a silent wait. -->
      <DsProgress
        :value="loadPct"
        size="xs"
        variant="accent"
        show-label
        :label="loadPct + '%'"
        :aria-label="translate('okf.editor.loadingConcept', 'Loading concept…')"
        class="okf-ce__loadbar"
      />
    </div>
    <template v-else>
      <!-- FRONTMATTER BAR: display is the PRIMARY job (parsed fields at a
           glance); the per-field edit form is secondary behind Expand.
           Saves go through the {frontmatter} PATCH mode — the server merges
           onto the stored fm and the source pane recomposes via
           matter.stringify, so form and source never diverge. -->
      <div class="okf-ce__fm">
        <header class="okf-ce__fm-head">
          <span class="okf-ce__fm-term">
            {{ translate('okf.fm.label', 'Frontmatter') }}
            <DsInfoTip
              :text="
                translate(
                  'okf.glossary.frontmatter',
                  'The structured information at the top of each file — type, title, labels. The assistant uses it to know what each concept is about.'
                )
              "
              :label="translate('okf.fm.tipLabel', 'What is Frontmatter?')"
            />
          </span>
          <DsButton variant="secondary" small :disabled="readOnly" @click="fmOpen ? cancelFm() : openFm()">
            {{ fmOpen ? translate('common.close', 'Close') : translate('okf.fm.edit', 'Edit') }}
          </DsButton>
        </header>
        <!-- 2026-10-10 (David live report): he saved REPO-level tags in the
             wizard, opened a concept's frontmatter HERE and read the empty
             per-concept form as data loss. Scope confusion is a UI defect —
             say plainly that the repo tags are a different surface. -->
        <p v-if="repoTagSummary" class="okf-ce__fm-repo-tags">
          {{
            translate(
              'okf.fm.repoTagsHint',
              'Repository-level tags ({summary}) live on the repo, not this concept — manage them in the Tags panel in the right rail.'
            ).replace('{summary}', repoTagSummary)
          }}
        </p>
        <dl v-if="!fmOpen" class="okf-ce__fm-rows">
          <div v-for="row in fmRows" :key="row.k" class="okf-ce__fm-row">
            <dt>{{ row.k }}</dt>
            <dd>{{ row.v }}</dd>
          </div>
          <div v-if="!fmRows.length" class="okf-ce__fm-row">
            <dd>{{ translate('okf.fm.empty', 'No frontmatter yet — Edit adds type, title and labels.') }}</dd>
          </div>
        </dl>
        <div v-else class="okf-ce__fm-form">
          <div class="okf-ce__fm-grid">
            <DsFormGroup :label="translate('okf.fm.type', 'Type')" input-id="okf-fm-type">
              <DsSelect id="okf-fm-type" v-model="fmDraft.type" size="sm">
                <option value="">{{ translate('okf.fm.noType', 'No type') }}</option>
                <option v-for="opt in fmTypeOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
              </DsSelect>
            </DsFormGroup>
            <DsFormGroup :label="translate('okf.fm.titleLabel', 'Title')" input-id="okf-fm-title">
              <DsInput id="okf-fm-title" v-model="fmDraft.title" size="sm" />
            </DsFormGroup>
            <DsFormGroup input-id="okf-fm-labels">
              <template #label>
                {{ translate('okf.fm.labelsLabel', 'Label (Knowledge Hierarchy)') }}
                <DsInfoTip
                  :text="
                    translate(
                      'okf.glossary.label',
                      'A category from the Knowledge Hierarchy that tells the assistant what kind of thing this concept is. Labels are how answers find the right content.'
                    )
                  "
                />
              </template>
              <DsSelect id="okf-fm-labels" v-model="fmDraft.labels" size="sm">
                <option value="">{{ translate('okf.fm.noLabel', 'No label') }}</option>
                <option v-for="opt in labelOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
              </DsSelect>
            </DsFormGroup>
            <DsFormGroup :label="translate('okf.fm.descriptionLabel', 'Description')" input-id="okf-fm-desc">
              <DsInput id="okf-fm-desc" v-model="fmDraft.description" size="sm" />
            </DsFormGroup>
          </div>
          <!-- Story 1.7 (2026-10-08): per-repo routing tags live in the
               concept's `frontmatter:` sub-block (the curator-facing
               projection) AND on the repo doc field (the canonical store
               the retriever + publish gate read). The dialog renders the
               sub-block as a dedicated form so the curator can edit topic
               / entity / scope / forbidden / summary / keyword as proper
               add/modify/remove rows — never as a raw JSON blob. Save
               does the same two-write as the chip panel: concept PATCH
               (merges the sub-block) + repo PATCH (writes the doc field).
               Only shown for the index concept (per-repo metadata only
               makes sense there). -->
          <div v-if="perRepoFmVisible" class="okf-ce__fm-perrepo">
            <h4 class="okf-ce__fm-perrepo-title">
              {{ translate('okf.fm.perRepoTitle', 'Routing tags — what this repo is about') }}
            </h4>
            <p class="okf-ce__fm-perrepo-hint">
              {{
                translate(
                  'okf.fm.perRepoHint',
                  'Per-repo tags (topic / entity / scope / forbidden / summary / keyword) drive the retriever. The same data also lives on the repo doc field — both stay in sync on save.'
                )
              }}
            </p>
            <div v-for="field in perRepoFields" :key="field" class="okf-ce__fm-perrepo-field">
              <DsFormGroup :label="perRepoFieldLabel(field)" :input-id="`okf-fm-perrepo-${field}`">
                <template #label>
                  {{ perRepoFieldLabel(field) }}
                  <span class="okf-ce__fm-perrepo-field-count"> ({{ perRepoFieldValues(field).length }}) </span>
                </template>
                <DsInput
                  v-if="isPerRepoScalar(field)"
                  :id="`okf-fm-perrepo-${field}`"
                  v-model="fmDraft.perRepo[field]"
                  size="sm"
                  :aria-label="perRepoFieldLabel(field)"
                  :placeholder="perRepoFieldLabel(field)"
                />
                <textarea
                  v-else
                  :id="`okf-fm-perrepo-${field}`"
                  v-model="perRepoArrayDrafts[field]"
                  class="okf-ce__fm-perrepo-textarea"
                  :rows="Math.max(3, perRepoFieldValues(field).length + 1)"
                  :aria-label="perRepoFieldLabel(field)"
                  :placeholder="perRepoFieldPlaceholder(field)"
                  @blur="commitPerRepoArrayDraft(field)"
                />
                <p v-if="!isPerRepoScalar(field)" class="okf-ce__fm-perrepo-hint-inline">
                  {{ perRepoFieldHelp(field) }}
                </p>
              </DsFormGroup>
            </div>
            <p v-if="perRepoError" class="okf-ce__fm-error">{{ perRepoError }}</p>
          </div>
          <!-- D-F (David, 2026-09-07): ALL of the frontmatter is editable —
               generic typed rows for every non-curated key, add/remove
               freely. ONE save path: the {frontmatter} PATCH (server merge);
               removals send null per RFC 7386 (gated until 65's
               null-deletes contract lands). -->
          <p class="okf-ce__fm-fullhint">
            {{ translate('okf.fm.fullHint', 'Every frontmatter field is editable. Add or remove keys freely.') }}
          </p>
          <div v-for="row in fmDraft.extras" :key="row.id" class="okf-ce__fm-extra">
            <DsInput
              v-model="row.key"
              size="sm"
              class="okf-ce__fm-extra-key"
              :disabled="!row.isNew"
              :placeholder="translate('okf.fm.keyPh', 'field name')"
              :aria-label="translate('okf.fm.keyPh', 'field name')"
            />
            <DsSelect
              v-model="row.kind"
              size="sm"
              class="okf-ce__fm-extra-kind"
              :aria-label="translate('okf.fm.kindLabel', 'Value type')"
            >
              <option v-for="k in fmKinds" :key="k" :value="k">{{ translate('okf.fm.kind.' + k, k) }}</option>
            </DsSelect>
            <input
              v-if="row.kind === 'boolean'"
              v-model="row.value"
              type="checkbox"
              class="okf-ce__fm-extra-check"
              :aria-label="row.key || 'value'"
            />
            <DsInput
              v-else-if="row.kind === 'json'"
              v-model="row.value"
              type="textarea"
              :rows="3"
              size="sm"
              class="okf-ce__fm-extra-value okf-ce__fm-extra-value--json"
              placeholder="{ }"
            />
            <DsInput
              v-else
              v-model="row.value"
              size="sm"
              class="okf-ce__fm-extra-value"
              :placeholder="row.kind === 'array' ? translate('okf.fm.arrayPh', 'comma-separated values') : ''"
            />
            <DsButton
              variant="ghost"
              small
              :aria-label="translate('okf.fm.removeKey', 'Remove field')"
              @click="removeExtra(row)"
            >
              ✕
            </DsButton>
          </div>
          <p v-if="fmExtraError" class="okf-ce__fm-error">{{ fmExtraError }}</p>
          <DsButton variant="secondary" small @click="addExtra">
            {{ translate('okf.fm.addKey', 'Add field') }}
          </DsButton>
          <p v-if="fmError" class="okf-ce__fm-error">{{ fmError }}</p>
          <p v-if="fmSaved" class="okf-ce__fm-saved">{{ translate('okf.fm.saved', 'Frontmatter saved') }}</p>
          <div class="okf-ce__fm-actions">
            <DsButton variant="primary" small :disabled="fmBusy || readOnly" @click="saveFm">
              {{ translate('okf.fm.save', 'Save frontmatter') }}
            </DsButton>
          </div>
        </div>
      </div>
      <!-- #2242 (David): the markdown viewer/editor is ABOVE the PII
           (flagged-entities) panel in ALL contexts — the curator reads the
           document first, the remediation panel sits below it. -->
      <DsOkfMarkdownEditor
        ref="mdEditor"
        :value="markdown"
        :mode="view === 'rendered' ? 'preview' : view"
        :readonly="view === 'rendered' || readOnly"
        :enable-frontmatter="false"
        :aria-label="conceptTitle"
        @update:mode="view = $event"
        @update:value="onEdit"
      />
      <OkfPiiOccurrences
        v-if="piiVisible"
        ref="piiPanel"
        :repo-id="repoId"
        :concept-id="loadedConceptId || conceptId"
        :revision="piiRevision"
        :read-only="readOnly"
        :before-apply="flushForPii"
        :initial-state="piiInitial"
        class="okf-ce__pii"
        @applied="onPiiApplied"
        @scanned="onPiiScanned"
        @locate="onPiiLocate"
        @repo-rescanned="onRepoPiiRescanned"
      />
      <!-- THE CONCEPT-DOCUMENT CEILING — the live advisory (the plan's §8:
           "the UI tells the user what happened"). The rule is visible while
           the curator types, not only after the server refuses the save. The
           number is the SERVER's ceiling (it rides the concept read), so the
           advice here cannot contradict the refusal that follows. -->
      <div v-if="maxDocChars" class="okf-ce__ceiling" data-test-id="concept-ceiling">
        <DsPill :variant="overCeiling ? 'warning' : 'neutral'">
          {{ ceilingLabel }}
        </DsPill>
        <span v-if="overCeiling" class="okf-ce__ceiling-note">
          {{ ceilingOverNote }}
        </span>
        <!-- #1577 story 2: the SPLIT affordance beside the advisory — the
             ceiling refusal's advice ("split it into smaller concepts")
             finally has a button behind it, exactly where the curator reads
             the rule. HIDDEN on a read-only (serving) repo — the same gating
             as the tree's delete (the dialog it opens previews before it
             writes, CAP-3). -->
        <DsButton
          v-if="!readOnly && loadedConceptId"
          variant="secondary"
          small
          data-test-id="okf-concept-split"
          @click="$emit('split', loadedConceptId)"
        >
          {{ translate('okf.editor.split.open', 'Split concept') }}
        </DsButton>
      </div>
    </template>
  </div>
</template>

<script>
import translateMixin from '../../../mixins/translateMixin';
import DsButton from '../../ds/Button.vue';
import DsSpinner from '../../ds/Spinner.vue';
import DsProgress from '../../ds/Progress.vue';
import DsOkfMarkdownEditor from '../../ds/OkfMarkdownEditor.vue';
import DsPill from '../../ds/Pill.vue';
import DsInfoTip from '../../ds/InfoTip.vue';
import DsSelect from '../../ds/Select.vue';
import DsInput from '../../ds/Input.vue';
import DsFormGroup from '../../ds/FormGroup.vue';
import conceptService from '../../../services/conceptService';
import { patchFrontmatter as patchRepoFrontmatter } from '../../../services/frontmatterService';
import OkfPiiOccurrences from './PiiOccurrences.vue';
// #2008 finding 13 — ONE module system for the security wrapper: a
// require() call site breaks the day the build goes strict ESM (vite,
// outputModule), while the ESM call site in OkfMarkdownEditor.vue keeps
// working. Static ESM here too.
import { safeMatter, safeStringify } from '../../../services/safeMatter';

const AUTOSAVE_DEBOUNCE_MS = 1500;
// PERSISTENT PII FINDINGS (David, 2026-09-13): scan results survive reloads
// and sessions, keyed by a content fingerprint — a concept whose text has
// NOT changed reuses the stored findings instead of re-queuing a live
// Presidio scan. Bounded; private-mode/quota failures degrade to the old
// in-memory behavior silently.
const PII_STORE_KEY = 'okf.pii.findings.v1';
const PII_STORE_MAX = 40;
const FM_TYPE_OPTIONS = ['topic', 'entity', 'process', 'event', 'source'];
// The English fallback for the over-ceiling note (the concept-document
// ceiling). A constant so the `translate()` call that carries it stays on one
// line — see `ceilingOverNote` for why that matters.
const CEILING_OVER_FALLBACK =
  'Over the limit — the save will be refused. Split this concept, or raise OKF_MAX_CONCEPT_DOC_CHARS.';
// D-F: the generic typed rows. 'json' covers nested shapes (objects,
// arrays-of-objects) via a JSON textarea.
const FM_KINDS = ['string', 'number', 'boolean', 'array', 'json'];
// Story 1.7: per-repo frontmatter (the routing tags). Same shape as
// the chip panel's internal model. Scalar fields render as inputs;
// array fields render as add/remove chip rows.
const PER_REPO_FIELDS = ['topic', 'entity', 'scope', 'forbidden', 'summary', 'keyword'];
const PER_REPO_SCALAR = new Set(['scope', 'summary']);
// RFC 7386 null-deletes (coordinator, 2026-09-07): the {frontmatter} PATCH
// removes a key when the patch value is null — server contract landed in
// 273c306a9; LIVE as of the combined rebuild that serves this build.
const FM_NULL_DELETE_LIVE = true;

export default {
  name: 'OkfConceptEditor',
  components: {
    DsButton,
    DsSpinner,
    DsProgress,
    DsOkfMarkdownEditor,
    DsPill,
    DsInfoTip,
    DsSelect,
    DsInput,
    DsFormGroup,
    OkfPiiOccurrences
  },
  mixins: [translateMixin],
  props: {
    repoId: { type: String, default: null },
    conceptId: { type: String, default: null },
    // READ ONLY (serving repo): the steward must retract before editing.
    readOnly: { type: Boolean, default: false },
    // Bounded Knowledge-Hierarchy label options (services under the repo's
    // Subject Area) — threaded from RepoEditor for the fm-bar labels field.
    labelOptions: { type: Array, default: () => [] },
    // 2026-10-10: one-line summary of the REPO-level tags ("6 topic · 6
    // forbidden") shown above the per-concept form so repo tags are never
    // mistaken for this concept's (empty) frontmatter. Empty = no tags.
    repoTagSummary: { type: String, default: '' }
  },
  emits: ['saved', 'split'],
  data() {
    return {
      // RENDERED default (David, 2026-11-07, #1634): the curator opens a
      // concept to READ it — the rendered page is the first view, raw
      // markdown one click away (Source / Split, unchanged). The frontmatter
      // dialog still forces source contextually (see the inFm guard below).
      view: 'rendered',
      markdown: '',
      markdownLoaded: false,
      // LOAD PROGRESS (David, 2026-09-13): staged real progress while the
      // concept loads — fetch → compose → ready.
      loadPct: 0,
      savedMarkdown: '',
      // The conceptId the current markdown was LOADED for. Saves always
      // target this id — the conceptId watcher fires AFTER props have been
      // updated, so using the prop there would save the OLD markdown under
      // the NEW concept's id (cross-concept clobber).
      loadedConceptId: null,
      // The frontmatter snapshot as LOADED (labels write-through, 2026-09-05).
      // Saves compare the edited markdown's fm against it: unchanged →
      // body-only PATCH (server keeps the stored fm), so a label written
      // from the rail/tree mid-edit is never clobbered by the autosave.
      loadedFm: {},
      loadError: '',
      saving: false,
      lastSavedAt: null,
      saveTimer: null,
      // PII REVIEW (David, 2026-09-09): the loaded row's flag + a revision
      // counter the occurrences panel watches (bumped on every successful
      // save — the save already re-scanned server-side).
      piiState: null,
      piiRevision: 0,
      // The loaded row's persisted remediation ledger — keeps the panel
      // pinned for ALREADY-PROCESSED files (their green list must show on
      // revisit even though pii_state is now clean; David, 2026-09-09).
      piiResolutions: [],
      // Per-concept PII findings cache: revisiting a recently-scanned file
      // renders instantly instead of re-queuing a live Presidio scan.
      piiCache: {},
      // Stays true once a concept is flagged or has a processed history —
      // the panel keeps showing the green list after the state clears.
      piiPanelPinned: false,
      saveError: false,
      // THE CONCEPT-DOCUMENT CEILING (the plan's §8 — "advise the curator").
      // The ceiling is the SERVER's number (it rides the concept read), never
      // a copy in the frontend: two numbers would drift, and the editor's
      // advice would then contradict the refusal the curator actually gets.
      maxDocChars: null,
      // The reason the last save was refused, when the server named one
      // (a 409 CONCEPT_TOO_LARGE carries the size, the ceiling and the
      // remedy). Empty for a generic failure — the label then keeps its
      // "Save failed — retry" wording, which IS the right advice for a
      // transient failure and the WRONG advice for a ceiling refusal.
      saveErrorMessage: '',
      // FRONTMATTER BAR (David, 2026-09-06): display is the PRIMARY job —
      // the collapsed bar shows the parsed fields at a glance; the per-field
      // edit form is secondary behind Expand.
      fmOpen: false,
      fmBusy: false,
      fmError: '',
      fmSaved: false,
      // D-F: full frontmatter editing — curated fields + generic typed rows
      // for every other key (add/remove freely; one save path).
      fmExtraError: '',
      fmExtraSeq: 0,
      fmDraft: {
        type: '',
        title: '',
        labels: '',
        description: '',
        // Story 1.7: per-repo frontmatter lives here as a sub-shape
        // (topic/entity/scope/forbidden/summary/keyword). On save the
        // dialog re-shapes this into the concept's `frontmatter:` sub-
        // block AND writes through to the repo doc field.
        perRepo: { topic: [], entity: [], scope: '', forbidden: [], summary: '', keyword: [] },
        extras: []
      },
      // Per-repo add-input drafts (one input per array field).
      perRepoAddDrafts: { topic: '', entity: '', scope: '', forbidden: '', summary: '', keyword: '' },
      // Story 1.7 (2026-10-08, David simplification): array fields render
      // as a single textarea with one tag per line. The textarea value
      // lives in this draft; commitPerRepoArrayDraft() parses it back
      // into fmDraft.perRepo[field] on blur so the user gets one form
      // control per field — no per-field "Add" button.
      perRepoArrayDrafts: { topic: '', entity: '', scope: '', forbidden: '', summary: '', keyword: '' },
      perRepoError: ''
    };
  },
  computed: {
    dirty() {
      return this.markdown !== this.savedMarkdown;
    },
    // PII REVIEW: the occurrences panel mounts for flagged (or scan-error)
    // concepts — a clean concept never pays the Presidio inspection cost.
    // PINNED (remediation, 2026-09-09): once flagged, it stays mounted for
    // the session so the green processed list remains visible after a fix.
    piiVisible() {
      return this.piiPanelPinned;
    },
    // Pre-warmed panel state for the CURRENT concept (2026-09-09 lockup fix):
    // clean files adopt instantly (no scan at all); flagged files adopt from
    // the cache when a scan already ran for this content. Null → live scan.
    piiInitial() {
      const key = this.loadedConceptId;
      if (!key) return null;
      if (this.piiState === 'clean') {
        return { key, state: 'clean', occurrences: [], resolutions: this.piiResolutions };
      }
      const cached = this.piiCache[key];
      if (cached && cached.pii_state === this.piiState && Array.isArray(cached.occurrences)) {
        return { key, state: cached.pii_state, occurrences: cached.occurrences, resolutions: cached.resolutions };
      }
      return null;
    },
    conceptTitle() {
      return this.conceptId || '';
    },
    pathLabel() {
      return this.conceptId ? `concepts/${this.conceptId}.md` : '';
    },
    saveStatusLabel() {
      if (this.saving) return this.translate('okf.editor.saving', 'Saving…');
      // A NAMED refusal (the concept-document ceiling) speaks for itself —
      // the server's message names the size, the ceiling and the remedy.
      // A generic failure keeps "Save failed — retry", which IS the right
      // advice for a transient failure and the WRONG advice for a ceiling
      // refusal (retrying an over-ceiling save fails identically forever).
      if (this.saveError) {
        return this.saveErrorMessage || this.translate('okf.editor.saveFailed', 'Save failed — retry');
      }
      if (this.dirty) return this.translate('okf.editor.unsaved', 'Unsaved changes');
      if (this.lastSavedAt) return this.translate('okf.editor.saved', 'Saved');
      return '';
    },
    // THE CONCEPT-DOCUMENT CEILING — the live advisory (the plan's §8).
    //
    // `bodyChars` is the BODY the editor is about to write (the markdown
    // minus its frontmatter), because the ceiling governs the body — the
    // server measures the same thing, so the number here and the number the
    // server refuses on are the same number.
    bodyChars() {
      const parsed = this.parseMarkdown(this.markdown);
      if (!parsed) return 0;
      return String(parsed.content || '').length;
    },
    // Over the ceiling? The advisory turns the warning pill on BEFORE the
    // save is refused — the rule is visible while the curator types, not
    // only after they are told off.
    overCeiling() {
      if (!this.maxDocChars) return false;
      return this.bodyChars > this.maxDocChars;
    },
    ceilingLabel() {
      if (!this.maxDocChars) return '';
      return this.translate('okf.editor.ceiling', '{chars} / {ceiling} characters')
        .replace('{chars}', String(this.bodyChars))
        .replace('{ceiling}', String(this.maxDocChars));
    },
    // The over-ceiling note.
    //
    // WHY A COMPUTED AND WHY A CONSTANT FALLBACK: the i18n contract test
    // (`okf-surface-i18n-contract.test.js`) extracts the referenced `okf.*`
    // keys with a PER-LINE regex — a `translate(` call that Prettier has
    // wrapped across lines is invisible to it, and its key would then never be
    // checked against the shipped catalogue. The fallback text is long enough
    // that an inline call does not fit the 120-column width, so Prettier wraps
    // it and the key drops out of the guard. Hoisting the call into a computed
    // and the fallback into a constant keeps the key on ONE line, where the
    // extractor sees it.
    ceilingOverNote() {
      return this.translate('okf.editor.ceilingOver', CEILING_OVER_FALLBACK);
    },
    parsedFm() {
      const parsed = this.parseMarkdown(this.markdown);
      return (parsed && parsed.data) || {};
    },
    // Collapsed bar rows — whatever the concept actually carries, in a
    // stable order, rendered as the RAW field names for at-a-glance
    // fidelity with the file itself.
    fmRows() {
      const fm = this.parsedFm || {};
      const rows = [];
      const show = (k, v) => {
        if (v === undefined || v === null || v === '') return;
        rows.push({ k, v: Array.isArray(v) ? v.join(', ') : String(v) });
      };
      show('type', fm.type);
      show('title', fm.title);
      show('labels', fm.labels);
      show('description', fm.description);
      show('tags', fm.tags);
      if (Array.isArray(fm.sources)) show('sources', `${fm.sources.length} source(s)`);
      for (const k of Object.keys(fm)) {
        if (!['type', 'title', 'labels', 'description', 'tags', 'sources'].includes(k)) show(k, fm[k]);
      }
      return rows;
    },
    fmTypeOptions() {
      return FM_TYPE_OPTIONS.map((t) => ({ value: t, label: t }));
    },
    // expose the kind list to the template (module constants are invisible
    // to render scope)
    fmKinds() {
      return FM_KINDS;
    },
    // Story 1.7: same pattern for the per-repo field list.
    perRepoFields() {
      return PER_REPO_FIELDS;
    },
    // Story 1.7: only the index concept carries the per-repo frontmatter.
    // (The chip panel uses the same rule.) For other concepts the section
    // is hidden — the curator sees the per-concept fields only.
    perRepoFmVisible() {
      return !!(this.loadedConceptId && this.loadedConceptId === 'index');
    }
  },
  watch: {
    conceptId: {
      immediate: true,
      handler(next, prev) {
        if (next === prev) return;
        this.flushPendingSave();
        this.loadConcept(next);
      }
    }
  },
  beforeUnmount() {
    this.flushPendingSave();
    if (this.saveTimer) clearTimeout(this.saveTimer);
  },
  methods: {
    async loadConcept(conceptId) {
      // STALE-RESPONSE GUARD (2026-09-09 lockup fix): rapid file clicks fire
      // overlapping fetches — a slow OLD response must never win.
      this._loadSeq = (this._loadSeq || 0) + 1;
      const seq = this._loadSeq;
      this.markdownLoaded = false;
      this.loadPct = 15; // fetch dispatched
      this.loadError = '';
      this.saveError = false;
      this.loadedConceptId = null;
      if (!conceptId || !this.repoId) {
        this.markdown = '';
        this.savedMarkdown = '';
        this.loadedFm = {};
        this.piiState = null;
        this.piiResolutions = [];
        this.piiPanelPinned = false;
        return;
      }
      const result = await this.$store.dispatch('okf/getConcept', { repoId: this.repoId, conceptId });
      if (seq !== this._loadSeq) return; // superseded by a newer selection
      if (!result.ok || !result.concept) {
        this.loadError = this.translate('okf.editor.loadFailed', 'Could not load this concept.');
        return;
      }
      this.loadPct = 60; // row arrived — composing markdown next
      const row = result.concept;
      this.piiState = row.pii_state || null;
      // THE CONCEPT-DOCUMENT CEILING — the server's number, read with the
      // concept (the plan's §8). Absent on a server that predates it: the
      // advisory then simply does not render, and the refusal still works.
      this.maxDocChars = typeof row.max_doc_chars === 'number' && row.max_doc_chars > 0 ? row.max_doc_chars : null;
      // The persisted remediation ledger rides the meta row — a PROCESSED
      // file (pii_state now clean) must still show its green history.
      this.piiResolutions = Array.isArray(row.pii_resolutions) ? row.pii_resolutions : [];
      // PII REVIEW (David, 2026-09-09): the panel mounts for flagged concepts
      // AND stays mounted for processed ones (the green before/after list).
      this.piiPanelPinned = this.piiState === 'hit' || this.piiState === 'error' || this.piiResolutions.length > 0;
      // Compose editable markdown: frontmatter (may be empty) + body.
      const fm = row.frontmatter || {};
      const body = row.body || '';
      let md;
      if (Object.keys(fm).length > 0) {
        md = this.stringifyMarkdown(body, fm);
      } else {
        md = body;
      }
      this.loadedFm = JSON.parse(JSON.stringify(fm)); // detach from the row
      this.markdown = md;
      this.savedMarkdown = md;
      this.loadedConceptId = conceptId;
      this.loadPct = 85;
      // PERSISTENT PII FINDINGS: hydrate the in-memory cache from the
      // fingerprinted store — unchanged content reuses the previous scan and
      // the panel adopts it instantly (piiInitial) with ZERO Presidio work.
      this.hydratePiiStore(conceptId);
      this.loadPct = 100;
      this.markdownLoaded = true;
    },
    // ── PERSISTENT PII FINDINGS STORE (David, 2026-09-13) ─────────────────
    // Content fingerprint (FNV-1a + length) — cheap, collision-safe enough
    // for a UI cache whose worst case is one redundant scan.
    contentHash(s) {
      const str = String(s || '');
      let h = 0x811c9dc5;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
      }
      return (h >>> 0).toString(16) + ':' + str.length;
    },
    loadPiiStore() {
      try {
        const raw = window.localStorage.getItem(PII_STORE_KEY);
        const o = raw ? JSON.parse(raw) : {};
        return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
      } catch {
        return {}; // private mode / cleared data — in-memory cache still works
      }
    },
    savePiiStore(map) {
      try {
        window.localStorage.setItem(PII_STORE_KEY, JSON.stringify(map));
      } catch {
        /* quota or storage blocked — degrade to memory-only */
      }
    },
    hydratePiiStore(conceptId) {
      const stored = this.loadPiiStore()[conceptId];
      if (!stored || !Array.isArray(stored.occurrences)) return;
      if (stored.hash !== this.contentHash(this.markdown)) return; // content changed → live scan
      if (stored.pii_state !== this.piiState) return; // stale lifecycle state
      this.updatePiiCache(conceptId, {
        pii_state: stored.pii_state,
        occurrences: stored.occurrences,
        resolutions: Array.isArray(stored.resolutions) ? stored.resolutions : []
      });
    },
    stringifyMarkdown(body, frontmatter) {
      // gray-matter round-trip — same serializer the PATCH endpoint parses
      // with (parser-service), so no fidelity loss.
      // The safe wrapper, not gray-matter directly: stringify PARSES a
      // string content before writing it, so the raw body would be
      // evaluated (CVE-2026-78847). Imported at the top (#2008 finding 13).
      return safeStringify(body || '', frontmatter || {});
    },
    onEdit(value) {
      this.markdown = value;
      this.saveError = false; // editing clears a failed save — it will retry
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.saveNow(), AUTOSAVE_DEBOUNCE_MS);
    },
    // Returns the in-flight (or just-started) saveNow() promise so callers
    // can AWAIT the flush (round 18, #80479: a fire-and-forget flush lets
    // the panel's own two-write save race the autosave PATCH and write a
    // stale body). Round 21c (#80942): an ALREADY IN-FLIGHT save resolves
    // immediately no more — the flush means "the autosave has COMMITTED",
    // so the in-flight save promise is held and returned too (the panel's
    // GET /index.md then reads the post-PATCH body, not the pre-PATCH one).
    flushPendingSave() {
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      if (this.saving && this._savePromise) return this._savePromise;
      if (this.dirty && !this.saving) return this.saveNow();
      return Promise.resolve();
    },
    async saveNow() {
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      // Save against the LOADED concept id — never the (already-updated) prop.
      const conceptId = this.loadedConceptId;
      const savedText = this.markdown;
      if (!this.dirty || this.saving || !conceptId || !this.repoId) return;
      this.saving = true;
      // Held AND RETURNED for flushPendingSave (#80942; round 23: the
      // assignment alone made the 'just started' arm resolve before the
      // PATCH committed — the flush must mean "the autosave has COMMITTED"
      // on every path). Cleared with `saving` below.
      return (this._savePromise = (async () => {
        this.saveError = false;
        try {
          // Labels write-through (2026-09-05): when the edited frontmatter is
          // unchanged from what was loaded, save BODY-ONLY — the server keeps
          // the stored fm, so a label written from the rail/tree while the
          // steward was typing is not erased by a stale fm snapshot. An fm
          // edit in the textarea still sends full markdown (it owns fm).
          let payload = { repoId: this.repoId, conceptId, markdown: this.markdown };
          const parsed = this.parseMarkdown(this.markdown);
          if (parsed && this.fmEqual(parsed.data || {}, this.loadedFm)) {
            payload = { repoId: this.repoId, conceptId, body: parsed.content };
          }
          const result = await this.$store.dispatch('okf/patchConcept', payload);
          if (result && result.ok) {
            // STALE-SAVE GUARD: the user may have switched concepts while the
            // save was in flight — never stamp the OLD text onto the NEW one.
            if (this.loadedConceptId === conceptId) {
              this.savedMarkdown = savedText;
              this.lastSavedAt = Date.now();
              // PII REVIEW: the save re-scanned server-side and the response
              // CARRIES the fresh occurrences — adopt directly (no second
              // pii-inspect round-trip; that redundancy saturated the scanner).
              if (result.pii_state) {
                this.piiState = result.pii_state;
                this.updatePiiCache(conceptId, {
                  pii_state: result.pii_state,
                  occurrences: Array.isArray(result.pii_occurrences) ? result.pii_occurrences : []
                });
                if (this.$refs.piiPanel) {
                  // #2527 — the verdict fields ride with the occurrences so
                  // the panel's state (including the durable accept_void
                  // reason) stays current with the save without a re-read.
                  this.$refs.piiPanel.adopt({
                    occurrences: result.pii_occurrences || [],
                    pii_state: result.pii_state,
                    accept_void: result.accept_void || null
                  });
                } else {
                  this.piiRevision += 1; // panel not mounted — fallback
                }
              }
            }
            this.$emit('saved', { conceptId, result });
          } else {
            // A NAMED refusal (the concept-document ceiling) carries the
            // server's own explanation — the size, the ceiling and the
            // remedy. Show it: "Save failed — retry" would be advice that
            // cannot work, because retrying an over-ceiling save fails
            // identically forever.
            this.saveError = true;
            this.saveErrorMessage = result && result.code === 'CONCEPT_TOO_LARGE' ? result.message || '' : '';
          }
        } catch {
          // Timeout/network failure — surface it; the dirty state stays so the
          // user can retry (the old silent failure re-armed autosave forever).
          this.saveError = true;
          this.saveErrorMessage = '';
        } finally {
          this.saving = false;
          this._savePromise = null;
        }
      })());
    },
    // ── PII CACHE helpers (2026-09-09 lockup fix) ──────────────────────────
    updatePiiCache(conceptId, patch) {
      if (!conceptId || !patch) return;
      const cur = this.piiCache[conceptId] || {};
      const next = { ...this.piiCache, [conceptId]: { ...cur, ...patch } };
      const ids = Object.keys(next);
      if (ids.length > 40) delete next[ids[0]]; // bounded — oldest drops
      this.piiCache = next;
      // WRITE-THROUGH (David, 2026-09-13): persist the findings fingerprinted
      // against the CURRENT content so a revisit after reload skips the scan.
      if (patch.pii_state && this.loadedConceptId === conceptId) {
        const store = this.loadPiiStore();
        const prev = store[conceptId] || {};
        store[conceptId] = {
          hash: this.contentHash(this.markdown),
          pii_state: patch.pii_state,
          occurrences: patch.occurrences !== undefined ? patch.occurrences : prev.occurrences || [],
          resolutions: patch.resolutions !== undefined ? patch.resolutions : prev.resolutions || [],
          at: Date.now()
        };
        const sids = Object.keys(store);
        if (sids.length > PII_STORE_MAX) delete store[sids[0]];
        this.savePiiStore(store);
      }
    },
    onPiiScanned(e) {
      const id = this.loadedConceptId;
      if (!id || !e) return;
      const state = e.state === 'error' ? 'error' : e.total > 0 ? 'hit' : 'clean';
      this.updatePiiCache(id, { pii_state: state, occurrences: e.occurrences || [], resolutions: e.resolutions || [] });
      if (Array.isArray(e.resolutions) && e.resolutions.length) this.piiResolutions = e.resolutions;
    },
    // REPO-WIDE RE-SCAN finished server-side (the panel-header control,
    // #2246). The rows carry fresh verdicts; the repository's scan marker and
    // acknowledgement may have moved with them — refresh so the publish
    // banner and any repo-fed surface stop showing the pre-scan truth.
    // (Formerly the right-rail control's handler in RepoEditor.)
    onRepoPiiRescanned() {
      this.$store.dispatch('okf/fetchRepos');
    },
    // ── PII REMEDIATION (David, 2026-09-09) ─────────────────────────────────
    // The panel applies fixes server-side; before each action we flush a
    // pending save so the server splices the freshest saved content, and
    // after it we recompose the editor text from the updated document — the
    // fix is VISIBLE in the editor pane immediately.
    async flushForPii() {
      if (this.dirty) await this.saveNow();
    },
    onPiiApplied(out) {
      if (!out || typeof out !== 'object') return;
      if (out.frontmatter !== undefined && out.body !== undefined) {
        const fm = out.frontmatter || {};
        const md = Object.keys(fm).length > 0 ? this.stringifyMarkdown(out.body || '', fm) : String(out.body || '');
        this.markdown = md;
        this.savedMarkdown = md; // clean — the server already persisted it
        this.loadedFm = JSON.parse(JSON.stringify(fm));
      }
      if (out.pii_state) this.piiState = out.pii_state;
      if (Array.isArray(out.resolutions)) this.piiResolutions = out.resolutions;
      this.updatePiiCache(this.loadedConceptId, {
        pii_state: out.pii_state,
        occurrences: Array.isArray(out.occurrences) ? out.occurrences : [],
        resolutions: out.resolutions || []
      });
      // Pinned stays true once set (loadConcept) — a fully-processed file
      // keeps the panel mounted so the green before/after list stays visible.
      this.$emit('saved', { conceptId: this.loadedConceptId, result: out });
    },
    // ── PII LOCATE (David, 2026-09-09, issue 3): click an occurrence's
    // excerpt and the editor shows the exact text — preview → highlight +
    // scroll; source/split → textarea selection. Frontmatter values are not
    // rendered in the preview, so those jumps land in the source pane.
    onPiiLocate(o) {
      if (!o || !this.$refs.mdEditor) return;
      const md = this.$refs.mdEditor;
      const ta = md.$refs && md.$refs.textarea;
      const inFm = o.where === 'frontmatter';
      if (inFm && this.view === 'rendered') this.view = 'source';
      this.$nextTick(() => {
        if (!inFm && (this.view === 'rendered' || this.view === 'split')) {
          this.highlightInPreview(md, o);
        }
        if (ta && (this.view === 'source' || this.view === 'split' || inFm)) {
          this.selectInTextarea(ta, o);
        }
      });
    },
    selectInTextarea(ta, o) {
      const value = ta.value || '';
      const hit = (o.excerpt && o.excerpt.hit) || '';
      if (!hit) return;
      let a = -1;
      if (o.where === 'body') {
        // Body offsets index the content AFTER the frontmatter prefix.
        const prefix = this.stringifyMarkdown('', this.loadedFm || {});
        const off = this.markdown.startsWith(prefix) ? prefix.length : 0;
        a = off + o.start;
      }
      // Verify the text is still exactly there; fall back to a text search.
      if (a < 0 || value.slice(a, a + hit.length) !== hit) a = value.indexOf(hit);
      if (a < 0) return;
      const b = a + hit.length;
      ta.focus();
      ta.setSelectionRange(a, b);
      const cs = getComputedStyle(ta);
      const lineH = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5 || 20;
      const line = value.slice(0, a).split('\n').length - 1;
      ta.scrollTop = Math.max(0, line * lineH - ta.clientHeight / 2);
    },
    highlightInPreview(md, o) {
      const root = md.$el;
      const container = root && root.querySelector ? root.querySelector('.ds-okf-md__preview') : null;
      if (!container) return;
      // Clear a previous flash (unwrap the span, merge the text back).
      container.querySelectorAll('.okf-pii-flash').forEach((n) => {
        const parent = n.parentNode;
        if (!parent) return;
        while (n.firstChild) parent.insertBefore(n.firstChild, n);
        parent.removeChild(n);
        parent.normalize();
      });
      const hit = (o.excerpt && o.excerpt.hit) || '';
      if (!hit) return;
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const idx = node.data.indexOf(hit);
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + hit.length);
          const span = document.createElement('span');
          span.className = 'okf-pii-flash';
          try {
            range.surroundContents(span);
          } catch {
            return; // match spans styled nodes — skip rather than corrupt
          }
          // Round 18, #80491: tokenized — the paired --warning-ink (darkened
          // warning in light mode, the badge token itself in dark) instead of
          // a hardcoded near-black that was unreadable on the dark theme.
          span.style.background = 'var(--warning)';
          span.style.borderRadius = '3px';
          span.style.color = 'var(--warning-ink)';
          span.scrollIntoView({ block: 'center', behavior: 'smooth' });
          return;
        }
      }
    },
    // ── FRONTMATTER BAR (display primary, edit secondary) ──────────────────
    // D-F helpers: the generic typed rows. Edit representation per kind:
    // number → text, boolean → checkbox state, array → comma-separated,
    // json → raw JSON text; anything else parses as json.
    kindFor(v) {
      if (typeof v === 'number') return 'number';
      if (typeof v === 'boolean') return 'boolean';
      if (Array.isArray(v)) return v.every((x) => typeof x === 'string' || typeof x === 'number') ? 'array' : 'json';
      if (typeof v === 'string') return 'string';
      return 'json';
    },
    toEditValue(kind, v) {
      if (kind === 'number') return v === undefined || v === null ? '' : String(v);
      if (kind === 'boolean') return !!v;
      if (kind === 'array') return Array.isArray(v) ? v.join(', ') : '';
      if (kind === 'json') return JSON.stringify(v, null, 2);
      return v === undefined || v === null ? '' : String(v);
    },
    // Parse a row's edit value back to frontmatter shape; { ok, value, error }.
    parseExtraValue(row) {
      if (row.kind === 'boolean') return { ok: true, value: !!row.value };
      const text = typeof row.value === 'string' ? row.value : String(row.value ?? '');
      if (row.kind === 'number') {
        if (text.trim() === '' || isNaN(Number(text))) return { ok: false, error: 'okf.fm.errNumber' };
        return { ok: true, value: Number(text) };
      }
      if (row.kind === 'array') {
        return {
          ok: true,
          value: text
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s !== '')
        };
      }
      if (row.kind === 'json') {
        try {
          return { ok: true, value: JSON.parse(text === '' ? 'null' : text) };
        } catch {
          return { ok: false, error: 'okf.fm.errJson' };
        }
      }
      return { ok: true, value: text };
    },
    openFm() {
      const fm = this.parsedFm || {};
      // Story 1.7: pull the per-repo frontmatter (`frontmatter:` sub-block)
      // into fmDraft.perRepo so the dedicated form can render its fields.
      // If absent (a brand-new repo with no chip-panel save yet) start empty.
      const perRepo = (fm && typeof fm.frontmatter === 'object' && fm.frontmatter) || {};
      const perRepoShape = {
        topic: Array.isArray(perRepo.topic) ? perRepo.topic.slice() : [],
        entity: Array.isArray(perRepo.entity) ? perRepo.entity.slice() : [],
        scope: typeof perRepo.scope === 'string' ? perRepo.scope : '',
        forbidden: Array.isArray(perRepo.forbidden) ? perRepo.forbidden.slice() : [],
        summary: typeof perRepo.summary === 'string' ? perRepo.summary : '',
        keyword: Array.isArray(perRepo.keyword) ? perRepo.keyword.slice() : []
      };
      this.fmDraft = {
        type: fm.type || '',
        title: fm.title || '',
        labels: (Array.isArray(fm.labels) && fm.labels[0]) || '',
        description: fm.description || '',
        perRepo: perRepoShape,
        // D-F: every non-curated key becomes a typed, editable row.
        // The `frontmatter` sub-key is consumed by perRepo above; do not
        // re-show it as a generic JSON row.
        extras: Object.keys(fm)
          .filter((k) => !['type', 'title', 'labels', 'description', 'frontmatter'].includes(k))
          .map((k) => {
            const kind = this.kindFor(fm[k]);
            return {
              id: ++this.fmExtraSeq,
              key: k,
              isNew: false,
              kind,
              value: this.toEditValue(kind, fm[k])
            };
          })
      };
      this.perRepoAddDrafts = { topic: '', entity: '', scope: '', forbidden: '', summary: '', keyword: '' };
      this.syncPerRepoArrayDrafts();
      this.perRepoError = '';
      this.fmOpen = true;
      this.fmError = '';
      this.fmExtraError = '';
      this.fmSaved = false;
    },
    addExtra() {
      this.fmDraft.extras.push({ id: ++this.fmExtraSeq, key: '', isNew: true, kind: 'string', value: '' });
    },
    removeExtra(row) {
      this.fmDraft.extras = this.fmDraft.extras.filter((r) => r.id !== row.id);
    },
    // Story 1.7: per-repo frontmatter helpers (dialog side). Each array
    // field renders as one editable textarea — one tag per line. Modify
    // = edit a line; Remove = delete a line; Add = add a new line. No
    // per-field "Add" button per David 2026-10-08: "no need for the
    // individual add buttons on the tag list — just add/modify/remove
    // in the frontmatter editor (by displaying fields and controls not
    // just markdown)". The textarea is the control. (The chip panel
    // still has its own UX for quick edits; both surfaces write through
    // to the same two-store path.)
    isPerRepoScalar(field) {
      return PER_REPO_SCALAR.has(field);
    },
    perRepoFieldLabel(field) {
      return this.translate(`okf.fm.perRepoField.${field}`, field);
    },
    perRepoFieldPlaceholder(field) {
      return this.translate(`okf.fm.perRepoPh.${field}`, `One ${field} per line`);
    },
    perRepoFieldHelp(field) {
      return this.translate(
        `okf.fm.perRepoHelp.${field}`,
        'Add, modify or remove values — one per line. Empty lines are ignored.'
      );
    },
    perRepoFieldValues(field) {
      if (this.isPerRepoScalar(field)) {
        const v = this.fmDraft.perRepo[field];
        return v ? [v] : [];
      }
      return Array.isArray(this.fmDraft.perRepo[field]) ? this.fmDraft.perRepo[field] : [];
    },
    // Seed the textarea drafts from the arrays when the dialog opens.
    // Called from openFm().
    syncPerRepoArrayDrafts() {
      const drafts = { topic: '', entity: '', scope: '', forbidden: '', summary: '', keyword: '' };
      for (const field of PER_REPO_FIELDS) {
        if (this.isPerRepoScalar(field)) {
          // scalar fields are bound directly to fmDraft.perRepo[field]
          // — no separate draft needed
          continue;
        }
        const list = this.fmDraft.perRepo[field];
        drafts[field] = Array.isArray(list) ? list.join('\n') : '';
      }
      this.perRepoArrayDrafts = drafts;
    },
    // Commit the textarea contents back to the array on blur. Trims
    // whitespace, drops empty lines, dedupes (case-insensitive).
    commitPerRepoArrayDraft(field) {
      if (this.isPerRepoScalar(field)) return;
      const text = this.perRepoArrayDrafts[field] || '';
      const lines = text
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const seen = new Set();
      const dedup = [];
      for (const line of lines) {
        const k = line.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        dedup.push(line);
      }
      this.fmDraft.perRepo[field] = dedup;
      // Re-sync the draft so the textarea reflects the normalized
      // (trimmed, deduped) state — avoids the "I see my unsaved
      // whitespace on save" surprise.
      this.perRepoArrayDrafts[field] = dedup.join('\n');
      this.perRepoError = '';
    },
    cancelFm() {
      this.fmOpen = false;
      this.fmError = '';
      this.fmExtraError = '';
      this.perRepoError = '';
    },
    async saveFm() {
      if (this.fmBusy || !this.loadedConceptId || !this.repoId) return;
      this.fmBusy = true;
      this.fmError = '';
      this.fmExtraError = '';
      this.perRepoError = '';
      this.fmSaved = false;
      // Story 1.7: commit any pending per-repo textarea drafts so the
      // save reads the final state (the user may click Save before
      // blurring the last field). Normalizes whitespace + dedupes.
      for (const field of PER_REPO_FIELDS) {
        if (!this.isPerRepoScalar(field)) this.commitPerRepoArrayDraft(field);
      }
      try {
        const patch = {};
        if (this.fmDraft.type) patch.type = this.fmDraft.type;
        if (this.fmDraft.title) patch.title = this.fmDraft.title;
        patch.labels = this.fmDraft.labels ? [this.fmDraft.labels] : [];
        if (this.fmDraft.description) patch.description = this.fmDraft.description;
        // Story 1.7: per-repo frontmatter is the dedicated section above.
        // We always include the `frontmatter:` sub-block in the concept
        // PATCH (even for non-index concepts — the merge is a no-op if
        // the curator never opens it, and consistency wins over branching).
        // The shape sent is exactly the server's frontmatterSchema:
        // { topic, entity, scope, forbidden, summary, keyword, _approved }.
        // We don't send _approved (per 2026-10-08 simplification).
        patch.frontmatter = {
          topic: Array.isArray(this.fmDraft.perRepo.topic) ? this.fmDraft.perRepo.topic : [],
          entity: Array.isArray(this.fmDraft.perRepo.entity) ? this.fmDraft.perRepo.entity : [],
          scope: typeof this.fmDraft.perRepo.scope === 'string' ? this.fmDraft.perRepo.scope : '',
          forbidden: Array.isArray(this.fmDraft.perRepo.forbidden) ? this.fmDraft.perRepo.forbidden : [],
          summary: typeof this.fmDraft.perRepo.summary === 'string' ? this.fmDraft.perRepo.summary : '',
          keyword: Array.isArray(this.fmDraft.perRepo.keyword) ? this.fmDraft.perRepo.keyword : []
        };
        // D-F: validate + parse the generic rows into the SAME patch.
        const seen = new Set();
        for (const row of this.fmDraft.extras) {
          const key = (row.key || '').trim();
          if (!key) {
            this.fmExtraError = this.translate('okf.fm.errKeyRequired', 'Every field needs a name.');
            return;
          }
          if (seen.has(key)) {
            this.fmExtraError = this.translate('okf.fm.errKeyDuplicate', `Field name "${key}" is used twice.`);
            return;
          }
          if (['type', 'title', 'labels', 'description', 'frontmatter'].includes(key)) {
            this.fmExtraError = this.translate('okf.fm.errKeyCurated', `"${key}" is a reserved field name.`);
            return;
          }
          seen.add(key);
          const parsedRow = this.parseExtraValue(row);
          if (!parsedRow.ok) {
            this.fmExtraError = `${key}: ${this.translate(parsedRow.error, 'Invalid value')}`;
            return;
          }
          patch[key] = parsedRow.value;
        }
        // Removals (RFC 7386): a null patch value deletes the key server-side.
        // `frontmatter` is now a curated sub-key — never an extra.
        const fm = this.parsedFm || {};
        const removals = Object.keys(fm)
          .filter((k) => !['type', 'title', 'labels', 'description', 'frontmatter'].includes(k))
          .filter((k) => !(k in patch));
        if (removals.length) {
          if (!FM_NULL_DELETE_LIVE) {
            this.fmExtraError = this.translate(
              'okf.fm.errRemovalPending',
              'Removing fields needs the merge-delete server contract (landing shortly).'
            );
            return;
          }
          for (const k of removals) patch[k] = null;
        }
        // {frontmatter} PATCH mode: the server merges onto the STORED fm —
        // no snapshot round-trip, no clobber of concurrent edits.
        await conceptService.update(this.repoId, this.loadedConceptId, patch);
        // Story 1.7: write-through to the repo doc field (canonical store
        // the retriever + publish gate read). Best-effort: if the repo
        // PATCH fails, the concept PATCH already landed — the curator sees
        // a non-fatal error and can retry. We only do this for the index
        // concept (the per-repo tags only make sense on the index).
        if (this.loadedConceptId === 'index') {
          try {
            await patchRepoFrontmatter(this.repoId, patch.frontmatter);
          } catch (repoErr) {
            this.perRepoError =
              (repoErr && repoErr.message) ||
              this.translate('okf.fm.perRepoRepoErr', 'Saved locally; the repo doc field write failed — retry.');
          }
          // #2240 — this dialog bypasses the two-write action (it saves the
          // concept YAML + the doc field in its own order), so it MUST
          // refresh the shared frontmatter state afterwards: the mounted
          // chip panels re-read the doc field and stop showing stale tags.
          if (this.$store && this.$store.state && this.$store.state.okf) {
            this.$store.dispatch('okf/loadFrontmatterShape', { repoId: this.repoId });
          }
        }
        // Mirror the merge locally so the source pane never diverges (null
        // keys drop out of the mirror too).
        const parsed = this.parseMarkdown(this.markdown);
        const body = parsed ? parsed.content : this.markdown;
        const mergedFm = { ...(parsed ? parsed.data : {}), ...patch };
        for (const k of Object.keys(mergedFm)) {
          if (mergedFm[k] === null) delete mergedFm[k];
        }
        const next = this.stringifyMarkdown(body, mergedFm);
        this.loadedFm = JSON.parse(JSON.stringify(mergedFm)); // the new snapshot
        this.onEdit(next);
        this.savedMarkdown = next; // fm edits don't dirty the body editor
        this.fmSaved = true;
        this.$emit('saved', { conceptId: this.loadedConceptId, result: { ok: true } });
      } catch (err) {
        // The 400 VALIDATION_ERROR details array IS the validation surface.
        const details = err && err.data && Array.isArray(err.data.details) ? err.data.details : null;
        this.fmError = details
          ? details.join(' · ')
          : err && err.message
            ? err.message
            : this.translate('okf.fm.saveFailed', 'Frontmatter save failed');
      } finally {
        this.fmBusy = false;
      }
    },
    parseMarkdown(md) {
      try {
        // The safe wrapper, not gray-matter directly: a document whose
        // front matter declares the JavaScript engine would be eval()'d
        // (CVE-2026-78847) — in the steward's browser, with the session.
        // Imported at the top (#2008 finding 13).
        return safeMatter(md || '');
      } catch {
        return null; // malformed fm — fall back to the full-markdown PATCH
      }
    },
    fmEqual(a, b) {
      const ka = Object.keys(a);
      const kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      return ka.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
    }
  }
};
</script>

<style scoped>
.okf-ce {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
  min-width: 0;
  min-height: 0;
}
/* #2242 follow-up — inside a BOUNDED center pane (.okf-re__center scrolls
   in the wizard embeds) flex children SHRINK to fit before the container
   scrolls. The markdown editor's box shrank and its own overflow:hidden
   clipped the preview pane: the toolbar stayed visible, the markdown
   vanished, and the PII panel appeared right below the toolbar. Every
   stacked block refuses to shrink — the container scrolls instead. */
.okf-ce > * {
  flex-shrink: 0;
}
.okf-ce__toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-md);
}
.okf-ce__view-toggle {
  display: inline-flex;
  gap: var(--space-xs);
}
.okf-ce__path {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.okf-ce__save-status {
  margin-left: auto;
  font-size: var(--text-xs);
  color: var(--muted);
  white-space: nowrap;
}
.okf-ce__save-status--dirty {
  color: var(--warning);
}
/* THE CONCEPT-DOCUMENT CEILING — the live advisory (the plan's §8). Token-
   based like every other rule in this file: the pill carries its own variant
   colour, so only the layout lives here. */
.okf-ce__ceiling {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  margin-top: var(--space-xs);
  flex-wrap: wrap;
}
.okf-ce__ceiling-note {
  font-size: var(--text-xs);
  color: var(--warning);
}
.okf-ce__fm {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-sm) var(--space-md);
  margin-bottom: var(--space-md);
  background: var(--bg);
}
.okf-ce__fm-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
}
.okf-ce__fm-repo-tags {
  margin: var(--space-xs) 0 0;
  color: var(--muted);
  font-size: var(--text-xs);
}
.okf-ce__fm-term {
  display: inline-flex;
  align-items: center;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--fg);
}
.okf-ce__fm-rows {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs) var(--space-lg);
  margin: var(--space-sm) 0 0;
}
.okf-ce__fm-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-xs);
}
.okf-ce__fm-row dt {
  color: var(--muted);
  font-size: var(--text-xs);
}
.okf-ce__fm-row dd {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--fg);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-ce__fm-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-sm) var(--space-md);
}
.okf-ce__fm-error {
  margin: var(--space-sm) 0 0;
  color: var(--danger);
  font-size: var(--text-sm);
}
.okf-ce__fm-saved {
  margin: var(--space-sm) 0 0;
  color: var(--success);
  font-size: var(--text-sm);
}
.okf-ce__fm-actions {
  margin-top: var(--space-sm);
}
.okf-ce__fm-fullhint {
  margin: var(--space-sm) 0 0;
  color: var(--muted);
  font-size: var(--text-xs);
}
.okf-ce__fm-extra {
  display: flex;
  align-items: flex-start;
  gap: var(--space-xs);
  margin-top: var(--space-sm);
}
.okf-ce__fm-extra-key {
  flex: 0 0 160px;
  font-family: var(--font-mono);
}
.okf-ce__fm-extra-kind {
  flex: 0 0 120px;
}
.okf-ce__fm-extra-check {
  margin-top: var(--space-sm);
}
.okf-ce__fm-extra-value {
  flex: 1 1 auto;
  min-width: 0;
}
.okf-ce__fm-extra-value--json {
  font-family: var(--font-mono);
}
/* Story 1.7: per-repo frontmatter section in the dialog */
.okf-ce__fm-perrepo {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
  padding: var(--space-md);
  margin-top: var(--space-md);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md, 4px);
  background: var(--surface);
}
.okf-ce__fm-perrepo-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
}
.okf-ce__fm-perrepo-hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
.okf-ce__fm-perrepo-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs, 4px);
}
.okf-ce__fm-perrepo-field-count {
  color: var(--muted-soft);
  font-weight: 400;
}
.okf-ce__fm-perrepo-textarea {
  width: 100%;
  min-height: 80px;
  padding: var(--space-xs, 8px);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 3px);
  background: var(--bg);
  color: var(--fg);
  resize: vertical;
  line-height: 1.5;
}
.okf-ce__fm-perrepo-textarea:focus {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
  border-color: transparent;
}
.okf-ce__fm-perrepo-hint-inline {
  margin: var(--space-xs, 4px) 0 0;
  font-size: var(--text-xs);
  color: var(--muted-soft);
}
.okf-ce__loading,
.okf-ce__error {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  color: var(--muted);
  padding: var(--space-lg) 0;
  margin: 0;
}
/* LOAD PROGRESS (2026-09-13): staged bar under the loading label */
.okf-ce__loading {
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-sm);
}
.okf-ce__loading-row {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}
.okf-ce__error {
  color: var(--danger);
}
</style>
