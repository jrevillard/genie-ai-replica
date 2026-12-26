<!-- OkfStudioDashboard.vue — Story #978 lifecycle edition (David, 2026-08-28).
  Five lifecycle lanes — Import / In review / Published / Ingested /
  Retracted. Published != Ingested: the serving flag separates them.
  Each card carries the repo's contextual lifecycle action, Versions, Export
  and Delete (hidden while an ingested version is serving — retract first).
  Card click opens the editor; action buttons never trigger the open. -->
<template>
  <div class="okf-dashboard">
    <header class="okf-dashboard__bar">
      <div class="okf-dashboard__bar-left">
        <h3 class="okf-dashboard__title">{{ translate('okf.dashboard.title', 'Repositories') }}</h3>
        <DsInfoTip
          :text="
            translate(
              'okf.dashboard.tipTitle',
              'Every curated knowledge repository in one place. Each card sits in a lifecycle lane — the lane tells you whether the repository can serve answers yet.'
            )
          "
        />
        <span class="okf-dashboard__count">{{ totalCount }}</span>
        <span v-if="actionError" class="okf-dashboard__action-error">{{ actionError }}</span>
      </div>
      <div class="okf-dashboard__bar-right">
        <DsButton variant="primary" @click="$emit('new')">{{
          translate('okf.dashboard.new', '+ New repository')
        }}</DsButton>
      </div>
    </header>

    <div v-if="expertMode" class="s">
      <DsSelect
        v-model="filters.domain"
        class="okf-dashboard__filter-domain"
        :aria-label="translate('okf.dashboard.filter.domain', 'Filter by subject area')"
      >
        <option v-for="opt in domainFilterOptions" :key="opt.value" :value="opt.value">
          {{ opt.value === '' ? translate('okf.dashboard.filter.allDomains', opt.label) : opt.label }}
        </option>
      </DsSelect>
      <DsInfoTip
        :text="
          translate(
            'okf.dashboard.filterTip.domain',
            'Narrow the board to one subject area. The options come from the curated Knowledge Hierarchy — not free text.'
          )
        "
      />
      <DsInput v-model="filters.search" :placeholder="translate('okf.dashboard.search', 'Search...')" />
      <DsInfoTip
        :text="
          translate(
            'okf.dashboard.filterTip.search',
            'Filters the board by repository name as you type; combine it with the subject-area filter.'
          )
        "
      />
      <DsButton variant="ghost" small @click="refreshAll">{{ translate('common.refresh', 'Refresh') }}</DsButton>
    </div>

    <div class="okf-dashboard__lanes">
      <section v-for="lane in lanes" :key="lane.key" class="okf-dashboard__lane">
        <header class="okf-dashboard__lane-header">
          <h4>{{ translate('okf.dashboard.lane.' + lane.key, lane.label) }}</h4>
          <DsInfoTip :text="translate('okf.dashboard.laneTip.' + lane.key, lane.tip)" />
          <span class="okf-dashboard__lane-count">{{ reposInLane(lane.key).length }}</span>
        </header>
        <p v-if="reposInLane(lane.key).length === 0" class="okf-dashboard__empty">
          {{ translate('okf.dashboard.laneEmpty.' + lane.key, lane.emptyText) }}
        </p>
        <div
          v-for="r in reposInLane(lane.key)"
          :key="r.repo_id"
          class="okf-dashboard__card-wrap"
          :data-test-id="`okf-studio-card-${r.repo_id}`"
        >
          <button
            type="button"
            class="okf-dashboard__card"
            :class="cardClasses(r)"
            :data-test-id="`okf-studio-repo-${r.repo_id}`"
            @click="onCardClick(r)"
            @mouseenter="onCardEnter(r, $event)"
            @mouseleave="onCardLeave"
          >
            <span class="okf-dashboard__card-row">
              <input
                v-if="canBulk(r)"
                type="checkbox"
                class="okf-dashboard__card-checkbox"
                :checked="isSelected(r.repo_id)"
                :aria-label="selectAria(r)"
                @click.stop="toggleSelected(r.repo_id)"
              />
              <span class="okf-dashboard__card-name">{{ r.name || r.repo_id }}</span>
              <span v-if="r.version" class="okf-dashboard__card-version">v{{ r.version }}</span>
            </span>
            <span class="okf-dashboard__card-row okf-dashboard__card-row--meta">
              <!-- BUILDING GATE (David, 2026-09-02; import/RAG boundary
                2026-09-03): an animated build state — the import runs in the
                background and the card stays in this lane until it completes. -->
              <!-- P0-UI (David, 2026-09-08): a genuinely-running drain spins
                   too — the chip alone left the card looking frozen. -->
              <DsSpinner v-if="isBuilding(r) || isRedraining(r)" size="sm" :aria-label="buildingAria(r)" />
              <DsHealthRing v-else :score="healthScore(r)" :size="'sm'" :aria-label="healthAria(r)" />
              <span class="okf-dashboard__card-count">
                {{ r.concept_count || 0 }} {{ translate('okf.dashboard.topics', 'topics') }}
              </span>
              <span class="okf-dashboard__card-stage">{{ stageLabel(r) }}</span>
              <!-- P0-UI (David, 2026-09-08): a publish-state repo whose drain
                   is running shows this chip INSTEAD of any Building/Import
                   presentation. Covers the serving re-drain AND the
                   between-state after a re-ingest click. -->
              <DsPill
                v-if="isRedraining(r)"
                variant="info"
                class="okf-dashboard__redrain"
                :title="translate('okf.dashboard.stage.redraining', 'Re-draining…')"
              >
                <span class="okf-dashboard__redrain-text">{{
                  translate('okf.dashboard.stage.redraining', 'Re-draining…')
                }}</span>
              </DsPill>
              <!-- P0-UI: an honest FAILED drain (65's honest row-failures). -->
              <DsPill
                v-if="isDrainFailed(r)"
                variant="danger"
                class="okf-dashboard__redrain"
                :title="translate('okf.dashboard.stage.drainFailed', 'Ingest failed')"
              >
                <span class="okf-dashboard__redrain-text">{{
                  translate('okf.dashboard.stage.drainFailed', 'Ingest failed')
                }}</span>
              </DsPill>
              <!-- Cross-repo queue context (spec #1020 §5.7): while this
                repo's drain runs, show how many concepts are queued here and
                how many repos share the worker — the visibility whose absence
                made the 2026-09-25 cross-repo starvation invisible. -->
              <DsPill v-if="queueContext(r)" variant="info" class="okf-dashboard__redrain" :title="queueLabel(r)">
                <span class="okf-dashboard__redrain-text">{{ queueLabel(r) }}</span>
              </DsPill>
            </span>
          </button>
          <div class="okf-dashboard__card-actions" role="group" :aria-label="actionsAria(r)">
            <!-- Building: NO lifecycle action is offered (the server refuses
              transitions with 409 BUILD_IN_PROGRESS while an import runs) —
              a disabled chip tells the steward to wait. An ingest drain on a
              published repo shows Ingesting… instead. -->
            <DsButton v-if="isImporting(r)" variant="secondary" small disabled>
              {{ translate('okf.dashboard.card.building', 'Building…') }}
            </DsButton>
            <DsButton v-else-if="isDraining(r)" variant="secondary" small disabled>
              {{ translate('okf.dashboard.card.ingesting', 'Ingesting…') }}
            </DsButton>
            <DsButton v-else variant="secondary" small :disabled="actionBusy" @click.stop="onLifecycle(r)">
              {{ contextualLabel(r) }}
            </DsButton>
            <DsInfoTip
              :text="
                translate(
                  'okf.dashboard.tipLifecycle',
                  'The next lifecycle step for this repository: Submit for review, Approve, Publish (mints a version), Ingest (makes it serve answers) or Retract (stops serving).'
                )
              "
            />
            <!-- BROWSE (the dashboard's entry into the W9 concept-tree
              browser): read-only, so unlike the lifecycle verbs it is
              offered on EVERY card in EVERY state — a Building or Draining
              repo can be inspected while it works, and the busy guard that
              locks the mutating buttons does not apply to a read. StudioTab
              hosts the dialog (one store slice, one visible state). -->
            <DsButton variant="ghost" small data-test-id="okf-studio-browse" @click.stop="onBrowse(r)">
              {{ translate('okf.dashboard.card.browse', 'Browse') }}
            </DsButton>
            <!-- Unpublish (2026-09-25): publish → review. A published repo
              (serving or not) can be reverted to In Review for corrections —
              stops RAG serving immediately, the bundle zip stays. Confirm
              dialog first (it pulls live content out of the serving lane).
              #1043: an Ingested repo MUST be retracted first — unpublishing
              while ingested would orphan live RAG chunks. The button is
              hidden (not greyed) to match the Delete card's invariant;
              the contextual 'Retract' button on the same card is the
              path forward. Reappears once the repo is retracted. -->
            <DsButton
              v-if="r.lifecycle_state === 'publish' && !isServing(r) && !isImporting(r) && !isDraining(r)"
              variant="ghost"
              small
              :disabled="actionBusy"
              @click.stop="onUnpublishAsk(r)"
            >
              {{ translate('okf.lifecycle.unpublish', 'Unpublish') }}
            </DsButton>
            <DsInfoTip
              v-if="r.lifecycle_state === 'publish' && !isServing(r) && !isImporting(r) && !isDraining(r)"
              :text="
                translate(
                  'okf.dashboard.tipUnpublish',
                  'Returns a published repository to In review for fixes. It stops being published; the zip and version history are kept.'
                )
              "
            />
            <!-- RE-INGEST FAILED CONCEPTS (David, 2026-10-14). Visible ONLY on an
              ingested repo — "the Re-Ingest menu must only be available after a
              repo is ingested". The condition is deliberately the SAME expression
              that makes contextualAction() return 'retract', so this affordance
              can never disagree with the state machine beside it.
              Hidden (not greyed) when a drain is already running: the server
              would answer 409 DRAIN_IN_PROGRESS anyway, and a dead button that
              looks live is worse than an absent one. -->
            <DsButton v-if="canReingest(r)" variant="ghost" small :disabled="actionBusy" @click.stop="onReingestAsk(r)">
              {{
                translate('okf.dashboard.reingest.failed', 'Re-ingest failed').replace(
                  '{n}',
                  String(r.failed_count || 0)
                )
              }}
            </DsButton>
            <DsInfoTip
              v-if="canReingest(r)"
              :text="
                translate(
                  'okf.dashboard.tipReingest',
                  'Retries indexing for only the topics that failed; already-searchable topics are untouched.'
                )
              "
            />
            <!-- Story 1-8 (2026-10-08): the Testing Lab. Visible
                 on the Published AND Ingested lanes (both are lifecycle_state
                 'publish'; ingested_at splits them) — testing the vectorized
                 head is the pre-ingest accuracy gate and stays available on
                 serving repos for verification. -->
            <DsButton
              v-if="r.lifecycle_state === 'publish' && !isImporting(r) && !isDraining(r)"
              variant="ghost"
              small
              :disabled="actionBusy"
              @click.stop="onHeadTest(r)"
            >
              {{ translate('okf.dashboard.card.testingLab', 'Testing Lab') }}
            </DsButton>
            <DsInfoTip
              v-if="r.lifecycle_state === 'publish' && !isImporting(r) && !isDraining(r)"
              :text="
                translate(
                  'okf.dashboard.tipTestingLab',
                  'Tests whether chat questions route to this repository and whether its content can answer them — run it before hand-off.'
                )
              "
            />
            <DsButton variant="ghost" small :disabled="actionBusy" @click.stop="onVersions(r)">
              {{ translate('okf.dashboard.card.versions', 'Versions') }}
            </DsButton>
            <DsInfoTip
              :text="
                translate(
                  'okf.dashboard.tipVersions',
                  'Every frozen snapshot of this repository, with its zip package and whether it reached the search index.'
                )
              "
            />
            <DsButton variant="ghost" small :disabled="actionBusy" @click.stop="onLogs(r)">
              {{ translate('okf.dashboard.card.logs', 'Logs') }}
            </DsButton>
            <DsButton variant="ghost" small :disabled="exportBusy" @click.stop="onExport(r)">
              {{ translate('okf.dashboard.card.export', 'Export') }}
            </DsButton>
            <DsInfoTip
              :text="
                translate(
                  'okf.dashboard.tipExport',
                  'Downloads the repository as a zip bundle (topics, structure, metadata) for backup or moving to another system.'
                )
              "
            />
            <!-- Rename/Delete stay disabled while an import (Building) or drain
              (Ingesting) holds repo identity — same reasoning as the disabled
              lifecycle chip above: the server refuses mid-flight transitions;
              renaming/deleting under a running worker races the drain. -->
            <DsButton
              v-if="!isServing(r)"
              variant="ghost"
              small
              :disabled="actionBusy || isImporting(r) || isDraining(r)"
              @click.stop="onRenameAsk(r)"
            >
              {{ translate('okf.dashboard.card.rename', 'Rename') }}
            </DsButton>
            <DsButton
              v-if="!isServing(r)"
              variant="ghost"
              small
              :disabled="actionBusy || isImporting(r) || isDraining(r)"
              class="okf-dashboard__card-delete"
              @click.stop="onDeleteAsk(r)"
            >
              {{ translate('okf.dashboard.card.delete', 'Delete') }}
            </DsButton>
          </div>
        </div>
      </section>
    </div>

    <!-- Publish confirm: mints vN+1 + supersedes the previous bundle zip. -->
    <DsDialog
      class="genie-living-intelligence"
      :visible="publishAsk !== null"
      :title="translate('okf.dashboard.publish.title', 'Publish')"
      size="sm"
      :actions="publishActions"
      @close="onPublishDialogClose"
      @action="onPublishAction"
    >
      <p>{{ publishBodyText }}</p>
      <!-- WHAT THE SCAN ACTUALLY SAYS (2026-10-13). Rendered BEFORE the
           confirm, not only after the gate refuses: the incident was a
           publish that SUCCEEDED carrying 107 flagged pages while the
           acknowledgement record read 0. -->
      <OkfPiiReviewSummary
        v-if="publishAsk"
        :repo="publishAsk"
        :repo-id="publishAsk.repo_id"
        class="okf-dashboard__pii-review"
      />
      <p v-if="publishError" class="okf-dashboard__dialog-error">{{ publishError }}</p>
      <!-- Spinner while the lifecycle publish request is in flight (bundle
        export + zip transfer to doc-repo can take a while on large repos) —
        the dialog must show progress, not sit silent. -->
      <DsSpinner v-if="publishBusy" size="sm" class="okf-dashboard__publish-busy">
        {{ translate('okf.dashboard.publish.inProgress', 'Publishing — exporting and transferring the bundle…') }}
      </DsSpinner>
      <div v-if="piiBlocked">
        <p class="okf-dashboard__pii-note">
          {{
            translate(
              'okf.dashboard.pii.note',
              'The flagged entities are part of the published content. If you have reviewed them (e.g. official contact details), acknowledge and continue.'
            )
          }}
        </p>
        <DsButton variant="secondary" small :disabled="actionBusy || publishBusy" @click="onAcknowledgeAndPublish">
          {{ translate('okf.dashboard.pii.ack', 'Acknowledge flagged entities & publish') }}
        </DsButton>
      </div>
    </DsDialog>

    <DsDialog
      class="genie-living-intelligence"
      :visible="deleteAsk !== null"
      :title="translate('okf.dashboard.delete.title', 'Delete repository')"
      size="sm"
      :actions="deleteActions"
      @close="deleteAsk = null"
      @action="onDeleteAction"
    >
      <p>
        {{
          translate(
            'okf.dashboard.delete.body',
            'This permanently removes the repository, its concepts, indexed content, graph and bundle artifacts. It cannot be undone.'
          )
        }}
        <strong>{{ deleteAsk && (deleteAsk.name || deleteAsk.repo_id) }}</strong>
      </p>
      <!-- W8 (#925 split ruling): the steward's WHY, optional — audited
        server-side on the delete row. Kept short by the server (500-char cap);
        whitespace-only is treated as no reason. -->
      <div class="okf-dashboard__dialog-field">
        <label for="delete-reason">{{ translate('okf.dashboard.delete.reasonLabel', 'Reason (optional)') }}</label>
        <DsInput
          id="delete-reason"
          v-model="deleteReason"
          type="textarea"
          :rows="2"
          :placeholder="
            translate(
              'okf.dashboard.delete.reasonPlaceholder',
              'e.g. GDPR erasure request, retired dataset, created by mistake'
            )
          "
          :disabled="actionBusy"
        />
      </div>
      <p v-if="deleteError" class="okf-dashboard__dialog-error">{{ deleteError }}</p>
    </DsDialog>

    <!-- Unpublish confirm (2026-09-25): pulls the repo out of the serving lane
      immediately; bundle zip + version history stay. Repo returns to In Review
      for corrections; publish (mints vN+1) + Ingest to serve again. -->
    <DsDialog
      class="genie-living-intelligence"
      :visible="unpublishAsk !== null"
      :title="translate('okf.dashboard.unpublish.title', 'Unpublish')"
      size="sm"
      :actions="unpublishActions"
      @close="unpublishAsk = null"
      @action="onUnpublishAction"
    >
      <p>
        {{ unpublishBodyText }}
        <strong>{{ unpublishAsk && (unpublishAsk.name || unpublishAsk.repo_id) }}</strong>
      </p>
      <p v-if="unpublishError" class="okf-dashboard__dialog-error">{{ unpublishError }}</p>
    </DsDialog>

    <!-- Re-ingest confirm (2026-10-14). The live failed count is fetched on
      OPEN from GET /:repo_id/metrics, NOT read from rag_ingestion.failed_concepts:
      that field is a settle-time snapshot and is wiped to [] the moment the
      drain arms, so it would show a stale or zero number. -->
    <DsDialog
      class="genie-living-intelligence"
      :visible="reingestAsk !== null"
      :title="translate('okf.dashboard.reingest.title', 'Re-ingest failed concepts')"
      size="sm"
      :actions="reingestActions"
      @close="onReingestClose"
      @action="onReingestAction"
    >
      <p v-if="reingestLoading">
        {{ translate('okf.dashboard.reingest.counting', 'Checking how many concepts failed…') }}
      </p>
      <template v-else>
        <p>
          {{ reingestBodyText }}
          <strong>{{ reingestAsk && (reingestAsk.name || reingestAsk.repo_id) }}</strong>
        </p>
        <p v-if="reingestError" class="okf-dashboard__dialog-error">{{ reingestError }}</p>
      </template>
    </DsDialog>

    <DsDialog
      class="genie-living-intelligence"
      :visible="bulkOpen"
      :title="translate('okf.dashboard.bulk.title', 'Publish selected repositories')"
      size="md"
      :actions="[
        { key: 'cancel', label: translate('common.cancel', 'Cancel'), variant: 'secondary' },
        {
          key: 'publish',
          disabled: bulkBusy,
          label: translate('okf.dashboard.bulk.publishConfirm', 'Publish {n}').replace(
            '{n}',
            String(selectedIds.length)
          ),
          variant: 'primary'
        }
      ]"
      @close="bulkOpen = false"
      @action="onBulkAction"
    >
      <p>
        {{
          translate(
            'okf.dashboard.bulk.body',
            'Each repository is published with the full gate check (PII review, indexing, conformance). Per-repository outcomes:'
          )
        }}
      </p>
      <ul class="okf-dashboard__bulk-results">
        <li
          v-for="r in bulkResults"
          :key="r.repo_id"
          :class="r.ok ? 'okf-dashboard__bulk-ok' : 'okf-dashboard__bulk-fail'"
        >
          {{ r.name || r.repo_id }} — {{ r.ok ? '✓ published' : '✗ ' + (r.code || 'failed') }}
        </li>
      </ul>
      <p v-if="bulkResults.length === 0" class="okf-dashboard__bulk-pending">
        {{ translate('okf.dashboard.bulk.pending', 'Confirm to publish the selected repositories.') }}
      </p>
    </DsDialog>

    <OkfVersionsDialog
      :visible="versionsRepo !== null"
      :repo="versionsRepo"
      @close="versionsRepo = null"
      @changed="onVersionsChanged"
    />

    <!-- Story 1-8 (2026-10-08): the Testing Lab. -->
    <OkfTestingLabDialog
      :visible="headTestRepo !== null"
      :repo="headTestRepo"
      @close="headTestRepo = null"
      @changed="onHeadTestChanged"
    />

    <OkfLogsDialog :visible="logsOpen" :repo="logsRepo" @close="logsOpen = false" />

    <OkfRenameRepoDialog
      :visible="renameRepo !== null"
      :repo="renameRepo"
      @close="renameRepo = null"
      @renamed="onRenamed"
    />

    <!-- BUILDING GATE hover popup (David, 2026-09-03): a live progress
      metrics card for building repos. Teleported to <body> so the lanes'
      overflow never clips it; fixed-positioned under the hovered card. -->
    <Teleport to="body">
      <div
        v-if="buildHover"
        class="okf-build-pop"
        :style="buildPopStyle"
        @mouseenter="onPopEnter"
        @mouseleave="onCardLeave"
      >
        <OkfBuildProgressCard :repo="buildHover" />
      </div>
    </Teleport>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import translateMixin from '../../mixins/translateMixin';
import DsButton from '../ds/Button.vue';
import DsDialog from '../ds/Dialog.vue';
import DsInput from '../ds/Input.vue';
import DsPill from '../ds/Pill.vue';
import DsSelect from '../ds/Select.vue';
import DsHealthRing from '../ds/HealthRing.vue';
import DsSpinner from '../ds/Spinner.vue';
import DsInfoTip from '../ds/InfoTip.vue';
import OkfVersionsDialog from './editor/VersionsDialog.vue';
import OkfTestingLabDialog from './editor/TestingLabDialog.vue';
import OkfLogsDialog from './editor/LogsDialog.vue';
import OkfRenameRepoDialog from './editor/RenameRepoDialog.vue';
import OkfBuildProgressCard from './editor/BuildProgressCard.vue';
import OkfPiiReviewSummary from './editor/PiiReviewSummary.vue';
import okfRepoOps from '../../services/okfRepoOps';

const LANES = [
  {
    key: 'draft',
    label: 'Import',
    emptyText: 'Nothing importing yet',
    tip: 'New repositories land here while their source files are converted into topics. Each card shows its health ring (a 0–100 tidiness score), its topic count and progress chips. When building finishes, the card moves to In review.'
  },
  {
    key: 'in_review',
    label: 'In review',
    emptyText: 'Nothing in review',
    tip: 'Waiting for a reviewer. Approve, then Publish mints a frozen version of the topics. Nothing serves to answers from this lane.'
  },
  {
    key: 'published',
    label: 'Published',
    emptyText: 'No published repositories yet',
    tip: 'A version is minted and its zip stored, but it does not answer queries yet. Ingest moves it to the Ingested lane.'
  },
  {
    key: 'ingested',
    label: 'Ingested',
    emptyText: 'Nothing ingested yet',
    tip: 'Live: chat answers read and cite this repository. A Re-draining chip refreshes its search index; a red Ingest failed chip means some topics are not citable yet — Re-ingest failed retries only those.'
  },
  {
    key: 'retracted',
    label: 'Retracted',
    emptyText: 'Nothing retracted',
    tip: 'Out of service on purpose — no query reaches it. History and the zip are kept; Submit for review starts the loop again.'
  }
];

// Subject-area filter options load from the Knowledge Hierarchy
// (loadSubjectAreaOptions) — the hard-coded list is gone (David,
// 2026-09-04). 'All subject areas' is the ever-present first option.
const DOMAIN_FILTER_DEFAULT = [{ value: '', label: 'All subject areas' }];

const CONTEXTUAL_LABELS = {
  submit: 'Submit for review',
  approve: 'Approve',
  publish: 'Publish',
  ingest: 'Ingest',
  retract: 'Retract'
};

// #2193 — the dashboard's list poll interval. 20 s, not 5 s: measured
// 2026-11-26, the poll shipped and committed the whole list every five
// seconds, so a deployment where nothing changed still paid a full
// re-render every five seconds. The poll now revalidates (a 304 commits
// nothing), so the interval is the only cost left to tune.
const POLL_INTERVAL_MS = 20000;

export default {
  name: 'OkfStudioDashboard',
  components: {
    DsButton,
    DsDialog,
    DsInfoTip,
    DsInput,
    DsPill,
    DsSelect,
    DsHealthRing,
    DsSpinner,
    OkfVersionsDialog,
    OkfTestingLabDialog,
    OkfLogsDialog,
    OkfRenameRepoDialog,
    OkfBuildProgressCard,
    OkfPiiReviewSummary
  },
  mixins: [translateMixin],
  emits: ['new', 'resume', 'browse'],
  data() {
    return {
      lanes: LANES,
      selectedIds: [],
      bulkOpen: false,
      bulkBusy: false,
      bulkResults: [],
      filters: { domain: '', search: '' },
      domainFilterOptions: DOMAIN_FILTER_DEFAULT,
      actionBusy: false,
      exportBusy: false,
      actionError: '',
      publishAsk: null,
      publishBusy: false,
      publishError: '',
      piiBlocked: false,
      unpublishAsk: null,
      unpublishError: '',
      // Re-ingest failed (David, 2026-10-14)
      reingestAsk: null,
      reingestCount: null, // null = not yet fetched; 0 = nothing failed
      reingestLoading: false,
      reingestError: '',
      deleteAsk: null,
      deleteError: '',
      deleteReason: '', // W8 (#925): optional WHY, audited server-side
      versionsRepo: null,
      logsOpen: false,
      logsRepo: null,
      headTestRepo: null,
      renameRepo: null,
      buildHover: null,
      buildPopStyle: {},
      buildHoverTimer: null,
      pollTimer: null,
      pollBusy: false,
      // #2193 — the visibility listener, torn down with the component.
      onVisibility: null
    };
  },
  computed: {
    ...mapGetters('okf', ['reposByStage', 'isExpert']),
    expertMode() {
      return this.isExpert;
    },
    totalCount() {
      return this.lanes.reduce((acc, l) => acc + this.reposInLane(l.key).length, 0);
    },
    publishBodyText() {
      if (!this.publishAsk) return '';
      const next = (this.publishAsk.version || 0) + 1;
      const file = (this.publishAsk.name || this.publishAsk.repo_id) + '-v' + next + '.zip';
      return this.translate(
        'okf.dashboard.publish.body',
        'Publishing mints v{n} and stores bundle "{file}" in the document repository, superseding the previous zip. The new version is not serving until you Ingest it.'
      )
        .replace('{n}', String(next))
        .replace('{file}', file);
    },
    selectedRows() {
      return this.selectedIds
        .map((id) => this.$store.getters['okf/repoById'](id))
        .filter(Boolean)
        .filter((r) => this.matchesFilters(r));
    },
    publishActions() {
      // Both actions lock while the bundle transfer is in flight — closing or
      // re-confirming mid-request gives no feedback and double-fires.
      const busy = this.publishBusy;
      return [
        { key: 'cancel', label: this.translate('common.cancel', 'Cancel'), variant: 'secondary', disabled: busy },
        {
          key: 'confirm',
          label: this.translate('okf.dashboard.publish.confirm', 'Publish'),
          variant: 'primary',
          disabled: busy
        }
      ];
    },
    deleteActions() {
      return [
        { key: 'cancel', label: this.translate('common.cancel', 'Cancel'), variant: 'secondary' },
        { key: 'confirm', label: this.translate('okf.dashboard.delete.confirm', 'Delete'), variant: 'danger' }
      ];
    },
    unpublishActions() {
      return [
        { key: 'cancel', label: this.translate('common.cancel', 'Cancel'), variant: 'secondary' },
        { key: 'confirm', label: this.translate('okf.dashboard.unpublish.confirm', 'Unpublish'), variant: 'danger' }
      ];
    },
    unpublishBodyText() {
      if (!this.unpublishAsk) return '';
      return this.translate(
        'okf.dashboard.unpublish.body',
        'This stops serving {name} to RAG agents immediately. The published bundle zip and version history are kept; the repository returns to In Review so you can correct it. Publish again and Ingest to serve it once more.'
      ).replace('{name}', this.unpublishAsk.name || this.unpublishAsk.repo_id);
    },

    // ── Re-ingest failed (David, 2026-10-14) ──
    // canReingest(r) is a METHOD, not a computed — see the note in methods.
    reingestActions() {
      // Confirm is disabled while the count is loading, and when the live count
      // is 0 — offering a destructive-looking action that would do nothing is
      // the exact "dead button that looks live" failure this dialog avoids.
      const nothingToDo = !this.reingestLoading && this.reingestCount === 0;
      return [
        { key: 'cancel', label: this.translate('common.cancel', 'Cancel'), variant: 'secondary' },
        {
          key: 'confirm',
          label: this.translate('okf.dashboard.reingest.confirm', 'Re-ingest failed'),
          variant: 'primary',
          disabled: this.reingestLoading || nothingToDo || this.actionBusy
        }
      ];
    },
    reingestBodyText() {
      if (!this.reingestAsk) return '';
      if (this.reingestCount === 0) {
        return this.translate(
          'okf.dashboard.reingest.none',
          '{name} has no failed concepts — every concept indexed successfully.'
        ).replace('{name}', this.reingestAsk.name || this.reingestAsk.repo_id);
      }
      return this.translate(
        'okf.dashboard.reingest.body',
        '{n} concept(s) of {name} failed to index and are missing from RAG. Re-ingest retries only those; indexed concepts are left untouched. If it fails again the error will be shown on the concept.'
      )
        .replace('{n}', String(this.reingestCount))
        .replace('{name}', this.reingestAsk.name || this.reingestAsk.repo_id);
    }
  },
  mounted() {
    this.$store.dispatch('okf/fetchRepos', { stage: 'all' }).catch(() => {});
    this.refreshDomainOptions();
    // THE 11-HOUR GHOST FIX (David, 2026-09-05): a left-open dashboard kept
    // showing "Building…" for hours after the import finished — chips and
    // lanes read the Vuex store, which never refreshed itself. While ANY repo
    // is building, poll the repo list so cards flip on their own.
    //
    // #2193 — the interval is 20 s, not 5 s (measured 2026-11-26: the poll
    // shipped and committed the whole list every five seconds, so a
    // deployment where nothing changed still paid a full re-render every
    // five seconds), and the poll REVALIDATES: the server answers an
    // unchanged list with 304 and no body, and nothing is committed.
    this.pollTimer = setInterval(this.pollBuilding, POLL_INTERVAL_MS);
    // The operator must not wait a full interval to see what changed while
    // they were away: the tab comes back, the poll runs at once.
    this.onVisibility = () => {
      if (!document.hidden) this.pollBuilding();
    };
    document.addEventListener('visibilitychange', this.onVisibility);
  },
  beforeUnmount() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.onVisibility = null;
  },
  methods: {
    /**
     * Can this repo be re-ingested? (David, 2026-10-14: "the Re-Ingest menu must
     * only be available after a repo is ingested" and "should only appear for
     * repo's with failed concept ingestions".)
     *
     * THREE conditions, all required:
     *   published  — the same field set contextualAction() uses, so this
     *                affordance can never disagree with the state machine
     *   ingested   — nothing can have failed to index before the first ingest
     *   >0 failed  — a recovery action on a repo with nothing to recover is a
     *                dead button that looks live
     *
     * `failed_count` comes from the list projection (attachFailedCounts), a LIVE
     * grouped COUNT — not rag_ingestion.failed_concepts, which is a settle-time
     * snapshot the re-ingest arm wipes to []. `> 0` on undefined is false, so a
     * count that failed to load hides the button rather than offering a no-op.
     *
     * A METHOD, NOT A COMPUTED — and that is load-bearing. Vue evaluates a
     * computed with NO arguments on first access, so a `computed: { canReingest(r) }`
     * is invoked once with `r === undefined`, returns a boolean, and Vue caches
     * that boolean as the property value. The template's `canReingest(r)` then
     * calls a boolean: "TypeError: _ctx.canReingest is not a function", thrown
     * on EVERY card render. Computeds take no arguments — this is the same
     * reason contextualAction(r)/isDraining(r)/isServing(r) are all methods.
     */
    canReingest(r) {
      return (
        Boolean(r) &&
        r.lifecycle_state === 'publish' &&
        !!r.ingested_at &&
        !this.isDraining(r) &&
        typeof r.failed_count === 'number' &&
        r.failed_count > 0
      );
    },
    /** The store poll — UNCONDITIONAL while the dashboard is on screen
     * (David, 2026-09-08, standing directive "no clever gates": every
     * frozen-card complaint this week traced to gate starvation — a gate
     * keyed on the STALE store objects can never see a state it doesn't
     * already show). Cards project whatever the fresh doc says
     * (isBuilding/isRedraining/failed all keep working, fed live data).
     *
     * #2193 — two things changed, and neither is a "clever gate": the poll
     * REVALIDATES (a 304 commits nothing — the poll costs no main-thread
     * work on a quiet deployment), and it does not run when the dashboard
     * is not on screen (a hidden tab, or the editor open over it). Those
     * are the two states where the answer cannot be SEEN — not gates keyed
     * on the store's own freshness. */
    async pollBuilding() {
      if (this.pollBusy) return;
      // The tab is hidden: the browser throttles the TIMER in a hidden tab,
      // not the request it fires — and there is nobody to see the answer.
      if (document.hidden) return;
      // The editor (the Testing Lab) is open OVER the dashboard: it has its
      // own polling to do, and the dashboard behind it is not on screen.
      if (this.headTestRepo !== null) return;
      this.pollBusy = true;
      try {
        await this.$store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
      } catch {
        /* transient — the next tick retries */
      } finally {
        this.pollBusy = false;
      }
    },
    // P0-UI: an honest FAILED drain (65's honest row-failures) — the card
    // must say so instead of spinning forever. A failed row keeps the poll
    // alive so the card flips the moment a re-ingest or settle lands.
    isDrainFailed(r) {
      return !!(r && r.rag_ingestion && r.rag_ingestion.status === 'failed');
    },
    // SUBJECT AREAS follow the Knowledge Hierarchy Categories (David,
    // 2026-09-04): the filter loads its options from the curated tree and
    // keeps any legacy hard-coded repo domains visible as "(legacy)".
    async refreshDomainOptions() {
      try {
        const domains = Object.values((this.$store.state.okf && this.$store.state.okf.reposById) || {})
          .map((r) => r.domain)
          .filter(Boolean);
        const opts = await okfRepoOps.loadSubjectAreaOptions(domains);
        if (Array.isArray(opts) && opts.length) {
          this.domainFilterOptions = [...DOMAIN_FILTER_DEFAULT, ...opts];
        }
      } catch {
        /* keep the previous options — the filter never blanks */
      }
    },
    refreshAll() {
      this.$store.dispatch('okf/fetchRepos', { stage: 'all' }).catch(() => {});
      this.refreshDomainOptions();
    },
    reposInLane(key) {
      const ids = (this.reposByStage && this.reposByStage[key]) || [];
      return ids
        .map((id) => this.$store.getters['okf/repoById'](id))
        .filter(Boolean)
        .filter((r) => this.matchesFilters(r));
    },
    matchesFilters(r) {
      if (this.filters.domain && r.domain !== this.filters.domain) return false;
      const s = (this.filters.search || '').toLowerCase().trim();
      if (!s) return true;
      return (r.name || '').toLowerCase().includes(s) || (r.domain || '').toLowerCase().includes(s);
    },
    stageLabel(r) {
      // P0-UI (David's re-test, 2026-09-08): SERVING TRUTH FIRST — a
      // publish-state repo can never read as 'Building…', whatever a stale
      // drain flag says. Building is import-phase (pre-publish) only.
      const s = r.lifecycle_state;
      if (s === 'publish' && r.ingested_at) {
        return this.translate('okf.dashboard.stage.ingested', 'Ingested v{n}').replace('{n}', String(r.version || ''));
      }
      if (this.isBuilding(r)) {
        return this.translate('okf.dashboard.stage.building', 'Building…');
      }
      if (s === 'publish') {
        return this.translate('okf.dashboard.stage.published', 'Published v{n}').replace(
          '{n}',
          String(r.version || '')
        );
      }
      if (s === 'retracted') return this.translate('okf.dashboard.stage.retracted', 'Retracted');
      if (s === 'review' || s === 'approve') return this.translate('okf.dashboard.stage.inReview', 'In review');
      const step = r.studio_step;
      return step != null
        ? this.translate('okf.dashboard.stage.stepOf', 'Step {n} of 10').replace('{n}', String(step + 1))
        : this.translate('okf.dashboard.stage.draft', 'Draft');
    },
    contextualAction(r) {
      const s = r.lifecycle_state;
      if (s === 'review') return 'approve';
      if (s === 'approve') return 'publish';
      if (s === 'publish' && r.ingested_at) return 'retract';
      if (s === 'publish') return 'ingest';
      if (s === 'retracted') return 'submit';
      return 'submit';
    },
    contextualLabel(r) {
      const action = this.contextualAction(r);
      return this.translate('okf.lifecycle.' + action, CONTEXTUAL_LABELS[action]);
    },
    isServing(r) {
      return !!(r.lifecycle_state === 'publish' && r.ingested_at);
    },
    isImporting(r) {
      return !!(r.conversion && !['done', 'failed'].includes(r.conversion.status));
    },
    isDraining(r) {
      return !!(r.rag_ingestion && r.rag_ingestion.status === 'draining');
    },
    /** Cross-repo queue context (spec #1020 §5.7): shown only while this
     * repo is draining AND other repos share the ingest worker — the chip
     * would be noise for a single-repo deployment. */
    queueContext(r) {
      return !!(
        this.isDraining(r) &&
        r.rag_ingestion &&
        r.rag_ingestion.queue &&
        r.rag_ingestion.queue.armed_repos > 1
      );
    },
    queueLabel(r) {
      const q = r.rag_ingestion.queue;
      return this.translate('okf.dashboard.stage.queueBehind', '{n} queued · {m} repo(s) ingesting')
        .replace('{n}', q.parsed != null ? q.parsed : 0)
        .replace('{m}', q.armed_repos != null ? q.armed_repos : 0);
    },
    isBuilding(r) {
      return okfRepoOps.isBuilding(r);
    },
    isRedraining(r) {
      return okfRepoOps.isRedraining(r);
    },
    // P0-UI: a redraining publish repo keeps its progress popup — the
    // Re-draining chip alone doesn't show per-concept drain coverage.
    // ALL-STAGES (David, 2026-09-12): EVERY card now pops the status card —
    // the classification + lifecycle badges (heuristics|llm|hybrid,
    // importing|reviewing|ingesting|serving|retracted) are always on, and
    // the progress detail appears whenever something is actually running.
    hasStatusPopup() {
      return true;
    },
    /** Cards that carry a hover status popup: anything building (Import or
     * drain) plus every serving (Ingested-lane) repo — David, 2026-09-04. */
    buildingAria() {
      return this.translate('okf.dashboard.card.buildingAria', 'Building — the source file is still being processed');
    },
    canBulk(r) {
      if (this.isBuilding(r)) return false; // building repos never bulk-publish
      return ['approve', 'publish'].includes(r.lifecycle_state);
    },
    selectAria(r) {
      return this.translate('okf.dashboard.select', 'Select {name} for bulk publish').replace(
        '{name}',
        r.name || r.repo_id
      );
    },
    actionsAria(r) {
      return this.translate('okf.dashboard.card.actions', 'Actions for {name}').replace('{name}', r.name || r.repo_id);
    },
    cardClasses(r) {
      return { 'okf-dashboard__card--selected': this.isSelected(r.repo_id) };
    },
    isSelected(id) {
      return this.selectedIds.indexOf(id) !== -1;
    },
    toggleSelected(id) {
      if (this.isSelected(id)) this.selectedIds = this.selectedIds.filter((x) => x !== id);
      else this.selectedIds = [...this.selectedIds, id];
    },
    onCardClick(r) {
      this.$emit('resume', r.repo_id);
    },
    /** BROWSE: hand the repo to StudioTab, which opens the W9 concept-tree
     * browser at it (the same read-only browse a chat citation offers). */
    onBrowse(r) {
      this.$emit('browse', r.repo_id);
    },
    // BUILDING GATE hover popup: only building cards sprout the progress
    // metrics card; it follows below the card and survives moving the
    // pointer onto the popup itself (250 ms grace on leave).
    onCardEnter(r, evt) {
      if (!this.hasStatusPopup(r)) return;
      if (this.buildHoverTimer) {
        clearTimeout(this.buildHoverTimer);
        this.buildHoverTimer = null;
      }
      const rect = evt.currentTarget.getBoundingClientRect();
      const width = 300;
      const left = Math.min(rect.left, window.innerWidth - width - 12);
      this.buildHover = r;
      this.buildPopStyle = { top: rect.bottom + 6 + 'px', left: Math.max(8, left) + 'px', width: width + 'px' };
    },
    onCardLeave() {
      if (this.buildHoverTimer) clearTimeout(this.buildHoverTimer);
      this.buildHoverTimer = setTimeout(() => {
        this.buildHover = null;
      }, 250);
    },
    onPopEnter() {
      if (this.buildHoverTimer) {
        clearTimeout(this.buildHoverTimer);
        this.buildHoverTimer = null;
      }
    },
    async onLifecycle(r) {
      const action = this.contextualAction(r);
      if (action === 'publish') {
        this.publishError = '';
        this.piiBlocked = false;
        this.publishAsk = r;
        return;
      }
      this.actionBusy = true;
      this.actionError = '';
      const res = await this.$store.dispatch('okf/lifecycleTransition', { repoId: r.repo_id, action });
      this.actionBusy = false;
      if (!res.ok)
        this.actionError = okfRepoOps.translateLifecycleError(
          okfRepoOps.friendlyLifecycleError(res.code, res.message),
          this.translate
        );
    },
    onVersions(r) {
      this.versionsRepo = r;
    },
    onLogs(r) {
      this.logsRepo = r;
      this.logsOpen = true;
    },
    /** Story 1-8: open the Testing Lab. A rebuild inside the dialog
     * rewrites okf_repositories.head — refresh the lane card after. */
    onHeadTest(r) {
      this.headTestRepo = r;
    },
    onHeadTestChanged() {
      this.refreshAll();
    },
    onRenameAsk(r) {
      this.renameRepo = r;
    },
    onRenamed() {
      this.refreshAll();
    },
    onVersionsChanged() {
      this.refreshAll();
    },
    async onExport(r) {
      this.exportBusy = true;
      this.actionError = '';
      try {
        await okfRepoOps.exportRepoZip(r);
      } catch (err) {
        this.actionError = err.message || 'Export failed';
      } finally {
        this.exportBusy = false;
      }
    },
    onDeleteAsk(r) {
      this.deleteError = '';
      this.deleteReason = '';
      this.deleteAsk = r;
    },
    async onDeleteAction(key) {
      if (key === 'cancel') {
        this.deleteAsk = null;
        return;
      }
      if (key !== 'confirm' || !this.deleteAsk) return;
      this.actionBusy = true;
      this.deleteError = '';
      // W8 (#925): the trimmed reason rides to the server (audited there);
      // whitespace-only degrades to no reason.
      const trimmed = (this.deleteReason || '').trim();
      const res = await this.$store.dispatch('okf/deleteRepoAction', {
        repoId: this.deleteAsk.repo_id,
        reason: trimmed || undefined
      });
      this.actionBusy = false;
      this.deleteAsk = null;
      this.deleteReason = '';
      if (!res.ok) this.actionError = res.message || 'Delete failed';
    },
    onUnpublishAsk(r) {
      this.unpublishError = '';
      this.unpublishAsk = r;
    },
    // ── Re-ingest failed (David, 2026-10-14) ──
    // The count is fetched on OPEN so the dialog states a live number and can
    // disable itself when there is nothing to do. It comes from
    // GET /:repo_id/metrics (indexing.failed), which the server computes fresh —
    // rag_ingestion.failed_concepts is a settle-time snapshot that the arm wipes.
    async onReingestAsk(r) {
      this.reingestError = '';
      this.reingestCount = null;
      this.reingestLoading = true;
      this.reingestAsk = r;
      try {
        // fetchRepoMetrics returns { ok, metrics } — the payload is nested.
        const res = await this.$store.dispatch('okf/fetchRepoMetrics', r.repo_id);
        const payload = res && res.metrics ? res.metrics : null;
        const failed = payload && payload.indexing ? payload.indexing.failed : null;
        // A null count must NOT read as 0 — that would disable the button on a
        // repo that genuinely has failures because one fetch failed.
        this.reingestCount = typeof failed === 'number' ? failed : null;
        if (this.reingestCount === null) {
          this.reingestError = this.translate(
            'okf.dashboard.reingest.countFailed',
            'Could not read the failed-concept count. Try again.'
          );
        }
      } catch {
        this.reingestCount = null;
        this.reingestError = this.translate(
          'okf.dashboard.reingest.countFailed',
          'Could not read the failed-concept count. Try again.'
        );
      } finally {
        this.reingestLoading = false;
      }
    },
    onReingestClose() {
      // Never close mid-flight: the request completes regardless, and dismissing
      // it would look like the retry was abandoned.
      if (this.actionBusy) return;
      this.reingestAsk = null;
      this.reingestError = '';
      this.reingestCount = null;
    },
    async onReingestAction(key) {
      if (key === 'cancel') {
        this.onReingestClose();
        return;
      }
      if (key !== 'confirm' || !this.reingestAsk || this.reingestCount === 0) return;
      const repoId = this.reingestAsk.repo_id;
      this.actionBusy = true;
      this.reingestError = '';
      const res = await this.$store.dispatch('okf/reingestFailed', { repoId });
      this.actionBusy = false;
      this.reingestAsk = null;
      this.reingestCount = null;
      if (!res.ok) {
        this.actionError = okfRepoOps.translateLifecycleError(
          okfRepoOps.friendlyLifecycleError(res.code, res.message),
          this.translate
        );
      }
    },
    async onUnpublishAction(key) {
      if (key === 'cancel') {
        this.unpublishAsk = null;
        return;
      }
      if (key !== 'confirm' || !this.unpublishAsk) return;
      this.actionBusy = true;
      this.unpublishError = '';
      const res = await this.$store.dispatch('okf/lifecycleTransition', {
        repoId: this.unpublishAsk.repo_id,
        action: 'unpublish'
      });
      this.actionBusy = false;
      this.unpublishAsk = null;
      if (!res.ok)
        this.actionError = okfRepoOps.translateLifecycleError(
          okfRepoOps.friendlyLifecycleError(res.code, res.message),
          this.translate
        );
    },
    onPublishDialogClose() {
      // While the bundle transfer is in flight the dialog stays visible with
      // the spinner — esc/X are ignored (the request completes regardless;
      // dismissing silently would look like a hang).
      if (this.publishBusy) return;
      this.publishAsk = null;
    },
    async onPublishAction(key) {
      if (key === 'cancel') {
        this.publishAsk = null;
        return;
      }
      if (key !== 'confirm' || !this.publishAsk || this.publishBusy) return;
      this.actionBusy = true;
      this.publishBusy = true; // spinner on: bundle export + transfer can take a while
      this.publishError = '';
      this.piiBlocked = false;
      try {
        const res = await this.$store.dispatch('okf/lifecycleTransition', {
          repoId: this.publishAsk.repo_id,
          action: 'publish'
        });
        if (!res.ok) {
          this.publishError = okfRepoOps.translateLifecycleError(
            okfRepoOps.friendlyLifecycleError(res.code, res.message),
            this.translate
          );
          if (res.code === 'PII_GATE_BLOCKED') this.piiBlocked = true;
          return; // keep the dialog open — the steward decides on the ack
        }
        this.publishAsk = null;
        this.refreshAll();
      } finally {
        this.publishBusy = false;
        this.actionBusy = false;
      }
    },
    async onAcknowledgeAndPublish() {
      // The explicit, audited steward decision: reviewed flagged entities.
      this.actionBusy = true;
      try {
        await okfRepoOps.acknowledgePii(this.publishAsk.repo_id, true);
      } catch (err) {
        this.actionBusy = false;
        this.publishError = err.message || 'Acknowledgement failed';
        return;
      }
      this.actionBusy = false;
      await this.onPublishAction('confirm');
    },
    healthScore(r) {
      const m = r.metrics;
      if (!m || typeof m.concept_count !== 'number' || m.concept_count === 0) return 0;
      const issues = (m.conformance_issue_count || 0) + (m.stale_concept_count || 0);
      const ratio = issues / Math.max(m.concept_count, 1);
      return Math.max(0, Math.min(100, Math.round(100 * (1 - ratio))));
    },
    healthAria(r) {
      // Screen-reader text IS user-facing (round 18, #80492): a French
      // screen-reader user heard hardcoded English on a translated
      // dashboard. Same translate().replace() idiom as the visible strings.
      const pct = this.healthScore(r);
      const m = r.metrics;
      if (!m) return this.translate('okf.dashboard.health.ariaNone', 'No metrics');
      return this.translate('okf.dashboard.health.aria', 'Health: {pct} percent, {n} concepts')
        .replace('{pct}', String(pct))
        .replace('{n}', String(m.concept_count || 0));
    },
    async runBulkPublish() {
      // BUSY GUARD (round 17, #80360): two interleaved sequential publish
      // loops against the same repos — duplicated lifecycleTransition calls,
      // interleaved 409s, duplicated bulkResults rows — was one double-click
      // away. Mirrors the single-repo actions' guard.
      if (this.bulkBusy) return;
      this.bulkBusy = true;
      try {
        const repoIds = this.selectedRows.map((r) => r.repo_id);
        this.bulkResults = [];
        for (const repoId of repoIds) {
          const res = await this.$store.dispatch('okf/lifecycleTransition', { repoId, action: 'publish' });
          const r = this.$store.getters['okf/repoById'](repoId);
          this.bulkResults.push({ repo_id: repoId, name: r ? r.name : repoId, ok: !!res.ok, code: res.code });
        }
      } finally {
        this.bulkBusy = false;
      }
      this.refreshAll();
    },
    onBulkAction(key) {
      if (key === 'publish') this.runBulkPublish();
      else this.bulkOpen = false;
    }
  }
};
</script>

<style scoped>
.okf-dashboard {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
}
.okf-dashboard__redrain {
  /* #3162 — the chip is capped to the card: its own label can be wider than
     the card (the queue chip is templated), so without the cap the chip
     left the card. The overflow is the load-bearing half — it zeroes the
     chip's automatic minimum size, so the nowrap label can shrink and the
     chip can fit; the max-width is the hard limit on top. */
  max-width: 100%;
  overflow: hidden;
}
.okf-dashboard__bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.okf-dashboard__bar-left {
  display: flex;
  gap: var(--space-sm);
  align-items: baseline;
}
.okf-dashboard__action-error {
  color: var(--danger);
  font-size: var(--text-sm);
}
.okf-dashboard__lanes {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: var(--space-sm);
  overflow-x: auto;
}
.okf-dashboard__lane {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-md);
  min-height: 240px;
  min-width: 180px;
}
.okf-dashboard__lane-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin: 0 0 var(--space-sm);
}
.okf-dashboard__lane-count {
  background: var(--accent-muted);
  color: var(--accent);
  padding: 2px 10px;
  border-radius: 100px;
  font-size: var(--text-xs);
}
.okf-dashboard__empty {
  color: var(--muted);
  font-size: var(--text-sm);
  padding: var(--space-md);
  text-align: center;
}
.okf-dashboard__card-wrap {
  margin-bottom: var(--space-xs);
}
.okf-dashboard__card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  text-align: left;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-sm);
  font: inherit;
  color: var(--fg);
  cursor: pointer;
}
.okf-dashboard__card:hover {
  border-color: var(--accent);
  background: var(--accent-muted);
}
.okf-dashboard__card-row {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
}
/* #3162 — a meta row that carries a lifecycle chip WRAPS, so the chip drops
   to its own line; the chip is nowrap (ds-pill) and would otherwise be
   pushed past the card's content box. A chip-LESS row is left alone: the
   card's height must not change for the cards the defect never touched.
   The name row shares the row class and never wraps (its single truncating
   line is the card).
   :has() needs Chrome 105+ / Safari 15.4+ / Firefox 121+; older engines
   drop this rule and the chip cap still keeps the chip inside the card
   (layout degradation, not overflow). The app already relies on :has() in
   src/charts-apex-overrides.css. */
