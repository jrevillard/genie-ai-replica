<!--
  OkfStudioWizard.vue — 10-step wizard shell (Story 3-4).

  Steps (per okf-studio-ux-design-2026-08-13.md):
    0  Entry/metadata
    1  Choose workflow   (Crawl | Documents | Manual | Clone 4th card)
    2  Input (variant)
    3  Produce
    4  Label Onboard
    5  Curate
    6  Validate
    7  Auto-correct
    8  Review
    9  Publish

  Step-lock rule:
    locked = i > (draft?.studio_step ?? 0)
    every step AFTER the saved step is locked, every step UP TO AND INCLUDING
    is unlocked — back-nav non-destructive. This matches lockedIndices()
    below ("for (let i = saved + 1; i < 10; i++)"). The formula here used to be
    written inverted, which is what made a NEW repo's studio_step: 9 (StudioTab
    onCreate) read as "steps 1-9 locked, so land on 10" — the opposite of what
    it does. Do not re-derive this from the comment; lockedIndices is the truth.

  Narrative cards (rule 8) mount via OkfNarrative pinned above each step body.
  Context rail (right) shows name + subject + trust_tier pill + stale badge +
  provenance source count + clone badge.

  This shell ships step bodies as small composable components; Step 5 (curator)
  and Step 6 (validation) are wired in Phase 6.
