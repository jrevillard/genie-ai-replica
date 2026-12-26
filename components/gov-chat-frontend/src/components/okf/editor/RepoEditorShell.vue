<!-- OkfRepoEditorShell header (David, 2026-08-30): while SERVING the repo is
  READ ONLY — READ ONLY pill, the serving graph's NAME chip
  (ingested_graph_name, `OKF_<name-slug>_v<N>`), and all concept/metadata
  mutations disabled until Retract. Otherwise the lifecycle header as before:
  back-to-studio (ALWAYS visible — navigation audit), repo name, state pill,
  version, bundle zip chip, contextual actions, Versions dialog one click
  away. Sub-tabs: Wizard | Editor (Editor default). -->
<template>
  <div class="okf-shell" data-test-id="okf-editor-shell">
    <header class="okf-shell__header">
      <DsButton variant="ghost" small @click="$emit('back')">
        ← {{ translate('okf.shell.back', 'Studio dashboard') }}
      </DsButton>
      <h3 class="okf-shell__name">{{ repoName }}</h3>
      <DsStatusTag :variant="stateVariant">{{ stateLabel }}</DsStatusTag>
      <span v-if="repo.version" class="okf-shell__version">
        {{ translate('okf.shell.version', 'v{n}').replace('{n}', String(repo.version)) }}
        <DsInfoTip
          :text="
            translate(
              'okf.glossary.version',
              'A frozen snapshot of a repository at publish time. Editing continues on the next version — published versions never change.'
            )
          "
        />
      </span>
      <DsPill v-if="serving" variant="success">
        {{ translate('okf.shell.serving', 'Serving') }}
        <template #suffix>
          <DsInfoTip
            :text="
              translate(
                'okf.glossary.serving',
                'This version is live: the assistant reads its content when answering. Retract it to make changes.'
              )
            "
          />
        </template>
      </DsPill>
      <!-- 1-8g-q: the lock is CONTENT-only now — the head/tags stay
           editable on a serving repo, so the pill says exactly that. -->
      <DsPill
        v-if="readOnly"
        variant="warning"
        :title="translate('okf.shell.readonly', 'CONTENT READ ONLY — head/tags stay editable')"
        >{{ translate('okf.shell.readonly', 'CONTENT READ ONLY — head/tags stay editable') }}</DsPill
      >
      <span v-if="serving && graphName" class="okf-shell__graph" :title="graphName">
        <code>{{ graphName }}</code>
      </span>
      <span v-if="bundleName" class="okf-shell__bundle" :title="bundleName">
        <code>{{ bundleName }}</code>
      </span>
      <span v-if="sourceDoc && sourceDoc.file_name" class="okf-shell__source" :title="sourceTooltip">
        <DsPill variant="info">{{ translate('okf.shell.sourceDocument', 'Source document') }}</DsPill>
        <code>{{ sourceDoc.file_name }}</code>
      </span>
      <div v-if="sourceDoc && sourceDoc.file_name" class="expanded-source">
        <div v-if="sourceDoc.size_bytes" class="expanded-source__row">
          <span class="expanded-source__label">{{ translate('okf.shell.size', 'Size') }}</span>
          <span>{{ fmtBytes(sourceDoc.size_bytes) }}</span>
        </div>
        <div v-if="sourceDoc.file_type" class="expanded-source__row">
          <span class="expanded-source__label">{{ translate('okf.shell.type', 'Type') }}</span>
          <span>{{ sourceDoc.file_type }}</span>
        </div>
        <div v-if="sourceDoc.url" class="expanded-source__row">
          <span class="expanded-source__label">{{ translate('okf.shell.crawlSeed', 'Crawl seed') }}</span>
          <!-- Baseline F-1 (security review, 2026-11-15): source_document.url
               is caller-supplied provenance — it renders as an anchor ONLY
               through the isExternalUrl http(s) allow-list; anything else
               falls back to plain text, so a `javascript:` scheme stamped by
               an older server can never execute here. -->
          <span>
            <a v-if="crawlSeedIsSafe" :href="sourceDoc.url" target="_blank" rel="noopener">{{ sourceDoc.url }}</a>
            <span v-else class="expanded-source__url-text">{{ sourceDoc.url }}</span>
          </span>
        </div>
      </div>
      <div class="okf-shell__actions">
        <DsButton
          variant="primary"
          small
          :disabled="actionBusy || building"
          :title="building ? translate('okf.shell.buildingHint', 'The source file is still being processed') : null"
          @click="onLifecycle"
        >
          {{ lifecycleLabel }}
        </DsButton>
        <!-- INGESTION ⓘ (David, 2026-09-06): only when the next transition IS
             the ingest step — the tip describes that one transition. -->
        <DsInfoTip
          v-if="!building && lifecycleAction === 'ingest'"
          :text="
            translate(
              'okf.glossary.ingestion',
              'The step where a published version is prepared for answering — text is split, embedded and linked. Nothing reaches the assistant before this.'
            )
          "
        />
        <DsButton variant="secondary" small :disabled="actionBusy" @click="versionsOpen = true">
          {{ translate('okf.shell.versions', 'Versions') }}
        </DsButton>
        <!-- Story 1-8 (2026-10-08): the Testing Lab — test the
             vectorized head before/after ingest (publish/approve state or a
             head already present; serving repos test read-only). -->
        <DsButton v-if="showHeadTest" variant="secondary" small :disabled="actionBusy" @click="headTestOpen = true">
          {{ translate('okf.shell.testingLab', 'Testing Lab') }}
        </DsButton>
        <DsButton variant="secondary" small :disabled="logsBusy" @click="logsOpen = true">
          {{ translate('okf.shell.logs', 'Logs') }}
        </DsButton>
        <DsButton variant="ghost" small :disabled="exportBusy" @click="onExport">
          {{ translate('okf.shell.export', 'Export .zip') }}
        </DsButton>
        <DsButton
          v-if="!serving"
          variant="ghost"
          small
          :disabled="actionBusy"
          class="okf-shell__delete"
          @click="deleteOpen = true"
        >
          {{ translate('okf.shell.deleteLabel', 'Delete') }}
        </DsButton>
      </div>
    </header>
    <p v-if="actionError" class="okf-shell__error">{{ actionError }}</p>

    <!-- BUILDING PREVIEW (David, 2026-09-05): while the source file is still
      converting there is NO reviewable content yet — render the live import
      progress card instead of the wizard/editor (whose concepts/manifest/
      links/drafts fetches would all fire against a half-built repo) and
      swap to the real tabs the moment the conversion reaches a terminal
      state. A FAILED conversion shows an actionable error instead. -->
    <div v-if="converting" class="okf-shell__building">
      <BuildProgressCard :repo="repo" />
    </div>
    <div v-else-if="conversionFailed" class="okf-shell__building-failed">
      <p class="okf-shell__building-failed-title">
        {{ translate('okf.glossary.importFailedTitle', 'The import failed — the source file could not be converted.') }}
      </p>
      <p v-if="repo.conversion && repo.conversion.error" class="okf-shell__error">{{ repo.conversion.error }}</p>
      <p class="okf-shell__building-failed-hint">
        {{ translate('okf.glossary.importFailedHint', 'Delete this repository and import the source file again.') }}
      </p>
    </div>
    <DsTabs v-else :tabs="subTabs" :model-value="subTab" @update:model-value="onSubTab">
      <template #default>
        <!-- :key = REPO SWITCH REMOUNTS (David, 2026-09-06, cross-repo
             stale-state class): without it the editor/wizard instances are
             REUSED across repos — openEditor never re-runs, per-repo local
             state (selection, concept lists, wizard steps) leaks, and
             one repo's id can pair with another repo's concept (the
             observed GET /repos/<old>/concepts/<new-concept> 404s). -->
        <OkfStudioWizard
          v-show="subTab === 'wizard'"
          :key="draft && draft.repo_id"
          :draft="draft"
          @reset="$emit('back')"
          @dashboard="$emit('back')"
          @finish="onWizardFinish"
          @update-draft="$emit('update-draft', $event)"
        />
        <OkfRepoEditor
          v-show="subTab === 'editor'"
          :key="repoId"
          :repo-id="repoId"
          :source-file-id="sourceFileId"
          :read-only="readOnly"
        />
      </template>
    </DsTabs>

    <OkfVersionsDialog
      :visible="versionsOpen"
      :repo="repo && repo.repo_id ? repo : null"
      @close="versionsOpen = false"
      @changed="onChanged"
    />

    <OkfLogsDialog :visible="logsOpen" :repo="repo && repo.repo_id ? repo : null" @close="logsOpen = false" />

    <!-- Story 1-8 (2026-10-08): the Testing Lab. -->
    <OkfTestingLabDialog
      :visible="headTestOpen"
      :repo="repo && repo.repo_id ? repo : null"
      @close="headTestOpen = false"
      @changed="onChanged"
    />

    <DsDialog
      class="genie-living-intelligence"
      :visible="publishOpen"
      :title="translate('okf.shell.publish.title', 'Publish')"
      size="sm"
      :actions="publishActions"
      @close="publishOpen = false"
      @action="onPublishAction"
    >
      <p>{{ publishBodyText }}</p>
      <!-- WHAT THE SCAN ACTUALLY SAYS (2026-10-13). Shown BEFORE the steward
           clicks Publish, not only after the gate refuses: a publish that
           succeeds while the curator believes they reviewed something is the
           incident this closes (107 flagged pages, acknowledgement read 0). -->
      <OkfPiiReviewSummary :repo="repo" :repo-id="repoId" class="okf-shell__pii-review" />
      <p v-if="publishError" class="okf-shell__error">{{ publishError }}</p>
      <div v-if="piiBlocked" class="okf-shell__pii">
        <!-- CORRECTION PATH (David, 2026-09-09: "where do I go from here?"):
             the flagged files are CLICKABLE — one click opens the file in the
             editor, where the Flagged entities panel shows every occurrence
             in context. Saving re-scans; the list refreshes on next publish. -->
        <template v-if="flaggedConcepts.length">
          <p class="okf-shell__pii-note">
            {{ translate('okf.shell.pii.reviewHint', 'Click a flagged file to correct it in the editor:') }}
          </p>
          <ul class="okf-shell__pii-list">
            <li v-for="c in flaggedConcepts" :key="c.concept_id">
              <button type="button" class="okf-shell__pii-link" @click="openFlaggedConcept(c.concept_id)">
                {{ c.title || c.concept_id }}
              </button>
            </li>
          </ul>
        </template>
        <p class="okf-shell__pii-note">
          {{
            translate(
              'okf.shell.pii.note',
              'The flagged entities are part of the published content. If you have reviewed them (e.g. official contact details), acknowledge and continue.'
            )
          }}
        </p>
        <DsButton variant="secondary" small :disabled="actionBusy" @click="onAcknowledgeAndPublish">
          {{ translate('okf.shell.pii.ack', 'Acknowledge flagged entities & publish') }}
        </DsButton>
      </div>
    </DsDialog>

    <DsDialog
      class="genie-living-intelligence"
      :visible="deleteOpen"
      :title="translate('okf.shell.delete.title', 'Delete repository')"
      size="sm"
      :actions="deleteActions"
      @close="deleteOpen = false"
      @action="onDeleteAction"
    >
      <p>
        {{
          translate(
            'okf.shell.delete.body',
            'This permanently removes the repository, its concepts, indexed content, graph and bundle artifacts.'
          )
        }}
        <strong>{{ repoName }}</strong>
      </p>
      <p v-if="deleteError" class="okf-shell__error">{{ deleteError }}</p>
    </DsDialog>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import translateMixin from '../../../mixins/translateMixin';
