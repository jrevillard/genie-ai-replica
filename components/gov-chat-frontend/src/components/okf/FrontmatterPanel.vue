<!--
  FrontmatterPanel.vue — Story 1.7 (2026-10-08, simplified) per-repo
  frontmatter chip editor. Used by BOTH the wizard Curate step (as the
  "Tags" sub-card) AND the editor's right meta pane (as a "Repo
  frontmatter" section). One component = one source of truth for the
  per-repo frontmatter UX.

  Model (per David, 2026-10-08):
    - The tags ARE the frontmatter. The curator edits them either here
      (chip UI — add / remove / refresh-suggest from LLM) or directly in
      the index.md YAML center pane. The two views share the same data.
    - No "approve" state. Every value in the frontmatter counts. The
      publish gate reads the frontmatter shape (≥3 topic, ≥1 forbidden)
      directly from the doc field; it does not require a per-row
      approved_at stamp.
    - "Refresh suggestions" → call the LLM, REPLACE the local view with
      the LLM-proposed set. The curator can re-add or remove as they
      refine.
    - "Save tags" → write the current chip set to BOTH the index.md
      YAML (concept PATCH) and the repo doc field (repo PATCH). The
      YAML is the curator-facing view; the doc field is the canonical
      store the retriever + publish gate read.

  Storage target: okf_repositories.frontmatter (Story 1.7, supersedes
  the Story 1.6 dedicated collection). The two-write path is in
  `okf.js:saveFrontmatter`. The server's existing
  `writeFrontmatterToRepoDoc` accepts the same shape; the publish gate
  in `lifecycle-service.js` reads the topic + forbidden counts and
  ignores the absent `_approved` list.

  Props:
    repoId       — the OKF repo (required)
    readOnly     — disable edits + CTAs
    showTitle    — render the heading; default true
    compact      — single-line tag chips, smaller padding

  Events:
    - saved:      — emitted after a successful two-write save
    - error:      — emitted with {phase, error} for parents
    - flush-before-save: emitted BEFORE save so the parent can flush
                   any debounced autosave that would otherwise race
                   the write (the embedded concept editor's 1.5s
                   debounce)
