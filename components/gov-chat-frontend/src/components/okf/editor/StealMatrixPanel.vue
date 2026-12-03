<template>
  <div class="okf-steal" data-test-id="okf-steal-matrix">
    <div class="okf-steal__bar">
      <h3 class="okf-steal__title">
        {{ translate('okf.stealMatrix.title', 'Steal matrix') }}
        <DsInfoTip tip-key="okf.stealMatrix.tips.matrix" />
      </h3>
      <DsButton variant="secondary" small data-test-id="steal-matrix-refresh" @click="load()">
        {{ translate('okf.stealMatrix.refresh', 'Refresh') }}
      </DsButton>
    </div>
    <p class="okf-steal__subtitle">{{ translate('okf.stealMatrix.subtitle', SUBTITLE_FALLBACK) }}</p>

    <DsSpinner v-if="loading" />
    <p v-else-if="errorText" class="okf-steal__empty" data-test-id="steal-matrix-error">{{ errorText }}</p>
    <p v-else-if="emptyNote" class="okf-steal__empty" data-test-id="steal-matrix-empty">{{ emptyNote }}</p>

    <template v-else>
      <table class="okf-steal__table" data-test-id="steal-matrix-table">
        <thead>
          <tr>
            <th>{{ translate('okf.stealMatrix.col.rival', 'Winning rival') }}</th>
            <th>
              {{ translate('okf.stealMatrix.col.stolen', 'Stolen') }}
              <DsInfoTip tip-key="okf.stealMatrix.tips.margin" />
            </th>
            <th>{{ translate('okf.stealMatrix.col.margin', 'Narrowest margin') }}</th>
            <th>{{ translate('okf.stealMatrix.col.carrier', 'Carrier') }}</th>
            <th>{{ translate('okf.stealMatrix.col.lastRun', 'Last run') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in rows"
            :key="row.rival_repo"
            :data-test-id="'steal-matrix-row-' + row.rival_repo"
            class="okf-steal__row"
            @click="open(row)"
          >
            <td>
              <span class="okf-steal__rival-name">{{ row.rival_name || row.rival_repo }}</span>
              <span v-if="row.note" class="okf-steal__row-note">{{ row.note }}</span>
            </td>
            <td class="okf-steal__count">{{ row.stolen_count }}</td>
            <td>{{ marginText(row.margin_min) }}</td>
            <td>
              <DsStatusTag
                :variant="row.in_carrier ? 'good' : 'warn'"
                :label="
                  row.in_carrier
                    ? translate('okf.stealMatrix.inCarrier', 'in carrier')
                    : translate('okf.stealMatrix.outCarrier', 'outside carrier')
                "
              />
            </td>
            <td class="okf-steal__date">{{ shortDate(row.last_run) }}</td>
          </tr>
        </tbody>
      </table>
      <p class="okf-steal__total" data-test-id="steal-matrix-total">
        {{ totalLine }}
      </p>
    </template>

    <!-- The drawer: the stolen queries (the victim's own) + both scopes.
         The rival scope is fetched through the rival's OWN read-scoped
         path — a caller who cannot traverse the rival sees the honest
         restricted note, never bundled content. Proposal chips arrive
         with WI-2; this slot is theirs. -->
    <DsDialog
      class="genie-living-intelligence"
      :visible="openRow !== null"
      size="lg"
      :title="drawerTitle"
      @close="closeDrawer"
    >
      <template v-if="openRow">
        <h4 class="okf-steal__drawer-h">
          {{ translate('okf.stealMatrix.drawer.queries', 'Stolen queries') }} ({{ openRow.stolen_queries.length }})
        </h4>
        <ul class="okf-steal__queries" data-test-id="steal-matrix-drawer-queries">
          <li v-for="(q, qi) in openRow.stolen_queries" :key="qi">{{ q }}</li>
        </ul>
        <div class="okf-steal__scopes">
          <div class="okf-steal__scope">
            <h4 class="okf-steal__drawer-h">
              {{ translate('okf.stealMatrix.drawer.victimScope', 'Scope of this repository') }}
            </h4>
            <ul class="okf-steal__scope-list">
              <li v-for="f in victimFields" :key="f.key">
                <strong>{{ f.label }}:</strong> {{ f.values.join(', ') || '—' }}
              </li>
            </ul>
          </div>
          <div class="okf-steal__scope" data-test-id="steal-matrix-rival-scope">
            <h4 class="okf-steal__drawer-h">
              {{ translate('okf.stealMatrix.drawer.rivalScope', 'Scope of {rival}').replace('{rival}', rivalLabel) }}
            </h4>
            <DsSpinner v-if="rivalScopeLoading" />
            <p v-else-if="rivalRestricted" class="okf-steal__empty" data-test-id="steal-matrix-rival-restricted">
              {{
                translate(
                  'okf.stealMatrix.drawer.restricted',
                  'This rival is outside your access — its scope is not shown.'
                )
              }}
            </p>
            <p v-else-if="rivalError" class="okf-steal__empty" data-test-id="steal-matrix-rival-error">
              {{ translate('okf.stealMatrix.drawer.scopeError', "The rival's scope could not be loaded — try again.") }}
            </p>
            <ul v-else-if="rivalFields" class="okf-steal__scope-list">
              <li v-for="f in rivalFields" :key="f.key">
                <strong>{{ f.label }}:</strong> {{ f.values.join(', ') || '—' }}
              </li>
            </ul>
          </div>
        </div>
      </template>
    </DsDialog>
  </div>
</template>

<script>
import DsButton from '../../ds/Button.vue';
import DsDialog from '../../ds/Dialog.vue';
import DsSpinner from '../../ds/Spinner.vue';
import DsStatusTag from '../../ds/StatusTag.vue';
import DsInfoTip from '../../ds/InfoTip.vue';
import translateMixin from '../../../mixins/translateMixin';

// The frontmatter fields the drawer shows for BOTH scopes — the same
// vocabulary the editor's head panel uses (okf.frontmatter.field.* keys
// already exist in every locale).
const SCOPE_FIELDS = [
  { key: 'topic', labelKey: 'okf.frontmatter.field.topic', label: 'Topics' },
  { key: 'entity', labelKey: 'okf.frontmatter.field.entity', label: 'Entities' },
  { key: 'keyword', labelKey: 'okf.frontmatter.field.keyword', label: 'Keywords' },
  { key: 'scope', labelKey: 'okf.frontmatter.field.scope', label: 'Scope' },
  { key: 'forbidden', labelKey: 'okf.frontmatter.field.forbidden', label: 'Not about' }
];

export default {
  name: 'StealMatrixPanel',
  components: { DsButton, DsDialog, DsSpinner, DsStatusTag, DsInfoTip },
  mixins: [translateMixin],
  props: {
    repo: { type: Object, required: true },
    // the dialog's active tab — the fetch is lazy on FIRST activation
    tabNow: { type: String, default: '' }
  },
  data() {
    return {
      fetchedOnce: false,
      loading: false,
      errorText: '',
      matrix: null,
      openRow: null,
      rivalScopeLoading: false,
      rivalRestricted: false,
      rivalError: false,
      rivalRepo: null,
      rivalName: null,
      rivalFm: null
    };
  },
  computed: {
    rows() {
      return (this.matrix && this.matrix.rows) || [];
    },
    emptyNote() {
      if (!this.matrix) return '';
      if (this.matrix.note) return this.matrix.note;
      if (!this.rows.length) {
        return this.matrix.run_key
          ? this.translate(
              'okf.stealMatrix.noThieves',
              'No rival won any positive query of this repository in the latest run.'
            )
          : this.translate('okf.stealMatrix.noRun', 'Run the suite first — the matrix is measured from run results.');
      }
      return '';
    },
    totalLine() {
      const m = this.matrix || {};
      return this.translate('okf.stealMatrix.totalLine', 'Positive queries lost: {n} · rivals: {m} · carrier: {c}')
        .replace('{n}', String(m.total_stolen != null ? m.total_stolen : 0))
        .replace('{m}', String(this.rows.length))
        .replace('{c}', m.carrier_size != null ? String(m.carrier_size) : '—');
    },
    drawerTitle() {
      const rival = this.openRow ? this.openRow.rival_name || this.openRow.rival_repo : '';
      return this.translate('okf.stealMatrix.drawer.title', 'Stolen by: {rival}').replace('{rival}', rival);
    },
    rivalLabel() {
      return this.rivalName || (this.openRow ? this.openRow.rival_name || this.openRow.rival_repo : '');
    },
    victimFields() {
      return this.fieldsOf((this.repo && this.repo.frontmatter) || {});
    },
    rivalFields() {
      return this.rivalFm ? this.fieldsOf(this.rivalFm) : null;
    }
  },
  watch: {
    // Fetch lazily on FIRST activation of THIS tab — the dialog mounts
    // every pane at open, and a fetch per dialog-open (or per tab flip)
    // would churn a read endpoint for a pane the curator never opened.
    tabNow: {
      immediate: true,
      handler(v) {
        if (v === 'steal' && !this.fetchedOnce) {
          this.fetchedOnce = true;
          this.load();
        }
      }
    }
  },
  methods: {
    async load() {
      if (this.loading) return;
      this.loading = true;
      this.errorText = '';
      const out = await this.$store.dispatch('okf/headStealMatrix', { repoId: this.repo.repo_id });
      this.loading = false;
      if (!out || !out.ok) {
        this.errorText = (out && out.message) || 'the steal matrix could not be loaded';
        return;
      }
      this.matrix = out.result;
    },
    async open(row) {
      this.openRow = row;
      this.rivalRepo = row.rival_repo;
      this.rivalName = row.rival_name;
      this.rivalFm = null;
      this.rivalRestricted = false;
      this.rivalError = false;
      this.rivalScopeLoading = true;
      const out = await this.$store.dispatch('okf/headRivalScope', { repoId: row.rival_repo });
      // A STALE response (the drawer closed or another row opened
      // mid-flight) drops out BEFORE touching any state — it must not
      // flip the newer request's spinner off.
      if (!this.openRow || this.rivalRepo !== row.rival_repo) return;
      this.rivalScopeLoading = false;
      if (!out || !out.ok) {
        // REPO_NOT_FOUND — the fence held; the restricted note is the
        // honest answer. ANY other failure is a retryable error: showing
        // "outside your access" for a blip would be a lie.
        if (out && out.code === 'REPO_NOT_FOUND') {
          this.rivalRestricted = true;
        } else {
          this.rivalError = true;
        }
        return;
      }
      this.rivalName = (out.result && out.result.name) || this.rivalName;
      this.rivalFm = (out.result && out.result.frontmatter) || {};
    },
    closeDrawer() {
      this.openRow = null;
      this.rivalFm = null;
      this.rivalRestricted = false;
      this.rivalError = false;
    },
    fieldsOf(fm) {
      return SCOPE_FIELDS.map((f) => ({
        key: f.key,
        label: this.translate(f.labelKey, f.label),
        values: Array.isArray(fm[f.key]) ? fm[f.key] : fm[f.key] ? [String(fm[f.key])] : []
      }));
    },
    marginText(m) {
      return typeof m === 'number' ? m.toFixed(3) : '—';
    },
    shortDate(v) {
      if (!v) return '—';
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleDateString();
    }
  }
};
</script>

<style scoped>
.okf-steal__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
}
.okf-steal__title {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  margin: 0;
}
.okf-steal__subtitle {
  color: var(--muted);
  margin: var(--space-xs) 0 var(--space-sm);
}
.okf-steal__empty {
  color: var(--muted);
}
.okf-steal__table {
  width: 100%;
  border-collapse: collapse;
}
.okf-steal__table th {
  text-align: left;
  font-size: var(--text-sm);
  color: var(--muted);
  padding: var(--space-xs) var(--space-xs);
  border-bottom: 1px solid var(--border);
}
.okf-steal__row {
  cursor: pointer;
}
.okf-steal__row td {
  padding: var(--space-xs);
  border-bottom: 1px solid var(--border);
}
.okf-steal__row:hover td {
  background: var(--surface);
}
.okf-steal__rival-name {
  font-weight: 600;
  display: block;
}
.okf-steal__row-note {
  display: block;
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-steal__count {
  font-weight: 700;
}
.okf-steal__date,
.okf-steal__total {
  color: var(--muted);
}
.okf-steal__drawer-h {
  margin: var(--space-sm) 0 var(--space-xs);
}
.okf-steal__queries {
  margin: 0;
  padding-left: var(--space-md);
}
.okf-steal__scopes {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-sm);
}
.okf-steal__scope-list {
  margin: 0;
  padding-left: var(--space-md);
  font-size: var(--text-sm);
}
</style>
