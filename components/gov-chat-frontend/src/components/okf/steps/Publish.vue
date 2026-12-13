<!--
  OkfStepPublish.vue — Step 10: SECURE AND FINISH (3.10 T5, decision D4,
  extended 2026-10-17). The wizard NEVER publishes — "KEEP PUBLISHING OUT OF
  THE WIZARD. I MEANT IT." Submit → approve → publish lives ONLY in the
  dashboard and the editor. This step is the readiness summary, the ACCESS
  CONTROL configuration (Story 6-1c — wizard/editor parity rule), and the
  explicit handoff to those surfaces ("Open the Editor" in the wizard
  footer; "Open the Dashboard" here).

  Access control here is CONFIGURATION, not a lifecycle transition — the
  restriction toggle and grants write `acl.restricted` / Keycloak scopes
  and never move lifecycle_state, so mounting them in the wizard respects
  D4 exactly like the Curate frontmatter editing does.

  Live counts come from the /metrics payload (max-review F1: repo docs
  carry no concept_count — only conformance-service computes one). A
  serving (frozen) repo is a READ-ONLY SUMMARY (decision #11): the gate
  opens so the steward can reach the Editor — never a dead button.

  Story 1.7 (2026-10-08, supersedes the Story 1.6 panel mount): the
  per-repo frontmatter lives in the OKF repo's index.md YAML
  frontmatter block, in the editor's center pane (the same place
  the curator edits every other concept's per-file frontmatter).
  Publish stays disabled until ≥3 topic tags AND ≥1 forbidden tag
  are approved, all saved into the index.md YAML. The lifecycle
  service's publish hook reads `okf_repositories.frontmatter` and
  refuses the transition with 409 FRONTMATTER_REQUIRED on failure.
  The wizard's gate here is a client-side mirror of the same rule
  (defense in depth; the server is the authority).
-->
<template>
  <div class="okf-step">
    <h3 class="okf-step__title">{{ translate('okf.steps.publish.title', 'Secure and Finish') }}</h3>
    <p class="okf-step__hint">
      {{
        translate(
          'okf.steps.publish.hint',
          'This repository is ready for review. Publishing never happens here — the lifecycle runs on the dashboard and in the editor, one button at a time.'
        )
      }}
    </p>
    <div class="okf-step__checklist">
      <DsStatusTag :variant="checklistVariants.name">{{
        translate('okf.steps.publish.nameOk', 'Repository name set')
      }}</DsStatusTag>
      <DsStatusTag :variant="checklistVariants.topics">{{ topicsLabel }}</DsStatusTag>
      <DsStatusTag :variant="checklistVariants.labels">{{
        translate('okf.steps.publish.labelsOk', 'Labels assigned')
      }}</DsStatusTag>
      <DsStatusTag :variant="checklistVariants.frontmatter">{{ frontmatterLabel }}</DsStatusTag>
    </div>
    <p class="okf-step__ritual">{{ lifecycleRitual }}</p>
    <!-- Story 6-1c (2026-10-17): SECURE — the wizard/editor parity rule.
         Restriction + grants are configuration (acl.restricted / Keycloak
         scopes), never a lifecycle transition, so the D4 "no publishing in
         the wizard" rule is respected the same way Curate's frontmatter
         editing respects it. New repos default OPEN; restriction is
         opt-in here, before the handoff. -->
    <div v-if="repoId" class="okf-step__access">
      <OkfAccessPanel :repo-id="repoId" />
    </div>
    <div class="okf-step__handoff">
      <DsButton variant="secondary" small @click="$emit('dashboard')">
        {{ translate('okf.steps.publish.openDashboard', 'Open the Dashboard') }}
      </DsButton>
      <DsInfoTip :text="handoffTip" />
    </div>
    <!-- Story 1-8 (2026-10-08): read-only head status + the Testing Lab.
         Publishing builds the vectorized head from the tags; this card tells
         the curator what exists, and the Lab (view/test only here — the
         wizard never mutates, D4) runs the same routing simulation as the
         dashboard/editor entry points. -->
    <!-- #2663 — the notice is its OWN full-width block ABOVE the CTA row:
         the #2628 inline flex span rendered one word per line in the narrow
         wizard panel. Red, because it is a warning; the visible lead stays
         short and the enumeration rides the CTA's info tip. -->
    <div v-if="repo" class="okf-step__lab-ro-notice">
      {{
        translate(
          'okf.steps.publish.labReadOnlyLead',
          'Read-only in the wizard — head adjustments live in the Testing Lab launched from the Editor view.'
        )
      }}
    </div>
    <div v-if="repo" class="okf-step__head-card">
      <span :class="['okf-step__head-dot', 'okf-step__head-dot--' + headStatus]" />
      <span class="okf-step__head-text">{{ headCardText }}</span>
      <DsButton variant="secondary" small @click="headTestOpen = true">
        {{ translate('okf.testingLab.cta', 'Testing Lab') }}
      </DsButton>
      <!-- #2628 — the launch point says the Lab is a viewer: badge at the
           CTA, the handoff sentence naming where the fix affordances
           live. The wizard mount is read-only by contract (D4). -->
      <DsPill variant="info" class="okf-step__lab-ro-badge">
        {{ translate('okf.testingLab.readOnlyBadge', 'read-only') }}
      </DsPill>
      <!-- #2663 — the long enumeration is reference material, not a
           headline: it lives in the tip, out of the visible flow. -->
      <DsInfoTip :text="labRoTip" />
      <OkfTestingLabDialog
        :visible="headTestOpen"
        :repo="repo"
        :read-only="true"
        :initial-tab="'test'"
        @close="headTestOpen = false"
      />
    </div>
    <p v-if="frozen" class="okf-step__frozen">
      {{
        translate(
          'okf.steps.publish.frozen',
          'This repository is serving — a read-only summary here. Open the Editor to manage versions or retract.'
        )
      }}
    </p>
    <p v-if="!topicsOk && !frozen" class="okf-step__pending">
      {{ translate('okf.steps.publish.noTopics', 'No topics yet — go back to Curate to produce or write them.') }}
    </p>
    <p v-if="!frontmatterOk && !frozen" class="okf-step__pending">
      {{
        translate(
          'okf.steps.publish.noFrontmatter',
          'Frontmatter tags not approved — the LLM can draft them in Curate, then approve before publishing.'
        )
      }}
    </p>
  </div>
</template>

<script>
import DsButton from '../../ds/Button.vue';
import DsInfoTip from '../../ds/InfoTip.vue';
import DsPill from '../../ds/Pill.vue';
import DsStatusTag from '../../ds/StatusTag.vue';
import OkfTestingLabDialog from '../editor/TestingLabDialog.vue';
import OkfAccessPanel from '../editor/AccessPanel.vue';
import { mapGetters } from 'vuex';
import translateMixin from '../../../mixins/translateMixin';
import { getFrontmatter, isFrontmatterPublishReady } from '../../../services/frontmatterService';

export default {
  name: 'OkfStepPublish',
  components: { DsButton, DsInfoTip, DsPill, DsStatusTag, OkfTestingLabDialog, OkfAccessPanel },
  mixins: [translateMixin],
  props: { draft: { type: Object, default: null }, expert: { type: Boolean, default: false } },
  emits: ['gate', 'dashboard'],
  data() {
    return {
      liveConceptCount: null,
      frontmatterRows: [],
      // Story 1-8: the read-only Testing Lab mount.
      headTestOpen: false
    };
  },
  computed: {
    ...mapGetters('okf', ['repoById']),
    // The ritual line names the lifecycle steps through the SAME translated
    // labels the dashboard button renders (okf.lifecycle.*), so the copy
    // cannot name a button the operator cannot find. The chain is built ONCE
    // (one order, one separator) and interpolated into both sentences as a
    // single {chain} token.
    lifecycleChain() {
      // The separator is a locale string: RTL locales mirror the arrow (an
      // arrow glyph is not bidi-mirrored, so a hardcoded '→' would invert
      // the perceived step order in Arabic).
      const separator = this.translate('okf.lifecycle.chainArrow', ' → ');
      return [
        this.translate('okf.lifecycle.submit', 'Submit for review'),
        this.translate('okf.lifecycle.approve', 'Approve'),
        this.translate('okf.lifecycle.publish', 'Publish'),
        this.translate('okf.lifecycle.ingest', 'Ingest')
      ].join(separator);
    },
    lifecycleRitual() {
      return this.translate(
        'okf.steps.publish.ritual',
        'Next: on the Studio dashboard this card has ONE button for the whole lifecycle — {chain}. The wizard stops here by design.',
        { chain: this.lifecycleChain }
      );
    },
    // The hand-off tooltip names the same four steps, same labels — a tip
    // that listed three of them (or hand-translated ones) contradicted the
    // ritual right above it.
    labRoTip() {
      // #2663 — the read-only enumeration, carried by the CTA info tip.
      return this.translate(
        'okf.steps.publish.labReadOnlyHint',
        'The Testing Lab in this wizard is read-only — run suites freely; fix affordances (head rebuild, Explain failures, Explain & suggest, Advisor recommendations, forbidden-tag edits) live in the Testing Lab launched from the Editor view.'
      );
    },
    handoffTip() {
      return this.translate(
        'okf.glossary.handoff',
        'The lifecycle ritual ({chain}) is deliberately outside this wizard: approvals belong to the governance flow on the dashboard and in the editor, where versions and serving state are managed.',
        { chain: this.lifecycleChain }
      );
    },
    // B8 (Amendment A): the checklist reads the LIVE repo doc — never the
    // dead draft shapes. Each item is a real readiness signal.
    repo() {
      return (this.draft && this.draft.repo_id && this.repoById(this.draft.repo_id)) || null;
    },
    repoId() {
      return (this.draft && this.draft.repo_id) || '';
    },
    nameOk() {
      return !!((this.repo && this.repo.name) || (this.draft && this.draft.name));
    },
    frozen() {
      return !!(this.repo && this.repo.ingested_at);
    },
    /** Story 1-8: head presence/staleness for the read-only card. */
    headStatus() {
      if (!this.repo || !this.repo.head || !this.repo.head.vector) return 'missing';
      const fm = this.repo.frontmatter;
      if (fm && fm.updated_at && this.repo.head.computed_at && fm.updated_at > this.repo.head.computed_at)
        return 'stale';
      return 'present';
    },
    headCardText() {
      if (this.headStatus === 'present') {
        return this.translate(
          'okf.testingLab.publishCard.present',
          'Vectorized head ready — the routing tests in the Lab tell you whether this repository wins the queries it should.'
        );
      }
      if (this.headStatus === 'stale') {
        return this.translate(
          'okf.testingLab.publishCard.stale',
          'The head is stale (tags changed after it was built) — publishing rebuilds it.'
        );
      }
      return this.translate(
        'okf.testingLab.publishCard.missing',
        'No vectorized head yet — publishing builds it from the approved tags.'
      );
    },
    // F1: concept_count lives on the METRICS payload, not the repo doc —
    // fetch it live; fall back to the workbench's live count and any count
    // the draft legitimately carries (the clone path writes one).
    // FIELD BUG 2026-09-29 ("Open the Editor does nothing"): the action
    // returns the ENVELOPE { ok, metrics } — reading concept_count off the
    // envelope left liveConceptCount null forever, topicsOk fell back to 0,
    // and the finish button stayed DISABLED at step 10. The unit test
    // mocked the action with a bare {concept_count} — the mis-shaped mock
    // kept it green (doc-repo envelope lesson, 7.7, again).
    topicsOk() {
      if (this.frozen) return true; // serving content exists by definition
      const n =
        this.liveConceptCount != null
          ? this.liveConceptCount
          : (this.repo && this.repo.concept_count) ||
            (this.draft && this.draft.input && this.draft.input.concepts_added) ||
            0 ||
            (this.draft && this.draft.concept_count) ||
            0;
      return n > 0;
    },
    topicsLabel() {
      if (this.frozen) return this.translate('okf.steps.publish.topicsServing', 'Topics serving');
      return this.topicsOk
        ? this.translate('okf.steps.publish.topicsOk', 'Topics reviewed')
        : this.translate('okf.steps.publish.topicsPending', 'No topics yet');
    },
    // Story 1.6 (2026-10-07): separate from topicsOk (which counts authored
    // concept articles). frontmatterOk requires ≥3 topic tags AND ≥1 forbidden
    // tag, all saved (approved_at set). The lifecycle-service
    // publishFrontmatter hook enforces this server-side too (defense in depth:
    // a repo without frontmatter cannot reach lifecycle_state=publish).
    frontmatterOk() {
      if (this.frozen) return true; // pre-1.6 repos are exempt; they may
      // be re-tagged via the operator migration workflow
      // scripts/republish-with-tags.js without re-ingesting
      return isFrontmatterPublishReady(this.frontmatterRows);
    },
    frontmatterLabel() {
      if (this.frozen) return this.translate('okf.steps.publish.frontmatterServing', 'Frontmatter tags set');
      if (this.frontmatterOk) return this.translate('okf.steps.publish.frontmatterOk', 'Frontmatter tags approved');
      const haveAny = this.frontmatterRows && this.frontmatterRows.length > 0;
      return haveAny
        ? this.translate('okf.steps.publish.frontmatterPartial', 'Frontmatter tags — needs review')
        : this.translate('okf.steps.publish.frontmatterPending', 'Frontmatter tags not drafted');
    },
    canPublish() {
      // F7: frozen/serving NEVER dead-ends — the gate opens onto the
      // read-only summary and its Editor hand-off. TopicsOk stays as the
      // original "concepts authored" gate; frontmatterOk is the NEW gate
      // added by Story 1.6 — both must be green for a non-frozen repo.
      if (this.frozen) return this.nameOk;
      return this.nameOk && this.topicsOk && this.frontmatterOk;
    },
    checklistVariants() {
      return {
        name: this.nameOk ? 'success' : 'pending',
        labels: this.frozen || this.topicsOk ? 'success' : 'pending',
        topics: this.topicsOk ? 'success' : 'pending',
        frontmatter: this.frontmatterOk ? 'success' : 'pending'
      };
    }
  },
  watch: {
    canPublish() {
      this.$emit('gate', this.canPublish);
    },
    repoId() {
      this.loadFrontmatter();
    }
  },
  mounted() {
    this.$emit('gate', this.canPublish);
    this.loadCount();
    this.loadFrontmatter();
  },
  methods: {
    async loadCount() {
      const repoId = this.draft && this.draft.repo_id;
      if (!repoId) return;
      try {
        // The action returns the ENVELOPE { ok, metrics } — unwrap it
        // tolerantly (accept the envelope OR a bare metrics payload; the
        // doc-repo envelope lesson, 7.7). Reading concept_count off the
        // envelope left the finish button permanently disabled (field:
        // "Open the Editor does nothing", 2026-09-29).
        const res = await this.$store.dispatch('okf/fetchRepoMetrics', repoId);
        const metrics = (res && res.metrics) || res;
        if (metrics && typeof metrics.concept_count === 'number') this.liveConceptCount = metrics.concept_count;
      } catch {
        // The fallbacks stand
      }
    },
    async loadFrontmatter() {
      if (!this.repoId) {
        this.frontmatterRows = [];
        return;
      }
      try {
        const res = await getFrontmatter(this.repoId);
        this.frontmatterRows = (res && res.frontmatter) || [];
      } catch {
        // No frontmatter yet — leave empty so the gate stays pending
        this.frontmatterRows = [];
      }
    }
  }
};
</script>

<style scoped>
.okf-step {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
}
.okf-step__title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: 600;
}
.okf-step__hint {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-step__checklist {
  display: flex;
  gap: var(--space-sm);
  flex-wrap: wrap;
}
.okf-step__ritual {
  margin: 0;
  padding: var(--space-sm) var(--space-md);
  background: var(--info-bg);
  border: 1px solid var(--info);
  border-radius: var(--radius-sm);
  color: var(--fg);
  font-size: var(--text-sm);
}
.okf-step__handoff {
  display: flex;
  gap: var(--space-sm);
  align-items: center;
}
/* Story 6-1c: the Access Control panel in the wide wizard step body —
   unbounded height here (the step scrolls with the page); the editor's
   left-rail mount is the one that clips. */
.okf-step__access {
  max-width: 560px;
}
/* Story 1-8: read-only head card. */
.okf-step__head-card {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-sm);
  align-items: center;
  min-width: 0;
  padding: var(--space-sm) var(--space-md);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}
/* #2663 — the row's real overflow floor: the head text span's
   min-content (a long status sentence). min-width:0 + overflow-wrap lets
   it shrink and wrap inside the narrow wizard center column instead of
   pushing the row wider than the panel (the horizontal scrollbar class). */
.okf-step__head-text {
  min-width: 0;
  overflow-wrap: anywhere;
}
/* #2663 — the notice is its own full-width row ABOVE the CTA (the #2628
   inline flex span rendered one word per line in the narrow panel). Red:
   it is a warning. overflow-wrap lets the sentence break inside the long
   kebab tags without ever overflowing the panel. */
.okf-step__lab-ro-notice {
  display: block;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--danger);
  overflow-wrap: anywhere;
}
.okf-step__head-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.okf-step__head-dot--present {
  background: var(--success);
}
.okf-step__head-dot--stale {
  background: var(--warning);
}
.okf-step__head-dot--missing {
  background: var(--danger);
}
.okf-step__frozen {
  margin: 0;
  padding: var(--space-sm) var(--space-md);
  background: var(--warning-bg);
  border: 1px solid var(--warning);
  border-radius: var(--radius-sm);
  color: var(--fg);
  font-size: var(--text-sm);
}
.okf-step__pending {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
</style>
