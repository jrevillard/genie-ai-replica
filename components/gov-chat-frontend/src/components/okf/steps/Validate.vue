<!--
  OkfStepValidate.vue — Step 7 (Validation), rebuilt per #1030 (David,
  2026-09-30: "the issues need to be listed and the process to remedy them
  articulated") + #1036 (orphan / near-duplicate / citation checks).

  The core is THE ISSUE LIST from the server's unified validation report —
  every row shows concept, severity, what is wrong, HOW TO FIX it, and (where
  the fix is one click) the action itself:
    conformance    → remedy text (Autocorrect in Step 8, or edit in editor)
    orphan         → "Suggest links" → accept/reject per LLM proposal
    near_duplicate → member list with per-member Delete (keep one)
    citation       → one click creates/wires the Sources page (#1036 Option 2)
  Plus the embedded PII remediation panel (decision #3) and INDEX_FAILED rows.
-->

<template>
  <div class="okf-step-validate">
    <!-- WIZARD IDEMPOTENCY R-C: a published/ingested repo is read-only —
      say so instead of offering fixes that would 409. -->
    <p v-if="frozenAt" class="okf-step-validate__frozen">
      {{
        translate(
          'okf.validation.frozen',
          'Content frozen at {v} — read-only preview. Retract the serving version to make changes.'
        ).replace('{v}', frozenAt)
      }}
    </p>
    <!-- #2566 — the health block states the REPORT's verdict. A report
      that never loaded states no verdict at all: the block disappears
      and the error box below says why. -->
    <div v-if="report" class="okf-step-validate__health">
      <DsHealthRing
        :score="healthRingScore"
        :state="healthState"
        :size="'lg'"
        :show-label="healthVerdict"
        :aria-label="healthAria"
      />
      <p class="okf-step-validate__headline">{{ headline }}</p>
      <p class="okf-step-validate__count">{{ summaryLine }}</p>
    </div>

    <!-- BULK DE-DUPLICATION (#2258, David 2026-12-02): the obvious one-stop
      control at the top of the step. EXACT groups prune in one action
      (one dispatch per group — the same cascade and one-audit-row-per-group
      contract as the editor's DedupPanel, the server's suggested keeper
      kept). NEAR groups NEVER bulk: they render review-only. A capped scan
      says so. -->
    <div v-if="!frozenAt" class="okf-step-validate__dedup" data-test-id="okf-validate-dedup">
      <p class="okf-step-validate__dedup-title">
        {{ translate('okf.validation.dedup.title', 'Bulk de-duplication') }}
        <DsInfoTip
          :text="
            translate(
              'okf.validation.dedup.tip',
              'Exact duplicates (identical text) can be removed in one action — one copy per group is kept. Near-duplicates (similar text) are never removed in bulk: review each group and delete individually.'
            )
          "
        />
      </p>
      <DsButton
        variant="secondary"
        small
        data-test-id="okf-validate-dedup-scan"
        :disabled="dedupScanning || dedupPruning"
        @click="onBulkDedupScan"
      >
        {{
          dedupScanning
            ? translate('okf.validation.dedup.scanning', 'Scanning…')
            : translate('okf.validation.dedup.scan', 'Scan for duplicate concepts')
        }}
      </DsButton>
      <p v-if="dedupError" class="okf-step-validate__dedup-error">{{ dedupError }}</p>
      <template v-if="dedupScanned">
        <p v-if="!dedupComplete" class="okf-step-validate__dedup-partial">
          {{
            translate(
              'okf.editor.dedup.partial',
              'The near-duplicate scan hit its comparison cap — these groups may be partial.'
            )
          }}
        </p>
        <DedupLoadNotice :load-complete="dedupLoadComplete" />
        <p v-if="!dedupGroups.length && dedupLoadComplete && !dedupError" class="okf-step-validate__dedup-empty">
          {{ translate('okf.editor.dedup.empty', 'No duplicate groups found.') }}
        </p>
        <template v-else-if="dedupGroups.length">
          <div v-for="g in exactGroups" :key="g.keeper" class="okf-step-validate__dedup-exact">
            <DsStatusTag variant="danger" small>
              {{ translate('okf.editor.dedup.exact', 'Exact duplicate') }}
            </DsStatusTag>
            <code
              v-for="m in g.members"
              :key="m.concept_id"
              class="okf-step-validate__concept-chip"
              :class="{ 'okf-step-validate__dedup-keeper': m.concept_id === g.keeper }"
            >
              {{ m.concept_id }}
            </code>
          </div>
          <DsButton
            v-if="exactPrunableCount"
            variant="primary"
            small
            data-test-id="okf-validate-dedup-bulk"
            :disabled="dedupPruning"
            @click="onBulkDedupPrune"
          >
            {{
              dedupArmed
                ? translate('okf.validation.dedup.bulkConfirm', 'Confirm — remove {n} copies').replace(
                    '{n}',
                    String(exactPrunableCount)
                  )
                : translate(
                    'okf.validation.dedup.bulkAction',
                    'Remove {n} duplicate copies — one copy per exact group is kept'
                  ).replace('{n}', String(exactPrunableCount))
            }}
          </DsButton>
          <p v-if="dedupNote" class="okf-step-validate__dedup-note">{{ dedupNote }}</p>
          <p class="okf-step-validate__dedup-near" data-test-id="okf-validate-dedup-near-note">
            {{
              translate(
                'okf.validation.dedup.nearSummary',
                'Near-duplicate group(s): {groups} — review each one below or in the editor; near-duplicates are never removed in bulk.'
              ).replace('{groups}', String(nearGroups.length))
            }}
          </p>
        </template>
      </template>
    </div>

    <p v-if="loadError" class="okf-step-validate__error">
      {{ translate('okf.validation.loadFailed', 'Could not load the validation report.') }}
      <DsButton variant="secondary" small @click="refresh">
        {{ translate('okf.validation.retry', 'Retry') }}
      </DsButton>
    </p>
    <p v-else-if="loading" class="okf-step-validate__loading">
      {{ translate('okf.validation.loading', 'Checking the repository…') }}
    </p>

    <!-- THE ISSUE LIST (#1030): every issue, its severity, and its remedy. -->
    <div v-else class="okf-step-validate__issues">
      <p class="okf-step-validate__issues-title">
        {{ translate('okf.validation.issuesTitle', 'Issues to review') }}
        <span class="okf-step-validate__issues-count">{{ validationIssues.length }}</span>
        <DsInfoTip
          :text="
            translate(
              'okf.validation.tip.list',
              'This is everything that would weaken answers once the repository serves: frontmatter that misses the spec, pages no other page links to (graph retrieval cannot relate them), near-identical pages (search returns the same material repeatedly), citations that are not linked (they never reach the graph), and pages whose index build failed. Each row says what is wrong and how to fix it.'
            )
          "
        />
      </p>
      <!-- The headline carries ONE sentence; a notice it carries is not
        repeated here, and a notice it does not carry is stated here. With
        BOTH partialities and nothing to report, the headline carries the
        load notice and this paragraph carries the near-dup one: both are
        visible, neither twice. -->
      <p
        v-if="nearDupPartial && !headlineShowsNearDupNotice"
        class="okf-step-validate__dedup-partial"
        data-test-id="okf-validate-near-dup-partial"
      >
        {{ partialNotice }}
      </p>
      <!-- #2203 — a PARTIAL LOAD never earns the all-clear either: the rows
        the walk never read (a row whose concept id is missing, a row that
        appeared while the report was loading) can hide an issue, so the
        list is stated as partial instead of passing it off as the whole
        repository. -->
      <p
        v-if="loadPartial && !headlineShowsLoadNotice"
        class="okf-step-validate__load-partial"
        data-test-id="okf-validate-load-partial"
      >
        {{ loadPartialNotice }}
      </p>
      <!-- #2586 — the load's own EVIDENCE GRADE: how much of the
        repository the report covered. The notice above says the load was
        partial; this says how much of it was covered. Both numbers come
        from the report — the panel never estimates them. -->
      <p v-if="loadGrade" class="okf-step-validate__load-grade" data-test-id="okf-validate-load-grade">
        {{ loadGrade }}
      </p>
      <!-- #2566/#2735 — the all-clear is the health block's verdict, stated
        once; a panel with no report states nothing. -->
      <ul class="okf-step-validate__issue-list">
        <li v-for="(issue, idx) in validationIssues" :key="idx" class="okf-step-validate__issue">
          <div class="okf-step-validate__issue-head">
            <DsStatusTag :variant="issue.severity === 'blocker' ? 'danger' : 'pending'" small>
              {{ translate('okf.validation.severity.' + issue.severity, issue.severity) }}
            </DsStatusTag>
            <span class="okf-step-validate__issue-type">
              {{ translate('okf.validation.type.' + issue.type, issue.type) }}
              <DsInfoTip :text="typeTip(issue.type)" />
            </span>
            <span class="okf-step-validate__issue-title">{{ issue.title }}</span>
          </div>
          <p class="okf-step-validate__issue-message">{{ issue.message }}</p>
          <!-- Merged conformance rows (#1039 density): identical findings
            across many pages collapse into one row of concept chips (shown
            only when merged — single rows name the page in the title). Near-dup
            groups show their member ids the same way. -->
          <div v-if="issue.concepts && issue.concepts.length > 1" class="okf-step-validate__issue-concepts">
            <code v-for="c in issue.concepts" :key="c" class="okf-step-validate__concept-chip">{{ c }}</code>
          </div>
          <p class="okf-step-validate__issue-remedy">
            <strong>{{ translate('okf.validation.howToFix', 'How to fix') }}:</strong>
            {{ issue.remedy }}
          </p>

          <!-- ORPHAN remedy: the ENTRY POINT only. The proposal list itself
            renders at panel level (below the issue list) — see the lifetime
            note there. It used to be nested in here, which meant accepting
            the first proposal cured the orphan, unmounted this row, and took
            every remaining proposal with it. !1075 / Story 10.8. -->
          <div v-if="issue.type === 'orphan' && !frozenAt" class="okf-step-validate__issue-actions">
            <DsButton variant="secondary" small :disabled="suggestBusy" @click="onSuggestLinks(issue.concept_id)">
              {{
                suggestFor === issue.concept_id && suggestBusy
                  ? translate('okf.validation.suggest.working', 'Asking the assistant for link suggestions…')
                  : translate('okf.validation.action.suggestLinks', 'Suggest links')
              }}
            </DsButton>
          </div>

          <!-- NEAR-DUPLICATE remedy: keep one, delete the rest — with the
            content VISIBLE before any deletion (#1039). -->
          <div v-if="issue.type === 'near_duplicate' && !frozenAt" class="okf-step-validate__issue-actions">
            <div class="okf-step-validate__dup-toolbar">
              <p class="okf-step-validate__dup-hint">
                {{ translate('okf.validation.nearDup.keepHint', 'Keep one copy — delete the rest.') }}
              </p>
              <DsButton variant="secondary" small :disabled="!!previewBusy" @click="onTogglePreview(issue)">
                {{
                  previewFor === dupKey(issue)
                    ? translate('okf.validation.action.hidePreview', 'Hide preview')
                    : translate('okf.validation.action.preview', 'Preview duplicates')
                }}
              </DsButton>
            </div>
            <p v-if="previewFor === dupKey(issue) && previewBusy" class="okf-step-validate__dup-hint">
              {{ translate('okf.validation.preview.loading', 'Loading page contents…') }}
            </p>
            <div v-else-if="previewFor === dupKey(issue) && previewMembers" class="okf-step-validate__preview-grid">
              <div v-for="m in previewMembers" :key="m.concept_id" class="okf-step-validate__preview-pane">
                <header>
                  <code>{{ m.concept_id }}</code>
                  <span>{{ m.title }}</span>
                </header>
                <pre>{{ m.text }}</pre>
                <footer>
                  {{
                    translate(
                      'okf.validation.preview.truncated',
                      'First {n} characters — open the editor for the full page.'
                    ).replace('{n}', String(previewChars))
                  }}
                </footer>
              </div>
            </div>
            <ul class="okf-step-validate__dup-list">
              <li v-for="m in issue.members" :key="m" class="okf-step-validate__dup-row">
                <span>{{ conceptTitle(m) }}</span>
                <DsButton variant="ghost" small :disabled="deleting === m" @click="onDeleteConcept(m)">
                  {{ translate('okf.validation.action.delete', 'Delete') }}
                </DsButton>
              </li>
            </ul>
          </div>

          <!-- CITATION remedy: one click creates/wires the Sources page. The
            RESULT note renders at panel level for the same lifetime reason as
            the suggestion list: wiring clears the citation issue, so a note
            nested in here would vanish the moment it had something to say. -->
          <div v-if="issue.type === 'citation' && !frozenAt" class="okf-step-validate__issue-actions">
            <DsButton variant="primary" small :disabled="wireBusy" @click="onWireCitations(issue)">
              {{
                wireBusy && wireFor === wireKey(issue)
                  ? translate('okf.validation.action.working', 'Working…')
                  : issue.hub_concept_id
                    ? translate('okf.validation.action.wireExisting', 'Link {n} page(s) to "{hub}"')
                        .replace('{n}', String(issue.citing_count || 0))
                        .replace('{hub}', issue.hub_concept_id)
                    : translate(
                        'okf.validation.action.wireCreate',
                        'Create the Sources page and link {n} page(s)'
                      ).replace('{n}', String(issue.citing_count || 0))
              }}
            </DsButton>
          </div>
        </li>
      </ul>

      <!-- REMEDY PANELS AT PANEL LEVEL (!1075 / Story 10.8). These live
           OUTSIDE the issue v-for on purpose. Every remedy here cures the
           issue it belongs to, and each one calls refresh() — so a panel
           nested inside its issue row is destroyed by its own success, one
           interaction before the curator can see the result. The accepted
           proposal's "Done" state (written at :106 in the old nesting) could
           never be seen for exactly that reason. Their lifetime must depend
           on the panel's own key (suggestFor / wireFor), never on the row's
           existence. (#1510: the rows' dead Dismiss button was removed —
           see that issue for why removal beat wiring persistence.) -->

      <div v-if="suggestFor && suggestion" class="okf-step-validate__suggestions">
        <!-- Title reuses the existing action key (no new i18n key: the 12 locale
             files must stay deep-key-identical). The page is identified by its
             concept id, which is an identifier rather than prose, so it is
             rendered as a code chip and not translated. -->
        <p class="okf-step-validate__suggestions-title">
          {{ translate('okf.validation.action.suggestLinks', 'Suggest links') }}
          <code class="okf-step-validate__concept-chip">{{ suggestFor }}</code>
        </p>
        <p v-if="!suggestion.proposals || suggestion.proposals.length === 0" class="okf-step-validate__sug-empty">
          {{
            suggestion.error ||
            translate('okf.validation.suggest.empty', 'No suggestions — link it manually in the editor.')
          }}
        </p>
        <ul v-else class="okf-step-validate__sug-list">
          <li v-for="p in suggestion.proposals" :key="p.to_concept_id" class="okf-step-validate__sug-row">
            <span class="okf-step-validate__sug-target">
              {{ p.label }} <span class="okf-step-validate__sug-id">→ {{ p.to_concept_id }}</span>
            </span>
            <DsButton v-if="p.accepted" variant="ghost" small disabled>
              {{ translate('okf.validation.actionDone.done', 'Done') }}
            </DsButton>
            <template v-else>
              <DsButton variant="primary" small :disabled="acceptBusy" @click="onAcceptLink(p)">
                {{ translate('okf.validation.action.accept', 'Accept') }}
              </DsButton>
            </template>
          </li>
        </ul>
      </div>

      <p v-if="wireNote" class="okf-step-validate__wire-note">{{ wireNote }}</p>
    </div>

    <!-- WHOLE-CORPUS TOPIC LINKS (Story 1-8g-p): the SAME generic pass the
      wizard runs at import time, re-runnable here on any repository. Graph
      retrieval walks LINKS, so a corpus whose pages never cite each other
      returns isolated hits; this authors the missing edges over the WHOLE
      corpus (no domain assumptions — it works for any subject matter). The
      run is detached server-side (minutes, not seconds), so the button arms it
      and the panel polls until the run reaches a terminal state. -->
    <div v-if="!frozenAt" class="okf-step-validate__topic-links">
      <p class="okf-step-validate__topic-links-title">
        {{ translate('okf.validation.topicLinks.title', 'Cross-link topics') }}
        <DsInfoTip
          :text="
            translate(
              'okf.validation.topicLinks.tip',
              'Reads every page in this repository and writes links between the pages that genuinely belong together — the same processing the import wizard runs. It is safe to re-run: existing links are kept and only new ones are added.'
            )
          "
        />
      </p>
      <p v-if="topicLinksNote" class="okf-step-validate__topic-links-note">{{ topicLinksNote }}</p>
      <!-- UX-4 (#1514): the poll already reports batches_done/total as a text
           note; the bar makes it a glanceable progress like every other
           long-running curation operation. Indeterminate until the server
           knows the batch total (the "reading the repository" leg). -->
      <DsProgress
        v-if="topicLinksBusy"
        class="okf-step-validate__topic-links-progress"
        :value="topicLinksDone"
        :max="topicLinksTotal || 1"
        :indeterminate="!topicLinksTotal"
        variant="accent"
        size="sm"
        :aria-label="topicLinksNote"
      />
      <DsButton variant="secondary" small :disabled="topicLinksBusy" @click="onStartTopicLinks">
        {{
          topicLinksBusy
            ? translate('okf.validation.action.working', 'Working…')
            : translate('okf.validation.topicLinks.title', 'Cross-link topics')
        }}
      </DsButton>
    </div>

    <!-- PII REMEDIATION (Amendment A decision #3, David 2026-09-27): the
      FULL panel is embedded — pick a flagged concept, redact/replace/remove/
      accept each entity right here (the same OkfPiiOccurrences the editor
      uses). No hop to Curate for personal-data fixes.

      REPO-WIDE RE-SCAN (2026-10-12): a concept whose scan ERRORED cannot be
      cleared by any per-occurrence action — 'Accept all' subtracts
      occurrences and an errored concept has none (and an 'error' is
      deliberately NOT waivable by acknowledgement). The only cure is a real
      scan, so the panel offers one over the whole repository and reports the
      per-concept tally it got back, errors included. -->
    <div v-if="piiConcepts.length || piiRescanError" class="okf-step-validate__pii">
      <p class="okf-step-validate__pii-title">
        {{ translate('okf.validation.piiTitle', 'Personal data — review each flagged concept') }}
        <DsInfoTip
          :text="
            translate(
              'okf.glossary.piiReview',
              'The scanner found possible personal data. For each finding you choose: Redact (replace with a notice), Replace (write your own text), Remove (delete it), or Accept (keep it — the decision is audited). The repository cannot be handed off with unreviewed findings.'
            )
          "
        />
      </p>
      <div class="okf-step-validate__pii-rescan">
        <DsButton v-if="!frozenAt" variant="secondary" small :disabled="piiRescanBusy" @click="onRescanAllPii">
          <DsSpinner v-if="piiRescanBusy" size="sm" />
          {{
            piiRescanBusy
              ? translate('okf.validation.piiRescanWorking', 'Re-scanning every page…')
              : translate('okf.validation.piiRescan', 'Re-scan all pages')
          }}
        </DsButton>
        <p v-if="piiRescanNote" class="okf-step-validate__pii-rescan-note">{{ piiRescanNote }}</p>
        <p v-if="piiRescanError" class="okf-step-validate__pii-rescan-error">{{ piiRescanError }}</p>
        <!-- THE TALLY: the per-concept counts the server actually wrote.
             Error rows are listed individually — they are the concepts the
             publish gate is still refusing, and a bare "1 scan error" does
             not tell the curator which page to open. -->
        <ul v-if="piiRescanTally" class="okf-step-validate__pii-tally">
          <li class="okf-step-validate__pii-tally-row">
            <DsStatusTag :variant="piiRescanTally.error ? 'error' : 'success'" small>
              {{
                translate('okf.validation.piiTally.scanned', '{n} page(s) re-scanned').replace(
                  '{n}',
                  String(piiRescanTally.scanned)
                )
              }}
            </DsStatusTag>
            <span class="okf-step-validate__pii-tally-parts">
              <span class="okf-step-validate__pii-tally-part"
                >{{ piiRescanTally.clean }} {{ translate('okf.validation.piiTally.clean', 'clear') }}</span
              >
              <span class="okf-step-validate__pii-tally-part"
                >{{ piiRescanTally.hit }} {{ translate('okf.validation.piiTally.hit', 'flagged') }}</span
              >
              <span
                class="okf-step-validate__pii-tally-part"
                :class="{ 'okf-step-validate__pii-tally-part--error': piiRescanTally.error }"
              >
                {{ piiRescanTally.error }} {{ translate('okf.validation.piiTally.error', 'scan error') }}
              </span>
              <span
                v-if="piiRescanTally.missing"
                class="okf-step-validate__pii-tally-part"
                :class="{ 'okf-step-validate__pii-tally-part--error': piiRescanTally.missing }"
              >
                {{ piiRescanTally.missing }} {{ translate('okf.validation.piiTally.missing', 'vanished') }}
              </span>
            </span>
          </li>
          <li v-for="r in piiRescanErrors" :key="r.concept_id" class="okf-step-validate__pii-tally-row">
            <DsStatusTag variant="error" small>{{
              translate('okf.validation.piiTally.stillBlocking', 'Still blocking')
            }}</DsStatusTag>
            <code class="okf-step-validate__pii-tally-id">{{ r.concept_id }}</code>
            <span v-if="r.reason" class="okf-step-validate__pii-tally-detail">{{ r.reason }}</span>
          </li>
        </ul>
      </div>
      <div v-if="piiConcepts.length" class="okf-step-validate__pii-cols">
        <ul class="okf-step-validate__pii-list">
          <li v-for="c in piiConcepts" :key="c.concept_id">
            <button
              type="button"
              class="okf-step-validate__pii-row"
              :class="{ 'okf-step-validate__pii-row--active': selectedPiiConcept === c.concept_id }"
              @click="selectedPiiConcept = c.concept_id"
            >
              <!-- A concept whose scan ERRORED is a different kind of problem
                   from one that FOUND something, and the curator must be able
                   to tell them apart in the list itself. -->
              <DsStatusTag v-if="c.pii_state === 'error'" variant="error" small>
                {{ translate('okf.validation.piiStateError', 'Scan error') }}
              </DsStatusTag>
              {{ c.title || c.concept_id }}
            </button>
          </li>
        </ul>
        <div v-if="selectedPiiConcept" class="okf-step-validate__pii-panel">
          <OkfPiiOccurrences
            :key="selectedPiiConcept"
            :repo-id="repoId"
            :concept-id="selectedPiiConcept"
            :revision="piiRevision"
            :read-only="!!frozenAt"
            @applied="onPiiApplied"
            @rescanned="onPiiRescanned"
          />
        </div>
      </div>
    </div>

    <p v-if="!expert" class="okf-step-validate__expert-hint">
      {{
        translate(
          'okf.validation.expertHint',
          'Switch to Expert mode to see raw validation JSON, filter by severity, and override checks.'
        )
      }}
    </p>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import DsHealthRing from '../../ds/HealthRing.vue';
import DsInfoTip from '../../ds/InfoTip.vue';
import DsButton from '../../ds/Button.vue';
import DsStatusTag from '../../ds/StatusTag.vue';
import DsSpinner from '../../ds/Spinner.vue';
import DsProgress from '../../ds/Progress.vue';
import OkfPiiOccurrences from '../editor/PiiOccurrences.vue';
// #80929: the rescan-follow horizon is SHARED with the editor's rescan
// control (editor/PiiRepoRescan.vue) — one constant, one 15-minute answer.
import { PII_RESCAN_MAX_MS } from '../piiReview';
import translateMixin from '../../../mixins/translateMixin';
import { translateLabError } from '../../../services/okfRepoOps';
import DedupLoadNotice from '../DedupLoadNotice.vue';

// #1039 near-duplicate preview: how much of each member's body to render.
const PREVIEW_CHARS = 1500;

// The repo-wide concept rescan is DETACHED server-side (one Presidio
// round-trip per concept), so the panel polls. Same cadence as the topic-link
// run: fast enough that the bar moves, slow enough not to hammer the API.
const PII_RESCAN_POLL_MS = 3000;

// Per-type explanation tips (#1039): what the check looks at and why it
// matters for RAG accuracy — one sentence a steward can act on.
const TYPE_TIPS = {
  conformance:
    'The page frontmatter misses the OKF spec (type, freshness date, sources…). Autocorrect in Step 8 fixes these mechanically; nothing in your written content changes.',
  orphan:
    'No page links here and this page links nowhere. Graph retrieval walks LINKS to relate content, so an unlinked page only surfaces on an exact topic match. Fix: accept link suggestions or add links in the editor.',
  near_duplicate:
    'These pages carry near-identical text. At ingest each becomes its own chunks, so a question can return the same material several times. Fix: preview, keep the best copy, delete the rest.',
  citation:
    'Pages cite documents in their metadata but nothing links them to the Sources page — so citations never reach the graph and cannot be walked or cited at answer time. Fix: one click wires every citing page.',
  index_failed:
    'The page was imported but its search-index build failed — it cannot be retrieved until it re-indexes. Saving the page in the editor retries the build.'
};

export default {
  name: 'OkfStepValidate',
  components: {
    DsHealthRing,
    DsInfoTip,
    DsButton,
    DsStatusTag,
    DsSpinner,
    DsProgress,
    OkfPiiOccurrences,
    DedupLoadNotice
  },
  mixins: [translateMixin],
  props: { draft: { type: Object, default: null }, expert: { type: Boolean, default: false } },
  emits: ['gate'],
  data() {
    return {
      report: null,
      // The repository's whole-corpus metrics (the health score's first
      // source). It lives in data() because the health verdict READS it:
      // a plain instance property is not reactive, and a computed with no
      // reactive dependency is evaluated once and cached forever — the
      // verdict would then be frozen at the first load.
      repoMetrics: null,
      indexFailed: [],
      frozenAt: null,
      piiConcepts: [],
      selectedPiiConcept: '',
      piiRevision: 0,
      // REPO-WIDE PII RE-SCAN (2026-10-12): the action that clears a concept
      // whose scan errored. Per-occurrence actions cannot reach that state
      // (an 'error' has no occurrences to subtract and is not waivable by
      // acknowledgement), so without this the block is permanent.
      piiRescanBusy: false,
      piiRescanNote: '',
      piiRescanError: '',
      piiRescanTally: null,
      piiRescanKey: null,
      // STALE-ANSWER GUARD: a tally describes THIS repo at THIS moment. If a
      // refresh (or a concept re-scan) supersedes it, rendering the older
      // numbers would misreport the gate. Same idiom as TestingLabDialog's
      // suiteEpoch / queryEpoch.
      piiRescanEpoch: 0,
      // STALE-ANSWER GUARD for refresh() itself (#2734): several handlers
      // fire refresh() unawaited, so a slow refresh started earlier can
      // resolve after a later one — its writes would then overwrite the
      // newer answer. Same idiom as piiRescanEpoch above.
      refreshEpoch: 0,
      // REPO-CONTEXT GUARD (#2733): bumped when the repository under the
      // mounted step changes. Every async flow that writes per-repository
      // UI state (proposals, wire notes, dedup groups) captures this at
      // entry and drops its writes when it has moved — the switch's own
      // reset must stick against a flow still in flight.
      repoEpoch: 0,
      loading: false,
      loadError: null,
      // action states
      wireBusy: false,
      wireNote: '',
      // Which citation issue the busy flag and the note belong to (!1075). The
      // note used to live inside every citation row, so wiring one issue
      // printed its result on ALL of them — and wiring clears the issue, so the
      // row carrying the message unmounted immediately after.
      wireFor: null,
      suggestFor: null,
      suggestBusy: false,
      suggestion: null,
      acceptBusy: false,
      deleting: null,
      // whole-corpus topic-link run (Story 1-8g-p) — detached server-side, so
      // the panel polls until the run reports a terminal state.
      topicLinksBusy: false,
      topicLinksNote: '',
      // UX-4 (#1514): the DsProgress source — the run-record counts the poll
      // already reads, now bound to the bar instead of only the note text.
      topicLinksDone: 0,
      topicLinksTotal: 0,
      // near-duplicate preview (#1039)
      previewFor: null,
      previewBusy: null,
      previewMembers: null,
      previewChars: PREVIEW_CHARS,
      // BULK DE-DUPLICATION (#2258): the step-level control over the #2232
      // machinery. The prune loop iterates exactGroups — the ruling
      // (near-duplicates are never bulk) is the shape of the loop, not a
      // filter someone can drop later.
      dedupScanning: false,
      dedupScanned: false,
      dedupPruning: false,
      dedupArmed: false,
      dedupComplete: true,
      // #2694 — the scan says whether it covered the WHOLE repository. A
      // partial load is a partial LIST: the rows the walk never read can
      // hold a duplicate the card claims does not exist.
      dedupLoadComplete: true,
      dedupGroups: [],
      dedupError: '',
      dedupNote: ''
    };
  },
  computed: {
    ...mapGetters('okf', ['isExpert']),
    // #2258: the bulk offer counts EXACT groups only — the near pair is
    // never counted, never dispatched.
    exactGroups() {
      return this.dedupGroups.filter((g) => g.signal === 'exact');
    },
    nearGroups() {
      return this.dedupGroups.filter((g) => g.signal !== 'exact');
    },
    exactPrunableCount() {
      // one keeper per exact group survives; the rest are the bulk offer
      return this.exactGroups.reduce((n, g) => n + Math.max(0, g.members.length - 1), 0);
    },
    expertMode() {
      return this.expert;
    },
    repoId() {
      return (this.draft && this.draft.repo_id) || '';
    },
    // #2203 — the report says whether the near-dup scan was COMPLETE. A
    // capped scan is a PARTIAL result: the groups it lists are partial, and
    // a partial result must say so (the dedup panel already does).
    nearDupPartial() {
      return this.report?.near_dup_complete === false;
    },
    // #2203 — the report also says whether it covered the WHOLE repository.
    // A partial load is a partial LIST: the rows the walk never read can
    // hide an issue, so the step must not claim the repository is clean.
    loadPartial() {
      return this.report?.load_complete === false;
    },
    // The headline carries ONE sentence. When it carries a partial notice,
    // the notice paragraph must not repeat it; when it does not (there are
    // issues to report, or the other partiality took the headline), the
    // paragraph states it.
    headlineShowsLoadNotice() {
      return this.loadPartial && this.validationIssues.length === 0;
    },
    headlineShowsNearDupNotice() {
      return this.nearDupPartial && !this.loadPartial && this.validationIssues.length === 0;
    },
    loadPartialNotice() {
      return this.translate(
        'okf.validation.loadPartial',
        'The validation report did not cover every row of the repository — some rows were never checked.'
      );
    },
    partialNotice() {
      return this.translate(
        'okf.editor.dedup.partial',
        'The near-duplicate scan hit its comparison cap — these groups may be partial.'
      );
    },
    // THE ISSUE LIST: the server report's issues + INDEX_FAILED rows from the
    // concept list (index failures are per-page operational state, not part
    // of the server report's conformance families). #1039: conformance rows
    // that share code+message merge into ONE row carrying concepts[] — the
    // NCD bundle surfaced the same MISSING_STALE_AFTER 40× as 40 identical
    // rows; the merged row says "40 pages" once.
    validationIssues() {
      const raw = (this.report && Array.isArray(this.report.issues) ? this.report.issues : []).slice();
      for (const cid of this.indexFailed) {
        raw.push({
          type: 'index_failed',
          severity: 'warning',
          concept_id: cid,
          title: this.conceptTitle(cid),
          message: this.translate('okf.validation.indexFailed', 'Re-index failed — edit or re-split the page.'),
          remedy: this.translate(
            'okf.validation.indexFailedRemedy',
            'Open the page in the editor and save it (a save re-indexes), or re-split the repository from its source.'
          )
        });
      }
      // Merge same-code+message rows (conformance shares the remedy anyway).
      const issues = [];
      const byKey = new Map();
      const mergedTitle = (n) => this.translate('okf.validation.mergedPages', '{n} pages').replace('{n}', String(n));
      for (const iss of raw) {
        const mergeable = iss.type === 'conformance' && iss.code;
        const key = mergeable ? `${iss.type}::${iss.code}::${iss.message}` : null;
        if (mergeable && byKey.has(key)) {
          const g = byKey.get(key);
          g.concepts.push(iss.concept_id);
          g.title = mergedTitle(g.concepts.length);
          continue;
        }
        const row = mergeable
          ? { ...iss, concepts: [iss.concept_id] } // title set once merged (n>1); single rows keep the concept title
          : { ...iss, concepts: iss.concept_id ? [iss.concept_id] : iss.members || [] };
        if (mergeable) byKey.set(key, row);
        issues.push(row);
      }
      const rank = { blocker: 0, warning: 1, info: 2 };
      return issues.sort((a, b) => (rank[a.severity] ?? 1) - (rank[b.severity] ?? 1));
    },
    // #2566 — the health score has TWO sources, and only one of them
    // inherits the report's partiality. The server's metrics measure the
    // WHOLE corpus (conformance + stale over the repository's concept
    // count): neither a capped near-duplicate scan nor a partial walk
    // changes that number, so a score read from there keeps its verdict.
    healthFromMetrics() {
      const m = this.repoMetrics;
      return !!(m && typeof m.concept_count === 'number' && m.concept_count > 0);
    },
    healthScore() {
      // Prefer server metrics when the fetch succeeded; else derive from issues.
      const m = this.repoMetrics;
      if (this.healthFromMetrics) {
        const issues = (m.conformance_issue_count || 0) + (m.stale_concept_count || 0);
        return Math.max(0, Math.min(100, Math.round(100 * (1 - issues / Math.max(m.concept_count, 1)))));
      }
      const total = this.validationIssues.length;
      const concepts = (this.draft && this.draft.concept_count) || 1;
      return Math.max(0, Math.min(100, Math.round(100 * (1 - total / Math.max(concepts, 5)))));
    },
    // #2566 — the panel states a verdict only when the score it shows is
    // one the report's partiality cannot weaken:
    //  - no report at all: nothing was examined, so nothing is established
    //    (the health block is not rendered at all);
    //  - a score read from the server's whole-corpus metrics: the partial
    //    report does not touch that measure, so the verdict stands;
    //  - a score derived from the REPORT's own issue list: a partial
    //    report makes that number an upper bound, so it carries no verdict.
    healthVerdict() {
      if (!this.report) return false;
      if (this.healthFromMetrics) return true;
      return !this.partialReport;
    },
    healthAria() {
      // Translated (round 18, #80492) — aria labels are user-facing text.
      // #2566 — a score with no verdict states that instead of a
      // percentage the report does not support.
      if (!this.healthVerdict) {
        return this.translate('okf.validation.healthPartial', 'Health: not established — {clause}').replace(
          '{clause}',
          this.partialClause
        );
      }
      // #2566 — a score that stands (the whole-corpus metrics) beside a
      // PARTIAL report's issue count: the percentage measures the whole
      // corpus, the count is what the report FOUND. The label carries the
      // caveat with the count so the two are not read as one verdict.
      if (this.partialReport) {
        return this.translate('okf.validation.healthAriaPartial', 'Health: {pct} percent, {n} issue(s) — {clause}')
          .replace('{pct}', String(this.healthScore))
          .replace('{n}', String(this.issueCounts.total))
          .replace('{clause}', this.partialClause);
      }
      return this.translate('okf.validation.healthAria', 'Health: {pct} percent, {n} issue(s)')
        .replace('{pct}', String(this.healthScore))
        .replace('{n}', String(this.issueCounts.total));
    },
    // #2566 — a score with no verdict shows no state instead of a
    // confident one.
    healthState() {
      return this.healthVerdict ? null : 'muted';
    },
    // #2566 — while the score carries no verdict the ring draws no fill,
    // so no channel presents it as the repository's health.
    healthRingScore() {
      return this.healthVerdict ? this.healthScore : 0;
    },
    // #2566 — the panel carries no verdict while the report is partial.
    // Two partialities, one rule: a capped near-dup scan and a partial
    // load both mean "the report did not examine everything".
    partialReport() {
      return this.nearDupPartial || this.loadPartial;
    },
    // #2566 — WHY the counts are provisional. Both causes are named when
    // both hold: the load changed the base the counts are taken over, and
    // the capped scan may have missed near-duplicate issues.
    partialClause() {
      const load = this.loadPartial
        ? this.translate(
            'okf.validation.partialCauseLoad',
            "the report read only some of the repository's rows, so the counts cover those rows only"
          )
        : '';
      const nearDup = this.nearDupPartial
        ? this.translate(
            'okf.validation.partialCauseNearDup',
            'the near-duplicate check was partial, so near-duplicate issues may be missing'
          )
        : '';
      if (load && nearDup) {
        // The join between the two clauses is text too: it is translated
        // with them, not hardcoded in the component.
        return this.translate('okf.validation.partialClauseBoth', '{load}, and {nearDup}')
          .replace('{load}', load)
          .replace('{nearDup}', nearDup);
      }
      return load || nearDup;
    },
    // #2736 (review) — WHICH issues the counts count. On a COMPLETE load the
    // index-failed pages lie inside the counted base, so they are counted as
    // review rows (never as clean): the counts partition the repository.
    // On a PARTIAL load they may lie OUTSIDE the covered rows, which is the
    // base the counts are taken over, so they stay out of the counts (the
    // caveat stays true) and the index clause states them. ONE rule, and the
    // headline, the summary and the aria all read it from here.
    countedIssues() {
      return this.loadPartial ? this.validationIssues.filter((i) => i.type !== 'index_failed') : this.validationIssues;
    },
    // The ONE partition every count reads: blockers and warnings over the
    // counted population, and the index failures stated beside them. Derived
    // once so the headline, the summary and the aria cannot drift apart.
    issueCounts() {
      const counted = this.countedIssues;
      const blockers = counted.filter((i) => i.severity === 'blocker').length;
      return {
        total: counted.length,
        blockers,
        warnings: counted.length - blockers,
        // Counted off the issue list itself, not as a length difference: the
        // clause states them in BOTH modes, including when they are counted
        // as review rows (complete load).
        indexFailed: this.validationIssues.filter((i) => i.type === 'index_failed').length
      };
    },
    headline() {
      const { blockers, warnings } = this.issueCounts;
      if (blockers > 0)
        return this.translate(
          'okf.validation.headline.blockers',
          '{n} blocking issue(s) — fix before you hand the repository off'
        ).replace('{n}', String(blockers));
      if (warnings > 0)
        return this.translate('okf.validation.headline.warnings', '{n} thing(s) need your review').replace(
          '{n}',
          String(warnings)
        );
      // #2203 — a PARTIAL load never earns the all-clear either: the rows
      // the walk never read can hide an issue. The panel says the report
      // was partial instead of claiming there is nothing to fix.
      if (this.loadPartial) return this.loadPartialNotice;
      // #2203 — a PARTIAL scan never earns the all-clear: the near-duplicate
      // check that found nothing may simply not have run. The panel says
      // the scan was partial instead of claiming there is nothing to fix.
      if (this.nearDupPartial) return this.partialNotice;
      return this.translate('okf.validation.headline.ok', 'Looks good. Nothing to fix.');
    },
    summaryLine() {
      // #2203 — after a PARTIAL load, the rows the report never read are
      // NOT clean: they are unexamined. The count is therefore taken over
      // the rows the report actually read — the draft's concept count
      // would count every unread row as clean. A server that does not say
      // how many rows it read yields 0 clean: an unknown number of rows
      // is not a number of CLEAN rows. #2716 — and it is not a number of
      // IMPOSSIBLE rows either: the base is the covered count (the same
      // number the evidence grade states), so the count can never exceed
      // what the repository holds.
      //
      // #2736 — the counts are the REPORT's findings over that base. An
      // index-failed page comes from the repository's FULL concept list
      // and says nothing about the report's rows: subtracting it from the
      // covered base understated the clean count (clamped at 0) while the
      // caveat claimed the counts covered the report's rows only. On a
      // partial load they are stated in their own clause instead (see
      // countedIssues for when they ARE in the base), and they stay in the
      // issue list.
      let concepts = (this.draft && this.draft.concept_count) || 0;
      if (this.loadPartial) {
        concepts = this.rowsCovered;
      }
      const { blockers, warnings, indexFailed } = this.issueCounts;
      const clean = Math.max(0, concepts - blockers - warnings);
      // #2566 — a CAPPED near-dup scan can have MISSED near-duplicate
      // issues, and a PARTIAL load leaves rows the report never read: the
      // counts are then what the report FOUND, not what the repository
      // holds. The line says so instead of passing the count off as the
      // repository's verdict.
      const line = this.partialReport
        ? this.translate(
            'okf.validation.summaryPartial',
            '{clean} clean · {warnings} needs review · {blockers} blocking — {clause}'
          ).replace('{clause}', this.partialClause)
        : this.translate('okf.validation.summary', '{clean} clean · {warnings} needs review · {blockers} blocking');
      // Index failures are stated in their own clause whatever the mode
      // (issueCounts): they are per-page operational state, and a reader of
      // "2 needs review" cannot tell how many of those are failed index builds.
      // The separator rides the translated message (the file's convention:
      // the join between clauses is text too, see partialClauseBoth).
      const indexClause = indexFailed
        ? this.translate('okf.validation.summaryIndexFailed', ' · {n} page(s) failed to index').replace(
            '{n}',
            String(indexFailed)
          )
        : '';
      return (
        line.replace('{clean}', clean).replace('{warnings}', warnings).replace('{blockers}', blockers) + indexClause
      );
    },
    // #2586/#2716 — how many of the repository's ELIGIBLE rows the report
    // covered. Two counts of different things meet here: rows_missed is
    // the ELIGIBLE IDS the walk never read (the identity half of the
    // server's verdict), and eligible - loaded is the ROW gap the
    // 'duplicate_ids' case leaves (every id read, one copy of a pair
    // dropped at a page boundary). The gap is the larger of the two. The
    // covered count never exceeds what the repository holds — and it is
    // the ONE number both consumers state: the evidence grade and the
    // summary line's clean-count base, so the two can never disagree.
    // A report that does not carry the numbers covers nothing known: 0,
    // not an estimate.
    rowsCovered() {
      const loaded = this.report?.rows_loaded;
      const eligible = this.report?.rows_eligible;
      const missed = this.report?.rows_missed;
      if (!Number.isInteger(loaded) || !Number.isInteger(eligible) || !Number.isInteger(missed)) return 0;
      const gap = Math.max(missed, eligible - loaded);
      return Math.max(0, eligible - gap);
    },
    // #2586 — the LOAD's evidence grade: how much of the repository the
    // report covered. The notice says the load was partial; this says how
    // much of it was covered. A report that does not carry the numbers
    // states no coverage — the panel never estimates it — but the cause
    // (#2713) is the report's own evidence and still renders on its own.
    loadGrade() {
      if (!this.loadPartial) return '';
      const eligible = this.report?.rows_eligible;
      const missed = this.report?.rows_missed;
      const loaded = this.report?.rows_loaded;
      const coverage =
        Number.isInteger(loaded) && Number.isInteger(eligible) && Number.isInteger(missed)
          ? this.translate('okf.validation.loadGrade', 'It covered {covered} of {eligible} row(s).')
              .replace('{covered}', String(this.rowsCovered))
              .replace('{eligible}', String(eligible))
          : '';
      // The cause is its own sentence, joined only when both halves exist:
      // no locale carries the join, and none is left with a dangling
      // separator when the report states no cause.
      return [coverage, this.loadPartialCause].filter(Boolean).join(' ');
    },
    // #2713 — WHY the load was partial. The server names the cause
    // ('rows_missing' — an eligible row the walk never read: one that
    // appeared mid-report, which a later report covers, or one whose
    // concept id is missing, which no walk can read until it is given
    // one — or 'duplicate_ids' — every eligible id was read yet the
    // repository holds more rows than the walk read, a duplicate only a
    // curator can clear). The panel states it, because the two call for
    // different actions. An unknown reason states nothing — the panel
    // never guesses a cause.
    loadPartialCause() {
      const reason = this.report?.load_partial_reason;
      if (reason === 'rows_missing') {
        return this.translate(
          'okf.validation.loadCauseRowsMissing',
          'Some eligible rows were never read — a row that appeared while the report was running is covered by a later report, but a row whose concept id is missing stays uncovered until it is given one.'
        );
      }
      if (reason === 'duplicate_ids') {
        return this.translate(
          'okf.validation.loadCauseDuplicateIds',
          'The repository holds more rows than the walk read — two rows share one concept id, and only a curator can clear the duplicate.'
        );
      }
      return '';
    },
    // The error rows from the last repo-wide re-scan — the concepts that are
    // STILL refusing the hand-off after it. Server-side pii_scan_error rides
    // along so the curator sees WHY, not just that it failed again.
    piiRescanErrors() {
      const results =
        this.piiRescanTally && Array.isArray(this.piiRescanTally.results) ? this.piiRescanTally.results : [];
      return results
        .filter((r) => r && (r.pii_state === 'error' || r.skipped))
        .map((r) => ({
          concept_id: r.concept_id,
          reason: r.error || r.skipped || null,
          title: this.conceptTitle(r.concept_id)
        }));
    }
  },
  watch: {
    // #2733 — the step mounts once per wizard session (StudioWizard keys the
    // step on the step index), so a draft that switches repository under a
    // mounted step must re-read everything. Everything on this panel
    // describes ONE repository — the report, the metrics, the issue list,
    // the remedy panels and the in-flight flows — so all of it is
    // previous-repository state now: clear it before the new refresh, and
    // cancel the flows keyed to the old repository (their late writes would
    // otherwise repopulate the cleared panels; the refresh's own epoch guard
    // (#2734) covers refresh, the repoEpoch captures cover the handlers).
    // The topic-link poll is stopped outright: it re-reads this.repoId every
    // tick with no guard and would silently adopt the NEW repository's run.
    repoId() {
      this.repoEpoch += 1;
      this.report = null;
      this.repoMetrics = null;
      this.loadError = null;
      // A draft that loses its repo_id makes refresh() return before it
      // recomputes this: the previous repository's frozen banner (and the
      // action panels it suppresses) would otherwise survive the switch.
      this.frozenAt = null;
      this.indexFailed = [];
      this._conceptRows = [];
      this.piiConcepts = [];
      this.selectedPiiConcept = '';
      // remedy panels and notes (keyed to previous-repository issues)
      this.suggestFor = null;
      this.suggestion = null;
      this.wireNote = '';
      this.wireFor = null;
      this.previewFor = null;
      this.previewBusy = null;
      this.previewMembers = null;
      this.dedupScanning = false;
      this.dedupScanned = false;
      this.dedupPruning = false;
      this.dedupArmed = false;
      this.dedupComplete = true;
      this.dedupLoadComplete = true;
      this.dedupGroups = [];
      this.dedupError = '';
      this.dedupNote = '';
      // per-repository async flows
      this.piiRescanEpoch += 1;
      this.piiRescanBusy = false;
      this.piiRescanNote = '';
      this.piiRescanError = '';
      this.piiRescanTally = null;
      this._stopPiiRescanPolling();
      this._stopTopicLinkPolling();
      this.topicLinksBusy = false;
      this.topicLinksNote = '';
      this.topicLinksDone = 0;
      this.topicLinksTotal = 0;
      // #2796 — the per-repository delete flag: a switch clears it, so the
      // new repository's same-id row never renders disabled under a stale
      // delete (the handler's own epoch guard keeps its finally from
      // clearing a NEWER delete's flag).
      this.deleting = null;
      this.refresh();
    }
  },
  mounted() {
    this.refresh();
  },
  beforeUnmount() {
    this._stopTopicLinkPolling();
    // A detached poll must not outlive the panel — nobody is watching it.
    this.piiRescanEpoch += 1;
    // #2734 — an in-flight refresh that resolves after the unmount writes
    // nothing either.
    this.refreshEpoch += 1;
    this._stopPiiRescanPolling();
  },
  methods: {
    conceptTitle(cid) {
      const row = (this._conceptRows || []).find((r) => r.concept_id === cid);
      return (row && (row.title || row.concept_id)) || cid;
    },
    async refresh() {
      // #2734 — capture this call's position before the awaits; the guard
      // below drops a superseded call.
      const epoch = ++this.refreshEpoch;
      this.loading = true;
      this.loadError = null;
      // The metrics are NOT cleared here: the report keeps its old value
      // until the new one arrives, and the verdict reads the same field —
      // clearing it mid-refresh would transiently collapse a verdict the
      // panel is about to re-establish. The assignment below covers both
      // outcomes (the new metrics, or null on a failed fetch).
      const repoId = this.draft && this.draft.repo_id;
      if (!repoId) {
        this.loading = false;
        return;
      }
      // WIZARD IDEMPOTENCY R-C (David, 2026-09-04): a published/ingested repo
      // is CONTENT-FROZEN — render a read-only preview from live data.
      const repo = this.$store.getters['okf/repoById'](repoId);
      const frozen = !!repo && (!!repo.ingested_at || repo.lifecycle_state === 'publish');
      this.frozenAt = frozen ? 'v' + (repo.version || 0) : null;
      const [val, concepts, metrics] = await Promise.allSettled([
        this.$store.dispatch('okf/fetchValidation', repoId),
        this.$store.dispatch('okf/fetchConcepts', repoId),
        this.$store.dispatch('okf/fetchRepoMetrics', repoId)
      ]);
      // #2734 — a newer refresh superseded this one: every write below
      // (report, metrics, loading, the gate emit) belongs to the newest
      // caller only. Returning undefined here is safe — the one caller
      // that reads the return value guards on `fresh &&` first.
      if (epoch !== this.refreshEpoch) return;
      // 1. The unified report (#1030) — null on failure → the retry box.
      const valVal = val.status === 'fulfilled' ? val.value : null;
      if (valVal && valVal.ok) {
        this.report = valVal.report;
        this.loadError = null;
      } else {
        this.report = null;
        this.loadError = (valVal && valVal.error) || 'unavailable';
      }
      // 2. Concept list: INDEX_FAILED rows + the PII panel + title lookups.
      const cVal = concepts.status === 'fulfilled' ? concepts.value : null;
      const rows = (cVal && cVal.concepts) || [];
      this._conceptRows = rows;
      this.indexFailed = rows.filter((row) => row.index_status === 'failed').map((r) => r.concept_id);
      // #1038: the PII vocabulary is 'clean' | 'hit' | 'unknown' — the panel
      // filtered 'flagged', a value that never occurs, so flagged pages were
      // invisible in Step 7.
      // 2026-10-12: 'error' joins the list. A concept whose scan ERRORED is
      // the one blocking publish, and it was invisible here — the list held
      // only 'hit' rows, so the page the gate refuses had no entry to select
      // and no way to be reached.
      this.piiConcepts = rows.filter((row) => row.pii_state === 'hit' || row.pii_state === 'error');
      if (this.piiConcepts.length) {
        if (!this.selectedPiiConcept || !this.piiConcepts.some((c) => c.concept_id === this.selectedPiiConcept)) {
          this.selectedPiiConcept = this.piiConcepts[0].concept_id;
        }
      } else {
        this.selectedPiiConcept = '';
      }
      // 3. Metrics envelope (A10): unwrap tolerantly.
      const mRaw = metrics.status === 'fulfilled' ? metrics.value : null;
      this.repoMetrics = (mRaw && mRaw.metrics) || mRaw || null;
      this.loading = false;
      this.$emit('gate', true); // validation never blocks the hand-off (D4)
      // Review round (#2432): the rescan follow gates its settle on THIS
      // envelope — a failed re-read leaves the flag armed (the rows on screen
      // are still the pre-scan cache).
      return cVal;
    },
    // ORPHAN remedy: fetch (and show) the LLM's link proposals for one page.
    async onSuggestLinks(conceptId) {
      if (this.suggestBusy) return;
      if (this.suggestFor === conceptId) {
        this.suggestFor = null; // toggle closed
        this.suggestion = null;
        return;
      }
      // #2733 — the panel this result will populate belongs to the
      // repository it was fetched for: a switch in flight drops the result.
      const repoGeneration = this.repoEpoch;
      this.suggestFor = conceptId;
      this.suggestion = null;
      this.suggestBusy = true;
      const res = await this.$store.dispatch('okf/suggestLinks', { repoId: this.repoId, conceptId });
      this.suggestBusy = false;
      if (repoGeneration !== this.repoEpoch) return;
      this.suggestion = (res && res.ok ? res.result : null) || {
        proposals: [],
        error: (res && res.error) || 'unavailable'
      };
    },
    // Accept one proposal. Reads suggestFor rather than taking a conceptId, so the
    // target page can never disagree with the panel that rendered the button.
    async onAcceptLink(proposal) {
      if (this.acceptBusy) return;
      const conceptId = this.suggestFor;
      if (!conceptId) return;
      this.acceptBusy = true;
      const res = await this.$store.dispatch('okf/acceptLink', {
        repoId: this.repoId,
        conceptId,
        toConceptId: proposal.to_concept_id,
        label: proposal.label
      });
      this.acceptBusy = false;
      if (res && res.ok) {
        proposal.accepted = true;
        // The orphan issue clears once the page is linked, so the report is
        // refetched — but the proposal panel is keyed on suggestFor and lives
        // OUTSIDE the issue list, so the remaining proposals and this one's
        // "Done" state both survive. That is the !1075 fix.
        this.refresh();
      }
    },
    // BULK DE-DUPLICATION (#2258). The scan drives the #2232 job to
    // completion via the same store action the editor's DedupPanel uses.
    async onBulkDedupScan() {
      if (this.dedupScanning || !this.repoId) return;
      // #2733 — the groups this scan will render describe the repository it
      // was asked for: a switch in flight drops the result.
      const repoGeneration = this.repoEpoch;
      this.dedupScanning = true;
      this.dedupScanned = true;
      this.dedupError = '';
      this.dedupArmed = false;
      // The flags describe the scan about to run, never the previous one:
      // a failed re-scan must not keep a stale notice (or a stale "complete")
      // beside the new error.
      this.dedupComplete = true;
      this.dedupLoadComplete = true;
      const res = await this.$store.dispatch('okf/dedupAnalyze', { repoId: this.repoId });
      // #2834 — the watch has already lowered the flag on a switch: a stale
      // scan must return WITHOUT touching it, or it clears the flag of the
      // newer scan running on the new repository and un-arms the
      // re-entrancy guard.
      if (repoGeneration !== this.repoEpoch) return;
      this.dedupScanning = false;
      if (!res || !res.ok) {
        // The store authors its messages as okf.labErrors.* KEYS; a server
        // message passes through translateLabError verbatim.
        this.dedupError =
          translateLabError(res && res.message, this.translate) ||
          this.translate('okf.editor.dedup.failed', 'The scan failed — try again.');
        this.dedupGroups = [];
        return;
      }
      this.dedupGroups = res.groups || [];
      this.dedupComplete = res.near_dup_complete !== false;
      this.dedupLoadComplete = res.load_complete !== false;
    },
    // TWO-STEP CONFIRM (#2258): first click arms, the second runs. One
    // dispatch per exact group; the keeper is the server's suggestion (most
    // in-bound links, then longest, then earliest). Any failure stops the
    // loop with the refusal named — the remaining groups stay untouched.
    async onBulkDedupPrune() {
      if (this.dedupPruning || !this.exactPrunableCount) return;
      if (!this.dedupArmed) {
        this.dedupArmed = true;
        return;
      }
      this.dedupPruning = true;
      this.dedupError = '';
      let pruned = 0;
      // #2733 — the loop iterates the scanned groups; a switch mid-loop
      // stops the dispatches AND the re-scan at the end (the remaining
      // groups describe the previous repository, and the new one never
      // asked for a scan).
      const repoGeneration = this.repoEpoch;
      for (const g of this.exactGroups) {
        const prune = g.members.filter((m) => m.concept_id !== g.keeper).map((m) => m.concept_id);
        if (!prune.length) continue;
        const res = await this.$store.dispatch('okf/dedupPrune', {
          repoId: this.repoId,
          group: g.members.map((m) => m.concept_id),
          keeper: g.keeper,
          prune
        });
        // The loop's one interleaving point: a switch during a dispatch
        // stops the remaining dispatches, the note and the re-scan (the
        // watch has already lowered the pruning flags).
        if (repoGeneration !== this.repoEpoch) return;
        if (!res || !res.ok) {
          this.dedupPruning = false;
          this.dedupArmed = false;
          this.dedupError =
            (res && res.message) || this.translate('okf.editor.dedup.failed', 'The prune failed — try again.');
          return;
        }
        pruned += (res.pruned && res.pruned.length) || prune.length;
      }
      this.dedupPruning = false;
      this.dedupArmed = false;
      this.dedupNote = this.translate('okf.validation.dedup.done', 'Removed {n} duplicate copies.').replace(
        '{n}',
        String(pruned)
      );
      // the corpus changed: a fresh scan and a fresh validation report —
      // the cured issues leave the list the same way a single delete does
      await this.onBulkDedupScan();
      this.refresh();
    },
    // NEAR-DUPLICATE remedy: delete one member (the steward keeps the rest).
    async onDeleteConcept(conceptId) {
      if (this.deleting) return;
      // #2796 — the delete belongs to the repository it was asked on: the
      // epoch guard keeps a stale delete's finally from clearing the flag a
      // NEWER delete on the switched-to repository owns (the watch reset
      // handles the flag the switch itself left behind).
      const repoGeneration = this.repoEpoch;
      this.deleting = conceptId;
      try {
        await this.$store.dispatch('okf/deleteConcept', { repoId: this.repoId, conceptId });
      } finally {
        if (repoGeneration === this.repoEpoch) this.deleting = null;
        this.refresh();
      }
    },
    // #1039 info tips: per-type explanation. TYPE_TIPS doubles as the EN
    // default inside translate(), so missing locale keys degrade to English
    // (same carrier pattern as the rest of the step) instead of rendering ''.
    typeTip(type) {
      return this.translate(`okf.validation.tip.${type}`, TYPE_TIPS[type] || '');
    },
    // Stable identity of a near-duplicate group (title strings can collide).
    dupKey(issue) {
      return (issue.members || []).join('|');
    },
    // Stable identity of a citation issue (!1075). The server emits exactly ONE
    // citation issue per report and it is repo-level — `concept_id: null`
    // (validation-service.js:220-232) — so the hub is the only thing that can
    // vary. Keyed on the hub so this stays correct if the server ever splits
    // the issue per hub.
    wireKey(issue) {
      return `citation:${issue.hub_concept_id || 'none'}`;
    },
    // #1039 near-duplicate preview: fetch each member's body before the
    // steward decides what to delete. Capped at 5 members / PREVIEW_CHARS.
    async onTogglePreview(issue) {
      if (this.previewBusy) return;
      const key = this.dupKey(issue);
      if (this.previewFor === key) {
        this.previewFor = null;
        this.previewMembers = null;
        return;
      }
      this.previewFor = key;
      this.previewMembers = null;
      this.previewBusy = key;
      // #2733 — the bodies belong to the repository they were fetched from:
      // a switch in flight drops the write (parking the previous repository's
      // page text under the new one's preview panes is the defect).
      const repoGeneration = this.repoEpoch;
      const members = (issue.members || []).slice(0, 5);
      const loaded = await Promise.all(
        members.map(async (cid) => {
          const res = await this.$store.dispatch('okf/getConcept', { repoId: this.repoId, conceptId: cid });
          const c = (res && res.ok && res.concept) || null;
          return {
            concept_id: cid,
            title: (c && (c.title || cid)) || cid,
            text: String((c && c.body) || '').slice(0, PREVIEW_CHARS)
          };
        })
      );
      if (repoGeneration !== this.repoEpoch) return;
      this.previewMembers = loaded;
      this.previewBusy = null;
    },
    // CITATION remedy (#1036 Option 2): one click creates (when missing) and
    // wires the Sources page.
    async onWireCitations(issue) {
      if (this.wireBusy) return;
      // #2733 — the note describes the previous repository's wiring result.
      const repoGeneration = this.repoEpoch;
      this.wireBusy = true;
      this.wireNote = '';
      this.wireFor = this.wireKey(issue);
      const res = await this.$store.dispatch('okf/wireCitations', {
        repoId: this.repoId,
        hubConceptId: issue.hub_concept_id || undefined
      });
      this.wireBusy = false;
      if (repoGeneration !== this.repoEpoch) return;
      if (res && res.ok && res.result) {
        const r = res.result;
        const n = String(r.wired != null ? r.wired : 0);
        // #2198 — the outcome is HONEST: {generated} / {using existing 'X'}
        // / {wired N} / {nothing to do} — never a success-shaped no-op.
        if (r.outcome === 'using_existing') {
          this.wireNote = this.translate(
            'okf.validation.wireAlias',
            'Using the existing page "{hub}" as the Sources page — linked {n} more page(s).'
          )
            .replace('{hub}', r.hub_title || r.hub_concept_id || 'Sources')
            .replace('{n}', n);
        } else if (r.hub_created) {
          this.wireNote = this.translate(
            'okf.validation.wireCreated',
            'Created the Sources page and linked {n} page(s).'
          ).replace('{n}', n);
        } else if (r.outcome === 'nothing_to_do') {
          this.wireNote = this.translate(
            'okf.validation.wireNothing',
            'Nothing to wire — every citing page already links to "{hub}".'
          ).replace('{hub}', r.hub_concept_id || 'sources');
        } else {
          this.wireNote = this.translate('okf.validation.wireDone', 'Linked {n} page(s) to "{hub}".')
            .replace('{n}', n)
            .replace('{hub}', r.hub_concept_id || 'sources');
        }
      } else {
        this.wireNote = (res && res.error) || '';
      }
      this.refresh();
    },
    onPiiApplied() {
      // An action already re-scanned server-side — bump the panel revision
      // and refresh; a resolved concept leaves the flagged list.
      this.piiRevision += 1;
      this.refresh();
    },
    // ── REPO-WIDE PII RE-SCAN (2026-10-12) ──────────────────────────────────
    // The action that unblocks publish when a concept's scan ERRORED. The
    // per-occurrence panel cannot reach that state (an 'error' has no
    // occurrences to redact and is not waivable by acknowledgement), so the
    // only cure is a real scan over the whole repository.
    //
    // ASYNC (202 + poll): one Presidio round-trip per concept cannot finish
    // inside a gateway timeout, so the server arms the run and returns a
    // scan_key. We poll until a TERMINAL state — 'done' or 'failed'. A poll
    // that stopped on 'running' would leave the curator staring at a
    // permanently spinning button, which is the same class of dead end this
    // whole change exists to remove.
    async onRescanAllPii() {
      if (this.piiRescanBusy) return;
      const epoch = ++this.piiRescanEpoch;
      const repoId = this.repoId;
      this.piiRescanBusy = true;
      this.piiRescanNote = '';
      this.piiRescanError = '';
      this.piiRescanTally = null;
      const res = await this.$store.dispatch('okf/startRepoPiiScan', { repoId });
      // STALE-ANSWER GUARD: the repo changed (or the step was torn down) while
      // the arm request was in flight.
      if (epoch !== this.piiRescanEpoch || repoId !== this.repoId) return;
      if (!res || !res.ok) {
        this.piiRescanBusy = false;
        this.piiRescanError = this.piiRescanErrorMessage(res);
        return;
      }
      const scanKey = res.result && res.result.scan_key;
      if (!scanKey) {
        // A 200/202 with no scan_key is not a run we can follow — say so
        // rather than showing an enabled button that will never finish.
        this.piiRescanBusy = false;
        this.piiRescanError = this.translate(
          'okf.validation.piiRescanNoKey',
          'The server accepted the re-scan but returned no run id, so its progress cannot be followed. Nothing was reported.'
        );
        return;
      }
      this.piiRescanKey = scanKey;
      this._piiRescanDeadline = Date.now() + PII_RESCAN_MAX_MS;
      this._pollPiiRescan(epoch, repoId, scanKey);
    },
    _stopPiiRescanPolling() {
      if (this._piiRescanTimer) {
        clearTimeout(this._piiRescanTimer);
        this._piiRescanTimer = null;
      }
    },
    async _pollPiiRescan(epoch, repoId, scanKey) {
      const res = await this.$store.dispatch('okf/getRepoPiiScan', { repoId, scanKey });
      if (epoch !== this.piiRescanEpoch || repoId !== this.repoId) return;
      if (!res || !res.ok) {
        this.piiRescanBusy = false;
        this.piiRescanError = this.piiRescanErrorMessage(res);
        return;
      }
      const run = res.result || {};
      if (run.status === 'running') {
        // Horizon (#80774 — see PII_RESCAN_MAX_MS): stop following a wedged
        // run with a readable timeout; the server-side run is untouched.
        if (this._piiRescanDeadline && Date.now() > this._piiRescanDeadline) {
          this.piiRescanBusy = false;
          this._piiRescanTimer = null;
          // #80929: REUSES the editor control's key (okf.editor.piiRescan.
          // timeout) — the sentence was a byte-identical second copy of it,
          // and every translation change would have had to land twice.
          this.piiRescanError = this.translate(
            'okf.editor.piiRescan.timeout',
            'The re-scan is still running after 15 minutes — it keeps going server-side. Nothing was lost; check back in a minute.'
          );
          return;
        }
        const p = run.progress || {};
        const done = Number(p.done || 0);
        const total = Number(p.total || 0);
        this.piiRescanNote = total
          ? this.translate('okf.validation.piiRescanProgress', 'Re-scanning… {done} of {total} pages')
              .replace('{done}', String(done))
              .replace('{total}', String(total))
          : this.translate('okf.validation.piiRescanProgressIdle', 'Re-scanning… reading the repository');
        this._piiRescanTimer = setTimeout(() => this._pollPiiRescan(epoch, repoId, scanKey), PII_RESCAN_POLL_MS);
        return;
      }
      // Terminal from here: 'failed' is as final as 'done' (the server reaps
      // orphaned runs), so neither may leave the button spinning.
      this.piiRescanBusy = false;
      this._piiRescanTimer = null;
      // #2432 — settle ONLY on a KNOWN terminal status (same contract as
      // PiiRepoRescan): a malformed run doc is not an observation of terminal,
      // and a follow that did not reach terminal does not settle — fail
      // closed until the horizon.
      const settledRun = run.status === 'done' || run.status === 'failed';
      if (run.status === 'failed') {
        const err = run.error || {};
        this.piiRescanError =
          err.message ||
          this.translate(
            'okf.validation.piiRescanFailed',
            'Re-scan failed. Nothing was changed — the pages that failed their scan are still blocking publishing.'
          );
        // A failed run may still carry a partial tally — showing it is more
        // honest than hiding the concepts it did reach.
        if (run.tally) this.piiRescanTally = this.normalisePiiTally(run.tally);
        // A failed run IS a terminal observation — settle (no row re-read on
        // this path).
        if (settledRun) this.$store.commit('okf/repoPiiScanSettled', { repoId, scanKey });
        return;
      }
      this.piiRescanTally = this.normalisePiiTally(run);
      // Re-read the concept list: a concept that just came back clean must
      // leave the flagged list, and the gate's own view must be reflected.
      const fresh = await this.refresh();
      if (epoch !== this.piiRescanEpoch) return;
      // #2432 — settle AFTER the fresh rows are readable (same contract as
      // PiiRepoRescan); a failed re-read leaves the flag armed.
      if (settledRun && fresh && fresh.ok) {
        this.$store.commit('okf/repoPiiScanSettled', { repoId, scanKey });
      }
      const t = this.piiRescanTally;
      this.piiRescanNote =
        t.error || t.missing
          ? this.translate(
              'okf.validation.piiRescanPartial',
              'Re-scanned {n} page(s). {e} still failed — their scan verdict did not change, so publishing stays blocked for them.'
            )
              .replace('{n}', String(t.scanned))
              .replace('{e}', String(t.error + t.missing))
          : this.translate('okf.validation.piiRescanDone', 'Re-scanned {n} page(s).').replace('{n}', String(t.scanned));
    },
    // The run document's tally, with every count coerced to a number — a
    // missing counter must render 0, never "undefined".
    normalisePiiTally(run) {
      const results = Array.isArray(run.results) ? run.results : [];
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      return {
        scanned: num(run.scanned),
        clean: num(run.clean),
        hit: num(run.hit),
        error: num(run.error),
        missing: num(run.missing),
        results
      };
    },
    // Why a repo-wide re-scan did not run. Never swallowed — a 404 here means
    // this server build has no re-scan route, which is exactly the silent
    // no-op the curator is being spared.
    piiRescanErrorMessage(res) {
      const status = res && res.status;
      const serverMessage = res && res.error;
      const code = res && res.code;
      const explain = (c) => (code && code !== c ? ` (${code})` : '');
      if (status === 404) {
        return (
          serverMessage ||
          this.translate(
            'okf.validation.piiRescanMissing',
            'Re-scan is not available on this server (404). Nothing was changed — the pages that failed their scan are still blocking publishing.'
          ) + explain('NOT_FOUND')
        );
      }
      if (status === 409) {
        return (
          serverMessage ||
          this.translate(
            'okf.validation.piiRescanFrozen',
            'Re-scan refused: the repository is being published (409). Nothing was changed.'
          ) + explain('REPO_DRAINING')
        );
      }
      return (
        serverMessage ||
        this.translate(
          'okf.validation.piiRescanFailed',
          'Re-scan failed. Nothing was changed — the pages that failed their scan are still blocking publishing.'
        )
      );
    },
    // A single concept finished a PERSISTING re-scan — its verdict is now
    // written, so the concept list (and the gate's view of it) is stale.
    onPiiRescanned() {
      this.piiRevision += 1;
      this.refresh();
    },
    // ── WHOLE-CORPUS TOPIC LINKS (Story 1-8g-p) ─────────────────────────────
    // The server runs the pass detached (a large repository costs minutes of
    // assistant time), so we arm it, then poll until the run reports done or
    // failed. Re-running is safe: existing links are kept, only new ones added.
    _stopTopicLinkPolling() {
      // Invalidate any in-flight poll (see the epoch check in _pollTopicLinks).
      this._topicLinkEpoch = (this._topicLinkEpoch || 0) + 1;
      if (this._topicLinkTimer) {
        clearTimeout(this._topicLinkTimer);
        this._topicLinkTimer = null;
      }
    },
    async onStartTopicLinks() {
      if (this.topicLinksBusy) return;
      // #2733 — the run (or its failure) belongs to the repository the arm
      // request was sent to: a switch in the dispatch window arms no poll
      // chain and writes nothing (the watch already released the busy flag).
      const repoGeneration = this.repoEpoch;
      this.topicLinksBusy = true;
      this.topicLinksNote = '';
      this.topicLinksDone = 0;
      this.topicLinksTotal = 0;
      const res = await this.$store.dispatch('okf/startTopicLinks', { repoId: this.repoId });
      // The stale path lowers its own flag: the flow stays self-contained
      // even if a second repoEpoch source ever appears (today the watch
      // releases it on the switch — a guard that relies on somebody else to
      // release the button is the #80774 permanently-spinning class).
      if (repoGeneration !== this.repoEpoch) {
        this.topicLinksBusy = false;
        return;
      }
      if (!res || !res.ok) {
        this.topicLinksBusy = false;
        this.topicLinksNote = (res && res.error) || '';
        return;
      }
      this._pollTopicLinks();
    },
    async _pollTopicLinks() {
      // Epoch guard (review !622 round 10, #78746 — mirrors the PII-rescan
      // poll's fix): an in-flight poll resolving after beforeUnmount must not
      // re-arm the 3s tick or refresh() the dead component.
      this._topicLinkEpoch = (this._topicLinkEpoch || 0) + 1;
      const epoch = this._topicLinkEpoch;
      const res = await this.$store.dispatch('okf/getTopicLinkRun', { repoId: this.repoId });
      if (epoch !== this._topicLinkEpoch) return;
      const run = res && res.ok ? res.result : null;
      if (!run) {
        this.topicLinksBusy = false;
        return;
      }
      if (run.status === 'running') {
        const done = Number(run.batches_done || 0);
        const total = Number(run.batches_total || 0);
        this.topicLinksDone = done;
        this.topicLinksTotal = total;
        // #2196 — a RESUMED run says so: the batches that were already asked
        // are not asked again, and the operator must see that the counter
        // starts from the interrupted run's position.
        const progress = total
          ? this.translate('okf.validation.topicLinks.progress', 'Cross-linking… {done} of {total} batches')
              .replace('{done}', String(done))
              .replace('{total}', String(total))
          : this.translate('okf.validation.topicLinks.progressIdle', 'Cross-linking… reading the repository');
        this.topicLinksNote = run.resumed
          ? progress +
            ' ' +
            this.translate(
              'okf.validation.topicLinks.resumed',
              'Resumed — {done} of {total} batches were already done.'
            )
              // The ALREADY-DONE count, not the live counter: the live counter
              // walks the skipped prefix again, so it would claim the current
              // attempt's progress was "already done".
              .replace('{done}', String(Number(run.batches_already_done || 0)))
              .replace('{total}', String(total))
          : progress;
        this._topicLinkTimer = setTimeout(() => this._pollTopicLinks(), 3000);
        return;
      }
      this.topicLinksBusy = false;
      this.topicLinksDone = 0;
      this.topicLinksTotal = 0;
      if (run.status === 'failed') {
        this.topicLinksNote = this.translate('okf.validation.topicLinks.failed', 'Cross-linking failed: {msg}').replace(
          '{msg}',
          run.error || 'unknown error'
        );
        return;
      }
      let note = this.translate('okf.validation.topicLinks.done', 'Added {n} link(s) across {c} page(s).')
        .replace('{n}', String(run.written != null ? run.written : 0))
        .replace('{c}', String(run.concepts_linked != null ? run.concepts_linked : 0));
      // #2196 — the fail-soft TALLY. A batch that failed or came back
      // unparseable is skipped, and the concepts in it end the run with no
      // link: the completion must say so, not look like a clean success.
      const failed = Number(run.batches_failed || 0);
      if (failed > 0) {
        note +=
          ' ' +
          this.translate(
            'okf.validation.topicLinks.tally',
            '{f} batch(es) failed — {u} concept(s) carry no link from this run.'
          )
            .replace('{f}', String(failed))
            .replace('{u}', String(Number(run.concepts_unlinked || 0)));
      }
      // #2196 — the corpus moved under the run: the affected batches were
      // asked again. The operator learns why the pass asked more than the
      // batch count says — otherwise a slow run has no explanation.
      const reasked = Number(run.batches_reasked || 0);
      if (reasked > 0) {
        note +=
          ' ' +
          this.translate(
            'okf.validation.topicLinks.reasked',
            '{n} batch(es) were asked again — the repository changed while the pass ran.'
          ).replace('{n}', String(reasked));
      }
      this.topicLinksNote = note;
      this.refresh();
    }
  }
};
</script>

<style scoped>
.okf-step-validate {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
}
.okf-step-validate__frozen {
  margin: 0;
  padding: var(--space-sm) var(--space-md);
  background: var(--warning-bg);
  border: 1px solid var(--warning);
  border-radius: var(--radius-sm);
  color: var(--fg);
  font-size: var(--text-sm);
}
.okf-step-validate__health {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-md);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
}
.okf-step-validate__headline {
  margin: 0;
  font-size: var(--text-md);
  font-weight: 600;
}
.okf-step-validate__count {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-step-validate__error,
.okf-step-validate__loading {
  margin: 0;
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}
.okf-step-validate__error {
  background: var(--danger-bg, var(--bg));
  border: 1px solid var(--danger);
  color: var(--danger);
  display: flex;
  gap: var(--space-sm);
  align-items: center;
}
.okf-step-validate__issues-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: var(--space-xs);
}
.okf-step-validate__issues-count {
  background: var(--accent-muted);
  color: var(--accent);
  padding: 2px 10px;
  border-radius: 100px;
  font-size: var(--text-xs);
}
.okf-step-validate__issue-list {
  list-style: none;
  margin: var(--space-xs) 0 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.okf-step-validate__issue {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-sm) var(--space-md);
}
.okf-step-validate__issue-head {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  flex-wrap: wrap;
}
.okf-step-validate__issue-type {
  color: var(--muted);
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.okf-step-validate__issue-title {
  font-weight: 600;
  font-size: var(--text-sm);
}
.okf-step-validate__issue-message {
  margin: var(--space-xs) 0 0 0;
  font-size: var(--text-sm);
}
.okf-step-validate__issue-remedy {
  margin: var(--space-xs) 0 0 0;
  font-size: var(--text-sm);
  color: var(--fg);
  background: var(--bg);
  border-left: 3px solid var(--accent);
  padding: var(--space-xs) var(--space-sm);
}
.okf-step-validate__issue-actions {
  margin-top: var(--space-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  align-items: flex-start;
}
.okf-step-validate__suggestions,
.okf-step-validate__dup-list {
  width: 100%;
}
/* The proposal panel is no longer nested inside an issue row (!1075), so it
   reads as its own block with a heading, the same way the whole-corpus
   topic-link remedy below does. */
.okf-step-validate__suggestions {
  margin-top: var(--space-sm);
  padding: var(--space-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-step-validate__suggestions-title {
  margin: 0;
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  font-weight: 600;
  font-size: var(--text-sm);
}
.okf-step-validate__sug-empty {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-step-validate__sug-list,
.okf-step-validate__dup-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-step-validate__sug-row,
.okf-step-validate__dup-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
  font-size: var(--text-sm);
  padding: var(--space-xs) var(--space-sm);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.okf-step-validate__sug-id {
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.okf-step-validate__dup-hint,
.okf-step-validate__wire-note {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-step-validate__wire-note {
  color: var(--success, var(--accent));
}
/* Story 1-8g-p: the whole-corpus topic-link run — a repo-wide remedy, so it
   reads as its own block rather than another row on one issue. */
.okf-step-validate__topic-links {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-xs);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.okf-step-validate__topic-links-title {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  margin: 0;
  font-weight: 600;
  font-size: var(--text-sm);
}
.okf-step-validate__topic-links-note {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
/* #1039 density: merged conformance rows + near-dup groups show their page
   ids as a wrapped chip row instead of one row per page. */
.okf-step-validate__issue-concepts {
  display: flex;
  flex-wrap: wrap;
  gap: calc(var(--space-xs) / 2);
  margin-top: var(--space-xs);
}
.okf-step-validate__concept-chip {
  font-size: var(--text-xs);
  padding: 1px var(--space-xs);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* #1039 near-duplicate preview: side-by-side panes so the steward compares
   the copies before deleting any. */
.okf-step-validate__dup-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
  width: 100%;
}
.okf-step-validate__preview-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: var(--space-sm);
  width: 100%;
}
.okf-step-validate__preview-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  padding: var(--space-xs) var(--space-sm);
  min-width: 0;
}
.okf-step-validate__preview-pane header {
  display: flex;
  align-items: baseline;
  gap: var(--space-sm);
  min-width: 0;
}
.okf-step-validate__preview-pane header span {
  font-size: var(--text-sm);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-step-validate__preview-pane pre {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--fg);
}
.okf-step-validate__preview-pane footer {
  color: var(--muted);
  font-size: var(--text-xs);
}
.okf-step-validate__pii {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
  padding: var(--space-sm) var(--space-md);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.okf-step-validate__pii-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
}
/* Repo-wide PII re-scan (2026-10-12): the action that clears a concept whose
   scan ERRORED. Sits above the per-concept list — it applies to the whole
   repository, so it reads as its own block rather than a control on one row. */
.okf-step-validate__pii-rescan {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-xs);
  padding-bottom: var(--space-sm);
  border-bottom: 1px dashed var(--border);
  width: 100%;
}
.okf-step-validate__pii-rescan-note {
  margin: 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-step-validate__pii-rescan-error {
  margin: 0;
  color: var(--danger);
  font-size: var(--text-sm);
}
.okf-step-validate__pii-tally {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  width: 100%;
}
.okf-step-validate__pii-tally-row {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  flex-wrap: wrap;
  font-size: var(--text-sm);
}
.okf-step-validate__pii-tally-parts {
  display: flex;
  gap: var(--space-sm);
  flex-wrap: wrap;
  color: var(--muted);
}
.okf-step-validate__pii-tally-part--error {
  color: var(--danger);
  font-weight: 600;
}
.okf-step-validate__pii-tally-id {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.okf-step-validate__pii-tally-detail {
  color: var(--muted);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
/* An errored concept is a different kind of problem from a flagged one —
   the row is a selection button, so the tag rides inline with its title. */
.okf-step-validate__pii-row .ds-status-tag {
  margin-right: var(--space-xs);
}
.okf-step-validate__pii-cols {
  display: grid;
  grid-template-columns: 220px 1fr;
  gap: var(--space-md);
  align-items: start;
}
.okf-step-validate__pii-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-step-validate__pii-row {
  display: block;
  width: 100%;
  text-align: left;
  padding: var(--space-xs) var(--space-sm);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font: inherit;
  color: var(--fg);
  font-size: var(--text-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.okf-step-validate__pii-row:hover {
  border-color: var(--accent);
  background: var(--accent-muted);
}
.okf-step-validate__pii-row--active {
  border-color: var(--accent);
  background: var(--accent-muted);
}
.okf-step-validate__pii-panel {
  min-width: 0;
}
.okf-step-validate__expert-hint {
  margin: 0;
  padding: var(--space-sm) var(--space-md);
  background: var(--bg);
  border: 1px dashed var(--border);
  border-radius: var(--radius-sm);
  color: var(--muted);
  font-size: var(--text-sm);
}
/* BULK DE-DUPLICATION card (#2258) — DS tokens only. */
.okf-step-validate__dedup {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-md);
  margin-top: var(--space-md);
}
.okf-step-validate__dedup-title {
  margin: 0 0 var(--space-sm);
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: var(--space-xs);
}
.okf-step-validate__dedup-error {
  margin: var(--space-xs) 0 0;
  color: var(--danger);
  font-size: var(--text-sm);
}
/* #2203 — the validation report's partial notices (the capped scan and the
  partial load) share the dedup panel's rule (the same warning box). */
.okf-step-validate__dedup-partial,
.okf-step-validate__load-partial {
  margin: var(--space-sm) 0 0;
  padding: var(--space-sm) var(--space-md);
  background: var(--warning-bg);
  color: var(--fg);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}
.okf-step-validate__dedup-empty,
.okf-step-validate__dedup-note {
  margin: var(--space-sm) 0 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
/* #2586 — the load's evidence grade reads as the supporting fact under
   the partial-load notice, not as a second notice. */
.okf-step-validate__load-grade {
  margin: var(--space-xs) 0 0;
  color: var(--muted);
  font-size: var(--text-xs);
}
.okf-step-validate__dedup-exact {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  flex-wrap: wrap;
  margin-top: var(--space-sm);
}
.okf-step-validate__dedup-keeper {
  border-color: var(--success, var(--accent));
  font-weight: 600;
}
.okf-step-validate__dedup-near {
  margin: var(--space-sm) 0 0;
  color: var(--muted);
  font-size: var(--text-sm);
}
</style>