-->
<template>
  <section class="okf-fmp" :class="{ 'is-compact': compact }">
    <header v-if="showTitle" class="okf-fmp__header">
      <h3 class="okf-fmp__title">
        {{ translate('okf.frontmatter.title', 'Frontmatter tags — what this repo is about') }}
      </h3>
      <!-- #932 step-1 (operator ruling): the edit-to-drain window is never
           silent. These tags are edited AFTER the last drain — the serving
           chunks still carry the previous version's labels until the next
           ingest applies them. -->
      <DsPill
        v-if="labelsStale"
        variant="warning"
        class="okf-fmp__stale"
        :title="translate('okf.frontmatter.labelsStale', 'Labels stale — re-ingest to apply')"
      >
        {{ translate('okf.frontmatter.labelsStale', 'Labels stale — re-ingest to apply') }}
      </DsPill>
      <DsButton variant="ghost" small :disabled="suggesting || readOnly" @click="onSuggestTags">
        {{
          suggesting
            ? translate('okf.frontmatter.suggesting', 'Curating…')
            : translate('okf.frontmatter.refresh', 'Refresh suggestions')
        }}
      </DsButton>
    </header>
    <!-- UX-4 (#1514): the suggest job is one long LLM call — the bar is
         indeterminate on purpose; the elapsed ticker is the "alive" signal. -->
    <div v-if="suggesting" class="okf-fmp__suggest-progress">
      <DsProgress :value="1" :max="1" indeterminate variant="accent" size="sm" :aria-label="suggestProgressLabel" />
      <span class="okf-fmp__suggest-elapsed">{{ suggestProgressLabel }}</span>
    </div>
    <p v-if="!compact" class="okf-fmp__help">
      {{
        translate(
          'okf.frontmatter.help',
          'Tags describe what this repo contains and — equally important — what it does NOT contain (the forbidden list). They decide which queries route to this repo. Click Refresh to draft from the corpus, or edit the chips below. Publish requires ≥3 topic + ≥1 forbidden.'
        )
      }}
    </p>
    <div class="okf-fmp__fields">
      <div v-for="field in fields" :key="field" class="okf-fmp__field">
        <div class="okf-fmp__field-name">
          {{ fieldLabel(field) }}
          <span class="okf-fmp__field-count">({{ fieldValues(field).length }})</span>
        </div>
        <div class="okf-fmp__values">
          <span
            v-for="(value, idx) in fieldValues(field)"
            :key="`${field}:${value}`"
            class="okf-fmp__tag"
            :class="{ 'okf-fmp__tag--suggested': field === 'forbidden' && isSuggestedForbidden(value) }"
            :title="
              field === 'forbidden' && isSuggestedForbidden(value)
                ? translate('okf.frontmatter.suggestedTag', 'LLM suggestion — remove to dismiss')
                : null
            "
          >
            <button
              v-if="!readOnly"
              class="okf-fmp__tag-remove"
              type="button"
              :aria-label="translate('okf.frontmatter.removeTag', 'Remove tag')"
              :title="translate('okf.frontmatter.removeTag', 'Remove tag')"
              @click="removeValue(field, idx)"
            >
              ×
            </button>
            <span class="okf-fmp__tag-value">{{ value }}</span>
          </span>
          <span v-if="!fieldValues(field).length" class="okf-fmp__empty">
            {{ translate('okf.frontmatter.fieldEmpty', '—') }}
          </span>
        </div>
        <div v-if="!readOnly" class="okf-fmp__add">
          <input
            v-model="addDrafts[field]"
            class="okf-fmp__add-input"
            type="text"
            :placeholder="translate('okf.frontmatter.addPlaceholder', 'Add ' + field)"
            @keydown.enter.prevent="addValue(field)"
          />
          <DsButton
            variant="ghost"
            small
            :disabled="!addDrafts[field] || !addDrafts[field].trim()"
            @click="addValue(field)"
          >
            {{ translate('okf.frontmatter.add', 'Add') }}
          </DsButton>
        </div>
      </div>
    </div>
    <p v-if="suggestionError" class="okf-fmp__error">{{ suggestionError }}</p>
    <!-- 1-8g-m: what the suggestion was drawn from, and what was dropped
    from it. Both were invisible before, which is how a sample of 20 of 999
    concepts (missing 4 of 7 subject areas) read as "the LLM decided this
    repo isn't about religion". -->
    <p v-if="suggestionCoverage" class="okf-fmp__coverage">
      {{
        translate(
          'okf.frontmatter.suggestCoverage',
          'Derived from {sampled} of {total} concepts across {labels} knowledge-hierarchy labels.'
        )
          .replace('{sampled}', String(suggestionCoverage.concepts_sampled))
          .replace('{total}', String(suggestionCoverage.concepts_total))
          .replace('{labels}', String(suggestionCoverage.label_count))
      }}
    </p>
    <ul v-if="suggestionRejected.length" class="okf-fmp__rejected">
      <li v-for="r in suggestionRejected" :key="r.value">
        <strong>{{ r.value }}</strong> — {{ r.reason }}
      </li>
    </ul>
    <p v-if="error" class="okf-fmp__error">{{ error }}</p>
    <footer v-if="!readOnly" class="okf-fmp__footer">
      <DsButton variant="primary" small :disabled="!canSave || saving" @click="onSave">
        {{ saving ? translate('okf.frontmatter.saving', 'Saving…') : translate('okf.frontmatter.save', 'Save tags') }}
      </DsButton>
      <span v-if="savedAt" class="okf-fmp__saved">
        {{ translate('okf.frontmatter.saved', 'Saved') }}
        <span class="okf-fmp__saved-time">{{ formatSavedAt(savedAt) }}</span>
      </span>
    </footer>
  </section>
</template>

<script>
import { mapActions } from 'vuex';
import translateMixin from '../../mixins/translateMixin';
import DsButton from '../ds/Button.vue';
import DsPill from '../ds/Pill.vue';
import DsProgress from '../ds/Progress.vue';
import { isLabelsStale } from '../../services/okfRepoOps';
import { suggestFrontmatter } from '../../services/frontmatterService';

// Frontmatter shape keys, in display order. The server's
// writeFrontmatterToRepoDoc + lifecycle-service gate read this exact
// shape (see okf-server/services/lifecycle-service.js:625 for the
// topicCount / forbiddenCount read).
const FIELDS = ['topic', 'entity', 'scope', 'forbidden', 'summary', 'keyword'];

// Validation reasons returned by the server, mapped to translated UI labels.
const VALIDATION_REASONS = {
  truncated_sample: ['suggestValidationReasonTruncated', 'sample truncated'],
  validation_budget_exhausted: ['suggestValidationReasonBudget', 'validation time budget exhausted'],
  partial_answer: ['suggestValidationReasonPartial', 'incomplete answer'],
  parse_failed: ['suggestValidationReasonParse', 'unreadable answer'],
  validation_error: ['suggestValidationReasonError', 'validation error'],
  window_too_small: ['suggestValidationReasonWindowTooSmall', 'model window too small for the sample'],
  window_unknown: ['suggestValidationReasonWindowUnknown', 'model context window unknown']
};

// Build an empty shape for the local view.
function emptyShape() {
  return {
    topic: [],
    entity: [],
    scope: '',
    forbidden: [],
    summary: '',
    keyword: []
  };
}

export default {
  name: 'FrontmatterPanel',
  components: { DsButton, DsPill, DsProgress },
  mixins: [translateMixin],
  props: {
    repoId: { type: String, required: true },
    readOnly: { type: Boolean, default: false },
    showTitle: { type: Boolean, default: true },
    compact: { type: Boolean, default: false },
    // Awaitable pre-save flush (round 18, #80479): the host passes a function
    // returning the embedded concept editor's autosave promise; onSave awaits
    // it before reading /index.md. $emit CANNOT carry this — Vue 3's emit
    // discards the handler's return value, which is exactly why the old
    // `flush-before-save` event was a fire-and-forget notification and the
    // flushed PATCH could commit after the panel's own save had already read
    // a stale body. Hosts without a concept editor omit the prop and the
    // notification event still fires.
    flusher: { type: Function, default: null }
  },
  emits: ['saved', 'error', 'flush-before-save'],
  data() {
    return {
      fields: FIELDS,
      // #2240 — `shape` and `savedAt` moved to the STORE (the shared
      // per-repo frontmatter state): this component is one of several
      // mounts rendering the same chips. addDrafts stays local (input
      // drafts only).
      addDrafts: { topic: '', entity: '', scope: '', forbidden: '', summary: '', keyword: '' },
      suggesting: false,
      // UX-4 (#1514): elapsed seconds while the suggest job runs — the honest
      // progress signal for a single long LLM call (see onSuggestTags).
      suggestElapsed: 0,
      suggestionError: null,
      // 1-8g-m — provenance of the current suggestion (see the coverage /
      // rejected notes above the footer).
      suggestionCoverage: null,
      suggestionRejected: [],
      // Forbidden values the LLM proposed (Routing-gate contract,
      // 2026-10-09). A forbidden chip whose value is listed here renders
      // with the suggestion style: accept = leave it and Save, dismiss =
      // click ×. Cleared on load (persisted values are curator-owned).
      suggestedForbidden: [],
      saving: false,
      error: null
    };
  },
  computed: {
    // #2240 — the SHARED state entry (one per repo). A bare test harness
    // without the okf module yields null and the panel falls back to an
    // empty shape — the same guard the labelsStale marker uses.
    fmState() {
      const g = this.$store && this.$store.getters && this.$store.getters['okf/frontmatterState'];
      return typeof g === 'function' ? g(this.repoId) : null;
    },
    // The chip shape — a read-only view of the store entry. Every edit
    // dispatches okf/updateFrontmatterShape; no panel-local copy exists,
    // so two mounts can never disagree about the chips again.
    shape() {
      return (this.fmState && this.fmState.shape) || emptyShape();
    },
    savedAt() {
      return (this.fmState && this.fmState.savedAt) || null;
    },
    // #932 step-1: the edit-to-drain window, made visible. The repo doc
    // comes from the store (upsertRepo keeps it current after lifecycle
    // transitions); a repoId the store has not seen yet — or a mount whose
    // store does not carry the okf module (bare test harnesses) — simply
    // yields null and the marker stays off.
    labelsStale() {
      const repoById = this.$store.getters['okf/repoById'];
      return isLabelsStale(typeof repoById === 'function' ? repoById(this.repoId) : null);
    },
    // UX-4 (#1514): "Curating… {n}s" — the elapsed readout beside the
    // indeterminate bar (a single LLM call has no fractional progress).
    suggestProgressLabel() {
      return this.translate('okf.frontmatter.suggestingElapsed', 'Curating… {s}s').replace(
        '{s}',
        String(this.suggestElapsed)
      );
    },
    canSave() {
      // Save is allowed when the shape has any content. We send the
      // whole shape on every save (the server merges it), so the only
      // disable condition is "totally empty" (would clear the gate).
      const s = this.shape;
      return (
        s.topic.length > 0 ||
        s.entity.length > 0 ||
        s.forbidden.length > 0 ||
        s.keyword.length > 0 ||
        (s.scope && s.scope.trim()) ||
        (s.summary && s.summary.trim())
      );
    }
  },
  watch: {
    repoId: {
      immediate: true,
      handler(id) {
        if (id) this.loadFrontmatter();
      }
    }
  },
  beforeUnmount() {
    // UX-4 (#1514): an unmount mid-suggest must not leak the ticker.
    if (this._suggestTicker) {
      clearInterval(this._suggestTicker);
      this._suggestTicker = null;
    }
  },
  methods: {
    ...mapActions('okf', ['saveFrontmatter', 'loadFrontmatterShape', 'updateFrontmatterShape']),
    fieldLabel(field) {
      return this.translate(`okf.frontmatter.field.${field}`, field);
    },
    fieldValues(field) {
      if (field === 'scope' || field === 'summary') {
        return this.shape[field] ? [this.shape[field]] : [];
      }
      return Array.isArray(this.shape[field]) ? this.shape[field] : [];
    },
    isSuggestedForbidden(value) {
      return this.suggestedForbidden.indexOf(value) !== -1;
    },
    // #2240 — the load goes through the store: the shape it produces is
    // the SHARED entry every mount renders. The row flattening moved into
    // okf/loadFrontmatterShape so no two loaders can diverge.
    async loadFrontmatter() {
      this.error = null;
      try {
        await this.loadFrontmatterShape({ repoId: this.repoId });
        // Persisted values are curator-owned — nothing is a pending
        // suggestion after a load.
        this.suggestedForbidden = [];
      } catch (e) {
        this.error = (e && e.message) || 'Failed to load frontmatter.';
        this.$emit('error', { phase: 'load', error: e });
      }
    },
    addValue(field) {
      const raw = (this.addDrafts[field] || '').trim();
      if (!raw) return;
      const cur = this.shape;
      let next;
      if (field === 'scope' || field === 'summary') {
        next = { ...cur, [field]: raw };
      } else {
        if (cur[field].some((v) => v.toLowerCase() === raw.toLowerCase())) return;
        next = { ...cur, [field]: [...cur[field], raw] };
      }
      // #2240 — the edit lands in the SHARED state, not panel-local.
      this.updateFrontmatterShape({ repoId: this.repoId, shape: next });
      this.suggestionError = null;
      this.addDrafts[field] = '';
    },
    removeValue(field, idx) {
      const cur = this.shape;
      let next;
      if (field === 'scope' || field === 'summary') {
        next = { ...cur, [field]: '' };
      } else {
        const removed = cur[field][idx];
        next = { ...cur, [field]: cur[field].filter((_, i) => i !== idx) };
        // Dismissing a suggested forbidden chip clears its suggestion
        // state — re-adding the same value by hand renders it as a
        // curator-owned chip, not an LLM proposal.
        if (field === 'forbidden' && removed) {
          this.suggestedForbidden = this.suggestedForbidden.filter((v) => v !== removed);
        }
      }
      this.updateFrontmatterShape({ repoId: this.repoId, shape: next });
      this.suggestionError = null;
    },
    // UX-4 (#1514): the suggest job is ONE sampled LLM call server-side
    // (202 + poll inside the service) — there is no fractional progress to
    // show honestly, so the bar is indeterminate and the elapsed ticker is
    // what tells the curator the run is alive on a large repo (thinking
    // models get minutes, not seconds). One stop helper; the run's finally
    // and the unmount both call it.
    _stopSuggestTicker() {
      if (this._suggestTicker) {
        clearInterval(this._suggestTicker);
        this._suggestTicker = null;
      }
    },
    async onSuggestTags() {
      this.suggesting = true;
      this.suggestionError = null;
      this.suggestionCoverage = null;
      this.suggestionRejected = [];
      const startedAt = Date.now();
      this.suggestElapsed = 0;
      this._stopSuggestTicker();
      this._suggestTicker = setInterval(() => {
        this.suggestElapsed = Math.round((Date.now() - startedAt) / 1000);
      }, 1000);
      try {
        const res = await suggestFrontmatter(this.repoId);
        const suggested = (res && res.suggested) || null;
        if (!suggested) {
          this.suggestionError = this.translate(
            'okf.frontmatter.suggestEmpty',
            'The LLM returned no tags. Try again after the corpus grows.'
          );
          return;
        }
        // REPLACE the shared view with the LLM-suggested set (per
        // 2026-10-08 directive — the curator can re-add or remove).
        // #2240: dispatched into the store so every mount sees it.
        this.updateFrontmatterShape({
          repoId: this.repoId,
          shape: {
            topic: Array.isArray(suggested.topic) ? suggested.topic.slice() : [],
            entity: Array.isArray(suggested.entity) ? suggested.entity.slice() : [],
            scope: typeof suggested.scope === 'string' ? suggested.scope : '',
            forbidden: Array.isArray(suggested.forbidden) ? suggested.forbidden.slice() : [],
            summary: typeof suggested.summary === 'string' ? suggested.summary : '',
            keyword: Array.isArray(suggested.keyword) ? suggested.keyword.slice() : []
          }
        });
        // Routing-gate contract (2026-10-09): the suggested forbidden set
        // arrives flagged ({value, suggested: true}) — track which chips
        // are LLM proposals so they render as accept (keep + Save) /
        // dismiss (×) suggestions. Older servers return only the plain
        // array, in which case every value it carries IS a suggestion.
        const flagged = Array.isArray(suggested.forbidden_suggestions)
          ? suggested.forbidden_suggestions.map((s) => (s && s.value) || null).filter(Boolean)
          : [];
        this.suggestedForbidden = flagged.length
          ? flagged
          : Array.isArray(suggested.forbidden)
            ? suggested.forbidden.slice()
            : [];
        // 1-8g-m — surface what the suggestion was derived from and what
        // the server's corpus guard removed, so nothing disappears silently.
        this.suggestionCoverage = suggested.coverage || null;
        this.suggestionRejected = Array.isArray(suggested.forbidden_rejected) ? suggested.forbidden_rejected : [];
        const validation = res && res.validation;
        const unvalidated = validation && Array.isArray(validation.unvalidated) ? validation.unvalidated : [];
        if (validation && (validation.validated === false || unvalidated.length)) {
          const inconsistencies = Array.isArray(validation.inconsistencies) ? validation.inconsistencies : [];
          const reasonLabel = (reason) => {
            const mapped = VALIDATION_REASONS[reason];
            if (!mapped) return String(reason);
            return this.translate(`okf.frontmatter.${mapped[0]}`, mapped[1]);
          };
          const issues = [...inconsistencies, ...unvalidated]
            .map((entry) => {
              if (!entry) return null;
              if (entry.tag) {
                return entry.reason ? `${entry.tag} (${reasonLabel(entry.reason)})` : String(entry.tag);
              }
              if (entry.reason) {
                const label = reasonLabel(entry.reason);
                if (entry.skipped_tags) {
                  const skipped = this.translate('okf.frontmatter.suggestValidationSkipped', '{count} tags skipped', {
                    count: entry.skipped_tags
                  });
                  return `${label} (${skipped})`;
                }
                return label;
              }
              return null;
            })
            .filter(Boolean);
          const detail = validation.validation_error ? String(validation.validation_error) : '';
          this.suggestionError =
            this.translate(
              'okf.frontmatter.suggestValidationIssues',
              'Validation flagged issues in the suggested tags — review them before saving.'
            ) +
            (issues.length ? ` ${issues.join(', ')}` : '') +
            (detail ? ` (${detail})` : '');
        }
      } catch (e) {
        this.suggestionError =
          (e && e.response && e.response.data && e.response.data.message) || (e && e.message) || 'Suggest failed.';
        this.$emit('error', { phase: 'suggest', error: e });
      } finally {
        this.suggesting = false;
        this._stopSuggestTicker();
      }
    },
    async onSave() {
      if (!this.canSave) return;
      // Race-condition guard: flush any debounced autosave BEFORE the
      // two-write save reads /index.md. With the `flusher` prop the host
      // returns the editor's autosave promise and we AWAIT it (round 18,
      // #80479) — the flushed PATCH commits first. Without a flusher the
      // legacy notification event still fires (best-effort, no ordering).
      if (this.flusher) await this.flusher();
      else this.$emit('flush-before-save');
      this.saving = true;
      this.error = null;
      try {
        const res = await this.saveFrontmatter({ repoId: this.repoId, shape: this.shape });
        if (!res || !res.ok) {
          const step = (res && res.step) || 'unknown';
          const code = (res && res.code) || 'SAVE_FAILED';
          this.error = this.translate(
            'okf.frontmatter.errorWithStep',
            `Save failed at step "${step}" (${code}) — retry.`
          );
          this.$emit('error', { phase: 'patch', error: res });
          return;
        }
        this.suggestionError = null;
        this.$emit('saved', res);
        // #2240 — the store already stamped savedAt + dirty:false on the
        // shared entry; this reload adopts the server's normalized shape
        // (the write-boundary dedup) into it.
        await this.loadFrontmatterShape({ repoId: this.repoId });
      } catch (e) {
        const r = e && e.response && e.response.data;
        const msg = (r && (r.message || r.error || (r.error && r.error.message))) || (e && e.message) || 'Save failed.';
        this.error = typeof msg === 'string' ? msg : JSON.stringify(msg);
        this.$emit('error', { phase: 'patch', error: e });
      } finally {
        this.saving = false;
      }
    },
    formatSavedAt(d) {
      if (!d) return '';
      try {
        return d.toLocaleTimeString();
      } catch {
        return '';
      }
    }
  }
};
</script>

<style scoped>
.okf-fmp {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
  padding: var(--space-md);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--surface);
}
.okf-fmp__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-sm);
}
.okf-fmp__title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
}
/* #932: the stale marker sits between title and actions; shrink+wrap keeps
   the narrow wizard Curate column from pushing the Refresh button out. */
