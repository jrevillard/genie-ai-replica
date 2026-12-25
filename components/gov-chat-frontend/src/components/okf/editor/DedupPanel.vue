<!--
  OkfDedupPanel.vue — #2232 bulk concept deduplication.

  Scans on open (the store action runs the server job to completion),
  renders the duplicate GROUPS with the suggested keeper pre-marked and
  every non-keeper member PRE-CHECKED (the prune defaults), per-group
  skip, lazy side-by-side body preview on expand, and the total prune
  count stated before anything is committed. The prune dispatches ONE
  store action per group (one audit row per group server-side).
-->
<template>
  <DsDialog
    class="genie-living-intelligence"
    :visible="visible"
    :title="translate('okf.editor.dedup.title', 'Find duplicate concepts')"
    size="lg"
    :actions="actions"
    @close="onClose"
    @action="onAction"
  >
    <div data-test-id="okf-dedup-panel">
      <div v-if="loading" class="okf-dedup__working">
        <DsSpinner size="sm" />
        {{ translate('okf.editor.dedup.scanning', 'Scanning the repository for duplicates…') }}
      </div>

      <template v-else>
        <p v-if="!nearDupComplete" data-test-id="okf-dedup-partial" class="okf-dedup__partial">
          {{
            translate(
              'okf.editor.dedup.partial',
              'The near-duplicate scan hit its comparison cap — these groups may be partial.'
            )
          }}
        </p>
        <!-- #2694 — the load's own evidence grade, rendered by the shared
          notice (the Validate step renders the same component). -->
        <DedupLoadNotice :load-complete="loadComplete" />
        <p v-if="!groups.length && loadComplete && !error" data-test-id="okf-dedup-empty" class="okf-dedup__empty">
          {{ translate('okf.editor.dedup.empty', 'No duplicate groups found.') }}
        </p>

        <div v-for="(g, gi) in groups" :key="g.keeper" class="okf-dedup__group" :data-test-id="'okf-dedup-group-' + gi">
          <div class="okf-dedup__group-head">
            <DsPill :variant="g.signal === 'exact' ? 'danger' : 'warning'" class="okf-dedup__pill">
              <span class="okf-dedup__pill-text">{{
                g.signal === 'exact'
                  ? translate('okf.editor.dedup.exact', 'Exact duplicate')
                  : translate('okf.editor.dedup.near', 'Near duplicate')
              }}</span>
            </DsPill>
            <span class="okf-dedup__members">{{ g.members.length }}</span>
            <button type="button" class="okf-dedup__skip" @click="toggleSkip(gi)">
              {{
                skipped[gi]
                  ? translate('okf.editor.dedup.skipped', 'Skipped — click to include')
                  : translate('okf.editor.dedup.skip', 'Skip this group')
              }}
            </button>
            <button type="button" class="okf-dedup__expand" @click="toggleExpand(gi)">
              {{
                expanded[gi]
                  ? translate('okf.editor.dedup.collapse', 'Collapse')
                  : translate('okf.editor.dedup.expand', 'Compare bodies')
              }}
            </button>
          </div>

          <label v-for="m in g.members" :key="m.concept_id" class="okf-dedup__member">
            <input
              v-model="selected[gi]"
              type="checkbox"
              :value="m.concept_id"
              :disabled="m.concept_id === g.keeper || skipped[gi]"
              :data-test-id="'okf-dedup-check-' + gi + '-' + m.concept_id"
            />
            <strong v-if="m.concept_id === g.keeper">{{ m.title || m.concept_id }}</strong>
            <span v-else>{{ m.title || m.concept_id }}</span>
            <small class="okf-dedup__len">{{ m.body_len }}</small>
            <DsPill v-if="m.concept_id === g.keeper" variant="success" class="okf-dedup__keeper-pill">
              <span class="okf-dedup__keeper-pill-text">
                {{ translate('okf.editor.dedup.keeper', 'Keeper') }}
              </span>
            </DsPill>
          </label>

          <div v-if="expanded[gi]" class="okf-dedup__bodies" :data-test-id="'okf-dedup-bodies-' + gi">
            <pre v-for="m in g.members" :key="m.concept_id" class="okf-dedup__body">{{
              bodies[m.concept_id] || translate('okf.editor.dedup.loadingBody', 'Loading…')
            }}</pre>
          </div>
        </div>

        <p class="okf-dedup__total">
          {{ totalPrune }} {{ translate('okf.editor.dedup.willPrune', 'concept(s) selected for removal') }}
        </p>
        <p v-if="error" class="okf-dedup__error">{{ error }}</p>
      </template>
    </div>
  </DsDialog>