import DsButton from '../../ds/Button.vue';
import DsDialog from '../../ds/Dialog.vue';
import DsInfoTip from '../../ds/InfoTip.vue';
import DsPill from '../../ds/Pill.vue';
import DsStatusTag from '../../ds/StatusTag.vue';
import DsTabs from '../../ds/Tabs.vue';
import OkfStudioWizard from '../StudioWizard.vue';
import OkfRepoEditor from './RepoEditor.vue';
import OkfVersionsDialog from './VersionsDialog.vue';
import OkfTestingLabDialog from './TestingLabDialog.vue';
import OkfLogsDialog from './LogsDialog.vue';
import OkfPiiReviewSummary from './PiiReviewSummary.vue';
import BuildProgressCard from './BuildProgressCard.vue';
import okfRepoOps from '../../../services/okfRepoOps';
import { isExternalUrl } from '../../../utils/document-opener';

const STATE_LABELS = {
  publish: 'Published',
  retracted: 'Retracted',
  review: 'In review',
  approve: 'In review',
  draft: 'Draft',
  register: 'Draft'
};

const LIFECYCLE_LABELS = {
  submit: 'Submit for review',
  approve: 'Approve',
  publish: 'Publish',
  ingest: 'Ingest',
  retract: 'Retract'
};

export default {
  name: 'OkfRepoEditorShell',
  components: {
    DsButton,
    DsDialog,
    DsInfoTip,
    DsPill,
    DsStatusTag,
    DsTabs,
    OkfStudioWizard,
    OkfRepoEditor,
    OkfVersionsDialog,
    OkfTestingLabDialog,
    OkfLogsDialog,
    OkfPiiReviewSummary,
    BuildProgressCard
  },
  mixins: [translateMixin],
  props: {
    repoId: { type: String, required: true },
    draft: { type: Object, default: null },
    sourceFileId: { type: String, default: null }
  },
  emits: ['back', 'refresh', 'update-draft'],
  data() {
    return {
      versionsOpen: false,
      headTestOpen: false,
      logsOpen: false,
      logsBusy: false,
      publishOpen: false,
      publishError: '',
      piiBlocked: false,
      deleteOpen: false,
      deleteError: '',
      actionBusy: false,
      exportBusy: false,
      actionError: '',
      pollTimer: null,
      pollBusy: false
    };
  },
  computed: {
    ...mapGetters('okf', ['editorSubTab', 'repoById', 'conceptsByRepo']),
    // CORRECTION PATH: the repo's flagged concepts (from the fetched list —
    // pii_state rides the list projection), shown clickable in the dialog.
    flaggedConcepts() {
      return this.conceptsByRepo(this.repoId).filter((c) => c && c.pii_state === 'hit');
    },
    subTab() {
      return this.editorSubTab;
    },
    repo() {
      return this.repoById(this.repoId) || {};
    },
    repoName() {
      return this.repo.name || this.repoId;
    },
    serving() {
      return !!(this.repo.lifecycle_state === 'publish' && this.repo.ingested_at);
    },
    /** The Testing Lab is ALWAYS reachable (David, 2026-11-02, hadith
     * Sunni Nawawi: he was stuck curating with no way to build/test the
     * head — the old gate required publish/approve state or an existing
     * head, which is backwards: the FIRST head is built inside the Lab,
     * from saved tags, before any publish). The dialog itself owns the
     * no-head state: a "no head" badge, the Rebuild-head action, and the
     * guidance to save tags first when frontmatter is missing. Serving
     * repos still test read-only (dialog-internal). */
    showHeadTest() {
      return !!this.repo;
    },
    readOnly() {
      return this.serving;
    },
    building() {
      // BUILDING GATE (David, 2026-09-02): mirror of the server's
      // buildingBlocker — conversion active or concepts indexing.
      return okfRepoOps.isBuilding(this.repo);
    },
    converting() {
      // BUILDING PREVIEW: the source file is still converting — no reviewable
      // content exists yet, so the tabs stay replaced by the progress card.
      // Terminal vocabulary single-sourced with isBuilding ('done'|'failed').
      const c = this.repo.conversion;
      return !!(c && !['done', 'failed'].includes(c.status));
    },
    conversionFailed() {
      const c = this.repo.conversion;
      return !!(c && c.status === 'failed');
    },
    graphName() {
      return this.repo.ingested_graph_name || '';
    },
    stateLabel() {
      const s = this.repo.lifecycle_state;
      if (s === 'publish' && this.serving) return this.translate('okf.shell.state.ingested', 'Ingested');
      const label = STATE_LABELS[s] || 'Draft';
      return this.translate('okf.shell.state.' + (s || 'draft'), label);
    },
    stateVariant() {
      const s = this.repo.lifecycle_state;
      if (s === 'publish' && this.serving) return 'success';
      if (s === 'publish') return 'success';
      if (s === 'retracted') return 'warning';
      if (s === 'review' || s === 'approve') return 'pending';
      return 'info';
    },
    lifecycleAction() {
      const s = this.repo.lifecycle_state;
      if (s === 'review') return 'approve';
      if (s === 'approve') return 'publish';
      if (s === 'publish' && this.serving) return 'retract';
      if (s === 'publish') return 'ingest';
      if (s === 'retracted') return 'ingest';
      return 'submit';
    },
    lifecycleLabel() {
      if (this.building) return this.translate('okf.shell.building', 'Building…');
      const a = this.lifecycleAction;
      return this.translate('okf.lifecycle.' + a, LIFECYCLE_LABELS[a]);
    },
    bundleName() {
      return (this.repo.bundle && this.repo.bundle.file_name) || '';
    },
    sourceDoc() {
      return this.repo.source_document || null;
    },
    // Baseline F-1 (security review, 2026-11-15): the crawl-seed url renders
    // as an anchor only through the http(s) allow-list — the same predicate
    // every other stored-URL renderer uses (document-opener.js). A value a
    // pre-fix server stamped (or anything a future stamp misses) falls back
    // to plain text.
    crawlSeedIsSafe() {
      return isExternalUrl(this.sourceDoc && this.sourceDoc.url);
    },
    sourceTooltip() {
      const d = this.sourceDoc || {};
      const parts = [];
      if (d.size_bytes) parts.push(this.fmtBytes(d.size_bytes));
      if (d.file_type) parts.push(d.file_type);
      if (d.uploaded_date) parts.push('uploaded ' + String(d.uploaded_date).slice(0, 10));
      if (d.crawl_job_id) parts.push('crawl job ' + d.crawl_job_id);
      return parts.join(' · ');
    },
    publishBodyText() {
      const next = (this.repo.version || 0) + 1;
      const file = (this.repo.name || this.repoId) + '-v' + next + '.zip';
      return this.translate(
        'okf.shell.publish.body',
        'Publishing mints v{n} and stores bundle "{file}" in the document repository, superseding any previous zip. The new version is not serving until you Ingest it.'
      )
        .replace('{n}', String(next))
        .replace('{file}', file);
    },
    publishActions() {
      return [
        { key: 'cancel', label: this.translate('common.cancel', 'Cancel'), variant: 'secondary' },
        { key: 'confirm', label: this.translate('okf.shell.publish.confirm', 'Publish'), variant: 'primary' }
      ];
    },
    subTabs() {
      return [
        { value: 'editor', label: this.translate('okf.shell.tab.editor', 'Editor') },
        { value: 'wizard', label: this.translate('okf.shell.tab.wizard', 'Wizard') }
      ];
    },
    deleteActions() {
      return [
        { key: 'cancel', label: this.translate('common.cancel', 'Cancel'), variant: 'secondary' },
        { key: 'confirm', label: this.translate('okf.shell.delete.confirm', 'Delete'), variant: 'danger' }
      ];
    }
  },
  mounted() {
    // Same store poll as the dashboard (the 11-hour ghost fix): while the
    // repo builds, refresh the list every 5s so the building panel swaps to
    // the real editor the moment the conversion reaches a terminal state.
    this.pollTimer = setInterval(this.pollBuilding, 5000);
  },
  beforeUnmount() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  },
  methods: {
    async pollBuilding() {
      if (this.pollBusy) return;
      if (!okfRepoOps.isBuilding(this.repo)) return;
      this.pollBusy = true;
      try {
        await this.$store.dispatch('okf/fetchRepos', { stage: 'all' });
      } catch {
        /* transient — the next tick retries */
      } finally {
        this.pollBusy = false;
      }
    },
    fmtBytes(n) {
      if (!Number.isFinite(n) || n <= 0) return '';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0;
      let v = n;
      while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i += 1;
      }
      return v.toFixed(v >= 10 || i === 0 ? 0 : 1) + ' ' + units[i];
    },
    onSubTab(v) {
      this.$store.dispatch('okf/setEditorSubTab', v);
    },
    // WIZARD HANDOFF (field bugs #1028 + #1032): the shell's embedded wizard
    // never wired @finish/@dashboard — step 10's "Open the Editor" and
    // "Open the Dashboard" emitted into the void and died as silent no-ops
    // (jest stayed green: the standalone StudioTab wizard HAS both wired,
    // so only the card-opened shell path was dead). Amendment A: finishing
    // hands off to the EDITOR sub-tab; "Open the Dashboard" goes back.
    onWizardFinish() {
      this.$store.dispatch('okf/setEditorSubTab', 'editor');
    },
    async onLifecycle() {
      if (this.building) return; // the server refuses it anyway — never even try
      const action = this.lifecycleAction;
      if (action === 'publish') {
        this.publishError = '';
        this.piiBlocked = false;
        this.publishOpen = true; // direct confirm — the Versions dialog is for the ledger
        return;
      }
      this.actionBusy = true;
      this.actionError = '';
      const res = await this.$store.dispatch('okf/lifecycleTransition', { repoId: this.repoId, action });
      this.actionBusy = false;
      if (!res.ok) {
        // #80361: the helper returns an i18n KEY (or the server's own
        // message) — translate keys so a ru/ar/fr steward reads their
        // language, not an English paragraph.
        this.actionError = okfRepoOps.translateLifecycleError(
          okfRepoOps.friendlyLifecycleError(res.code, res.message),
          this.translate
        );
        return;
      }
      // P0-UI (David, 2026-09-08, verbatim): "when the Ingest button is
      // clicked, there must be some reaction/response/indication" — the
      // editor CLOSES and the dashboard takes over: the card sits in the
      // Published lane with the Re-draining chip + spinner, and the store
      // poll keeps it fresh until the drain settles.
      if (action === 'ingest') {
        this.$emit('refresh');
        this.$emit('back');
        return;
      }
      this.$emit('refresh');
    },
    async onPublishAction(key) {
      if (key === 'cancel') {
        this.publishOpen = false;
        return;
      }
      if (key !== 'confirm') return;
      this.actionBusy = true;
      this.publishError = '';
      this.piiBlocked = false;
      const res = await this.$store.dispatch('okf/lifecycleTransition', { repoId: this.repoId, action: 'publish' });
      this.actionBusy = false;
      if (!res.ok) {
        this.publishError = okfRepoOps.translateLifecycleError(
          okfRepoOps.friendlyLifecycleError(res.code, res.message),
          this.translate
        );
        if (res.code === 'PII_GATE_BLOCKED') this.piiBlocked = true;
        return; // keep the dialog open — the steward decides on the ack
      }
      this.publishOpen = false;
      this.$emit('refresh');
    },
    // One click = the flagged file opens in the editor (the Flagged entities
    // panel shows every occurrence); the publish dialog closes. The sub-tab
    // switch is part of the promise (round 17, #80356): with the WIZARD tab
    // active (StudioTab's resume default) the editor pane is v-show-hidden —
    // committing the selection alone lands the click somewhere invisible.
    openFlaggedConcept(conceptId) {
      this.publishOpen = false;
      this.$store.commit('okf/setSelectedConcept', conceptId);
      this.$store.dispatch('okf/setEditorSubTab', 'editor');
    },
    async onAcknowledgeAndPublish() {
      // The explicit, audited steward decision: reviewed flagged entities.
      this.actionBusy = true;
      try {
        await okfRepoOps.acknowledgePii(this.repoId, true);
      } catch (err) {
        this.actionBusy = false;
        this.publishError = err.message || 'Acknowledgement failed';
        return;
      }
      this.actionBusy = false;
      await this.onPublishAction('confirm');
    },
    async onExport() {
      this.exportBusy = true;
      this.actionError = '';
      try {
        await okfRepoOps.exportRepoZip(this.repo);
      } catch (err) {
        this.actionError = err.message || 'Export failed';
      } finally {
        this.exportBusy = false;
      }
    },
    onChanged() {
      this.$emit('refresh');
    },
    async onDeleteAction(key) {
      if (key === 'cancel') {
        this.deleteOpen = false;
        return;
      }
      if (key !== 'confirm') return;
      this.actionBusy = true;
      this.deleteError = '';
      const res = await this.$store.dispatch('okf/deleteRepoAction', { repoId: this.repoId });
      this.actionBusy = false;
      this.deleteOpen = false;
      if (!res.ok) {
        this.actionError = res.message || 'Delete failed';
        return;
      }
      this.$emit('back'); // the repo is gone — return to the dashboard
    }
  }
};
</script>