.okf-fmp__stale {
  flex: 0 1 auto;
  min-width: 0;
  white-space: nowrap;
}
/* UX-4 (#1514): the suggest progress row — bar and elapsed readout. */
.okf-fmp__suggest-progress {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  margin: var(--space-xs) 0 0;
}
.okf-fmp__suggest-progress :deep(.ds-progress) {
  flex: 1;
  min-width: 0;
}
.okf-fmp__suggest-elapsed {
  flex: 0 0 auto;
  font-size: var(--text-xs);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.okf-fmp__help {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
.okf-fmp__fields {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
}
.okf-fmp__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-fmp__field-name {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--muted);
}
.okf-fmp__field-count {
  color: var(--muted-soft);
  font-weight: 400;
}
.okf-fmp__values {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
}
.okf-fmp__tag {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  padding: 2px var(--space-xs);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  border: 1px solid var(--border);
  background: var(--bg);
}
.okf-fmp__tag-value {
  color: var(--fg);
}
/* LLM-proposed forbidden chip (accept/dismiss suggestion): dashed accent
   border + muted accent fill — DS tokens only, distinct from the solid
   curator-owned chip. Accept = leave it and Save; dismiss = click ×. */
.okf-fmp__tag--suggested {
  border-style: dashed;
  border-color: var(--accent, var(--border));
  background: var(--accent-muted, var(--bg));
}
.okf-fmp__tag-remove {
  appearance: none;
  background: transparent;
  border: 0;
  cursor: pointer;
  font-size: var(--text-xs);
  color: var(--muted-soft);
  padding: 0 2px;
}
.okf-fmp__empty {
  color: var(--muted-soft);
  font-size: var(--text-xs);
}
.okf-fmp__add {
  display: flex;
  gap: var(--space-xs);
}
.okf-fmp__add-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 2px var(--space-xs);
  font-size: var(--text-xs);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.okf-fmp__error {
  margin: 0;
  color: var(--danger, currentColor);
  font-size: var(--text-xs);
}
/* 1-8g-m — suggestion provenance: what it was derived from, and what the
   corpus guard removed. Deliberately quieter than an error. */
.okf-fmp__coverage {
  margin: 0;
  color: var(--muted-soft, currentColor);
  font-size: var(--text-xs);
}
.okf-fmp__rejected {
  margin: 0;
  padding-left: var(--space-md);
  color: var(--muted-soft, currentColor);
  font-size: var(--text-xs);
}
.okf-fmp__footer {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  flex-wrap: wrap;
}
.okf-fmp__saved {
  color: var(--success, currentColor);
  font-size: var(--text-xs);
}
.okf-fmp__saved-time {
  color: var(--muted-soft);
  margin-left: var(--space-xs);
}
.okf-fmp.is-compact {
  padding: var(--space-sm);
  gap: var(--space-sm);
}
.okf-fmp.is-compact .okf-fmp__title {
  font-size: var(--text-xs);
}
</style>