</template>

<script>
import translateMixin from '../../../mixins/translateMixin';
import { translateLabError } from '../../../services/okfRepoOps';
import DedupLoadNotice from '../DedupLoadNotice.vue';
import DsDialog from '../../ds/Dialog.vue';
import DsPill from '../../ds/Pill.vue';
import DsSpinner from '../../ds/Spinner.vue';

export default {
  name: 'OkfDedupPanel',
  components: { DsDialog, DsPill, DsSpinner, DedupLoadNotice },
  mixins: [translateMixin],
  props: {
    visible: { type: Boolean, default: false },
    repoId: { type: String, default: null }
  },
  emits: ['close', 'done'],
  data() {
    return {
      loading: false,
      pruning: false,
      groups: [],
      nearDupComplete: true,
      loadComplete: true,
      skipped: [],
      selected: [],
      expanded: [],
      bodies: {},
      error: ''
    };
  },
  computed: {
    totalPrune() {
      let n = 0;
      for (let gi = 0; gi < this.groups.length; gi += 1) {
        if (!this.skipped[gi]) n += (this.selected[gi] || []).length;
      }
      return n;
    },
    actions() {
      return [
        {
          key: 'cancel',
          label: this.translate('common.cancel', 'Cancel'),
          variant: 'secondary',
          disabled: this.pruning
        },
        {
          key: 'confirm',
          label: this.translate('okf.editor.dedup.prune', 'Prune selected'),
          variant: 'primary',
          disabled: this.loading || this.pruning || this.totalPrune === 0
        }
      ];
    }
  },
  watch: {
    visible(v) {
      if (v) this.start();
    }
  },
  mounted() {
    // a panel mounted ALREADY VISIBLE (keep-alive remount, tests) never
    // sees the watch fire
    if (this.visible) this.start();
  },
  methods: {
    onClose() {
      if (!this.pruning) this.$emit('close');
    },
    onAction(key) {
      if (key === 'cancel') {
        this.onClose();
        return;
      }
      if (key === 'confirm') this.doPrune();
    },
    async start() {
      this.loading = true;
      this.error = '';
      this.groups = [];
      this.nearDupComplete = true;
      this.loadComplete = true;
      const res = await this.$store.dispatch('okf/dedupAnalyze', { repoId: this.repoId });
      this.loading = false;
      if (!res.ok) {
        // The store authors its messages as okf.labErrors.* KEYS; a server
        // message passes through translateLabError verbatim.
        this.error =
          translateLabError(res.message, this.translate) ||
          this.translate('okf.editor.dedup.failed', 'The scan failed — try again.');
        return;
      }
      this.groups = res.groups || [];
      this.nearDupComplete = res.near_dup_complete !== false;
      this.loadComplete = res.load_complete !== false;
      this.skipped = this.groups.map(() => false);
      this.expanded = this.groups.map(() => false);
      // every non-keeper member arrives PRE-CHECKED — the prune default
      this.selected = this.groups.map((g) =>
        g.members.filter((m) => m.concept_id !== g.keeper).map((m) => m.concept_id)
      );
    },
    toggleSkip(gi) {
      this.skipped.splice(gi, 1, !this.skipped[gi]);
    },
    async toggleExpand(gi) {
      const next = !this.expanded[gi];
      this.expanded.splice(gi, 1, next);
      if (!next) return;
      const g = this.groups[gi];
      for (const m of g.members) {
        if (this.bodies[m.concept_id]) continue;
        const res = await this.$store.dispatch('okf/getConcept', { repoId: this.repoId, conceptId: m.concept_id });
        if (res && res.ok && res.concept) {
          const md = res.concept.markdown || res.concept.body || '';
          this.bodies = { ...this.bodies, [m.concept_id]: md.slice(0, 4000) };
        } else {
          this.bodies = { ...this.bodies, [m.concept_id]: '—' };
        }
      }
    },
    async doPrune() {
      if (this.pruning || this.totalPrune === 0) return;
      this.pruning = true;
      this.error = '';
      for (let gi = 0; gi < this.groups.length; gi += 1) {
        if (this.skipped[gi] || !(this.selected[gi] || []).length) continue;
        const g = this.groups[gi];
        const res = await this.$store.dispatch('okf/dedupPrune', {
          repoId: this.repoId,
          group: g.members.map((m) => m.concept_id),
          keeper: g.keeper,
          prune: this.selected[gi]
        });
        if (!res || !res.ok) {
          this.pruning = false;
          this.error =
            (res && res.message) || this.translate('okf.editor.dedup.failed', 'The prune failed — try again.');
          return;
        }
      }
      this.pruning = false;
      this.$emit('done');
      this.$emit('close');
    }
  }
};
</script>