<style scoped>
.okf-shell__header {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  flex-wrap: wrap;
}
.okf-shell__name {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--fg);
}
.okf-shell__version {
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-shell__bundle code,
.okf-shell__graph code {
  background: var(--bg);
  border: 1px solid var(--border);
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
}
.okf-shell__source {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
}
.okf-shell__source code {
  background: var(--bg);
  border: 1px solid var(--border);
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
}
.expanded-source {
  display: flex;
  gap: var(--space-md);
  flex-basis: 100%;
  font-size: var(--text-xs);
  color: var(--muted);
}
.expanded-source__row {
  display: inline-flex;
  gap: var(--space-xs);
}
.expanded-source__label {
  color: var(--muted-soft, var(--muted));
}
.expanded-source__row a {
  color: var(--accent);
  text-decoration: none;
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: inline-block;
  vertical-align: bottom;
}
.okf-shell__actions {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  margin-left: auto;
  flex-wrap: wrap;
}
.okf-shell__delete {
  --ds-btn-ghost-color: var(--danger);
}
.okf-shell__pii {
  margin-top: var(--space-sm);
}
.okf-shell__pii-review {
  margin-bottom: var(--space-sm);
}
.okf-shell__pii-note {
  margin: 0 0 var(--space-xs);
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-shell__pii-list {
  margin: 0 0 var(--space-sm);
  padding: 0 0 0 var(--space-md);
  columns: 2;
  column-gap: var(--space-lg);
  font-size: var(--text-sm);
}
.okf-shell__pii-link {
  background: none;
  border: none;
  padding: 0;
  color: var(--accent);
  cursor: pointer;
  text-decoration: underline;
  font: inherit;
  text-align: left;
}
.okf-shell__pii-link:hover {
  color: var(--accent, var(--accent));
}
.okf-shell__error {
  margin: var(--space-xs) 0 0;
  color: var(--danger);
  font-size: var(--text-sm);
}
.okf-shell__building {
  max-width: 420px;
}
.okf-shell__building-failed {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  padding: var(--space-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--warning-bg, var(--bg));
}
.okf-shell__building-failed-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--fg);
}
.okf-shell__building-failed-hint {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--muted);
}
</style>
