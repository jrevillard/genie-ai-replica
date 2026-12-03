<!--
  LabGuideDialog.vue — #2276 Req2: the Testing Lab's embedded guide, in the
  RagasGuideDialog idiom (chapters of do / don't / what-to-expect). It answers
  the six questions an admin meets first: the workflow order, what an
  evaluation context is, the pairing tiers and comparability, the RAGAS
  benchmark's data dependency, the superadmin-only powers, and what requires
  a re-run to stay comparable.

  Shape follows TestingLabDialog.vue (DsDialog + DsTabs, one pane per
  chapter, Options API, translateMixin for every string). Content is
  per-chapter arrays of dotted keys, because translateMixin resolves leaf
  values as STRINGS only — an array value would fall through to the fallback.
-->
<template>
  <DsDialog
    class="genie-living-intelligence"
    :visible="visible"
    :title="translate('okf.labGuide.title', 'How the Testing Lab works')"
    size="xl"
    :actions="actions"
    @close="$emit('close')"
    @action="onAction"
  >
    <p class="okf-guide__intro">
      {{ translate('okf.labGuide.intro', '') }}
    </p>

    <DsTabs v-model="tab" :tabs="tabDefs" fill>
      <div
        v-for="ch in chapters"
        v-show="tab === ch.key"
        :key="ch.key"
        class="okf-guide__pane"
        data-test-id="lab-guide-pane"
      >
        <DsCard padding="lg" class="okf-guide__card">
          <h5 class="okf-guide__chapter-title">{{ ch.title }}</h5>
          <p class="okf-guide__chapter-intro">{{ ch.intro }}</p>

          <div class="okf-guide__list-head">
            <DsPill variant="success">{{ translate('okf.labGuide.labels.do', 'Do this') }}</DsPill>
          </div>
          <ul class="okf-guide__list">
            <li v-for="(item, i) in ch.do" :key="'d' + i" class="okf-guide__item">
              <span class="okf-guide__bullet okf-guide__bullet--do" aria-hidden="true">✓</span>
              <span>{{ item }}</span>
            </li>
          </ul>

          <div class="okf-guide__list-head">
            <DsPill variant="danger">{{ translate('okf.labGuide.labels.dont', "Don't") }}</DsPill>
          </div>
          <ul class="okf-guide__list">
            <li v-for="(item, i) in ch.dont" :key="'x' + i" class="okf-guide__item">
              <span class="okf-guide__bullet okf-guide__bullet--dont" aria-hidden="true">✕</span>
              <span>{{ item }}</span>
            </li>
          </ul>

          <div class="okf-guide__list-head">
            <DsPill variant="info">{{ translate('okf.labGuide.labels.expect', 'What to expect') }}</DsPill>
          </div>
          <p class="okf-guide__expect">{{ ch.expect }}</p>
        </DsCard>
      </div>
    </DsTabs>

    <a
      class="okf-guide__more"
      href="https://un-itu-genie-ai.readthedocs.io/en/latest/docs/knowledge-base/testing-lab/"
      target="_blank"
      rel="noopener noreferrer"
      >{{ translate('okf.labGuide.more', 'Full documentation: the Testing Lab') }}</a
    >
  </DsDialog>
</template>

<script>
import DsDialog from '../../ds/Dialog.vue';
import DsTabs from '../../ds/Tabs.vue';
import DsCard from '../../ds/Card.vue';
import DsPill from '../../ds/Pill.vue';
import translateMixin from '../../../mixins/translateMixin';

// The chapter order is the order an admin actually works in (#2276 Req2):
// bind → run → read → tune → re-run, with the vocabulary each step needs.
const CHAPTER_KEYS = ['workflow', 'context', 'pairing', 'ragas', 'superadmin', 'rerun'];

export default {
  name: 'OkfLabGuideDialog',
  components: { DsDialog, DsTabs, DsCard, DsPill },
  mixins: [translateMixin],
  props: {
    visible: { type: Boolean, default: false }
  },
  emits: ['close'],
  data() {
    return { tab: 'workflow' };
  },
  computed: {
    actions() {
      return [{ key: 'close', variant: 'primary', label: this.translate('okf.labGuide.close', 'Close') }];
    },
    /** Four "do" bullets, three "don't" bullets and one expectation per
     * chapter — the shape that forces actionable guidance. Every value goes
     * through translate() so a locale gap degrades to the English default. */
    chapters() {
      // #2302: the superadmin chapter carries one more do/dont than the rest
      // (the additional-superadmin steps and the non-transfer rule); a locale
      // missing an item renders nothing rather than an empty bullet
      const lengths = { superadmin: { do: 5, dont: 4 } };
      const pick = (key, prefix, count) =>
        Array.from({ length: count }, (_, i) =>
          this.translate(`okf.labGuide.chapters.${key}.${prefix}${i + 1}`, '')
        ).filter(Boolean);
      return CHAPTER_KEYS.map((key) => ({
        key,
        title: this.translate(`okf.labGuide.chapters.${key}.title`, key),
        intro: this.translate(`okf.labGuide.chapters.${key}.intro`, ''),
        do: pick(key, 'd', (lengths[key] || {}).do || 4),
        dont: pick(key, 'x', (lengths[key] || {}).dont || 3),
        expect: this.translate(`okf.labGuide.chapters.${key}.expect`, '')
      }));
    },
    tabDefs() {
      return this.chapters.map((c) => ({ value: c.key, label: c.title }));
    }
  },
  watch: {
    // Reopen on the first chapter — a stale tab from a previous visit whose
    // key moved would render an empty pane.
    visible(open) {
      if (open) this.tab = CHAPTER_KEYS[0];
    }
  },
  methods: {
    onAction(key) {
      if (key === 'close') this.$emit('close');
    }
  }
};
</script>

<style scoped>
.okf-guide__intro {
  color: var(--muted);
  margin: 0 0 var(--space-md);
}

.okf-guide__pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
}

.okf-guide__chapter-title {
  margin: 0 0 var(--space-xs);
  font-size: 1.05rem;
}

.okf-guide__chapter-intro {
  color: var(--muted);
  margin: 0 0 var(--space-md);
}

.okf-guide__list-head {
  margin-top: var(--space-md);
  margin-bottom: var(--space-xs);
}

.okf-guide__list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.okf-guide__item {
  display: flex;
  gap: var(--space-sm);
  align-items: flex-start;
  padding: var(--space-xs) 0;
  line-height: 1.5;
}

.okf-guide__bullet {
  flex: 0 0 auto;
  font-weight: 700;
  line-height: 1.5;
}

.okf-guide__bullet--do {
  color: var(--success);
}

.okf-guide__bullet--dont {
  color: var(--danger);
}

.okf-guide__expect {
  margin: 0;
  color: var(--muted);
}

.okf-guide__more {
  display: inline-block;
  margin-top: var(--space-md);
  font-size: 0.85rem;
}
</style>