-->
<template>
  <div class="okf-wizard" role="region" :aria-label="translate('okf.wizard.label', 'OKF Studio wizard')">
    <aside class="okf-wizard__rail okf-wizard__rail--left" aria-label="Steps">
      <DsStepper
        :steps="stepConfig"
        :model-value="activeStep"
        :locked="lockedIndices"
        :allow-jump-back="true"
        orientation="vertical"
        size="md"
        @update:model-value="onStepClick"
      />
    </aside>

    <main class="okf-wizard__center">
      <!-- The repo-scoped degraded-draft notice (#1056): THIS repository
           answered 404 REPO_NOT_FOUND — it is gone (deleted, soft-deleted,
           or out of the caller's scope), so its draft cannot be stored
           server-side. The session-wide latch (the endpoint missing
           altogether) has its own tab-level notice; this one names the
           repo the curator is actually editing. -->
      <p v-if="repoGone" class="okf-wizard__draft-gone" role="status" data-test-id="wizard-draft-gone">
        {{
          translate(
            'okf.studio.draft.repoGone',
            'This repository is no longer available on the server — your changes stay in this browser tab only and are lost if the tab is closed or reloaded.'
          )
        }}
      </p>

      <OkfNarrative :kind="'step' + activeStep" />

      <section class="okf-wizard__step" :aria-label="stepLabel(activeStep)" data-test-id="okf-studio-wizard-step">
        <component
          :is="stepComponents[activeStep]"
          ref="activeStep"
          :key="activeStep"
          v-bind="stepProps"
          @advance="onAdvance"
          @back="onBack"
          @update="onDraftUpdate"
          @gate="onGate"
          @dashboard="$emit('dashboard')"
        />
      </section>

      <footer class="okf-wizard__footer">
        <DsButton variant="ghost" @click="$emit('reset')">
          {{ translate('okf.wizard.exit', 'Back to dashboard') }}
        </DsButton>
        <DsButton variant="secondary" :disabled="activeStep === 0" @click="onBack">
          {{ translate('okf.wizard.back', 'Back') }}
        </DsButton>
        <span class="okf-wizard__step-counter">{{ activeStep + 1 }} / 10</span>
        <DsButton variant="primary" :disabled="!gateOpen || advancing" @click="onAdvance">
          {{
            advancing
              ? translate('okf.wizard.working', 'Working…')
              : activeStep === 9
                ? translate('okf.wizard.finish', 'Open the Editor')
                : translate('okf.wizard.continue', 'Continue')
          }}
        </DsButton>
      </footer>
    </main>

    <aside class="okf-wizard__rail okf-wizard__rail--right" aria-label="Repository context">
      <div class="okf-wizard__context-card">
        <header class="okf-wizard__context-header">{{ translate('okf.wizard.context.title', 'Repository') }}</header>
        <p class="okf-wizard__context-name">
          {{ repoName || translate('okf.wizard.context.untitled', 'Untitled repository') }}
        </p>
        <p class="okf-wizard__context-domain">{{ repoDomain || '—' }}</p>

        <DsStatusTag :variant="statusVariant">{{ statusLabel }}</DsStatusTag>

        <p v-if="repoVersion" class="okf-wizard__context-meta">
          {{ translate('okf.wizard.context.version', 'Version') }}:
          <span>v{{ repoVersion }}</span>
        </p>

        <p class="okf-wizard__context-meta">
          {{ translate('okf.wizard.context.concepts', 'Concepts so far') }}:
          <span>{{ conceptCount }}</span>
        </p>

        <p class="okf-wizard__context-meta">
          {{ translate('okf.wizard.context.sources', 'Sources') }}:
          <span>{{ sourceCountLabel }}</span>
        </p>

        <p v-if="clonedFromLabel" class="okf-wizard__context-clone">
          <DsTag variant="info" :label="clonedFromLabel" />
        </p>
      </div>
    </aside>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import translateMixin from '../../mixins/translateMixin';
import repoOkfService from '../../services/repoOkfService';
import DsStepper from '../ds/Stepper.vue';
import DsButton from '../ds/Button.vue';
import DsStatusTag from '../ds/StatusTag.vue';
import DsTag from '../ds/Tag.vue';
import OkfNarrative from './Narrative.vue';
import OkfStepEntry from './steps/Entry.vue';
import OkfStepChoose from './steps/Choose.vue';
import OkfStepInput from './steps/Input.vue';
import OkfStepProduce from './steps/Produce.vue';
import OkfStepLabel from './steps/LabelOnboard.vue';
import OkfStepCurate from './steps/Curate.vue';
import OkfStepValidate from './steps/Validate.vue';
import OkfStepAutocorrect from './steps/Autocorrect.vue';
import OkfStepReview from './steps/Review.vue';
import OkfStepPublish from './steps/Publish.vue';

// ROUND 23 (review 81258): slug + English fallback live in ONE array — the
// two index-aligned arrays had to be edited in lockstep (four call sites
// zipping them by index; one slip mislabeled a step silently).
// Round 22 (David, live screenshot — the stepper rendered English in every
// locale): the names are i18n leaves (okf.stepNames.<slug>); the label here
// is the English fallback path.
const STEPS = [
  { slug: 'entry', label: 'Entry' },
  { slug: 'choose', label: 'Choose workflow' },
  { slug: 'input', label: 'Input' },
  { slug: 'produce', label: 'Produce' },
  { slug: 'labelOnboard', label: 'Label onboard' },
  { slug: 'curate', label: 'Curate' },
  { slug: 'validate', label: 'Validate' },
  { slug: 'autocorrect', label: 'Auto-correct' },
  { slug: 'review', label: 'Review' },
  { slug: 'secureFinish', label: 'Secure and Finish' }
];

export default {
  name: 'OkfStudioWizard',
  components: {
    DsStepper,
    DsButton,
    DsStatusTag,
    DsTag,
    OkfNarrative,
    OkfStepEntry,
    OkfStepChoose,
    OkfStepInput,
    OkfStepProduce,
    OkfStepLabel,
    OkfStepCurate,
    OkfStepValidate,
    OkfStepAutocorrect,
    OkfStepReview,
    OkfStepPublish
  },
  mixins: [translateMixin],
  props: {
    draft: { type: Object, default: null }
  },
  emits: ['reset', 'step-change', 'update-draft', 'finish', 'dashboard'],
  data() {
    return {
      activeStep: 0,
      // A2 gate contract: the ACTIVE step owns the Continue. A step that
      // emits no gate event (the not-yet-wired panels) defaults to open.
      gateOpen: true,
      advancing: false,
      // #1056: this repository answered 404 REPO_NOT_FOUND on a draft
      // save — it is gone (deleted / soft-deleted / out of scope), so its
      // draft cannot be stored server-side. Component-scoped on purpose:
      // it belongs to the repo this wizard edits, and it must not leak to
      // the session (one gone repo must never silence another repo's
      // saves behind a version-mismatch notice).
      repoGone: false
    };
  },
  computed: {
    ...mapGetters('okf', ['isExpert', 'repoById']),
    // Round 22: translated step names — this was data built from the
    // hardcoded English STEP_LABELS, so the stepper rendered English in
    // every locale (the live screenshot).
    stepConfig() {
      return STEPS.map((step, idx) => ({
        value: String(idx),
        label: `${idx + 1}. ${this.translate(`okf.stepNames.${step.slug}`, step.label)}`
      }));
    },
    // A5 context rail: the REAL repo doc is the source of truth — never a
    // phantom draft shape. Falls back to the draft while the repo is not yet
    // created (Entry's create-on-advance).
    repo() {
      return (this.draft && this.draft.repo_id && this.repoById(this.draft.repo_id)) || null;
    },
    repoName() {
      return (this.repo && this.repo.name) || (this.draft && this.draft.name) || '';
    },
    repoDomain() {
      return (this.repo && this.repo.domain) || (this.draft && this.draft.domain) || '';
    },
    repoVersion() {
      return (this.repo && this.repo.version) || null;
    },
    conceptCount() {
      return (this.repo && this.repo.concept_count) || (this.draft && this.draft.concept_count) || 0;
    },
    sourceCountLabel() {
      const sources = (this.repo && this.repo.source_documents) || [];
      return sources.length ? `${sources.length}` : '0';
    },
    clonedFromLabel() {
      const cf = (this.repo && this.repo.cloned_from) || (this.draft && this.draft.cloned_from);
      if (!cf || !cf.repo_id) return null;
      // FIELD BUG (David, 2026-09-30, "Cloned from <uuid> · null"): the
      // backend stores {repo_id, version} only — no name — and an
      // unpublished source carries version null. Resolve the source's NAME
      // from the repo list and omit the version leg when null; the raw
      // repo_id stays as the fallback when the source was deleted.
      const src = this.repoById(cf.repo_id);
      const name = (src && src.name) || cf.name || cf.repo_id;
      // i18n (#80805): RAW-lookup keys — the locale leaves carry the PLAIN
      // {name}/{version} tokens and the .replace() chain fills them.
      return cf.version != null
        ? this.translate('okf.wizard.clonedFrom', 'Cloned from {name} · v{version}')
            .replace('{name}', name)
            .replace('{version}', String(cf.version))
        : this.translate('okf.wizard.clonedFromNoVersion', 'Cloned from {name}').replace('{name}', name);
    },
    // REAL lifecycle state, not the step counter. Missing locale keys fall
    // back to the raw state string (honest over pretty — i18n pass later).
    statusVariant() {
      if (this.repo && this.repo.ingested_at) return 'success';
      if (this.repo && this.repo.lifecycle_state === 'retracted') return 'warning';
      if (this.repo && ['review', 'approve', 'publish'].includes(this.repo.lifecycle_state)) return 'pending';
      return 'info';
    },
    statusLabel() {
      if (!this.repo) return this.translate('okf.wizard.status.draft', 'in progress');
      if (this.repo.ingested_at) return this.translate('okf.wizard.status.published', 'published');
      const state = this.repo.lifecycle_state || 'draft';
      return this.translate(`okf.wizard.state.${state}`, state);
    },
    stepComponents() {
      return [
        OkfStepEntry,
        OkfStepChoose,
        OkfStepInput,
        OkfStepProduce,
        OkfStepLabel,
        OkfStepCurate,
        OkfStepValidate,
        OkfStepAutocorrect,
        OkfStepReview,
        OkfStepPublish
      ];
    },
    stepProps() {
      return { draft: this.draft, expert: this.isExpert };
    },
    lockedIndices() {
      const saved = this.draft?.studio_step || 0;
      const out = [];
      for (let i = saved + 1; i < 10; i++) out.push(i);
      return out;
    }
  },
  watch: {
    'draft.studio_step'(v) {
      if (typeof v === 'number' && v !== this.activeStep) {
        this.activeStep = Math.min(v, 9);
      }
    },
    // The wizard instance outlives a repo switch (the tab renders it
    // without a key), so a repo-scoped verdict must not survive into the
    // next repo: "this repo is gone" says nothing about the next one.
    'draft.repo_id'() {
      this.repoGone = false;
    }
  },
  mounted() {
    if (this.draft && typeof this.draft.studio_step === 'number') {
      this.activeStep = Math.min(this.draft.studio_step, 9);
    }
    // NO source-based step jump here (max-review F14/G2): the old
    // clone/crawl/editor → Curate bump was written for EXTERNAL drafts,
    // which carry their landing step explicitly (crawler-created = 5,
    // editor-opened = 9, both seeded by StudioTab). With wizard-NATIVE
    // crawl/clone flows now setting the same sources at Choose, the bump
    // teleported every remount past Produce mid-conversion. The saved
    // studio_step alone decides the landing step.
  },
  methods: {
    stepLabel(i) {
      const step = STEPS[i];
      return `${i + 1}. ${this.translate(`okf.stepNames.${step.slug}`, step.label)}`;
    },
    onStepClick(idx) {
      if (idx === this.activeStep) return;
      // F9: steps that never emit a gate (Validate, Auto-correct) would
      // inherit the PREVIOUS step's closed gate — a permanent dead Continue.
      // Optimistically open; a gate-emitting step re-emits on mount.
      this.gateOpen = true;
      this.activeStep = idx;
      this.$emit('step-change', idx);
      this.persistDraft();
    },
    // A2 + A3: advance consults the ACTIVE step — its beforeAdvance hook may
    // do async work (Entry's create) and refuse the advance (duplicate name,
    // missing input). The footer's disabled state is the step's own gate.
    activeStepVm() {
      return this.$refs.activeStep || null;
    },
    async onAdvance() {
      if (this.advancing) {
        console.debug('[okf-finish] advance ignored — already advancing');
        return;
      }
      const step = this.activeStepVm();
      if (this.gateOpen === false) {
        // FIELD BUG #1028 breadcrumb: a closed gate makes this click a
        // no-op — the button should be disabled, not silent.
        console.debug('[okf-finish] advance refused — gate closed at step', this.activeStep);
        return;
      }
      if (step && typeof step.beforeAdvance === 'function') {
        this.advancing = true;
        let ok;
        try {
          ok = (await step.beforeAdvance()) !== false;
        } catch (err) {
          // #1028: the old bare catch swallowed the reason — log it.
          console.debug('[okf-finish] beforeAdvance threw at step', this.activeStep, err && err.message);
          ok = false;
        }
        this.advancing = false;
        if (!ok) {
          console.debug('[okf-finish] beforeAdvance refused advance at step', this.activeStep);
          return;
        }
      }
      if (this.activeStep < 9) {
        this.gateOpen = true; // F9: same rationale as onStepClick
        this.activeStep += 1;
        this.$emit('step-change', this.activeStep);
        this.persistDraft();
      } else {
        // Amendment A decision (David, 2026-09-27): the lifecycle ritual —
        // submit → approve → publish — lives OUTSIDE the wizard. Finishing
        // hands off to StudioTab, which opens the repo's Editor shell with
        // the Editor sub-tab active. The wizard never publishes.
        this.$emit('finish', { repo_id: this.draft && this.draft.repo_id });
      }
    },
    onBack() {
      if (this.activeStep === 0) return;
      this.activeStep -= 1;
      this.$emit('step-change', this.activeStep);
      this.persistDraft();
    },
    // A1 write-back: a step's selections flow UP to the draft's owner
    // (StudioTab applies them to its own data — the wizard never mutates a
    // prop) and persist immediately; re-entering a step re-seeds its local
    // state from the refreshed draft (the :key remount), so every step is
    // idempotent re-entrant.
    onDraftUpdate(patch) {
      if (!this.draft || !patch) return;
      const merged = { ...this.draft, ...patch };
      this.$emit('update-draft', patch);
      this.persistMerged(merged);
    },
    onGate(open) {
      this.gateOpen = open !== false;
    },
    persistMerged(merged) {
      const step = this.activeStep;
      // PRE-CREATE DRAFTS ARE IN-MEMORY ONLY (round 17, #80359): the server
      // has no repo to attach a draft to, and the old `repoId: 'pending'`
      // alias PUT /okf/repos/pending/draft on every keystroke — which 404s,
      // maps to NOT_READY, and armed draftsUnavailable against a perfectly
      // healthy backend. The store still keeps the draft under 'pending'
      // (same alias saveDraft uses), so resume works; only the server write
      // waits for a real repo_id.
      if (merged.repo_id) {
        if (this.repoGone) {
          // The repo is gone — a further PUT would 404 again. Keep the
          // draft in the browser (the same local write owner the pre-create
          // wizard uses) and stop the doomed writes.
          this.$store.dispatch('okf/setDraftLocal', {
            repoId: merged.repo_id,
            draft: {
              ...merged,
              studio_step: step,
              updated_at: Date.now()
            }
          });
          return;
        }
        // The outcome decides what the curator is told: a gone repo gets a
        // repo-scoped notice (#1056), a missing endpoint arms the
        // session-wide latch whose notice the Studio tab renders.
        this.$store
          .dispatch('okf/saveDraft', {
            repoId: merged.repo_id,
            draft: {
              ...merged,
              studio_step: step,
              updated_at: Date.now()
            }
          })
          .then((res) => {
            if (res && res.code === 'REPO_NOT_FOUND') this.repoGone = true;
          });
      } else {
        this.$store.dispatch('okf/setDraftLocal', {
          repoId: 'pending',
          draft: { ...merged, studio_step: step, updated_at: Date.now() }
        });
      }
      // A4 server resume: the cheap okf_repositories.studio_step pointer.
      // Best-effort + silent; skipped for frozen repos (R-C parity — the
      // backend 409s serving repos anyway). G4 (max-review): ONLY when the
      // step actually changed — every PATCH writes an audit row
      // ('Updated repository fields: studio_step'), and one-per-interaction
      // was drowning the Review step's own Action log.
      if (merged.repo_id && step !== this._lastPersistedStep) {
        const repo = this.repo;
        const frozen = repo && (repo.ingested_at || repo.lifecycle_state === 'publish');
        if (!frozen) {
          repoOkfService.saveStudioStep(merged.repo_id, step);
          this._lastPersistedStep = step;
        }
      }
    },
    persistDraft() {
      if (!this.draft) return;
      this.persistMerged({ ...this.draft });
    }
  }
};
</script>

<style scoped>
.okf-wizard {
  display: grid;
  grid-template-columns: 240px 1fr 280px;
  gap: var(--space-md);
  /* LAYOUT FIX (2026-10-08): the embedded editor + wizard footer need
     a taller floor. The previous 600px was set when the step body
     was a single component; the editor's markdown preview + PII
     panel + frontmatter YAML render much taller, and the step
     area (now overflow: auto) needs room to grow before scrolling. */
  min-height: 70vh;
  height: 70vh;
  font-family: var(--font-body);
}
.okf-wizard__rail {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-md);
  /* LAYOUT FIX (2026-10-08): the right rail (repo context card) and
     left rail (stepper) scroll inside the wizard's bounded height
     so neither overflows past the footer. */
  overflow-y: auto;
  min-height: 0;
  /* #2243 — horizontal bleed guard: a long token (a URL, a hash, an
     untitled-repo slug) must wrap INSIDE the 240px/280px rail, never
     paint across the center panel. overflow-wrap only fires on tokens
     that cannot fit, so normal copy is untouched. */
  overflow-x: hidden;
  overflow-wrap: anywhere;
}
.okf-wizard__center {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-md);
  /* LAYOUT FIX (2026-10-08, David): the step area can host a tall
     sub-component (e.g. the embedded editor with its markdown
     preview + PII panel + frontmatter YAML). Without a height cap,
     the step's content overflows the viewport and the wizard
     footer (Back / Continue / step counter) ends up overlapping
     the content visually. The center fills the available height
     (min-height: 0 lets the flex child shrink), the step area
     scrolls inside its box, and the footer stays at the bottom
     with a solid background. */
  min-height: 0;
  overflow: hidden;
}
.okf-wizard__draft-gone {
  margin: 0 0 var(--space-md);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--warning);
  border-radius: var(--radius-sm);
  background: var(--warning-bg);
  color: var(--warning-ink);
  font-size: var(--text-sm);
}

.okf-wizard__step {
  flex: 1 1 auto;
  min-height: 320px;
  max-height: 100%;
  overflow: auto;
}
.okf-wizard__footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  border-top: 1px solid var(--border);
  padding-top: var(--space-md);
  /* LAYOUT FIX (2026-10-08): solid background so the footer doesn't
     bleed into any content that scrolls behind it. */
  background: var(--surface);
  flex: 0 0 auto;
}
.okf-wizard__step-counter {
  color: var(--muted);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}
.okf-wizard__context-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.okf-wizard__context-header {
  font-size: var(--text-xs);
  text-transform: uppercase;
  color: var(--muted);
  letter-spacing: 0.04em;
}
.okf-wizard__context-name {
  margin: 0;
  font-size: var(--text-md);
  font-weight: 600;
}
.okf-wizard__context-domain {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-wizard__context-meta {
  margin: 0;
  display: flex;
  gap: var(--space-xs);
  align-items: center;
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-wizard__context-stale {
  margin: 0;
}
.okf-wizard__context-clone {
  margin: 0;
}
</style>