.okf-dashboard__card-row--meta:has(.okf-dashboard__redrain) {
  flex-wrap: wrap;
}
.okf-dashboard__redrain-text {
  /* the ellipsis needs a single line; the nowrap is inherited from ds-pill
     and restated here because the truncation depends on it */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-dashboard__card-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-dashboard__card-version {
  margin-left: auto;
  font-size: var(--text-xs);
  color: var(--muted);
}
.okf-dashboard__card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}
.okf-dashboard__card-delete {
  --ds-btn-ghost-color: var(--danger);
}
.okf-dashboard__bulk-results {
  margin: var(--space-sm) 0 0;
  padding-left: var(--space-md);
  font-size: var(--text-sm);
}
.okf-dashboard__bulk-ok {
  color: var(--success);
}
.okf-dashboard__bulk-fail {
  color: var(--danger);
}
.okf-dashboard__bulk-pending {
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-dashboard__pii-note {
  margin: 0 0 var(--space-xs);
  font-size: var(--text-sm);
  color: var(--muted);
}
/* The publish-time PII verdict sits directly under the publish body, above
   every error/note so it cannot be pushed out of view by them. */
.okf-dashboard__pii-review {
  margin-bottom: var(--space-sm);
}
.okf-dashboard__dialog-error {
  color: var(--danger);
  font-size: var(--text-sm);
  margin: var(--space-sm) 0 0;
}
/* W8 deletion-reason field: label above the DsInput textarea. */
.okf-dashboard__dialog-field {
  margin-top: var(--space-sm);
}
.okf-dashboard__dialog-field label {
  display: block;
  font-size: var(--text-sm);
  color: var(--fg);
  margin-bottom: var(--space-xs);
}
/* Inline publish-in-flight row: spinner + message side by side (DsSpinner's
  inline mode stacks children by default; dialogs want a single row). */
.okf-dashboard__publish-busy {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  margin: var(--space-sm) 0 0;
  font-size: var(--text-sm);
}
.okf-build-pop {
  position: fixed;
  z-index: 1000;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  padding: var(--space-md);
  pointer-events: auto;
}
</style>