<style scoped>
.okf-dedup__working,
.okf-dedup__empty {
  color: var(--muted);
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-md) 0;
}
.okf-dedup__partial {
  background: var(--warning-bg);
  color: var(--fg);
  border-radius: var(--radius-sm);
  padding: var(--space-sm) var(--space-md);
  margin-bottom: var(--space-md);
}
.okf-dedup__group {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-sm) var(--space-md);
  margin-bottom: var(--space-sm);
}
.okf-dedup__group-head {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  margin-bottom: var(--space-xs);
  /* #3176 — the chip is nowrap (ds-pill) and the panel is a resizable rail:
     the row wraps the chip onto its own line instead of pushing it past
     the group head. */
  flex-wrap: wrap;
}
.okf-dedup__pill {
  /* #3176 — the chip is capped to the group head: its own label can be
     wider than the panel (locale strings), so without the cap it left the
     panel. The overflow is the load-bearing half — it zeroes the chip's
     automatic minimum size, so the nowrap label can shrink and the chip
     can fit; the max-width is the hard limit on top. */
  max-width: 100%;
  overflow: hidden;
}
.okf-dedup__pill-text {
  /* the ellipsis needs a single line; the nowrap is inherited from ds-pill
     and restated here because the truncation depends on it */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-dedup__skip,
.okf-dedup__expand {
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  font-size: var(--text-sm);
  padding: 0;
}
.okf-dedup__skip:hover,
.okf-dedup__expand:hover {
  text-decoration: underline;
}
.okf-dedup__member {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-xs) 0;
  /* #3176 — the row wraps so the Keeper chip and the body length drop to
     their own line when the member title cannot shrink further, instead of
     being pushed past the panel (the same class as the group head above). */
  flex-wrap: wrap;
}
.okf-dedup__member strong,
.okf-dedup__member > span {
  /* #3176 — the member title (free text, or an id when the title is
     absent) truncates instead of pushing its row past the panel:
     min-width: 0 zeroes the automatic minimum an unbreakable token would
     demand. The `> span` arm also matches the Keeper pill's own root (a
     child component's root carries this component's scope id) — benign,
     and this rule OUTRANKS the pill's cap rule below on specificity, so
     an edit to the pill rule touching these properties is silently
     overridden here. The values agree today: `white-space: nowrap` is
     what `.ds-pill` itself sets, `overflow: hidden` duplicates the cap
     rule's own declaration (same value), and `min-width: 0` is redundant
     on the pill (its overflow already zeroes the automatic minimum) —
     but keep the two in step if either rule changes. */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-dedup__keeper-pill {
  /* #3176 — the chip is capped to the member row: its own label is a
     locale string, so without the cap it could leave the panel. The
     overflow is the load-bearing half — it zeroes the chip's automatic
     minimum size, so the nowrap label can shrink and the chip can fit;
     the max-width is the hard limit on top. */
  max-width: 100%;
  overflow: hidden;
}
.okf-dedup__keeper-pill-text {
  /* the ellipsis needs a single line; the nowrap is inherited from ds-pill
     and restated here because the truncation depends on it */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-dedup__len {
  color: var(--muted);
}
.okf-dedup__bodies {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--space-sm);
  margin-top: var(--space-sm);
}
.okf-dedup__body {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  max-height: 16rem;
  overflow: auto;
  padding: var(--space-sm);
  white-space: pre-wrap;
}
.okf-dedup__total {
  color: var(--muted);
  margin-top: var(--space-md);
}
.okf-dedup__error {
  color: var(--danger);
}
</style>
