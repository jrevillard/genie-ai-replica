<!-- TestingLabDialog.vue — Story 1-8 (2026-10-08): the OKF Testing Lab. One dialog, three tabs (David: "test the tagging/head after
  publishing and before ingesting, then revert to review, modify, publish,
  test again — cycle until the desired accuracy, THEN ingest"):
    Head    — the stored vectorized head: text as per-field tag chips,
              dim/model/version/computed_at + staleness badge, Rebuild
              (admin; hidden in the wizard — no repo mutations there).
    Test    — one query against the two-leg simulation: head scores for
              the repo under test + every sibling, verdict banner, the
              gate breakdown (Floor / Forbidden tags / Margin — 1-8b)
              with its teaching note (veto = fix the tags + republish;
              floor = correct suppression), adversarial expectation
              (expect NOT selected). Story 1-8c closes the teaching gap
              on the claim side: when the head CLAIMS a query it should
              suppress, "Explain & suggest" proposes forbidden tags, the
              curator adds them (shared two-write frontmatter save), and
              one click rebuilds the head and re-runs the same query.
    Suites  — LLM-generated suites (+ forbidden-derived negatives +
              curator free-text), run-all, pass-rate/margin history,
              steal pairs ("kenya stole 3 of 8"). Story 1-8c adds
              user-controlled per-class counts and the BATCH advice
              loop: after a run with failing negatives, one "Explain
              failures" call (ONE LLM call) returns add-all forbidden
              tags + a rebuild/re-run-suite offer — the anti-treadmill.
              Story 1-8d makes the loop GUARDED and reversible after the
              2026-10-09 poisoning (3 cycles applied 'lung-cancer' — the
              repo's OWN entity tag — and positives collapsed while
              negatives went 20/20): the guardrail's rejected proposals
              render as muted chips with their reason, removal_suggestions
              render as one-click danger chips (the inverse affordance),
              positive failures gate the Explain button alongside
              negatives, a same-suite positive-pass-rate drop raises a
              red tripwire strip pointing at the Revert panel, the suite's
              forbidden_snapshot staleness is flagged, and every
              frontmatter save is revertible in place.
  Entry points: StudioDashboard card actions (published + ingested), the
  editor shell actions row, the editor right-rail badge, the wizard
  Publish step (readOnly — view + test only; every write path here is
  hidden). Lifecycle cycle affordances (Unpublish / re-publish note)
  live in the footer, editor context only.
-->
<template>
  <DsDialog
    class="genie-living-intelligence"
    :visible="visible"
    :title="translate('okf.testingLab.title', 'Testing Lab')"
    size="auto"
    :actions="dialogActions"
    :loading="openLoading"
    @close="$emit('close')"
    @action="onDialogAction"
  >
    <!-- #1647: the Lab must never open silent — openLoading drives the
         dialog's built-in loading overlay (DsDialog :loading) over the
         three open loads (runs / ragas suites / fm history) until they
         settle; on a fast local load it is a ~250 ms courtesy flash, on a
         slow deployment it is honest feedback instead of a dead dialog. -->

    <p v-if="repo" class="okf-headtest__repo-line">
      <strong>{{ repo.name || repo.repo_id }}</strong>
      <span class="okf-headtest__meta-inline">
        <DsPill :variant="serving ? 'success' : 'accent'" class="ds-pill-contain">
          <span class="ds-pill-truncate" :title="repo.lifecycle_state">{{ repo.lifecycle_state }}</span>
        </DsPill>
        <DsPill v-if="headStatus === 'present'" variant="success" class="ds-pill-contain">
          <span class="ds-pill-truncate">{{ translate('okf.testingLab.badge.present', 'head ready') }}</span>
        </DsPill>
        <DsPill v-else-if="headStatus === 'stale'" variant="warning" class="ds-pill-contain">
          <span class="ds-pill-truncate">{{ translate('okf.testingLab.badge.stale', 'head stale') }}</span>
        </DsPill>
        <DsPill v-else variant="danger" class="ds-pill-contain">
          <span class="ds-pill-truncate">{{ translate('okf.testingLab.badge.missing', 'no head') }}</span>
        </DsPill>
        <!-- #932 step-1: the vectorized head these results were built on
             predates the current bundle — the frontmatter labels were edited
             after the last drain, and the next ingest re-materializes them. -->
        <DsPill v-if="labelsStale" variant="warning" class="ds-pill-contain">
          <span
            class="ds-pill-truncate"
            :title="translate('okf.testingLab.badge.labelsStale', 'Labels stale — re-ingest to apply')"
          >
            {{ translate('okf.testingLab.badge.labelsStale', 'Labels stale — re-ingest to apply') }}
          </span>
        </DsPill>
        <!-- #2628 — the wizard mount is read-only: SAY so. A curator who
             opens this Lab from step 10 must know before running that it
             is a viewer, not that fix affordances are silently missing. -->
        <DsPill v-if="readOnly" variant="info" class="okf-headtest__ro-badge ds-pill-contain">
          <span class="ds-pill-truncate">
            {{ translate('okf.testingLab.readOnlyBadge', 'read-only') }}
          </span>
        </DsPill>
      </span>
    </p>

    <!-- #2276: the embedded-help affordance + the PERSISTENT outcome band.
         Both sit OUTSIDE the tab panes on purpose: the outcome must survive
         tab switches (Req 3 — it never rides on the pane being open), and
         help must be reachable from every tab. -->
    <div class="okf-headtest__labhead">
      <DsButton variant="secondary" small data-test-id="okf-lab-help" @click="guideVisible = true">
        {{ translate('okf.testingLab.guide.open', 'How the Testing Lab works') }}
      </DsButton>
    </div>
    <div
      v-if="runOutcome"
      class="okf-headtest__outcome"
      :class="'okf-headtest__outcome--' + runOutcome.variant"
      data-test-id="okf-lab-outcome"
      role="alert"
    >
      <div class="okf-headtest__outcome-line">
        <strong>{{ translate('okf.testingLab.outcome.reasonLabel', 'What happened') }}</strong>
        {{ runOutcome.reason }}
      </div>
      <div class="okf-headtest__outcome-line">
        <strong>{{ translate('okf.testingLab.outcome.actionLabel', 'Required next action') }}</strong>
        {{ runOutcome.action }}
      </div>
    </div>

    <DsTabs v-model="tab" :tabs="tabDefs" class="okf-headtest__tabs" data-test-id="okf-lab-tabs">
      <!-- ───────────────────────── TAB 1: HEAD ───────────────────────── -->
      <div v-show="tab === 'head'" class="okf-headtest__pane" data-test-id="okf-lab-pane-head">
        <template v-if="head">
          <div v-for="field in headFields" :key="field.key" class="okf-headtest__field">
            <span class="okf-headtest__field-label">{{ field.label }}</span>
            <span v-if="field.values && field.values.length" class="okf-headtest__chips">
              <DsTag v-for="v in field.values" :key="v">{{ v }}</DsTag>
            </span>
            <span v-else class="okf-headtest__empty">—</span>
          </div>
          <div class="okf-headtest__head-meta">
            <span
              >{{ translate('okf.testingLab.head.dim', 'Dimensions') }}: <code>{{ head.dim }}</code></span
            >
            <span
              >{{ translate('okf.testingLab.head.model', 'Model') }}: <code>{{ head.model || '—' }}</code></span
            >
            <span
              >{{ translate('okf.testingLab.head.version', 'Head version') }}: <code>{{ head.version }}</code></span
            >
            <span
              >{{ translate('okf.testingLab.head.computedAt', 'Computed') }}: {{ shortDate(head.computed_at) }}</span
            >
            <span v-if="headStatus === 'stale'" class="okf-headtest__stale-note">
              {{
                translate(
                  'okf.testingLab.head.staleNote',
                  'Tags changed after this head was built — rebuild before trusting the tests.'
                )
              }}
            </span>
          </div>
        </template>
        <p v-else-if="readOnly" class="okf-headtest__empty-pane">
          {{
            translate(
              'okf.testingLab.head.missingNoteReadOnly',
              'No vectorized head yet — it is built at publish. The Rebuild action lives in the Testing Lab launched from the Editor view.'
            )
          }}
        </p>
        <p v-else class="okf-headtest__empty-pane">
          {{
            translate(
              'okf.testingLab.head.missingNote',
              'No vectorized head yet. It is built at publish; if the embed service was unavailable then, rebuild it now from the stored tags.'
            )
          }}
        </p>
        <!-- #2628 — say it, don't hide it: the readOnly suppression of a
             fix affordance leaves a hint line (the suiteForbiddenStale
             pattern), never an empty comment node. Only WITH a head — the
             headless mount gets the dedicated variant paragraph instead,
             which already names the Editor handoff. -->
        <span v-if="readOnly && head" class="okf-headtest__ro-hint">
          {{ readOnlyHintText }}
        </span>
        <div v-if="!readOnly" class="okf-headtest__pane-actions">
          <DsButton variant="secondary" small :disabled="busy" @click="onRebuild">
            {{ translate('okf.testingLab.head.rebuild', 'Rebuild head') }}
          </DsButton>
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.head.rebuildTip',
                'Re-embeds the stored tags into a fresh head vector. One embed call per tag field.'
              )
            "
          />
        </div>
        <DsSpinner v-if="busy === 'rebuild'" size="sm" class="okf-headtest__busy">
          {{ translate('okf.testingLab.head.rebuildBusy', 'Rebuilding — embedding the tag fields…') }}
        </DsSpinner>
        <p v-if="error" class="okf-headtest__error">{{ error }}</p>
      </div>

      <!-- ───────────────────────── TAB 2: TEST ───────────────────────── -->
      <div v-show="tab === 'test'" class="okf-headtest__pane" data-test-id="okf-lab-pane-test">
        <div class="okf-headtest__query-row">
          <DsInput
            v-model="query"
            type="text"
            :placeholder="translate('okf.testingLab.test.placeholder', 'e.g. cancer screening guidelines')"
            class="okf-headtest__query-input"
            @keyup.enter="onRunTest"
          />
          <DsButton variant="primary" small :disabled="busy !== null || !query.trim()" @click="onRunTest">
            {{ translate('okf.testingLab.test.run', 'Run test') }}
          </DsButton>
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.runTest',
                'One query against every head in the deployment: the head scores, the gate verdict (Floor / Forbidden tags / Margin) and who wins. Use it to sanity-check one routing decision before running a whole suite.'
              )
            "
          />
        </div>
        <label class="okf-headtest__adversarial">
          <input v-model="adversarial" type="checkbox" />
          {{
            translate(
              'okf.testingLab.test.adversarial',
              'Adversarial — this query should NOT select this repository (a forbidden/adjacent topic)'
            )
          }}
        </label>

        <DsSpinner v-if="busy === 'test'" size="sm" class="okf-headtest__busy">
          {{ translate('okf.testingLab.test.running', 'Embedding the query and scoring the heads…') }}
        </DsSpinner>

        <template v-if="lastResult">
          <p class="okf-headtest__embedded">
            {{ translate('okf.testingLab.test.embeddedWith', 'Embedded with') }}:
            <code>{{ lastResult.embedded_with }}</code>
          </p>
          <div class="okf-headtest__verdict" :class="verdictClass">
            {{ verdictText }}
          </div>
          <table class="okf-headtest__scores">
            <thead>
              <tr>
                <th>{{ translate('okf.testingLab.test.col.repo', 'Repository') }}</th>
                <th>{{ translate('okf.testingLab.test.col.state', 'State') }}</th>
                <th>{{ translate('okf.testingLab.test.col.headScore', 'Head score') }}</th>
                <th>{{ translate('okf.testingLab.test.col.rank', 'Rank') }}</th>
                <th>{{ translate('okf.testingLab.test.col.claimed', 'Claims query') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in scoreRows"
                :key="row.repo_id"
                :class="{ 'okf-headtest__row-under-test': row.under_test }"
              >
                <td>
                  {{ row.name }}
                  <span v-if="row.under_test" class="okf-headtest__under-mark">◂</span>
                </td>
                <td>{{ row.state }}</td>
                <td>
                  <span class="okf-headtest__bar"><span :style="{ width: barWidth(row.score) }" /></span>
                  <code>{{ (row.score || 0).toFixed(3) }}</code>
                </td>
                <td>{{ row.rank }}</td>
                <td>
                  <!-- 1-8a/1-8b: the gate column — a head only CLAIMS a
                       query when it clears floor + forbidden-veto + margin;
                       when it is suppressed, name the condition that
                       decided (under-test rows carry head_claim). -->
                  <DsPill v-if="row.claimed === true" variant="success">
                    {{ translate('okf.testingLab.test.claimed', 'claims') }}
                  </DsPill>
                  <template v-else-if="row.claimed === false">
                    <DsPill variant="warning">
                      {{ translate('okf.testingLab.test.suppressed', 'suppressed') }}
                    </DsPill>
                    <span v-if="row.claim" class="okf-headtest__claim-why">{{ claimLabel(row.claim) }}</span>
                  </template>
                  <span v-else class="okf-headtest__empty">—</span>
                </td>
              </tr>
            </tbody>
          </table>
          <!-- 1-8b: the three gate conditions behind head_claimed — Floor
               (off-domain noise), Forbidden tags (the hard veto), Margin
               (centroid clearance). Thresholds come from the response's
               fidelity.knobs so the display never drifts from the config. -->
          <div v-if="gateChecks.length" class="okf-headtest__gate">
            <span class="okf-headtest__gate-title">{{ translate('okf.testingLab.gate.title', 'Gate') }}</span>
            <span v-for="check in gateChecks" :key="check.key" class="okf-headtest__gate-check">
              <span class="okf-headtest__gate-name">{{ check.name }}</span>
              <code v-if="check.value">{{ check.value }}</code>
              <DsTag v-if="check.tag">{{ check.tag }}</DsTag>
              <DsPill :variant="check.state === 'pass' ? 'success' : check.state === 'fail' ? 'danger' : 'neutral'">
                {{
                  check.state === 'pass'
                    ? translate('okf.testingLab.gate.pass', 'pass')
                    : check.state === 'fail'
                      ? translate('okf.testingLab.gate.fail', 'fail')
                      : translate('okf.testingLab.gate.na', 'n/a')
                }}
              </DsPill>
            </span>
          </div>
          <!-- 1-8b: the teaching panel — a veto is FIXABLE (remove the tag,
               republish, rebuild the head); a floor suppression is correct
               behavior, not a defect; a plain claim needs no guidance. -->
          <div v-if="teachNote" class="okf-headtest__teach" :class="'okf-headtest__teach--' + teachNote.kind">
            <span class="okf-headtest__teach-title">{{
              translate('okf.testingLab.teach.title', 'What this means')
            }}</span>
            <p class="okf-headtest__teach-text">{{ teachNote.text }}</p>
          </div>
          <!-- 1-8c: claim-side teaching — the gap the veto/floor panels
               don't cover: the head CLAIMS a query it should suppress (all
               three gates passed, no forbidden tag covers the subject).
               The fix loop INSIDE the Lab: explain → suggested forbidden
               tags → add → rebuild → re-run. Hidden in the wizard
               (readOnly — no repo mutations from the wizard, D4). -->
          <div v-if="claimTeachable" class="okf-headtest__suggestion">
            <span class="okf-headtest__teach-title">{{
              translate('okf.testingLab.teach.title', 'What this means')
            }}</span>
            <p class="okf-headtest__teach-text">
              {{
                translate(
                  'okf.testingLab.teach.claim',
                  'The head CLAIMS this query — it passed all three gates. If it should NOT route here, ask for forbidden tags that exclude its subject, add them, then rebuild the head.'
                )
              }}
            </p>
            <div class="okf-headtest__pane-actions">
              <!-- `busy !== null` plus this read's OWN flag: the method no longer claims
                   the shared slot, so without the flag the button would stay
                   clickable through its own run and a double-click would fire
                   two explains. The flag replaces exactly the self-guard the
                   busy claim used to provide — it still does not block on
                   UNRELATED work. -->
              <DsButton variant="secondary" small :disabled="busy !== null || explainLoading" @click="onExplainClaim">
                {{ translate('okf.testingLab.teach.explain', 'Explain & suggest') }}
              </DsButton>
              <DsInfoTip
                :text="
                  translate(
                    'okf.testingLab.tips.explainSuggest',
                    'Asks the model why this query passes the head and which forbidden tags would exclude it — screened by the guardrail so a tag that would suppress the repository\u2019s own subject is never proposed.'
                  )
                "
              />
              <DsSpinner v-if="explainLoading" size="sm" class="okf-headtest__busy">
                {{
                  translate('okf.testingLab.teach.explainBusy', 'Explaining — the model is proposing forbidden tags…')
                }}
              </DsSpinner>
            </div>
            <template v-if="explanation && explanation.suggestion">
              <div v-if="suggestedTags.length" class="okf-headtest__chips">
                <DsTag
                  v-for="t in suggestedTags"
                  :key="t"
                  :variant="chipSilenced(suggestionImpacts, t) ? 'warning' : isTaught(t) ? 'success' : 'accent'"
                  class="okf-headtest__add-chip"
                  role="button"
                  :data-test-id="'okf-lab-suggest-chip-' + t"
                  :title="translate('okf.testingLab.teach.addTag', 'Add to forbidden tags')"
                  @click="onTeachTag(t, suggestionImpacts)"
                >
                  {{ isTaught(t) ? '✓' : '+' }} {{ t }}
                  <span
                    v-if="impactBadge(suggestionImpacts, t)"
                    class="okf-headtest__chip-impact"
                    :data-test-id="'okf-lab-chip-impact-' + t"
                    >{{ impactBadge(suggestionImpacts, t) }}</span
                  >
                </DsTag>
              </div>
              <p v-else-if="!suggestedRejected.length" class="okf-headtest__teach-text okf-headtest__empty">
                {{
                  translate(
                    'okf.testingLab.teach.suggestNone',
                    'No forbidden tag was suggested — review the query against the declared scope manually.'
                  )
                }}
              </p>
              <!-- 1-8d: the guardrail's screened-out proposals — the curator
                   SEES what was rejected and why (trust through
                   transparency; the 2026-10-09 poisoning happened in the
                   dark). Muted chips, reason as tooltip. -->
              <div v-if="suggestedRejected.length" class="okf-headtest__rejected">
                <p class="okf-headtest__teach-text okf-headtest__empty">
                  {{
                    translate(
                      'okf.testingLab.teach.rejected',
                      'Screened out by the guardrail — a forbidden tag must not match this repository’s own subject.'
                    )
                  }}
                </p>
                <div class="okf-headtest__chips">
                  <DsTag
                    v-for="r in suggestedRejected"
                    :key="'rej-' + r.tag"
                    variant="neutral"
                    class="okf-headtest__rejected-chip"
                    :title="r.reason"
                  >
                    ✕ {{ r.tag }}<span v-if="r.reason" class="okf-headtest__rejected-reason"> — {{ r.reason }}</span>
                  </DsTag>
                </div>
              </div>
              <p class="okf-headtest__teach-text okf-headtest__empty">{{ explanation.suggestion.reason }}</p>
              <template v-if="taughtTags.length">
                <p class="okf-headtest__teach-text">
                  {{
                    translate(
                      'okf.testingLab.teach.added',
                      'Added to the forbidden tags — rebuild the head to apply them.'
                    )
                  }}
                </p>
                <div class="okf-headtest__pane-actions">
                  <DsButton variant="primary" small :disabled="busy !== null" @click="onRebuildRerun">
                    {{ translate('okf.testingLab.teach.rebuildRerun', 'Rebuild head & re-run') }}
                  </DsButton>
                  <DsInfoTip
                    :text="
                      translate(
                        'okf.testingLab.tips.rebuildRerunTest',
                        'One head rebuild, then the same query re-run, so the verdict reflects the taught tags. The suite history is untouched — this re-runs the single probe.'
                      )
                    "
                  />
                  <DsSpinner
                    v-if="busy === 'save-tag' || busy === 'rebuild-rerun' || busy === 'advisor-apply'"
                    size="sm"
                    class="okf-headtest__busy"
                  >
                    {{ teachBusyLabel }}
                  </DsSpinner>
                </div>
              </template>
            </template>
            <!-- The explain RAN and returned no `suggestion` payload at all.
                 Before this line the pane fell through to the bare
                 "Explain & suggest" button — visually identical to "you
                 never clicked it". This is the honest "the model had
                 nothing to propose" answer, and it only renders after a
                 completed call (explanationLoaded), never after a dropped
                 or failed one (a failure sets `error` instead). -->
            <p v-else-if="explanationLoaded" class="okf-headtest__teach-text okf-headtest__empty" role="status">
              {{
                translate(
                  'okf.testingLab.teach.explainNone',
                  'The explain ran and proposed no forbidden tags for this query.'
                )
              }}
            </p>
          </div>
          <p v-if="lastResult.verdict && lastResult.verdict.provenance" class="okf-headtest__provenance">
            {{ translate('okf.testingLab.test.provenance', 'Routing provenance') }}:
            <code>{{ lastResult.verdict.provenance }}</code>
          </p>
        </template>
        <p v-else-if="busy !== 'test'" class="okf-headtest__empty-pane">
          {{
            translate(
              'okf.testingLab.test.empty',
              'Type a query a user would ask and run it — the lab scores every repository head in this deployment, so you can see how the heads compete.'
            )
          }}
        </p>
        <p v-if="error" class="okf-headtest__error">{{ error }}</p>
        <!-- 1-8d: the cycle's undo — every frontmatter save is snapshotted
             server-side; one click restores + offers rebuild & re-run.
             Editor only (wizard writes nothing). -->
        <div
          v-if="!readOnly"
          class="okf-headtest__revert"
          :class="{ 'okf-headtest__revert--highlight': revertHighlight }"
        >
          <span class="okf-headtest__teach-title">
            {{ translate('okf.testingLab.suites.revertTitle', 'Revert tags') }}
          </span>
          <DsSpinner v-if="historyLoading" size="sm" class="okf-headtest__busy">
            {{ translate('okf.testingLab.suites.revertBusy', 'Loading save history…') }}
          </DsSpinner>
          <template v-else>
            <ul v-if="revertEntries.length" class="okf-headtest__revert-list">
              <li v-for="e in revertEntries" :key="e.saved_at">
                <span>{{ shortDate(e.saved_at) }}</span>
                <span class="okf-headtest__revert-actor">{{ e.actor }}</span>
                <span v-if="e.forbidden_count !== null" class="okf-headtest__revert-actor">
                  {{
                    translate('okf.testingLab.suites.revertForbiddenCount', '{n} forbidden tags').replace(
                      '{n}',
                      String(e.forbidden_count)
                    )
                  }}
                </span>
                <DsButton variant="secondary" small :disabled="busy !== null" @click="onRevertTo(e)">
                  {{ translate('okf.testingLab.suites.revertAction', 'Revert') }}
                </DsButton>
                <DsInfoTip
                  :text="
                    translate(
                      'okf.testingLab.tips.revert',
                      'Restores the frontmatter snapshot saved at this timestamp, then offers Rebuild & re-run. The cycle\'s undo — every save is snapshotted server-side.'
                    )
                  "
                />
              </li>
            </ul>
            <p v-else class="okf-headtest__teach-text okf-headtest__empty">
              {{ translate('okf.testingLab.suites.revertEmpty', 'No frontmatter saves recorded yet.') }}
            </p>
          </template>
          <DsSpinner v-if="busy === 'revert'" size="sm" class="okf-headtest__busy">
            {{ translate('okf.testingLab.suites.revertSaving', 'Restoring the frontmatter…') }}
          </DsSpinner>
          <template v-if="reverted && query.trim()">
            <p class="okf-headtest__teach-text">
              {{
                translate(
                  'okf.testingLab.suites.revertDone',
                  'Frontmatter restored — rebuild the head and re-run to apply it.'
                )
              }}
            </p>
            <div class="okf-headtest__pane-actions">
              <DsButton variant="primary" small :disabled="busy !== null" @click="onRebuildRerun">
                {{ translate('okf.testingLab.teach.rebuildRerun', 'Rebuild head & re-run') }}
              </DsButton>
              <DsInfoTip
                :text="
                  translate(
                    'okf.testingLab.tips.rebuildRerunTest',
                    'One head rebuild, then the same query re-run, so the verdict reflects the taught tags. The suite history is untouched — this re-runs the single probe.'
                  )
                "
              />
            </div>
          </template>
        </div>
      </div>

      <!-- ─────────────────────── TAB 3: SUITES ─────────────────────── -->
      <div v-show="tab === 'suites'" class="okf-headtest__pane" data-test-id="okf-lab-pane-suites">
        <!-- #2628 — the handoff reads BEFORE any suite exists: the run
             button below is deliberately ungated, so a curator can run in
             the wizard and only then learn the fix affordances live in
             the Editor-view Lab. -->
        <span v-if="readOnly" class="okf-headtest__ro-handoff">
          {{
            translate(
              'okf.testingLab.suites.readOnlyHandoff',
              'Read-only Lab — you can run suites here; further head adjustments (head rebuild, Explain failures, Explain & suggest, Advisor recommendations, forbidden-tag edits) happen in the Testing Lab launched from the Editor view.'
            )
          }}
        </span>
        <!-- 1-8f: optional suite name — lands on the suite doc and renders
             in the Saved-suites table (the key stays the identity). -->
        <div class="okf-headtest__pane-actions">
          <input
            v-model="suiteName"
            class="okf-headtest__name-input"
            type="text"
            :placeholder="
              translate('okf.testingLab.suites.namePlaceholder', 'Suite name (optional) — e.g. NCD regression set')
            "
            :maxlength="80"
          />
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.suiteName',
                'An optional display name for the next generated suite. The suite key stays the identity; the name is what the Saved-suites table shows.'
              )
            "
          />
        </div>
        <!-- #2061 phase 4 (E-5): the Evaluation Context this suite is minted
             FOR. Without it the suite is minted against the whole
             deployment (the open context) and the run measures the
             deployment, not a principal's scope. -->
        <EvalContextPicker v-if="canUseContexts" v-model="suiteContextId" input-id="okf-lab-suite-context" />
        <div class="okf-headtest__pane-actions">
          <DsButton variant="primary" small :disabled="busy !== null" @click="onGenerateSuite">
            {{ translate('okf.testingLab.suites.generate', 'Generate test suite') }}
          </DsButton>
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.suites.generateTip',
                'The LLM writes should-route-here queries plus confusable near-miss queries from the competing repositories; the forbidden tags add must-NOT-route queries. Takes 5-15 seconds.'
              )
            "
          />
          <!-- #2322 — the suite xlsx (ONE layout with the RAGAS tab): export
               + template are read-scope (visible to a read-only viewer);
               the import is an admin mutation. Tips follow buttons. -->
          <DsButton v-if="suite" variant="secondary" small :disabled="busy !== null" @click="onExportSuiteXlsx">
            {{ translate('okf.testingLab.suites.exportSuite', 'Export suite (.xlsx)') }}
          </DsButton>
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.exportSuite',
                'Downloads the current suite as a workbook — positives blank-classed, every negative probe with its class, expected repo and reason. Fills the same template the RAGAS tab uses.'
              )
            "
          />
          <label v-if="!readOnly" class="okf-headtest__file-label">
            <input type="file" accept=".xlsx" :disabled="busy !== null" @change="onImportSuiteXlsx" />
            <DsButton variant="secondary" small tag="span" :disabled="busy !== null">
              {{ translate('okf.testingLab.suites.importSuite', 'Import suite (.xlsx)') }}
            </DsButton>
          </label>
          <DsInfoTip
            v-if="!readOnly"
            :text="
              translate(
                'okf.testingLab.tips.importSuite',
                'Loads a filled workbook as a NEW suite. Blank class rows become positives; forbidden, confusable, off-domain, meta, near-miss and abstention rows become negative probes. The import is unbound — runs are diagnostic until a superadmin binds it.'
              )
            "
          />
          <DsButton variant="secondary" small :disabled="busy !== null" @click="onDownloadSuiteTemplate">
            {{ translate('okf.testingLab.suites.downloadTemplate', 'Download template') }}
          </DsButton>
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.downloadTemplate',
                'Downloads a fill-in Excel template — a Read me sheet explains every column and the class vocabulary beside one clearly-marked example row.'
              )
            "
          />
        </div>
        <!-- 1-8c: user-controlled query counts per class (David: "give the
             lab user the ability to control the number of test queries").
             The forbidden-derived class is deliberately absent — it scales
             with the repo's forbidden tag count, not a user knob. -->
        <div class="okf-headtest__counts">
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.counts',
                'How many queries the LLM writes per class: should-route positives, confusable negatives, random negatives, system-noise meta queries and near-miss negatives. Larger counts cost more LLM calls and take longer.'
              )
            "
          />
          <label v-for="c in countControls" :key="c.key" class="okf-headtest__count">
            <span class="okf-headtest__count-label">{{ c.label }}</span>
            <DsInput
              v-model="counts[c.key]"
              type="number"
              size="sm"
              :min="c.min"
              :max="c.max"
              class="okf-headtest__count-input"
            />
          </label>
        </div>
        <p class="okf-headtest__counts-hint">
          {{
            translate(
              'okf.testingLab.counts.hint',
              'Forbidden-derived rows scale with the repository’s forbidden tag count — they cannot be set here.'
            )
          }}
        </p>
        <DsSpinner v-if="busy === 'generate'" size="sm" class="okf-headtest__busy">
          {{ translate('okf.testingLab.suites.generating', 'Generating — the LLM is writing the queries…') }}
        </DsSpinner>
        <DsSpinner v-if="busy === 'run'" size="sm" class="okf-headtest__busy">
          {{ translate('okf.testingLab.suites.running', 'Running every suite query…') }}
        </DsSpinner>
        <!-- 1-8g-x: a REAL progress bar for the run (David: "the UI should
             show a progress bar for the run"). The server reports
             {phase, done, total} through the live run envelope, so this is the
             actual number of queries scored — not an animation. Indeterminate
             until the first count arrives, so the first seconds are honest
             rather than a bar stuck at 0%. -->
        <div v-if="busy === 'run'" class="okf-headtest__run-progress" role="status" aria-live="polite">
          <DsProgress
            :value="runProgress && runProgress.total ? runProgress.done : 0"
            :max="runProgress && runProgress.total ? runProgress.total : 100"
            :indeterminate="!runProgress || !runProgress.total"
            size="xs"
          />
          <span class="okf-headtest__run-progress-label">{{ runProgressLabel }}</span>
        </div>

        <div v-if="suite" class="okf-headtest__suite">
          <!-- 1-8g: the click-test summary panel — ALL statistics for the
               probed query: the HEAD verdict, the corpus-coverage verdict
               with its exact reason, reference files, and the rerank-ranked
               chunks. David: "it should popup a panel with a summary of ALL
               the statistics". -->
          <div v-if="probePanel" ref="probePanel" class="okf-headtest__probe-panel">
            <div class="okf-headtest__probe-head">
              <h4 class="okf-headtest__pane-title">
                {{ translate('okf.testingLab.probe.title', 'Corpus test — summary') }}
              </h4>
              <button
                type="button"
                class="okf-headtest__row-btn"
                :title="translate('okf.testingLab.probe.close', 'Close the summary')"
                @click="probePanel = null"
              >
                ×
              </button>
            </div>
            <p class="okf-headtest__probe-query">
              <code>{{ probePanel.query }}</code>
              <span class="okf-headtest__probe-meta">
                {{ probePanel.docs }} {{ translate('okf.testingLab.probe.chunksScanned', 'corpus chunks scanned') }} ·
                {{ probePanel.elapsed_ms }}ms
              </span>
            </p>
            <div class="okf-headtest__probe-legs">
              <div class="okf-headtest__probe-leg">
                <strong>{{ translate('okf.testingLab.probe.headLeg', 'Head verdict') }}</strong>
                <DsPill v-if="probePanel.head && probePanel.head.claimed" variant="info" class="ds-pill-contain">
                  <span
                    class="ds-pill-truncate"
                    :title="`${probePanel.head.claim || 'claim'}${probePanel.head.score != null ? ` · ${probePanel.head.score}` : ''}`"
                  >
                    {{ probePanel.head.claim || 'claim' }}
                    <template v-if="probePanel.head.score != null"> · {{ probePanel.head.score }}</template>
                  </span>
                </DsPill>
                <DsPill v-else variant="secondary" class="ds-pill-contain">
                  <span class="ds-pill-truncate">
                    {{ translate('okf.testingLab.probe.headNotClaimed', 'does not claim') }}
                  </span>
                </DsPill>
              </div>
              <div class="okf-headtest__probe-leg">
                <strong>{{ translate('okf.testingLab.probe.corpusLeg', 'Corpus coverage') }}</strong>
                <DsPill v-if="probePanel.verdict === 'answerable'" variant="success" class="ds-pill-contain">
                  <span class="ds-pill-truncate">
                    {{ translate('okf.testingLab.probe.answerable', 'answerable') }} · {{ probePanel.top_score }}
                  </span>
                </DsPill>
                <DsPill v-else-if="probePanel.verdict === 'weak'" variant="warning" class="ds-pill-contain">
                  <span class="ds-pill-truncate">
                    {{ translate('okf.testingLab.probe.weak', 'weak match') }} · {{ probePanel.top_score }}
                  </span>
                </DsPill>
                <DsPill v-else-if="probePanel.verdict === 'unanswerable'" variant="danger" class="ds-pill-contain">
                  <span class="ds-pill-truncate">
                    {{ translate('okf.testingLab.probe.unanswerable', 'not in corpus') }} · {{ probePanel.top_score }}
                  </span>
                </DsPill>
                <DsPill v-else variant="secondary" class="ds-pill-contain">
                  <span class="ds-pill-truncate">
                    {{ translate('okf.testingLab.probe.unknown', 'unknown') }}
                  </span>
                </DsPill>
              </div>
            </div>
            <p v-if="probePanel.reason" class="okf-headtest__probe-reason">{{ probePanel.reason }}</p>
            <div v-if="probePanel.files && probePanel.files.length" class="okf-headtest__probe-files">
              <strong>{{ translate('okf.testingLab.probe.files', 'Reference files') }}</strong>
              <DsTag v-for="f in probePanel.files" :key="f.id"> {{ f.name }} ({{ f.chunks }}) </DsTag>
            </div>
            <table v-if="probePanel.top_chunks && probePanel.top_chunks.length" class="okf-headtest__scores">
              <thead>
                <tr>
                  <th>{{ translate('okf.testingLab.probe.colScore', 'Rerank score') }}</th>
                  <th>{{ translate('okf.testingLab.probe.colFile', 'File') }}</th>
                  <th>{{ translate('okf.testingLab.probe.colContent', 'Chunk content') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(c, ci) in probePanel.top_chunks" :key="ci">
                  <td>{{ c.score }}</td>
                  <td>{{ c.file || '—' }}</td>
                  <td class="okf-headtest__probe-preview">{{ c.preview }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <h4 class="okf-headtest__suite-title">
            {{ translate('okf.testingLab.suites.current', 'Current suite') }}
            <code>{{ suite.suite_key }}</code>
          </h4>
          <!-- #2061 phase 4 (E-5): the BINDING BADGE — which principal this
               suite is measured over. A suite minted for a context says so
               here; a suite minted without one says THAT (the open context),
               because "minted for the deployment" and "minted for nobody" are
               different claims. -->
          <DsStatusTag v-if="suiteBindingLabel" small>{{ suiteBindingLabel }}</DsStatusTag>
          <div class="okf-headtest__pane-actions">
            <DsButton variant="secondary" small :disabled="busy !== null" @click="onRunSuite">
              {{ translate('okf.testingLab.suites.run', 'Run all queries') }}
            </DsButton>
            <DsInfoTip
              :text="
                translate(
                  'okf.testingLab.tips.runSuite',
                  'Scores every suite query against the competing heads. The verdict fields (comparability, skips, pool coverage) ride the run record — read them beside the pass rate. Rebuilding the head or changing tags invalidates previous run comparisons; re-run after every change.'
                )
              "
            />
            <!-- 1-8d: the suite's forbidden rows were derived from the
                 forbidden list AT GENERATION TIME — after any tag change
                 they no longer match the repo (say it, don't hide it). -->
            <span v-if="suiteForbiddenStale" class="okf-headtest__stale-suite">
              {{
                translate(
                  'okf.testingLab.suites.staleSnapshot',
                  'Tags changed since this suite was generated — regenerate for fresh forbidden rows.'
                )
              }}
            </span>
            <!-- #2476: an ABORTED generation (the model call threw) is
                 LOUDER than a shortfall — the record names the error class
                 and carries the retry guidance (what to do / what NOT to
                 do), so a hollow suite can never read as success. -->
            <span
              v-if="suiteGenerationFailure"
              class="okf-headtest__stale-suite"
              data-test-id="suite-generation-failed"
            >
              {{
                translate(
                  'okf.testingLab.suites.generationFailed',
                  'Generation FAILED — the model call did not complete ({error}).'
                ).replace('{error}', () => suiteGenerationFailure.error)
              }}
              {{ suiteGenerationFailure.guidance }}
            </span>
            <!-- #2173: the suite record says the generator came up SHORT of
                 the requested positives (that class has no deterministic
                 fallback) — say it, don't overstate the coverage. -->
            <span v-if="suiteShortfall" class="okf-headtest__stale-suite">
              {{
                (suiteShortfall.stalled
                  ? translate(
                      'okf.testingLab.suites.generationShortfallStalled',
                      'Generated {got} of {want} positives — the generator stalled mid-generation. Regenerate if the coverage matters.'
                    )
                  : translate(
                      'okf.testingLab.suites.generationShortfall',
                      'Generated {got} of {want} positives — the generator came up short. Regenerate if the coverage matters.'
                    )
                )
                  .replace('{got}', String(suiteShortfall.got))
                  .replace('{want}', String(suiteShortfall.want))
              }}
            </span>
            <!-- 2026-10-10 (live 409): say WHY the corpus column cannot fill
                 on a repo that was never ingested. -->
            <span v-if="!corpusAvailable" class="okf-headtest__stale-suite">
              {{
                translate(
                  'okf.testingLab.suites.corpusNeedsIngest',
                  'Ingest the repository first — the corpus test searches the ingested corpus'
                )
              }}
            </span>
          </div>
          <table class="okf-headtest__scores">
            <thead>
              <tr>
                <th>{{ translate('okf.testingLab.suites.col.query', 'Query') }}</th>
                <th>{{ translate('okf.testingLab.suites.col.kind', 'Kind') }}</th>
                <th>{{ translate('okf.testingLab.suites.col.outcome', 'Outcome') }}</th>
                <!-- 1-8g: the click-test's corpus-coverage verdict (in-domain
                     is NOT answerable — the asthma/colorectal lesson). -->
                <th v-if="!readOnly">{{ translate('okf.testingLab.suites.col.corpus', 'Corpus') }}</th>
                <th v-if="!readOnly">{{ translate('okf.testingLab.suites.col.actions', 'Edit') }}</th>
              </tr>
            </thead>
            <tbody>
              <!-- 1-8f: rows are visible + editable BEFORE any run (the old
                   view only rendered post-run). Flip fixes a mislabel (the
                   HIV row); × removes a row; both hit the server and the
                   returned suite becomes the local copy. -->
              <tr v-for="row in suiteEditableRows" :key="row.key">
                <td>{{ row.query }}</td>
                <td>
                  <DsPill v-if="row.kind === 'positive'" variant="info">
                    {{ row.kind }}{{ row.source ? ' · ' + row.source : '' }}
                  </DsPill>
                  <!-- 1-8c: negatives render their CLASS (near-miss /
                       confusable / forbidden / off-domain / meta) — the
                       near-miss chip is the new repo-vocabulary class. -->
                  <DsPill v-else :variant="classVariant(row.cls)">
                    {{ row.cls ? classLabel(row.cls) : row.kind }}{{ row.source ? ' · ' + row.source : '' }}
                  </DsPill>
                </td>
                <td>
                  <DsPill v-if="row.error" variant="danger">{{ row.error }}</DsPill>
                  <DsPill v-else-if="row.pass === true" variant="success">
                    {{ translate('okf.testingLab.suites.pass', 'pass') }}
                  </DsPill>
                  <DsPill v-else-if="row.pass === false" variant="danger">
                    {{ row.failLabel }}
                  </DsPill>
                  <DsPill v-else-if="lastRunSummary" variant="info">
                    {{ translate('okf.testingLab.suites.notEvaluatable', 'not evaluatable (no competitors)') }}
                  </DsPill>
                  <span v-else>—</span>
                </td>
                <td v-if="!readOnly">
                  <!-- 1-8g click-test result: the corpus-coverage verdict of
                       the last probe of THIS row's query (persisted server-
                       side). In-domain ≠ answerable — the chip says which. -->
                  <DsPill
                    v-if="row.lastProbe && row.lastProbe.verdict === 'answerable'"
                    variant="success"
                    :title="probeTip(row.lastProbe)"
                  >
                    {{ translate('okf.testingLab.probe.answerable', 'answerable') }}
                  </DsPill>
                  <DsPill
                    v-else-if="row.lastProbe && row.lastProbe.verdict === 'weak'"
                    variant="warning"
                    :title="probeTip(row.lastProbe)"
                  >
                    {{ translate('okf.testingLab.probe.weak', 'weak match') }}
                  </DsPill>
                  <DsPill
                    v-else-if="row.lastProbe && row.lastProbe.verdict === 'unanswerable'"
                    variant="danger"
                    :title="probeTip(row.lastProbe)"
                  >
                    {{ translate('okf.testingLab.probe.unanswerable', 'not in corpus') }}
                  </DsPill>
                  <span v-else-if="row.lastProbe" :title="probeTip(row.lastProbe)">
                    {{ translate('okf.testingLab.probe.unknown', 'unknown') }}
                  </span>
                  <span v-else>—</span>
                </td>
                <td v-if="!readOnly" class="okf-headtest__row-actions">
                  <!-- 2026-10-10 (live 409): the probe searches the INGESTED
                       corpus — on a published-but-uningested repo every ▶
                       409'd (REPO_NOT_INGESTED). Disabled with the reason,
                       never a dead button. -->
                  <button
                    type="button"
                    class="okf-headtest__row-btn"
                    :disabled="busy !== null || !corpusAvailable"
                    :title="
                      corpusAvailable
                        ? translate('okf.testingLab.suites.probeTip', 'Test this query against the live corpus')
                        : translate(
                            'okf.testingLab.suites.corpusNeedsIngest',
                            'Ingest the repository first — the corpus test searches the ingested corpus'
                          )
                    "
                    @click="onProbeRow(row)"
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    class="okf-headtest__row-btn"
                    :disabled="busy !== null"
                    :title="translate('okf.testingLab.suites.flipTip', 'Flip should-select / should-NOT-select')"
                    @click="onFlipRow(row)"
                  >
                    ⇄
                  </button>
                  <button
                    type="button"
                    class="okf-headtest__row-btn okf-headtest__row-btn--danger"
                    :disabled="busy !== null"
                    :title="translate('okf.testingLab.suites.deleteTip', 'Remove this row from the suite')"
                    @click="onDeleteRow(row)"
                  >
                    ×
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="lastRunSummary" class="okf-headtest__summary">
            <span>
              {{ translate('okf.testingLab.suites.passRate', 'Pass rate') }}:
              <strong>{{ pct(lastRunSummary.pass_rate) }}</strong>
            </span>
            <span class="okf-headtest__universe">
              {{
                translate('okf.testingLab.suites.universe', 'Universe: {n} competing heads').replace(
                  '{n}',
                  String(lastRunSummary.sibling_count || 0)
                )
              }}
            </span>
            <span>
              {{ translate('okf.testingLab.suites.positives', 'Positives') }}:
              <strong>{{ lastRunSummary.positive_passed }}/{{ lastRunSummary.positive_total }}</strong>
            </span>
            <!-- #2061 phase 4 (E-5): the BOUNDARY READOUT — the evidence a
                 scoped evaluation exists to produce. "Held" is the scope
                 holding; "breached" is the group seeing content it must
                 not. NULL is not "held": the boundary was NOT MEASURED.
                 The labels are computeds (boundaryLabel/boundaryPartialLabel):
                 the partial-hole rule is a fact about the data, testable
                 without mounting the DOM. -->
            <span v-if="lastRunSummary.boundary">
              {{ boundaryLabel }}
              <em v-if="boundaryPartialLabel" class="okf-headtest__muted">{{ boundaryPartialLabel }}</em>
            </span>
            <span v-else-if="lastRunSummary" class="okf-headtest__muted">
              {{ translate('okf.testingLab.suites.boundaryNotMeasured', 'Scope boundary: not measured') }}
            </span>
            <span>
              {{ translate('okf.testingLab.suites.negatives', 'Negatives') }}:
              <strong>{{ negLabel }}</strong>
            </span>
            <span v-if="lastRunSummary.avg_margin !== null">
              {{ translate('okf.testingLab.suites.avgMargin', 'Avg margin') }}
              ({{ lastRunSummary.avg_margin_n || 0 }}):
              <strong>{{ (lastRunSummary.avg_margin || 0).toFixed(3) }}</strong>
            </span>
            <!-- #2061 phase 1c (F7): the counters that separate the
                 outcomes a single pass rate cannot tell apart. -->
            <span v-if="lostNoWinnerLabel" class="okf-headtest__steal">{{ lostNoWinnerLabel }}</span>
            <span v-if="wronglyClaimedLabel" class="okf-headtest__steal">{{ wronglyClaimedLabel }}</span>
            <span v-for="steal in lastRunSummary.steals" :key="steal.by_repo" class="okf-headtest__steal">
              {{
                translate('okf.testingLab.suites.steal', '{repo} stole {n} queries')
                  .replace('{repo}', steal.by_name || steal.by_repo)
                  .replace('{n}', String(steal.count))
              }}
            </span>
            <!-- The steal accounting NOT MEASURED (no positive could be
                 lost) is a different claim from "nothing was stolen" —
                 null and [] are not the same thing. -->
            <span v-if="lastRunSummary.steals === null" class="okf-headtest__muted">
              {{ translate('okf.testingLab.suites.stealsNotMeasured', 'Steals: not measured') }}
            </span>
          </div>
          <!-- #2276 Req3: the VERDICT FIELDS of the completed run — the
               comparability statement, its pairing reasons, the skipped rows
               and the pool coverage — rendered BESIDE the pass rate, never
               folded into it. -->
          <div v-if="lastRunPairing" class="okf-headtest__verdict-fields" data-test-id="okf-lab-verdict">
            <DsPill :variant="lastRunPairing.comparable ? 'success' : 'warning'">
              {{
                lastRunPairing.comparable
                  ? translate('okf.testingLab.verdict.comparable', 'comparable measurement')
                  : translate('okf.testingLab.verdict.notComparable', 'NOT comparable')
              }}
            </DsPill>
            <span v-for="reason in lastRunPairing.reasons || []" :key="reason" class="okf-headtest__muted">
              {{ pairingReasonLabel(reason) }}
            </span>
            <span v-if="lastRunSummary && lastRunSummary.n_skipped" class="okf-headtest__muted">
              {{
                translate('okf.testingLab.verdict.skipped', 'skipped: {n}').replace(
                  '{n}',
                  String(lastRunSummary.n_skipped)
                )
              }}
            </span>
            <span
              v-if="lastRunPairing.pool_coverage !== null && lastRunPairing.pool_coverage !== undefined"
              class="okf-headtest__muted"
            >
              {{
                translate('okf.testingLab.verdict.poolCoverage', 'pool coverage: {pct}%').replace(
                  '{pct}',
                  String(Math.round((lastRunPairing.pool_coverage || 0) * 100))
                )
              }}
            </span>
          </div>
          <!-- #2061: when the deployment's route knobs make the Lab's
               verdict NOT stand for production, the run says so here
               instead of certifying a parity that does not hold. -->
          <div v-if="parityReasons.length" class="okf-headtest__parity">
            <strong>{{
              translate('okf.testingLab.suites.parityTitle', 'This run does not stand for production')
            }}</strong>
            <ul>
              <li v-for="reason in parityReasons" :key="reason">{{ reason }}</li>
            </ul>
          </div>
          <!-- #2061 phase 1d (E-3): the PAIR-level view. An aggregate pass
               rate hides WHICH repo took WHICH query — and a near-tie
               between two repos is invisible in it. This names the pairs;
               it does not replace the pass rate. -->
          <div v-if="confusionRows.length" class="okf-headtest__confusion">
            <h4 class="okf-headtest__confusion-title">
              {{ translate('okf.testingLab.suites.confusionTitle', 'Where the answers came from') }}
            </h4>
            <table class="okf-headtest__confusion-table">
              <thead>
                <tr>
                  <th scope="col">{{ translate('okf.testingLab.suites.confusionIntended', 'Intended') }}</th>
                  <th v-for="col in confusionColumns" :key="col.key" scope="col">{{ col.label }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in confusionRows" :key="row.key">
                  <th scope="row">
                    {{ row.label }}
                    <small v-if="row.unresolved" class="okf-headtest__confusion-unresolved">
                      {{ translate('okf.testingLab.suites.unresolved', 'unresolved') }}
                    </small>
                    <small class="okf-headtest__confusion-total">({{ row.total }})</small>
                  </th>
                  <td
                    v-for="col in confusionColumns"
                    :key="col.key"
                    :class="{ 'okf-headtest__confusion-cell--wrong': cellWrong(row, col) }"
                  >
                    {{ cellText(row, col) }}
                  </td>
                </tr>
              </tbody>
            </table>
            <p class="okf-headtest__confusion-accuracy">
              {{ translate('okf.testingLab.suites.confusionAccuracy', 'Claim accuracy') }}:
              <strong>{{ pct(confusionAccuracy) }}</strong>
            </p>
          </div>
          <!-- 1-8d: the positive-regression tripwire — re-running the SAME
               suite after a tag cycle must never silently drop positives
               (the 2026-10-09 collapse was 7/8 -> 2/8 while negatives went
               20/20). Same-suite comparison only; a drop opens the door to
               the Revert panel. -->
          <div v-if="tripwire" class="okf-headtest__tripwire">
            <span>{{ tripwireText }}</span>
            <DsButton variant="secondary" small :disabled="busy !== null" @click="showRevertPanel">
              {{ translate('okf.testingLab.suites.tripwireRevert', 'View revert options') }}
            </DsButton>
            <DsInfoTip
              :text="
                translate(
                  'okf.testingLab.tips.tripwireRevert',
                  'The tripwire fired: re-running the same suite dropped positives. Opens the frontmatter save history so the previous tags can be restored.'
                )
              "
            />
          </div>
          <!-- 1-8c: BATCH advice — the anti-treadmill (David: this must
               never become a per-query full-time job). One review per run:
               every failing negative, ONE LLM call, add-all chips. 1-8d
               extends the gate to POSITIVE failures (over-suppression —
               the Explain button must not vanish exactly when the added
               tags suppress the repo's own subject). Hidden in the wizard
               (readOnly — the fix writes tags). -->
          <span v-if="readOnly && hasExplainableFailures" class="okf-headtest__ro-hint">
            {{ readOnlyHintText }}
          </span>
          <div v-if="!readOnly && hasExplainableFailures" class="okf-headtest__pane-actions">
            <DsButton
              variant="secondary"
              small
              :disabled="busy !== null || explainFailuresLoading"
              @click="onExplainFailures"
            >
              {{ translate('okf.testingLab.suites.explainFailures', 'Explain failures') }}
            </DsButton>
            <DsInfoTip
              :text="
                translate(
                  'okf.testingLab.tips.explainFailures',
                  'ONE model call for every failing row of the last run: it proposes forbidden tags that fix the failures, screened by the guardrail. Available when the run has failing negatives or positives.'
                )
              "
            />
            <DsSpinner v-if="explainFailuresLoading" size="sm" class="okf-headtest__busy">
              {{
                translate(
                  'okf.testingLab.suites.explainBusy',
                  'Explaining the failures — one model call for every failing negative…'
                )
              }}
            </DsSpinner>
          </div>
          <!-- 1-8d: the COMPREHENSIVE advisor — every query class across
               recent runs, simulated against the gate before anything is
               recommended. Independent of the per-run batch advice. -->
          <span v-if="readOnly" class="okf-headtest__ro-hint">
            {{ readOnlyHintText }}
          </span>
          <div v-if="!readOnly" class="okf-headtest__pane-actions">
            <DsButton variant="secondary" small :disabled="busy !== null || advisorLoading" @click="onRecommend">
              {{ translate('okf.testingLab.advisor.run', 'Advisor: recommend tag changes') }}
            </DsButton>
            <DsInfoTip
              :text="
                translate(
                  'okf.testingLab.tips.advisor',
                  'The comprehensive advisor simulates every proposed tag change against recent runs BEFORE recommending it, so you see the predicted pass-rate effect. Apply is one rebuild + one re-run.'
                )
              "
            />
            <DsSpinner v-if="advisorLoading" size="sm" class="okf-headtest__busy">
              {{ translate('okf.testingLab.advisor.busy', 'Simulating tag changes across recent runs…') }}
            </DsSpinner>
          </div>
          <div v-if="advisor" class="okf-headtest__suggestion">
            <span class="okf-headtest__teach-title">{{
              translate('okf.testingLab.advisor.title', 'Tag-set recommendation (simulated across recent runs)')
            }}</span>
            <p class="okf-headtest__teach-text">{{ advisorScoreText }}</p>
            <p v-if="advisor.note" class="okf-headtest__teach-text okf-headtest__empty">{{ advisor.note }}</p>
            <div v-if="advisorAddTags.length" class="okf-headtest__chips">
              <DsTag
                v-for="t in advisorAddTags"
                :key="'adv-a-' + t"
                variant="accent"
                class="okf-headtest__add-chip"
                role="button"
                :title="translate('okf.testingLab.teach.addTag', 'Add to forbidden tags')"
                @click="onTeachTag(t)"
              >
                {{ isTaught(t) ? '✓' : '+' }} {{ t }}
              </DsTag>
            </div>
            <div v-if="advisorRemoveTags.length" class="okf-headtest__chips">
              <DsTag
                v-for="r in advisorRemoveTags"
                :key="'adv-r-' + r.tag"
                variant="danger"
                class="okf-headtest__remove-chip"
                role="button"
                :title="translate('okf.testingLab.suites.removeTag', 'Remove from forbidden tags')"
                @click="onRemoveTag(r.tag)"
              >
                − {{ r.tag }}
              </DsTag>
            </div>
            <!-- 1-8g-c (live: 23 positive veto-kills, remove=[] forever): the
                 removals the advisor may not auto-apply are SURFACED with
                 their predicted gain — the curator confirms, Apply includes
                 them. Not in the predicted scorecard. -->
            <template v-if="advisorBlockedRemovals.length">
              <p class="okf-headtest__teach-text okf-headtest__blocked-title">
                {{ translate('okf.testingLab.advisor.blockedTitle', 'Blocked removals — click to include in Apply') }}
              </p>
              <div class="okf-headtest__chips">
                <DsTag
                  v-for="b in advisorBlockedRemovals"
                  :key="'adv-b-' + b.tag"
                  :variant="advisorExtraRemove.includes(b.tag) ? 'danger' : 'neutral'"
                  class="okf-headtest__remove-chip"
                  role="button"
                  :title="blockedReasonText(b.reason)"
                  @click="toggleExtraRemove(b.tag)"
                >
                  {{ advisorExtraRemove.includes(b.tag) ? '✓' : '+' }} − {{ b.tag }} ({{
                    translate('okf.testingLab.advisor.blockedGain', 'recovers {n} positive(s)').replace(
                      '{n}',
                      String(b.predicted_positive_gain)
                    )
                  }})
                </DsTag>
              </div>
            </template>
            <template v-if="advisorNarrowOptions.length">
              <p class="okf-headtest__teach-text okf-headtest__blocked-title">
                {{
                  translate(
                    'okf.testingLab.advisor.narrowTitle',
                    'Narrower replacements — recover positives without re-admitting negatives'
                  )
                }}
              </p>
              <div class="okf-headtest__chips">
                <DsTag
                  v-for="p in advisorNarrowOptions"
                  :key="'adv-n-' + p.remove + '>' + p.add"
                  :variant="
                    advisorNarrowPairs.some((x) => x.remove === p.remove && x.add === p.add) ? 'accent' : 'neutral'
                  "
                  class="okf-headtest__add-chip"
                  role="button"
                  :title="translate('okf.testingLab.advisor.narrowChip', 'Remove the broad tag, add the narrow one')"
                  @click="toggleNarrowPair(p)"
                >
                  {{ advisorNarrowPairs.some((x) => x.remove === p.remove && x.add === p.add) ? '✓' : '+' }}
                  − {{ p.remove }} + {{ p.add }}
                </DsTag>
              </div>
            </template>
            <!-- 1-8g-s: the corpus lever — failing negatives the probe
                 ANSWERED are positives in disguise; one click flips them
                 through the normal row-flip endpoint (1-8g-p semantics:
                 the whole duplicate family moves). -->
            <template v-if="advisorRowActions.length">
              <p class="okf-headtest__teach-text okf-headtest__blocked-title">
                {{
                  translate(
                    'okf.testingLab.advisor.rowActionsTitle',
                    'Corpus-grounded flips — the corpus answers these "negatives": flip them to positives'
                  )
                }}
              </p>
              <ul class="okf-headtest__failing">
                <li v-for="(ra, ri) in advisorRowActions" :key="'adv-ra-' + ri" class="okf-headtest__row-action">
                  <span>{{ ra.query }}</span>
                  <span class="okf-headtest__empty">{{ ra.verdict }} · {{ ra.top_score }}</span>
                  <DsButton variant="secondary" small :disabled="busy !== null" @click="onAdvisorFlip(ra)">
                    {{ translate('okf.testingLab.advisor.flipToPositive', 'Flip to positive') }}
                  </DsButton>
                  <DsInfoTip
                    :text="
                      translate(
                        'okf.testingLab.tips.flipPositive',
                        'The corpus itself answers this negative — flipping it to positive makes the suite match reality. Applied with the next rebuild.'
                      )
                    "
                  />
                </li>
              </ul>
            </template>
            <p
              v-if="!advisorRowActions.length && advisorUngroundedCount > 0"
              class="okf-headtest__teach-text okf-headtest__empty"
            >
              {{
                translate(
                  'okf.testingLab.advisor.ungroundedNote',
                  '{n} failing negative(s) have no corpus grounding and no safe tag lever — the competing repository must win them.'
                ).replace('{n}', String(advisorUngroundedCount))
              }}
            </p>
            <ul v-if="advisorVerdicts.length" class="okf-headtest__failing">
              <li v-for="v in advisorVerdicts" :key="v.tag + (v.rejected || '')">
                <span>{{ v.rejected ? '✗' : '✓' }} {{ v.tag }}{{ v.rejected ? ' — ' + v.rejected : '' }}</span>
              </li>
            </ul>
            <div class="okf-headtest__pane-actions">
              <DsButton
                v-if="
                  advisorAddTags.length ||
                  advisorRemoveTags.length ||
                  advisorExtraRemove.length ||
                  advisorNarrowPairs.length
                "
                variant="primary"
                small
                :disabled="busy !== null"
                @click="onAdvisorApply"
              >
                {{ translate('okf.testingLab.advisor.apply', 'Apply changes & rebuild & re-run suite') }}
              </DsButton>
              <DsInfoTip
                v-if="
                  advisorAddTags.length ||
                  advisorRemoveTags.length ||
                  advisorExtraRemove.length ||
                  advisorNarrowPairs.length
                "
                :text="
                  translate(
                    'okf.testingLab.tips.advisorApply',
                    'Applies every selected tag change in ONE frontmatter save, rebuilds the head and re-runs the suite — the whole advisor cycle in one click.'
                  )
                "
              />
            </div>
          </div>
          <!-- The advisor RAN and returned nothing (advisorLoaded, set only
               after a completed dispatch). Previously the v-if="advisor" block
               simply did not render, so a dropped run and an empty answer were
               the same inert button. -->
          <p v-else-if="advisorLoaded" class="okf-headtest__teach-text okf-headtest__empty" role="status">
            {{
              translate(
                'okf.testingLab.advisor.none',
                'The advisor ran and recommended no tag changes for the recent runs.'
              )
            }}
          </p>
          <div v-if="batchAdvice" class="okf-headtest__suggestion">
            <span class="okf-headtest__teach-title">{{ batchTitleText }}</span>
            <p v-if="batchAdvice.note" class="okf-headtest__teach-text">{{ batchAdvice.note }}</p>
            <!-- 1-8d: positive failures are visible on their own terms —
                 the count + the veto attribution (which added tag killed
                 how many positives), not folded into the negative list. -->
            <div v-if="positiveFailures && positiveFailures.count > 0" class="okf-headtest__positive-fail">
              <p class="okf-headtest__teach-text">
                {{
                  translate(
                    'okf.testingLab.suites.positiveFailures',
                    '{n} positive test(s) were suppressed this run — the forbidden tags over-match the repository scope.'
                  ).replace('{n}', String(positiveFailures.count))
                }}
              </p>
              <p v-if="vetoCountsText" class="okf-headtest__teach-text okf-headtest__empty">{{ vetoCountsText }}</p>
              <p v-if="positiveFailures.margin_killed > 0" class="okf-headtest__teach-text okf-headtest__empty">
                {{
                  translate(
                    'okf.testingLab.suites.marginKilled',
                    '{n} positive test(s) lost on margin (no single veto tag).'
                  ).replace('{n}', String(positiveFailures.margin_killed))
                }}
              </p>
            </div>
            <ul v-if="batchAdvice.failing_queries && batchAdvice.failing_queries.length" class="okf-headtest__failing">
              <li v-for="f in batchAdvice.failing_queries" :key="f.query">
                <span>{{ f.query }}</span>
                <DsPill v-if="f.cls" :variant="classVariant(f.cls)">{{ classLabel(f.cls) }}</DsPill>
              </li>
            </ul>
            <template v-if="batchTags.length">
              <div class="okf-headtest__chips">
                <DsTag
                  v-for="t in batchTags"
                  :key="t"
                  :variant="chipSilenced(batchImpacts, t) ? 'warning' : isTaught(t) ? 'success' : 'accent'"
                  class="okf-headtest__add-chip"
                  role="button"
                  :data-test-id="'okf-lab-batch-chip-' + t"
                  :title="translate('okf.testingLab.teach.addTag', 'Add to forbidden tags')"
                  @click="onTeachTag(t, batchImpacts)"
                >
                  {{ isTaught(t) ? '✓' : '+' }} {{ t }}
                  <span
                    v-if="impactBadge(batchImpacts, t)"
                    class="okf-headtest__chip-impact"
                    :data-test-id="'okf-lab-chip-impact-' + t"
                    >{{ impactBadge(batchImpacts, t) }}</span
                  >
                </DsTag>
              </div>
              <div class="okf-headtest__pane-actions">
                <DsButton variant="secondary" small :disabled="busy !== null" @click="onTeachAllTags">
                  {{ translate('okf.testingLab.suites.addAll', 'Add all') }}
                </DsButton>
                <DsInfoTip
                  :text="
                    translate(
                      'okf.testingLab.tips.addAll',
                      'Adds every guardrail-approved suggested tag to the forbidden list in one save. The rejected proposals stay visible below with their reason.'
                    )
                  "
                />
                <DsButton
                  v-if="taughtTags.length || removedTags.length"
                  variant="primary"
                  small
                  :disabled="busy !== null"
                  @click="onRebuildSuiteRerun"
                >
                  {{ translate('okf.testingLab.suites.rebuildRerun', 'Rebuild head & re-run suite') }}
                </DsButton>
                <DsInfoTip
                  :text="
                    translate(
                      'okf.testingLab.tips.rebuildRerunSuite',
                      'Rebuilds the head and re-runs the WHOLE suite, so the pass rate reflects the tag changes. WARNING: previous run comparisons of this suite are invalidated — the run history keeps both for the record.'
                    )
                  "
                />
                <DsSpinner
                  v-if="busy === 'save-tag' || busy === 'rebuild-rerun' || busy === 'advisor-apply'"
                  size="sm"
                  class="okf-headtest__busy"
                >
                  {{ teachBusyLabel }}
                </DsSpinner>
              </div>
            </template>
            <!-- 1-8d: the guardrail's screened-out proposals — same
                 transparency as the Test tab, and INDEPENDENT of the
                 accepted chips (a fully-screened batch has no add chips
                 but must still show what was refused and why). -->
            <div v-if="batchRejected.length" class="okf-headtest__rejected">
              <p class="okf-headtest__teach-text okf-headtest__empty">
                {{
                  translate(
                    'okf.testingLab.teach.rejected',
                    'Screened out by the guardrail — a forbidden tag must not match this repository’s own subject.'
                  )
                }}
              </p>
              <div class="okf-headtest__chips">
                <DsTag
                  v-for="r in batchRejected"
                  :key="'rej-' + r.tag"
                  variant="neutral"
                  class="okf-headtest__rejected-chip"
                  :title="r.reason"
                >
                  ✕ {{ r.tag }}<span v-if="r.reason" class="okf-headtest__rejected-reason"> — {{ r.reason }}</span>
                </DsTag>
              </div>
            </div>
            <!-- 1-8d: the INVERSE affordance — killed positives carry the
                 tag_veto attribution; one click removes the offending tag
                 (the exact inverse of the add chips above). -->
            <div v-if="removalSuggestions.length" class="okf-headtest__removals">
              <p class="okf-headtest__teach-text okf-headtest__empty">
                {{
                  translate(
                    'okf.testingLab.suites.removals',
                    'Tags to remove (they veto this repository’s own positives)'
                  )
                }}
              </p>
              <div class="okf-headtest__chips">
                <DsTag
                  v-for="rm in removalSuggestions"
                  :key="'rm-' + rm.tag"
                  :variant="isRemoved(rm.tag) ? 'neutral' : 'danger'"
                  class="okf-headtest__remove-chip"
                  role="button"
                  :title="removalTip(rm)"
                  @click="onRemoveTag(rm.tag)"
                >
                  {{ isRemoved(rm.tag) ? '✓' : '−' }} {{ rm.tag }}
                </DsTag>
              </div>
              <div v-if="removedTags.length && !batchTags.length" class="okf-headtest__pane-actions">
                <DsButton variant="primary" small :disabled="busy !== null" @click="onRebuildSuiteRerun">
                  {{ translate('okf.testingLab.suites.rebuildRerun', 'Rebuild head & re-run suite') }}
                </DsButton>
                <DsInfoTip
                  :text="
                    translate(
                      'okf.testingLab.tips.rebuildRerunSuite',
                      'Rebuilds the head and re-runs the WHOLE suite, so the pass rate reflects the tag changes. WARNING: previous run comparisons of this suite are invalidated — the run history keeps both for the record.'
                    )
                  "
                />
              </div>
            </div>
            <!-- #2303: the Advisor names the thief — the four-way
                 accounting of the lost positives, the ranked steal pairs
                 (the dominant rival's proposals are ONE-CLICK applicable
                 to THAT rival's forbidden list), and the additive
                 sharpening terms. -->
            <div v-if="failureClassification" class="okf-headtest__classification">
              <p class="okf-headtest__teach-text okf-headtest__empty">
                {{
                  translate(
                    'okf.testingLab.suites.classification',
                    'Lost positives: {steal} stolen by a rival, {veto} vetoed by own tags, {margin} margin-killed, {nowin} unclaimed.'
                  )
                    .replace('{steal}', String(failureClassification.steal))
                    .replace('{veto}', String(failureClassification.veto_kill))
                    .replace('{margin}', String(failureClassification.margin_kill))
                    .replace('{nowin}', String(failureClassification.no_winner))
                }}
              </p>
            </div>
            <!-- #2338 WI-7 — the six-class failure grouping: every failing
                 row lands in exactly ONE class; each card names the class in
                 plain words, shows its evidence, and points at the action
                 that fixes it. Class 5 (access) carries NO tag affordances
                 by law — its remedy is not tag tuning. -->
            <div v-if="failureClassCards.length" class="okf-headtest__classes">
              <div
                v-for="card in failureClassCards"
                :key="'fclass-' + card.key"
                class="okf-headtest__class-card"
                :data-test-id="'failure-class-card-' + card.key"
              >
                <p class="okf-headtest__teach-text okf-headtest__class-head">{{ card.headline }}</p>
                <p class="okf-headtest__class-action">{{ card.action }}</p>
                <p v-if="card.histogramText" class="okf-headtest__class-histogram">{{ card.histogramText }}</p>
                <ul class="okf-headtest__class-evidence">
                  <li v-for="ev in card.evidence" :key="'fcev-' + ev.query">
                    “{{ ev.query }}”<span v-if="ev.line"> — {{ ev.line }}</span>
                  </li>
                </ul>
              </div>
            </div>
            <div v-if="pairAdvice.length" class="okf-headtest__pairs">
              <p class="okf-headtest__teach-text okf-headtest__empty">
                {{
                  translate(
                    'okf.testingLab.suites.pairAdviceTitle',
                    'Stolen positives — ranked by recoverable failures'
                  )
                }}
              </p>
              <div v-for="pair in pairAdvice" :key="'pair-' + pair.by_repo" class="okf-headtest__pair">
                <p class="okf-headtest__teach-text">
                  {{
                    translate(
                      'okf.testingLab.suites.pairRecovers',
                      'Fixing this pair recovers {n} of {m} lost positives'
                    )
                      .replace('{n}', String(pair.recoverable))
                      .replace('{m}', String(classificationStealTotal))
                  }}
                  — {{ pair.by_name || pair.by_repo }}
                  <span v-if="!pair.in_carrier">{{ pair.note }}</span>
                </p>
                <div v-if="pair.proposed_tags && pair.proposed_tags.length" class="okf-headtest__chips">
                  <DsTag
                    v-for="t in pair.proposed_tags"
                    :key="'rival-' + pair.by_repo + '-' + t"
                    :variant="
                      chipSilenced(pair.impacts, t) ? 'warning' : isRivalTaught(pair.by_repo, t) ? 'success' : 'accent'
                    "
                    class="okf-headtest__rival-chip"
                    role="button"
                    :data-test-id="'okf-lab-rival-chip-' + t"
                    :title="
                      translate(
                        'okf.testingLab.tips.rivalApply',
                        'One click adds this forbidden tag to the rival repository’s forbidden list.'
                      )
                    "
                    @click="onTeachRivalTag(t, pair)"
                  >
                    {{ isRivalTaught(pair.by_repo, t) ? '✓' : '+' }} {{ t }}
                    <span
                      v-if="impactBadge(pair.impacts, t)"
                      class="okf-headtest__chip-impact"
                      :data-test-id="'okf-lab-chip-impact-' + t"
                      >{{ impactBadge(pair.impacts, t) }}</span
                    >
                  </DsTag>
                </div>
                <div v-if="pair.rejected && pair.rejected.length" class="okf-headtest__chips">
                  <DsTag
                    v-for="r in pair.rejected"
                    :key="'rivalrej-' + pair.by_repo + '-' + r.tag"
                    variant="neutral"
                    class="okf-headtest__rejected-chip"
                    :title="r.reason"
                  >
                    ✕ {{ r.tag }}<span v-if="r.reason" class="okf-headtest__rejected-reason"> — {{ r.reason }}</span>
                  </DsTag>
                </div>
              </div>
            </div>
            <div v-if="sharpening" class="okf-headtest__sharpening">
              <p class="okf-headtest__teach-text okf-headtest__empty">
                {{
                  translate(
                    'okf.testingLab.suites.sharpeningTitle',
                    'Additive sharpening — claim tags and head terms for this repository'
                  )
                }}
              </p>
              <div v-if="sharpening.claim_tags && sharpening.claim_tags.length" class="okf-headtest__chips">
                <DsTag
                  v-for="t in sharpening.claim_tags"
                  :key="'shp-' + t"
                  variant="accent"
                  class="okf-headtest__rejected-chip"
                >
                  {{ t }}
                </DsTag>
              </div>
              <div v-if="sharpening.head_terms && sharpening.head_terms.length" class="okf-headtest__chips">
                <DsTag
                  v-for="t in sharpening.head_terms"
                  :key="'sht-' + t"
                  variant="accent"
                  class="okf-headtest__rejected-chip"
                >
                  {{ t }}
                </DsTag>
              </div>
              <div v-if="sharpening.rejected && sharpening.rejected.length" class="okf-headtest__chips">
                <DsTag
                  v-for="r in sharpening.rejected"
                  :key="'shr-' + r.term"
                  variant="neutral"
                  class="okf-headtest__rejected-chip"
                  :title="r.reason"
                >
                  ✕ {{ r.term }}<span v-if="r.reason" class="okf-headtest__rejected-reason"> — {{ r.reason }}</span>
                </DsTag>
              </div>
              <p
                v-if="sharpening.rejected && sharpening.rejected.length"
                class="okf-headtest__teach-text okf-headtest__empty"
              >
                {{
                  translate(
                    'okf.testingLab.suites.sharpeningRejected',
                    'Screened out — a term must neither suppress this repository’s positives nor poach the rival’s.'
                  )
                }}
              </p>
            </div>
            <p
              v-if="
                !batchTags.length &&
                !removalSuggestions.length &&
                !batchRejected.length &&
                !pairAdvice.length &&
                !sharpening
              "
              class="okf-headtest__teach-text okf-headtest__empty"
            >
              {{
                translate(
                  'okf.testingLab.suites.batchNone',
                  'No fix was suggested — review the failing queries against the declared scope manually.'
                )
              }}
            </p>
          </div>
          <!-- The batch explain RAN and came back with no payload. Without
               this line the whole v-if="batchAdvice" block — the
               positive-failure warning AND the failing-query list, the two
               things the curator most needs — was indistinguishable from a
               request that never left the browser. batchAdviceLoaded is set
               only after a completed dispatch, so this cannot claim a run
               that was dropped or failed. -->
          <p v-else-if="batchAdviceLoaded" class="okf-headtest__teach-text okf-headtest__empty" role="status">
            {{
              translate(
                'okf.testingLab.suites.batchEmpty',
                'The explain ran and returned no advice for this suite run.'
              )
            }}
          </p>
        </div>

        <div class="okf-headtest__add-query">
          <DsInput
            v-model="manualQuery"
            type="text"
            :placeholder="translate('okf.testingLab.suites.addPlaceholder', 'Your own probe query…')"
            class="okf-headtest__query-input"
          />
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.manualQuery',
                'Type your own probe query here, pick what it asserts with the selector beside, then add it to the suite.'
              )
            "
          />
          <DsSelect v-model="manualKind" :options="manualKindOptions" class="okf-headtest__kind-select" />
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.manualKind',
                'What your own query asserts: positive = should route here; negative classes = should NOT (near-miss, confusable, off-domain, meta).'
              )
            "
          />
          <DsButton
            variant="secondary"
            small
            :disabled="!suite || busy !== null || !manualQuery.trim()"
            @click="onAddQuery"
          >
            {{ translate('okf.testingLab.suites.add', 'Add to suite') }}
          </DsButton>
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.tips.addQuery',
                'Adds your own query to the current suite as a permanent row. It participates in every later run of this suite.'
              )
            "
          />
        </div>

        <!-- 1-8d: Revert tags — the cycle's undo, requirement (3). Every
             frontmatter save is snapshotted (bounded, newest first); one
             click restores and offers the rebuild + re-run. Editor only
             (the wizard writes nothing). -->
        <div
          v-if="!readOnly"
          class="okf-headtest__revert"
          :class="{ 'okf-headtest__revert--highlight': revertHighlight }"
        >
          <span class="okf-headtest__teach-title">
            {{ translate('okf.testingLab.suites.revertTitle', 'Revert tags') }}
          </span>
          <DsSpinner v-if="historyLoading" size="sm" class="okf-headtest__busy">
            {{ translate('okf.testingLab.suites.revertBusy', 'Loading save history…') }}
          </DsSpinner>
          <template v-else>
            <ul v-if="revertEntries.length" class="okf-headtest__revert-list">
              <li v-for="e in revertEntries" :key="e.saved_at">
                <span>{{ shortDate(e.saved_at) }}</span>
                <span class="okf-headtest__revert-actor">{{ e.actor }}</span>
                <span v-if="e.forbidden_count !== null" class="okf-headtest__revert-actor">
                  {{
                    translate('okf.testingLab.suites.revertForbiddenCount', '{n} forbidden tags').replace(
                      '{n}',
                      String(e.forbidden_count)
                    )
                  }}
                </span>
                <DsButton variant="secondary" small :disabled="busy !== null" @click="onRevertTo(e)">
                  {{ translate('okf.testingLab.suites.revertAction', 'Revert') }}
                </DsButton>
                <DsInfoTip
                  :text="
                    translate(
                      'okf.testingLab.tips.revert',
                      'Restores the frontmatter snapshot saved at this timestamp, then offers Rebuild & re-run. The cycle\'s undo — every save is snapshotted server-side.'
                    )
                  "
                />
              </li>
            </ul>
            <p v-else class="okf-headtest__teach-text okf-headtest__empty">
              {{ translate('okf.testingLab.suites.revertEmpty', 'No frontmatter saves recorded yet.') }}
            </p>
          </template>
          <DsSpinner v-if="busy === 'revert'" size="sm" class="okf-headtest__busy">
            {{ translate('okf.testingLab.suites.revertSaving', 'Restoring the frontmatter…') }}
          </DsSpinner>
          <template v-if="reverted && suite">
            <p class="okf-headtest__teach-text">
              {{
                translate(
                  'okf.testingLab.suites.revertDone',
                  'Frontmatter restored — rebuild the head and re-run to apply it.'
                )
              }}
            </p>
            <div class="okf-headtest__pane-actions">
              <DsButton variant="primary" small :disabled="busy !== null" @click="onRebuildSuiteRerun">
                {{ translate('okf.testingLab.suites.rebuildRerun', 'Rebuild head & re-run suite') }}
              </DsButton>
              <DsInfoTip
                :text="
                  translate(
                    'okf.testingLab.tips.rebuildRerunSuite',
                    'Rebuilds the head and re-runs the WHOLE suite, so the pass rate reflects the tag changes. WARNING: previous run comparisons of this suite are invalidated — the run history keeps both for the record.'
                  )
                "
              />
            </div>
          </template>
        </div>

        <!-- #2335 WI-4a: the applied-edit ledger — every APPLIED
             frontmatter edit with its evidence (run) and rationale. The
             TSV contract's human face; rollback stays in the Revert
             panel above. -->
        <div class="okf-headtest__ledger">
          <span class="okf-headtest__teach-title">
            {{ translate('okf.testingLab.suites.ledger.title', 'Applied-edit ledger') }}
          </span>
          <DsSpinner v-if="ledgerLoading" size="sm" class="okf-headtest__busy" />
          <template v-else>
            <table
              v-if="ledgerRows && ledgerRows.length"
              class="okf-headtest__scores"
              data-test-id="okf-lab-ledger-table"
            >
              <thead>
                <tr>
                  <th>{{ translate('okf.testingLab.suites.ledger.col.when', 'When') }}</th>
                  <th>{{ translate('okf.testingLab.suites.ledger.col.field', 'Field') }}</th>
                  <th>{{ translate('okf.testingLab.suites.ledger.col.action', 'Action') }}</th>
                  <th>{{ translate('okf.testingLab.suites.ledger.col.change', 'Change') }}</th>
                  <th>{{ translate('okf.testingLab.suites.ledger.col.run', 'Run') }}</th>
                  <th>{{ translate('okf.testingLab.suites.ledger.col.rationale', 'Rationale') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(r, ri) in ledgerRows" :key="r.applied_at + r.field + ri">
                  <td>{{ shortDate(r.applied_at) }}</td>
                  <td>{{ r.field }}</td>
                  <td>{{ r.action }}</td>
                  <td>{{ ledgerChange(r) }}</td>
                  <td>{{ (r.evidence && r.evidence.run_key) || '—' }}</td>
                  <td>{{ r.rationale }}</td>
                </tr>
              </tbody>
            </table>
            <p
              v-else-if="ledgerRows !== null"
              class="okf-headtest__teach-text okf-headtest__empty"
              data-test-id="okf-lab-ledger-empty"
            >
              {{ translate('okf.testingLab.suites.ledger.empty', 'No frontmatter edits recorded yet.') }}
            </p>
          </template>
          <DsInfoTip
            :text="
              translate(
                'okf.testingLab.suites.ledger.tip',
                'Every applied frontmatter edit is recorded with its evidence and rationale. The machine-readable TSV export rides the repo endpoint; rollback stays in the Revert panel above.'
              )
            "
          />
        </div>

        <h4 class="okf-headtest__suite-title">
          {{ translate('okf.testingLab.suites.history', 'Run history') }}
        </h4>
        <table v-if="runs.length" class="okf-headtest__scores">
          <thead>
            <tr>
              <th>{{ translate('okf.testingLab.suites.col.run', 'Run') }}</th>
              <th>{{ translate('okf.testingLab.suites.col.when', 'When') }}</th>
              <!-- #2345 — the explicit terminal badge: the poll contract is
                   literal (done/failed/running stamped on every run doc),
                   and the column makes the contract visible to the curator
                   (the same pill the RAGAS history renders). -->
              <th>{{ translate('okf.testingLab.suites.col.status', 'Status') }}</th>
              <th>{{ translate('okf.testingLab.suites.col.passRate', 'Pass rate') }}</th>
              <th>{{ translate('okf.testingLab.suites.col.universe', 'Universe') }}</th>
              <th>{{ translate('okf.testingLab.suites.col.headVersion', 'Head') }}</th>
              <th>{{ translate('okf.testingLab.suites.col.tags', 'Tags') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in runs" :key="r._key">
              <td>
                <code>{{ r._key }}</code>
              </td>
              <td>{{ shortDate(r.created_at) }}</td>
              <td>
                <DsPill
                  :variant="r.status === 'done' ? 'success' : r.status === 'failed' ? 'danger' : 'warning'"
                  :data-state="r.status || undefined"
                  >{{ r.status || '—' }}</DsPill
                >
              </td>
              <td>{{ pct(r.summary ? r.summary.pass_rate : null) }}</td>
              <!-- #2061 phase 1d: the universe the score was measured
                   over. A pass rate without its denominator is the trap —
                   90% of 3 heads is not 90% of 30. -->
              <td>{{ r.summary ? r.summary.sibling_count || 0 : '—' }}</td>
              <td>{{ r.head_version || '—' }}</td>
              <!-- 1-8e: the tuning identity — same-tags reruns are
                   bit-stable, so a pass-rate difference across runs means
                   THIS set changed. The hash identifies the configuration;
                   the tooltip lists the actual tags. -->
              <td>
                <code
                  v-if="r.tagset && r.tagset.hash"
                  :title="
                    translate('okf.testingLab.suites.tagsetTip', 'Forbidden tags for this run') +
                    ': ' +
                    (r.tagset.forbidden || []).join(', ')
                  "
                  >{{ r.tagset.hash }}</code
                >
                <span v-else>—</span>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="okf-headtest__empty-pane">
          {{ translate('okf.testingLab.suites.noRuns', 'No runs yet — generate a suite and run it.') }}
        </p>
        <!-- 1-8f: SAVED SUITES — the load targets for "saved, modified and
             rerun". Every generated suite persists; Load pulls its full
             rows back as the editable current suite. -->
        <div v-if="allSavedSuites.length" class="okf-headtest__saved-suites">
          <h4 class="okf-headtest__pane-title">
            {{ translate('okf.testingLab.suites.savedTitle', 'Saved suites') }}
            <DsInfoTip
              :text="
                translate(
                  'okf.testingLab.suites.savedTip',
                  'Every generated or imported suite is saved here, per repository. Two kinds share this list: head suites (tag- and frontmatter-derived query sets, shown with Positives/Negatives counts) and RAGAS benchmark suites (question sets with expected answers, badged with a RAGAS pill and an entries count). Load shows a head suite in this tab and a RAGAS suite in the RAGAS Benchmarks tab, where it can be run and scored against the live corpus. Delete removes the suite permanently; rename is inline on the name.'
                )
              "
            />
          </h4>
          <!-- The load indicator sits HERE, outside the v-if="suite" pane on
               purpose: a first-ever load has no suite to render into, so a
               spinner inside that pane would never appear. It is also what
               distinguishes "still loading" from "loaded, and this suite
               genuinely has no runs" — the two used to look identical. -->
          <DsSpinner v-if="suiteLoading" size="sm" class="okf-headtest__busy">
            {{ translate('okf.testingLab.suites.loading', 'Loading the suite…') }}
          </DsSpinner>
          <table class="okf-headtest__scores">
            <thead>
              <tr>
                <th>{{ translate('okf.testingLab.suites.col.name', 'Name') }}</th>
                <th>{{ translate('okf.testingLab.suites.col.run', 'Run') }}</th>
                <th>{{ translate('okf.testingLab.suites.col.when', 'When') }}</th>
                <th>{{ translate('okf.testingLab.suites.positives', 'Positives') }}</th>
                <th>{{ translate('okf.testingLab.suites.negatives', 'Negatives') }}</th>
                <th v-if="!readOnly"></th>
              </tr>
            </thead>
            <tbody>
              <!-- Story 8-6: ONE list, both kinds — RAGAS rows carry the
                   accent pill and route their actions to the Benchmarks
                   tab; head rows behave exactly as before. -->
              <tr v-for="s in allSavedSuites" :key="s._key">
                <td>
                  <DsPill v-if="s.__ragas" variant="accent" label="RAGAS" class="okf-headtest__suite-kind" />
                  <!-- #2476 review round: a suite whose generation FAILED
                       (the hollow 0-positive case) cannot read as a valid
                       row — the list badges it. -->
                  <DsPill
                    v-if="!s.__ragas && s.generation_status === 'failed'"
                    variant="danger"
                    class="okf-headtest__suite-kind"
                    >FAILED</DsPill
                  >
                  <!-- 1-8f: inline rename — commit on blur/Enter when changed. -->
                  <input
                    v-if="!s.__ragas"
                    class="okf-headtest__name-input okf-headtest__name-input--compact"
                    type="text"
                    :value="s.name || ''"
                    :placeholder="translate('okf.testingLab.suites.namePlaceholder', 'Suite name (optional)')"
                    :maxlength="80"
                    :disabled="busy !== null"
                    @change="onRenameSuite(s, $event.target.value)"
                  />
                  <span v-else class="okf-headtest__ragas-name">{{ s.name || '—' }}</span>
                </td>
                <td>
                  <code>{{ s._key }}</code>
                </td>
                <td>{{ shortDate(s.created_at) }}</td>
                <td>
                  {{
                    !s.__ragas && s.positives != null ? s.positives : s.__ragas && s.entries != null ? s.entries : '—'
                  }}
                </td>
                <td>{{ !s.__ragas && s.negatives != null ? s.negatives : s.__ragas ? '—' : '—' }}</td>
                <td v-if="!readOnly">
                  <DsButton
                    variant="secondary"
                    small
                    :disabled="busy !== null || suiteLoading || (suite && suite.suite_key === s._key)"
                    @click="s.__ragas ? onLoadRagasSuite(s) : onLoadSuite(s._key)"
                  >
                    {{ translate('okf.testingLab.suites.load', 'Load') }}
                  </DsButton>
                  <DsInfoTip
                    :text="
                      translate(
                        'okf.testingLab.tips.load',
                        'Pulls this saved suite\'s full rows back as the current suite. A head suite loads here; a RAGAS suite loads in the Benchmarks tab.'
                      )
                    "
                  />
                  <button
                    type="button"
                    class="okf-headtest__row-btn okf-headtest__row-btn--danger"
                    :disabled="busy !== null"
                    :title="translate('okf.testingLab.suites.deleteSuiteTip', 'Delete this suite and its run history')"
                    @click="onDeleteSuite(s)"
                  >
                    ×
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="error" class="okf-headtest__error">{{ error }}</p>
      </div>
      <!-- Story 8-6 — the RAGAS Benchmarks pane. Self-contained child (the
           panel owns its generate/run/results/explain/import/export UI);
           the dialog only supplies the repo + read-only posture and merges
           the panel's suites into the shared saved list above. -->
      <!-- #2332 WI-1 — the steal matrix: who wins the positives of this
           repository, carrier-wide. Lazy fetch on first activation. -->
      <div v-show="tab === 'steal'" class="okf-headtest__pane" data-test-id="okf-lab-pane-steal">
        <StealMatrixPanel :repo="repo" :tab-now="tab" />
      </div>
      <div v-show="tab === 'ragas'" class="okf-headtest__pane">
        <OkfRagasPanel ref="ragasPanel" :repo="repo" :read-only="readOnly" @changed="refreshRagasSuites()" />
      </div>
      <!-- #2061 phase 4 (E-5): the Evaluation Context COMPOSER. The context
           is a named principal with group memberships; a suite minted for
           one is measured over that principal's scope, never the whole
           deployment. Self-contained: the panel owns the catalogue, the
           composer and the preview. -->
      <!-- v-if, not just v-show: a non-superadmin must not MOUNT the composer
           at all — its loads would be two guaranteed 403s per dialog open,
           churning error state inside a pane they can never see. -->
      <div
        v-if="canUseContexts"
        v-show="tab === 'contexts'"
        class="okf-headtest__pane"
        data-test-id="okf-lab-pane-contexts"
      >
        <EvalContextPanel />
      </div>
      <!-- 1-8g-t (David): suite deletion MUST be confirmed with a dialog —
           the × button only ARMS the confirmation; the delete fires solely
           from the dialog's Confirm. Names the suite + the consequence. -->
      <DsDialog
        class="genie-living-intelligence"
        :visible="deleteConfirm !== null"
        :title="translate('okf.testingLab.suites.deleteConfirmTitle', 'Delete this suite?')"
        size="sm"
        :actions="[
          { key: 'cancel', label: translate('okf.testingLab.suites.deleteCancel', 'Cancel'), variant: 'secondary' },
          {
            key: 'confirm',
            label: translate('okf.testingLab.suites.deleteConfirm', 'Delete suite'),
            variant: 'primary',
            disabled: busy !== null
          }
        ]"
        @close="deleteConfirm = null"
        @action="onDeleteSuiteConfirm"
      >
        <p class="okf-headtest__teach-text">
          {{
            translate(
              'okf.testingLab.suites.deleteConfirmBody',
              'This permanently removes the suite and its run history. This cannot be undone.'
            )
          }}
        </p>
        <p v-if="deleteConfirm" class="okf-headtest__teach-text okf-headtest__empty">
          <code>{{ deleteConfirm._key }}</code>
          — {{ deleteConfirm.name || translate('okf.testingLab.suites.unnamedFallback', 'unnamed suite') }}
        </p>
      </DsDialog>
      <!-- #2337 WI-6: a chip that suppresses measured positives applies
           ONLY through this dialog — Cancel / close drops the pending chip;
           Apply anyway performs the write the chip carried. -->
      <DsDialog
        class="genie-living-intelligence"
        :visible="silenceConfirm !== null"
        :title="translate('okf.testingLab.suites.silenceConfirmTitle', 'Apply a tag that silences positives?')"
        size="sm"
        data-test-id="okf-lab-silence-confirm"
        :actions="[
          { key: 'cancel', label: translate('okf.testingLab.suites.silenceCancel', 'Cancel'), variant: 'secondary' },
          {
            key: 'confirm',
            label: translate('okf.testingLab.suites.silenceApply', 'Apply anyway'),
            variant: 'primary',
            disabled: busy !== null
          }
        ]"
        @close="silenceConfirm = null"
        @action="onSilenceConfirm"
      >
        <p class="okf-headtest__teach-text">
          {{
            translate(
              'okf.testingLab.suites.silenceConfirmBody',
              'This proposal suppresses measured positives on the target repository while recovering the stolen ones. Applying it is a deliberate trade-off the admin owns.'
            )
          }}
        </p>
        <p v-if="silenceConfirm" class="okf-headtest__teach-text okf-headtest__empty">
          <code>{{ silenceConfirm.tag }}</code> —
          {{ impactBadge(silenceConfirm.impacts, silenceConfirm.tag) }}
        </p>
      </DsDialog>
    </DsTabs>

    <!-- #2276 Req2: the embedded Lab guide (the RagasGuideDialog idiom —
         chapters for the workflow, the context, the pairing tiers, the
         RAGAS data dependency, the superadmin powers, the re-run rules). -->
    <OkfLabGuideDialog :visible="guideVisible" @close="guideVisible = false" />
  </DsDialog>
</template>

<script>
import translateMixin from '../../../mixins/translateMixin';
import evalContextSurfaceMixin from '../../../mixins/evalContextSurfaceMixin';
import {
  translateLabError,
  isLabelsStale,
  labOutcomeText,
  pairingReasonText,
  timedDispatch
} from '../../../services/okfRepoOps';
import { toEpochMs } from '../piiReview.js';
import { fieldsOf as fieldsOfShared } from './frontmatterFields';
import { saveBlob } from '../../../utils/fileDownload';
import DsDialog from '../../ds/Dialog.vue';
import DsTabs from '../../ds/Tabs.vue';
import OkfRagasPanel from './RagasPanel.vue';
import DsButton from '../../ds/Button.vue';
import DsInput from '../../ds/Input.vue';
import DsSelect from '../../ds/Select.vue';
import DsPill from '../../ds/Pill.vue';
import DsTag from '../../ds/Tag.vue';
import DsSpinner from '../../ds/Spinner.vue';
import DsStatusTag from '../../ds/StatusTag.vue';
import DsInfoTip from '../../ds/InfoTip.vue';
import DsProgress from '../../ds/Progress.vue';
// #2061 phase 4 (E-5): the Evaluation Context surfaces — the composer tab
// and the picker that names the context a suite is minted FOR.
import EvalContextPanel from './EvalContextPanel.vue';
import EvalContextPicker from './EvalContextPicker.vue';
import OkfLabGuideDialog from './LabGuideDialog.vue';
// #2332 WI-1 — the steal matrix: the carrier-wide worklist, its own pane
// component (the RagasPanel idiom).
import StealMatrixPanel from './StealMatrixPanel.vue';

// The head text is assembled server-side as "Label: v1, v2. …" lines; the
// panel re-renders each frontmatter field from the STORED frontmatter on
// the repo doc (the head text itself stays verbatim in the tooltip).
export default {
  name: 'OkfTestingLabDialog',
  components: {
    DsDialog,
    DsTabs,
    DsButton,
    DsInput,
    DsSelect,
    DsPill,
    DsTag,
    DsSpinner,
    DsStatusTag,
    DsInfoTip,
    DsProgress,
    OkfRagasPanel,
    EvalContextPanel,
    EvalContextPicker,
    OkfLabGuideDialog,
    StealMatrixPanel
  },
  mixins: [translateMixin, evalContextSurfaceMixin],
  props: {
    visible: { type: Boolean, default: false },
    repo: { type: Object, default: null },
    /** Wizard Publish step mounts this readOnly: viewing + testing is fine,
     * head REBUILD and the lifecycle footer affordances are not (D4 rule —
     * no repo mutations from the wizard). */
    readOnly: { type: Boolean, default: false },
    initialTab: { type: String, default: 'head' }
  },
  emits: ['close', 'changed', 'request-unpublish'],
  data() {
    return {
      tab: this.initialTab,
      busy: null,
      // #2061 phase 4 (E-5): the Evaluation Context the next suite is
      // minted FOR. Empty = the OPEN context (the deployment's default
      // posture) — the pre-contexts behaviour, kept as the default so
      // nothing changes silently.
      suiteContextId: '',
      // Cancel token for the explain-failures poll (round 16, #80124): the
      // store's pollJob checks it each tick, so closing the Lab stops the
      // client loop within one cadence. The server job is untouched.
      pollSignal: { aborted: false },
      // 1-8g-x: live {phase, done, total} for the run progress bar.
      runProgress: null,
      // #1647 (David, 2026-11-08): the Lab must never open silent — the
      // overlay covers the three open loads (runs, ragas suites, fm
      // history) until they settle, with a ~250 ms minimum-visible floor
      // so a fast load does not flash. Per-leg timings ride legTiming.
      openLoading: false,
      error: '',
      // #2276 Req3: the structured outcome of the last refused/failed
      // operation — {code, variant, reason, action}. Rendered in the
      // persistent band ABOVE the tabs (it survives tab switches); cleared
      // by the next dispatch of the same family. Never the only carrier —
      // this.error keeps the verbatim server message beside it.
      runOutcome: null,
      // #2276 Req3: the PAIRING of the adopted run — comparability, reasons,
      // skips, pool coverage — rendered as the verdict fields.
      lastRunPairing: null,
      // #2276 Req2: the embedded Lab guide.
      guideVisible: false,
      query: '',
      adversarial: false,
      lastResult: null,
      suite: null,
      lastRunSummary: null,
      // 1-8c: per-class row list of the LAST run (kind + cls + outcome).
      lastRunSummaryRows: [],
      manualQuery: '',
      manualKind: 'positive',
      runs: [],
      // 1-8f: persisted suites (kind 'suite') — the Load targets.
      savedSuites: [],
      savedRagasSuites: [],
      deleteConfirm: null,
      // #2337 WI-6: the pending dangerous-chip application — a silences>0
      // chip holds here until the admin confirms (Cancel / Apply anyway)
      silenceConfirm: null,
      // 1-8g: the click-test's full result (head verdict + corpus verdict +
      // reason + reference files + rerank-ranked chunks) — rendered as the
      // summary panel at the top of the Suites tab.
      probePanel: null,
      // 1-8f: optional name for the next generated suite.
      suiteName: '',
      // 1-8c: user-controlled per-class query counts (server clamps).
      counts: { n_positive: 8, n_negative: 6, n_negative_random: 4, n_meta: 3, n_near_miss: 4 },
      // 1-8c: claim-side teaching state — the routing-explain result for
      // the current query, the batch advice for the last suite run, and
      // the forbidden tags taught (added) from either panel this session.
      explanation: null,
      batchAdvice: null,
      // 1-8d: the comprehensive advisor's latest result (scorecards +
      // simulated add/remove changes across recent runs).
      advisor: null,
      // 1-8g-c: the curator's confirmation state for the BLOCKED removals
      // (tags to include in Apply) and the accepted narrow pairs
      // (remove+add combos) — reset whenever the recommendation is spent.
      advisorExtraRemove: [],
      advisorNarrowPairs: [],
      taughtTags: [],
      // #2303: the rival chips applied this session ('repoId:tag' keys)
      taughtRivalTags: [],
      // 1-8d: the guarded cycle — removedTags mirrors taughtTags for the
      // removal chips; tripwire holds a positive-regression detection for
      // the last same-suite re-run (dropped count); the Revert panel's
      // save history + highlight state. lastRunSuiteKey keeps the
      // comparison same-suite only (never across suites).
      removedTags: [],
      tripwire: null,
      lastRunSuiteKey: null,
      fmHistory: [],
      // #2335 WI-4a — the applied-edit ledger
      ledgerRows: null,
      ledgerLoading: false,
      // STALE-ANSWER GUARD. Bumped whenever the SUBJECT of an in-flight read
      // changes: `suiteEpoch` by anything that swaps this.suite, `queryEpoch`
      // by anything that re-runs or rewrites this.query. A read captures the
      // epoch it was dispatched under and DISCARDS its result if the epoch
      // moved while it was in flight.
      //
      // Why this exists (2026-10-12): the shared `busy` slot used to
      // serialise reads against each other as a side effect of also blocking
      // them. Removing that claim fixed the silent drops but removed the
      // serialisation too, so a suite load landing mid-explain left suite A's
      // advice rendered under suite B's rows — and that block carries DsTag
      // chips wired to onTeachTag / onRemoveTag, the genuine two-write
      // frontmatter mutations. One click from persisting the wrong suite's
      // tags. See onExplainFailures.
      suiteEpoch: 0,
      queryEpoch: 0,
      // Its OWN flag, not the shared `busy` slot — see loadFrontmatterHistory.
      // The two Revert-panel spinners bind to this so the panel can show
      // "loading" without borrowing busy and blocking every other control.
      historyLoading: false,
      // The READ-class controls follow the same rule (see onExplainClaim):
      // `busy` is one shared string, so a read that claims it is dropped
      // silently whenever ANY other control holds the slot. Each read keeps
      // its own boolean here purely to drive its own spinner — it never
      // gates a dispatch. Writes keep claiming `busy`; double-submit
      // protection is real for those and must stay.
      explainLoading: false,
      advisorLoading: false,
      explainFailuresLoading: false,
      // The suite Load had NO spinner at all before this (busy==='suite-load'
      // had no template binding), so a dropped or in-flight load was invisible
      // and the pane kept rendering the PREVIOUS suite's rows.
      suiteLoading: false,
      // "The read RAN" markers. `explanation` / `advisor` / `batchAdvice` are
      // all null until a call SUCCEEDS and returns a payload, and each of
      // them gates its whole advice block with v-if. So "the model ran and
      // proposed nothing" rendered exactly like "nobody ever asked" — the
      // confident-wrong-answer shape that made the dropped fetch so costly.
      // These are set only after a successful dispatch, so the template can
      // say "ran, nothing proposed" without claiming that for a read that
      // never happened or failed (a failure sets `error` instead).
      explanationLoaded: false,
      advisorLoaded: false,
      batchAdviceLoaded: false,
      revertHighlight: false,
      reverted: false
    };
  },
  computed: {
    /** The three read-only hint spans share one text: the i18n key and its
     * long fallback live once (the spans vary only in their v-if). */
    readOnlyHintText() {
      return this.translate(
        'okf.testingLab.readOnlyHint',
        'Read-only — this control is an edit affordance; launch the Testing Lab from the Editor view to use it.'
      );
    },

    /** 1-8g-x: what the run bar says. The phase comes from the server, so the
     * label names the actual stage ("scoring routes" / "checking the corpus")
     * instead of a generic spinner caption. */
    runProgressLabel() {
      const p = this.runProgress;
      if (!p || !p.total) {
        return this.translate('okf.testingLab.run.progressStarting', 'Starting the run…');
      }
      const pct = Math.min(100, Math.round((p.done / p.total) * 100));
      const phase = p.phase
        ? this.translate(
            `okf.testingLab.run.phase.${p.phase}`,
            p.phase === 'corpus' ? 'Checking the corpus' : 'Scoring routes'
          )
        : '';
      const base = this.translate('okf.testingLab.run.progress', '{done} of {total} queries ({pct}%)')
        .replace('{done}', String(p.done))
        .replace('{total}', String(p.total))
        .replace('{pct}', String(pct));
      return phase ? `${phase} — ${base}` : base;
    },
    serving() {
      return !!(this.repo && this.repo.ingested_at);
    },
    // #932 step-1: the head these results were built on predates the current
    // bundle (labels edited after the last drain) — pure function over the
    // repo prop, same expression the FrontmatterPanel marker uses.
    labelsStale() {
      return isLabelsStale(this.repo);
    },
    head() {
      return (this.repo && this.repo.head && this.repo.head.vector && this.repo.head) || null;
    },
    headStatus() {
      if (!this.head) return 'missing';
      const fm = this.repo.frontmatter;
      if (fm && fm.updated_at && this.head.computed_at) {
        // Compare PARSED instants via the SHARED normalizer (round 18,
        // #80464 — toEpochMs in piiReview.js; the hand-rolled copy here was
        // the second of three, and the third stayed broken).
        const fmMs = toEpochMs(fm.updated_at);
        const headMs = toEpochMs(this.head.computed_at);
        if (fmMs !== null && headMs !== null && fmMs > headMs) return 'stale';
      }
      return 'present';
    },
    tabDefs() {
      const tabs = [
        { value: 'head', label: this.translate('okf.testingLab.tab.head', 'Head') },
        { value: 'test', label: this.translate('okf.testingLab.tab.test', 'Test') },
        { value: 'suites', label: this.translate('okf.testingLab.tab.suites', 'Suites & analytics') },
        { value: 'steal', label: this.translate('okf.testingLab.tab.steal', 'Steal matrix') },
        { value: 'ragas', label: this.translate('okf.testingLab.tab.ragas', 'RAGAS Benchmarks') }
      ];
      // #2061 phase 4 (E-5): the Evaluation Context composer tab. It is
      // SUPERADMIN-ONLY, and not by taste: a context may name ANY
      // repository, so the catalogue is a deployment-wide fact and the server
      // refuses a non-superadmin read of it. A curator who cannot read it
      // must not be shown a tab that 403s.
      if (this.canUseContexts) {
        tabs.push({
          value: 'contexts',
          label: this.translate('okf.testingLab.tab.contexts', 'Evaluation contexts')
        });
      }
      return tabs;
    },
    // canUseContexts / suiteBindingLabel / suiteContextIdFor live in
    // evalContextSurfaceMixin — ONE authority for all three members, so the
    // dialog and the RAGAS panel cannot drift apart.
    /** Story 8-6: the unified saved-suites list — head suites and RAGAS
     * benchmark suites in ONE table (David: integrated but visually
     * differentiated), newest first. */
    allSavedSuites() {
      const head = (this.savedSuites || []).map((s) => ({ ...s, __ragas: false }));
      const ragas = (this.savedRagasSuites || []).map((s) => ({ ...s, __ragas: true }));
      return [...head, ...ragas].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    },
    headFields() {
      // the SHARED vocabulary + normalizer (frontmatterFields) — the same
      // table the steal matrix's drawer renders
      return fieldsOfShared((this.repo && this.repo.frontmatter) || {}, (k, fb) => this.translate(k, fb));
    },
    scoreRows() {
      if (!this.lastResult) return [];
      const ut = this.lastResult.under_test;
      const rows = [
        {
          repo_id: ut.repo_id,
          name: ut.name,
          state: ut.lifecycle_state,
          score: ut.head_score,
          rank: ut.head_rank,
          claimed: ut.head_claimed !== undefined ? ut.head_claimed : null,
          claim: ut.head_claim || null,
          under_test: true
        }
      ];
      for (const s of this.lastResult.siblings || []) {
        rows.push({
          repo_id: s.repo_id,
          name: s.name,
          state: s.lifecycle_state,
          score: s.head_score,
          rank: s.head_rank,
          claimed: s.head_claimed !== undefined ? s.head_claimed : null,
          claim: null, // 1-8b: the deciding condition is under-test telemetry only
          under_test: false
        });
      }
      return rows.sort((a, b) => (b.score || 0) - (a.score || 0));
    },
    verdictClass() {
      if (!this.lastResult) return '';
      const selected = this.headSelected;
      const pass = this.adversarial ? !selected : selected;
      return pass ? 'okf-headtest__verdict--pass' : 'okf-headtest__verdict--fail';
    },
    /** 1-8a: selection = the head CLAIMS the query (top score AND it
     * clears its own forbidden centroid by the margin gate) — the rank
     * alone stops being the verdict, so one-repo universes are honest. */
    headSelected() {
      if (!this.lastResult) return false;
      return !!this.lastResult.verdict.under_test_wins_head;
    },
    headSuppressed() {
      if (!this.lastResult) return false;
      return !!this.lastResult.verdict.head_suppressed;
    },
    /** 1-8b: the three knob values, read from the response's fidelity
     * block so the displayed thresholds always match the server's real
     * config (fallbacks mirror the server defaults). */
    gateKnobs() {
      const k = (this.lastResult && this.lastResult.fidelity && this.lastResult.fidelity.knobs) || {};
      const num = (v, fb) => (typeof v === 'number' ? v : fb);
      return {
        floor: num(k.ROUTE_HEAD_FLOOR, 0.55),
        tagMax: num(k.ROUTE_FORBIDDEN_TAG_MAX, 0.55),
        margin: num(k.ROUTE_HEAD_MARGIN, 0.01)
      };
    },
    /** 1-8b: the three checks of the gate — value string for the code
     * chip, the vetoed tag when present, and pass/fail state ('na' when
     * the head carries no data for that leg: pre-1-8b heads skip the
     * veto, heads without forbidden tags skip the margin). Empty for
     * pre-v2 (1-8a) payloads — they carry no head_claim. */
    gateChecks() {
      const ut = this.lastResult && this.lastResult.under_test;
      if (!ut || !ut.head_claim) return [];
      const has = (v) => v !== null && v !== undefined;
      return [
        {
          key: 'floor',
          name: this.claimLabel('floor'),
          value: has(ut.head_score) ? `${ut.head_score.toFixed(3)} ≥ ${this.gateKnobs.floor.toFixed(2)}` : '',
          tag: '',
          state: has(ut.head_score) ? (ut.floor_pass ? 'pass' : 'fail') : 'na'
        },
        {
          key: 'veto',
          name: this.claimLabel('veto'),
          value: has(ut.max_tag_cosine)
            ? `max ${ut.max_tag_cosine.toFixed(3)} ${ut.tag_veto ? '≥' : '<'} ${this.gateKnobs.tagMax.toFixed(2)}`
            : '',
          tag: ut.tag_veto || '',
          state: has(ut.max_tag_cosine) ? (ut.tag_veto ? 'fail' : 'pass') : 'na'
        },
        {
          key: 'margin',
          name: this.claimLabel('margin'),
          value: has(ut.head_margin) ? `${ut.head_margin.toFixed(3)} > ${this.gateKnobs.margin.toFixed(2)}` : '',
          tag: '',
          state: has(ut.head_margin) ? (ut.head_margin > this.gateKnobs.margin ? 'pass' : 'fail') : 'na'
        }
      ];
    },
    /** 1-8b: the vetoed tag — from the structured field, else parsed out
     * of the provenance string ("head-suppressed (forbidden: <tag>)"). */
    vetoTag() {
      const ut = this.lastResult && this.lastResult.under_test;
      if (ut && ut.tag_veto) return ut.tag_veto;
      const prov = this.lastResult && this.lastResult.verdict && this.lastResult.verdict.provenance;
      const m = typeof prov === 'string' ? prov.match(/^head-suppressed \(forbidden: (.+)\)$/) : null;
      return m ? m[1] : '';
    },
    /** 1-8b teaching note: a veto is actionable (remove the named tag +
     * republish), a floor suppression is correct behavior (no fix), and
     * a claim (or a margin loss, which the breakdown already shows)
     * needs no panel. */
    teachNote() {
      const ut = this.lastResult && this.lastResult.under_test;
      if (!ut) return null;
      if (ut.head_claim === 'veto') {
        return {
          kind: 'veto',
          text: this.translate(
            'okf.testingLab.teach.veto',
            'This query strongly matches the forbidden tag "{tag}". If it SHOULD belong to this repository, remove "{tag}" from the forbidden tags in Frontmatter, then republish to rebuild the head.'
          ).replace(/\{tag\}/g, this.vetoTag)
        };
      }
      if (ut.head_claim === 'floor') {
        return {
          kind: 'floor',
          text: this.translate(
            'okf.testingLab.teach.floor',
            'The query is unrelated to the subject matter of this repository (score below the domain floor) — no tag change fixes this; it is correct suppression.'
          )
        };
      }
      return null;
    },
    /** 1-8a margin detail, extended by 1-8b with the deciding gate
     * condition (e.g. "… = 0.094 · Forbidden tags: genetics"). */
    gateDetail() {
      const ut = this.lastResult && this.lastResult.under_test;
      if (!ut) return '';
      const bits = [];
      if (typeof ut.head_margin === 'number' && typeof ut.head_score === 'number') {
        bits.push(
          `score ${ut.head_score.toFixed(3)} − forbidden ${ut.forbidden_cosine.toFixed(3)} = ${ut.head_margin.toFixed(3)}`
        );
      }
      if (ut.head_claim) {
        const label = this.claimLabel(ut.head_claim);
        bits.push(ut.head_claim === 'veto' && ut.tag_veto ? `${label}: ${ut.tag_veto}` : label);
      }
      return bits.length ? ` (${bits.join(' · ')})` : '';
    },
    verdictText() {
      if (!this.lastResult) return '';
      const wins = this.lastResult.verdict.under_test_wins_head;
      const winner = this.winnerName(this.lastResult.verdict.head_routing_winner);
      if (this.adversarial) {
        return wins
          ? this.translate(
              'okf.testingLab.test.failAdversarial',
              'FAIL — this query routed HERE but it should not: the head claimed it'
            ) + this.gateDetail
          : this.headSuppressed
            ? this.translate(
                'okf.testingLab.test.passSuppressed',
                'PASS — suppressed by the forbidden/noise gate: the head does not claim this query'
              ) + this.gateDetail
            : this.translate(
                'okf.testingLab.test.passAdversarial',
                'PASS — correctly not selected (winner: {repo}).'
              ).replace('{repo}', winner);
      }
      return wins
        ? this.translate('okf.testingLab.test.pass', 'PASS — this repository wins the head routing.') + this.gateDetail
        : this.headSuppressed
          ? this.translate(
              'okf.testingLab.test.notSelectedSuppressed',
              'NOT SELECTED — suppressed by the forbidden/noise gate: the query is more like what this repository excludes, or is off-domain noise'
            ) + this.gateDetail
          : this.translate('okf.testingLab.test.fail', 'FAIL — {repo} wins the head routing for this query.').replace(
              '{repo}',
              winner
            );
    },
    /** 1-8f: the suite's rows as an editable list — visible BEFORE any run
     * (the old view only rendered after a run), merged with the last run's
     * outcome when one exists. */
    suiteEditableRows() {
      const s = this.suite;
      if (!s || !s.payload) return [];
      const rows = [];
      const push = (arr, kind) =>
        (Array.isArray(arr) ? arr : []).forEach((r) =>
          rows.push({
            query: r.query,
            kind,
            cls: r.cls || null,
            source: r.source || null,
            // 1-8g: the click-test's coverage verdict rides the row —
            // dropping it here blanked the Corpus column (live bug).
            lastProbe: r.lastProbe || null
          })
        );
      push(s.payload.positive, 'positive');
      push(s.payload.negative, 'negative');
      const outcomes = new Map((this.lastRunSummaryRows || []).map((r) => [r.query + '|' + r.kind, r]));
      return rows.map((r, i) => {
        const o = outcomes.get(r.query + '|' + r.kind) || null;
        return {
          key: r.query + '|' + r.kind + ':' + i,
          query: r.query,
          kind: r.kind,
          cls: r.cls,
          source: r.source,
          // 1-8g: the final map REBUILDS the row — dropping lastProbe here
          // blanked the Corpus column even though the push above kept it
          // (the live bug: chips never rendered for anyone).
          lastProbe: r.lastProbe || null,
          pass: o ? o.pass : null,
          failLabel: o ? o.failLabel : null,
          error: o ? o.error : null
        };
      });
    },
    /** 2026-10-10 (live 409): the corpus probe searches the INGESTED
     * corpus — routing/head tests work without ingestion, the ▶ click-test
     * does not. Gate the affordance instead of letting every click 409. */
    corpusAvailable() {
      return !!(this.repo && this.repo.ingested_graph_name);
    },
    negLabel() {
      const s = this.lastRunSummary;
      if (!s) return '—';
      if (s.negative_evaluatable === 0) {
        return this.translate('okf.testingLab.suites.noCompetitors', 'n/a — no competing heads yet');
      }
      return `${s.negative_passed}/${s.negative_evaluatable}`;
    },
    /** #2061 phase 4 (E-5): the boundary verdict as ONE sentence — held and
     *  breached counts over what the boundary actually measured. */
    boundaryLabel() {
      const b = this.lastRunSummary && this.lastRunSummary.boundary;
      if (!b) return '';
      const held = this.translate('okf.testingLab.suites.boundaryHeld', '{held} held', { held: String(b.held || 0) });
      const breached = this.translate('okf.testingLab.suites.boundaryBreached', '{n} breached', {
        n: String(b.breached || 0)
      });
      return `${this.translate('okf.testingLab.suites.boundary', 'Scope boundary')}: ${held} · ${breached}`;
    },
    /** The HOLE: boundary rows that errored are neither held nor breached —
     *  a partial measurement must say so, or "2 held · 0 breached" reads as
     *  a clean verdict over 5 rows. Empty string when fully measured. */
    boundaryPartialLabel() {
      const b = this.lastRunSummary && this.lastRunSummary.boundary;
      if (!b) return '';
      if (!(Number(b.evaluatable) < Number(b.total))) return '';
      return this.translate('okf.testingLab.suites.boundaryPartial', '({measured} of {total} measured)', {
        measured: String(b.evaluatable || 0),
        total: String(b.total || 0)
      });
    },
    /** #2061 phase 1c (F7): the positives the run lost with NO winner at
     * all — the answer vanished, and the pass rate alone cannot show it. */
    lostNoWinnerLabel() {
      const n = this.lastRunSummary && this.lastRunSummary.lost_no_winner;
      if (!n) return '';
      return this.translate('okf.testingLab.suites.lostNoWinner', '{n} positive(s) lost with no winner').replace(
        '{n}',
        String(n)
      );
    },
    /** #2061 phase 1c (F7): the negatives the under-test correctly
     * refused that a SIBLING answered anyway — a wrong repo answered. */
    wronglyClaimedLabel() {
      const n = this.lastRunSummary && this.lastRunSummary.negative_wrongly_claimed;
      if (!n) return '';
      return this.translate(
        'okf.testingLab.suites.wronglyClaimed',
        '{n} negative(s) were taken by another repository'
      ).replace('{n}', String(n));
    },
    /** #2061 phase 1d (E-3): the pair-level matrix, as rows. */
    confusionRows() {
      const m = this.lastRunSummary && this.lastRunSummary.confusion;
      return m && m.rows ? m.rows : [];
    },
    /** #2061 phase 1d (E-3): the matrix's columns. The "no winner" column
     * is named HERE, not by the server — a label is UI copy, and the UI
     * copy is translated. */
    confusionColumns() {
      const m = this.lastRunSummary && this.lastRunSummary.confusion;
      if (!m || !m.columns) return [];
      return m.columns.map((c) => ({
        ...c,
        label: c.key === 'none' ? this.translate('okf.testingLab.suites.confusionNone', 'no winner') : c.label
      }));
    },
    /** #2061 phase 1d (E-3): the aggregate claim accuracy. */
    confusionAccuracy() {
      const m = this.lastRunSummary && this.lastRunSummary.confusion;
      if (!m || m.claim_accuracy === null || m.claim_accuracy === undefined) return null;
      return m.claim_accuracy;
    },
    /**
     * #2061: why this run does NOT stand for production.
     *
     * The server sends CODES (the sentence that explains one to a human is
     * UI copy, and UI copy is translated).
     */
    parityReasons() {
      const p = this.lastRunSummary && this.lastRunSummary.parity;
      if (!p || p.production_equivalent !== false || !Array.isArray(p.reasons)) return [];
      const copy = {
        routing_disabled: [
          'okf.testingLab.suites.parityRoutingDisabled',
          'Routing is disabled in this deployment — the head gate decides nothing there, so this run scores the gate, not the routing.'
        ],
        heads_not_supersede: [
          'okf.testingLab.suites.parityHeadsNotSupersede',
          'Heads do not supersede the chunk competition here — the chunk pool decides routing, so a suppressed head can still be routed.'
        ],
        head_weight: [
          'okf.testingLab.suites.parityHeadWeight',
          'The head pseudo-row carries a weight other than 1 — the Lab replays the chunk competition without that row.'
        ]
      };
      return p.reasons.map((code) => {
        const hit = copy[code];
        return hit ? this.translate(hit[0], hit[1]) : code;
      });
    },
    /** #2061 phase 1d (E-3): the cells, indexed for the table lookup. */
    confusionCellMap() {
      const m = this.lastRunSummary && this.lastRunSummary.confusion;
      const map = new Map();
      if (m && m.cells) for (const c of m.cells) map.set(`${c.intended}|${c.actual}`, c);
      return map;
    },
    manualKindOptions() {
      return [
        { value: 'positive', label: this.translate('okf.testingLab.suites.kindPositive', 'should select') },
        { value: 'negative', label: this.translate('okf.testingLab.suites.kindNegative', 'should NOT select') }
      ];
    },
    /** 1-8c: the five class-count controls (defaults mirror the server's
     * clampCount fallbacks; mins/maxes mirror its documented ranges). */
    countControls() {
      // Story 1-8f — "any number of tests for any type": the maxes mirror
      // the server's CLASS_MAX ceilings (the old 20/15/12/8/10 caps
      // silently ate David's n_positive=100). The LLM ask is batched
      // server-side, so large numbers no longer truncate.
      return [
        { key: 'n_positive', min: 0, max: 1000, label: this.translate('okf.testingLab.counts.positive', 'Positives') },
        { key: 'n_negative', min: 0, max: 500, label: this.translate('okf.testingLab.counts.negative', 'Confusable') },
        {
          key: 'n_negative_random',
          min: 0,
          max: 500,
          label: this.translate('okf.testingLab.counts.negativeRandom', 'Off-domain')
        },
        { key: 'n_meta', min: 0, max: 500, label: this.translate('okf.testingLab.counts.meta', 'Meta') },
        { key: 'n_near_miss', min: 0, max: 500, label: this.translate('okf.testingLab.counts.nearMiss', 'Near miss') }
      ];
    },
    /** 1-8c: the claim-side teach block shows when the under-test head
     * CLAIMS the query — the one gate outcome the 1-8b panels don't cover.
     * Hidden in the wizard (readOnly — the fix writes forbidden tags). */
    claimTeachable() {
      if (this.readOnly) return false;
      const ut = this.lastResult && this.lastResult.under_test;
      return !!(ut && ut.head_claimed === true);
    },
    /** 1-8c: forbidden tags the explain call proposed for this query. */
    suggestedTags() {
      const s = this.explanation && this.explanation.suggestion;
      return s && Array.isArray(s.tags) ? s.tags : [];
    },
    /** #2337 WI-6: the measured recovers/silences map for the batch
     * suggestions (absent on legacy advice — the chips render no badge). */
    batchImpacts() {
      return (this.batchAdvice && this.batchAdvice.impacts) || null;
    },
    /** #2337 WI-6: the measured map for the per-query explain's chips. */
    suggestionImpacts() {
      const s = this.explanation && this.explanation.suggestion;
      return (s && s.impacts) || null;
    },
    /** 1-8c: the consolidated forbidden tags the batch explain proposed. */
    batchTags() {
      return this.batchAdvice && Array.isArray(this.batchAdvice.suggested_tags) ? this.batchAdvice.suggested_tags : [];
    },
    /** 1-8c: show the batch 'Explain failures' affordance when the last
     * run left failing negatives (summary-level, per the run contract). */
    hasNegativeFailures() {
      const s = this.lastRunSummary;
      if (!s || typeof s.negative_passed !== 'number' || typeof s.negative_total !== 'number') return false;
      return s.negative_passed < s.negative_total;
    },
    /** 1-8d: positive failures count as explainable too — over-suppression
     * is the poisoning signature, and the Explain button must not vanish
     * exactly when the added tags suppress the repo's own subject. */
    hasPositiveFailures() {
      const s = this.lastRunSummary;
      if (!s || typeof s.positive_passed !== 'number' || typeof s.positive_total !== 'number') return false;
      return s.positive_passed < s.positive_total;
    },
    /** 1-8d: the Explain gate — either failure kind. Legacy run summaries
     * carrying neither counter keep the button hidden (nothing to explain
     * from). */
    hasExplainableFailures() {
      return this.hasNegativeFailures || this.hasPositiveFailures;
    },
    /** 1-8d: guardrail-screened proposals from the claim-side explain —
     * [{tag, reason}] rendered as muted chips with the reason as tooltip. */
    suggestedRejected() {
      const r = this.explanation && this.explanation.suggestion;
      return r && Array.isArray(r.rejected) ? r.rejected : [];
    },
    /** 1-8d: the batch explain's screened-out proposals. */
    batchRejected() {
      return this.batchAdvice && Array.isArray(this.batchAdvice.rejected) ? this.batchAdvice.rejected : [];
    },
    /** 1-8d: the batch explain's removal advice — [{tag, killed}] from the
     * killed positives' tag_veto attribution. Legacy responses carry no
     * field → empty (never a crash). */
    removalSuggestions() {
      return (
        (this.batchAdvice &&
          Array.isArray(this.batchAdvice.removal_suggestions) &&
          this.batchAdvice.removal_suggestions) ||
        []
      );
    },
    /** 1-8d: the batch explain's positive-failure block — {count,
     * veto_counts, margin_killed}; absent on legacy responses. */
    positiveFailures() {
      return this.batchAdvice && this.batchAdvice.positive_failures ? this.batchAdvice.positive_failures : null;
    },
    /** #2303: the four-way classification of the lost positives — null on
     * legacy responses (never a crash). */
    failureClassification() {
      return this.batchAdvice && this.batchAdvice.failure_classification
        ? this.batchAdvice.failure_classification
        : null;
    },
    /** #2338 WI-7 — the six-class failure cards: one card per MEASURED
     * class (count > 0), canonical order (the BE FAILURE_CLASSES order),
     * ONE table per class (key, copy, evidence formatter together), and
     * the interpolation through translate's NAMED params (the file's own
     * idiom — null-safe, multi-token safe). The BE caps card rows at 5;
     * class 5's action is the access pointer ONLY — no tag affordance is
     * minted for it (the law the FE tests pin). */
    failureClassCards() {
      const fc = this.batchAdvice && this.batchAdvice.failure_classes;
      if (!fc) return [];
      const defs = [
        {
          key: 'rival_lexical_echo',
          headline: this.translate(
            'okf.testingLab.suites.classes.rivalLexicalEcho',
            '{n} question(s) a neighbouring repository wins because its words look alike',
            { n: fc.rival_lexical_echo.count }
          ),
          action: this.translate(
            'okf.testingLab.suites.classes.rivalLexicalEchoAction',
            'Teach the winning rival to step aside — add distinguishing tags to its forbidden list.'
          ),
          evidence: (r) => {
            const parts = [];
            if (r.winner_name) {
              parts.push(
                this.translate('okf.testingLab.suites.classes.evidenceStolen', 'won by {name}', { name: r.winner_name })
              );
            }
            if (typeof r.margin === 'number') {
              parts.push(this.translate('okf.testingLab.suites.classes.evidenceMargin', 'margin {m}', { m: r.margin }));
            }
            return parts.join(' · ');
          }
        },
        {
          key: 'out_of_family_advertising',
          headline: this.translate(
            'okf.testingLab.suites.classes.outOfFamilyAdvertising',
            '{n} question(s) this repository claimed although they sit outside what it should answer',
            { n: fc.out_of_family_advertising.count }
          ),
          action: this.translate(
            'okf.testingLab.suites.classes.outOfFamilyAdvertisingAction',
            'Remove or reword the over-broad tags that make this repository claim what it should not.'
          ),
          evidence: (r) =>
            r.expected_repo
              ? this.translate('okf.testingLab.suites.classes.evidenceBelongsTo', 'belongs to {repo}', {
                  repo: r.expected_repo
                })
              : ''
        },
        {
          key: 'victim_forbidden_self_sabotage',
          headline: this.translate(
            'okf.testingLab.suites.classes.victimForbiddenSelfSabotage',
            '{n} of the repository’s own questions blocked by its own forbidden tags',
            { n: fc.victim_forbidden_self_sabotage.count }
          ),
          action: this.translate(
            'okf.testingLab.suites.classes.victimForbiddenSelfSabotageAction',
            'Reword the colliding forbidden tag — the evidence above names it.'
          ),
          evidence: (r) => {
            const parts = [];
            if (r.tag_veto) {
              parts.push(
                this.translate('okf.testingLab.suites.classes.evidenceVeto', 'blocked by the tag "{tag}"', {
                  tag: r.tag_veto
                })
              );
            }
            if (typeof r.forbidden_cosine === 'number') {
              parts.push(
                this.translate('okf.testingLab.suites.classes.evidenceCosine', 'tag closeness {c}', {
                  c: r.forbidden_cosine
                })
              );
            }
            return parts.join(' · ');
          }
        },
        {
          key: 'aspirational_frontmatter',
          headline: this.translate(
            'okf.testingLab.suites.classes.aspirationalFrontmatter',
            '{n} question(s) about a subject no repository in the evaluated scope covers',
            { n: fc.aspirational_frontmatter.count }
          ),
          action: this.translate(
            'okf.testingLab.suites.classes.aspirationalFrontmatterAction',
            'Fix the declared topics or split the corpus — these questions moved to the suite’s boundary set.'
          ),
          evidence: (r) => (r && r.subject_class ? r.subject_class : '')
        },
        {
          key: 'carrier_access_leak',
          headline: this.translate(
            'okf.testingLab.suites.classes.carrierAccessLeak',
            '{n} question(s) answered although they belong outside the evaluated scope',
            { n: fc.carrier_access_leak.count }
          ),
          action: this.translate(
            'okf.testingLab.suites.classes.carrierAccessLeakAction',
            'Fix access — grant or scope the evaluated set in the Access panel. No tag tuning applies here.'
          ),
          evidence: () =>
            this.translate('okf.testingLab.suites.classes.evidenceOutOfScope', 'outside the evaluated scope')
        },
        {
          key: 'margin_noise',
          headline: this.translate(
            'okf.testingLab.suites.classes.marginNoise',
            '{n} question(s) lost by a hair — no systematic cause',
            { n: fc.margin_noise.count }
          ),
          action: this.translate(
            'okf.testingLab.suites.classes.marginNoiseAction',
            'If these cluster around one subject, consider splitting the repository’s scope.'
          ),
          evidence: (r) => {
            const parts = [];
            if (typeof r.margin === 'number') {
              parts.push(this.translate('okf.testingLab.suites.classes.evidenceMargin', 'margin {m}', { m: r.margin }));
            }
            if (typeof r.head_margin === 'number') {
              parts.push(
                this.translate('okf.testingLab.suites.classes.evidenceMargin', 'margin {m}', { m: r.head_margin })
              );
            }
            return parts.join(' · ');
          }
        }
      ];
      return defs
        .filter((d) => fc[d.key] && fc[d.key].count > 0)
        .map((d) => ({
          key: d.key,
          headline: d.headline,
          action: d.action,
          evidence: (fc[d.key].rows || []).map((r) => ({ query: r.query, line: d.evidence(r) })),
          histogramText:
            fc[d.key].by_subject_class && typeof fc[d.key].by_subject_class === 'object'
              ? Object.keys(fc[d.key].by_subject_class)
                  .map((k) => k + ' × ' + fc[d.key].by_subject_class[k])
                  .join(', ')
              : ''
        }));
    },
    /** #2303: the ranked steal-pair advisory — every pair names the rival,
     * the recoverable mass, its carrier state and (when minted) the
     * guardrailed proposals. */
    pairAdvice() {
      return (this.batchAdvice && Array.isArray(this.batchAdvice.pair_advice) && this.batchAdvice.pair_advice) || [];
    },
    /** #2303: the additive sharpening block — null on legacy responses. */
    sharpening() {
      return this.batchAdvice && this.batchAdvice.sharpening ? this.batchAdvice.sharpening : null;
    },
    /** #2303: the total stolen mass the pair ranking divides by. */
    classificationStealTotal() {
      return this.failureClassification ? this.failureClassification.steal : 0;
    },
    /** 1-8d: the veto attribution as one line ("Vetoed by: lung-cancer ×2,
     * non-smoking ×1") — the exact tags that over-suppressed. */
    vetoCountsText() {
      const pf = this.positiveFailures;
      if (!pf || !pf.veto_counts || typeof pf.veto_counts !== 'object') return '';
      const parts = Object.entries(pf.veto_counts).map(([tag, n]) => `${tag} ×${n}`);
      if (!parts.length) return '';
      return this.translate('okf.testingLab.suites.vetoedBy', 'Vetoed by') + ': ' + parts.join(', ');
    },
    /** 1-8d: batch panel title — negatives failing get the 1-8c title; a
     * positive-only collapse gets its own (the "why the failing negatives
     * routed here" heading reads absurd with an empty negative list). */
    batchTitleText() {
      if (this.batchAdvice && this.batchAdvice.failing_count > 0) {
        return this.translate('okf.testingLab.suites.batchTitle', 'Why the failing negatives routed here');
      }
      return this.translate('okf.testingLab.suites.positiveFailuresTitle', 'Why positives stopped passing');
    },
    /** 1-8d: the advisor's recommended additions (not yet applied). */
    advisorAddTags() {
      const add =
        this.advisor && this.advisor.changes && Array.isArray(this.advisor.changes.add) ? this.advisor.changes.add : [];
      return add.filter((t) => !this.isTaught(t));
    },
    /** 1-8d: the advisor's recommended removals still present in the
     * repo's forbidden list — [{tag, killed}]. */
    advisorRemoveTags() {
      const remove =
        this.advisor && this.advisor.changes && Array.isArray(this.advisor.changes.remove)
          ? this.advisor.changes.remove
          : [];
      const fm = (this.repo && this.repo.frontmatter) || {};
      const current = Array.isArray(fm.forbidden) ? fm.forbidden.map((x) => String(x).toLowerCase()) : [];
      return remove
        .map((t) => (typeof t === 'string' ? { tag: t } : t))
        .filter((r) => current.includes(String(r.tag).toLowerCase()));
    },
    /** 1-8d: candidate evaluation verdicts (accepted + rejected) for the
     * advisor transparency list. */
    advisorVerdicts() {
      const addEval = (this.advisor && Array.isArray(this.advisor.add_eval) ? this.advisor.add_eval : []).slice(0, 12);
      const removeEval = (
        this.advisor && Array.isArray(this.advisor.remove_eval) ? this.advisor.remove_eval : []
      ).slice(0, 8);
      return addEval.concat(removeEval);
    },
    /** 1-8g-c: removals the advisor may not auto-apply (curator originals,
     * rotated-baseline writes) that the simulation predicts WOULD recover
     * positives — the one action that moves the positives, surfaced. */
    advisorBlockedRemovals() {
      return this.advisor && Array.isArray(this.advisor.blocked_removals) ? this.advisor.blocked_removals : [];
    },
    /** 1-8g-c: remove-broad/add-narrow pairs that dominate a blocked
     * removal alone (positives up, negatives not re-admitted). */
    advisorNarrowOptions() {
      return this.advisor && Array.isArray(this.advisor.narrow_options) ? this.advisor.narrow_options : [];
    },
    /** 1-8g-s: the corpus lever — failing negatives the probe ANSWERED
     * (answerable/weak). They are positives in disguise; the advisor
     * recommends flipping them, with the rerank evidence attached. */
    advisorRowActions() {
      return this.advisor && Array.isArray(this.advisor.row_actions) ? this.advisor.row_actions : [];
    },
    /** 1-8g-s: negative fails with no grounding and no safe tag lever —
     * counted honestly instead of vanished. */
    advisorUngroundedCount() {
      const n = this.advisor && this.advisor.ungrounded_negative_fails;
      return typeof n === 'number' ? n : 0;
    },
    /** 1-8d: the before/after scorecard line for the advisor panel. */
    advisorScoreText() {
      const a = this.advisor;
      if (!a || !a.current_scorecard || !a.recommended_scorecard) return '';
      const cur = a.current_scorecard;
      const rec = a.recommended_scorecard;
      const fmt = (s) =>
        this.translate('okf.testingLab.advisor.scorecard', 'positives {p}/{pt} claimed · negatives {n}/{nt} suppressed')
          .replace('{p}', String(s.positive_claimed))
          .replace('{pt}', String(s.positive_total))
          .replace('{n}', String(s.negative_suppressed))
          .replace('{nt}', String(s.negative_total));
      return (
        `${this.translate('okf.testingLab.advisor.now', 'Now')}: ${fmt(cur)} → ${this.translate(
          'okf.testingLab.advisor.predicted',
          'predicted'
        )}: ${fmt(rec)}` +
        this.translate('okf.testingLab.advisor.scope', ' (across {q} queries from the last {r} runs)')
          .replace('{q}', String(a.queries_considered))
          .replace('{r}', String(a.runs_considered)) +
        // 1-8g-b: name the aggregated scope so "which suite / which tag
        // set" is never a guess (older advisor docs carry no scope).
        (a.scope && Array.isArray(a.scope.suites)
          ? ' ' +
            this.translate('okf.testingLab.advisor.scopeDetail', 'suites: {s} · tag sets: {t}')
              .replace('{s}', a.scope.suites.join(', ') || '—')
              .replace(
                '{t}',
                [...new Set((a.scope.runs || []).map((r) => r.tagset && r.tagset.hash8).filter(Boolean))].join(', ') ||
                  '—'
              )
          : '')
      );
    },
    /** 1-8d: the suite's forbidden-derived rows were derived from the
     * forbidden list AT GENERATION TIME (payload.forbidden_snapshot) —
     * flag when the stored list has since drifted (set compare,
     * case-insensitive). */
    suiteForbiddenStale() {
      const snap = this.suite && this.suite.payload && this.suite.payload.forbidden_snapshot;
      if (!Array.isArray(snap)) return false;
      const fm = (this.repo && this.repo.frontmatter && this.repo.frontmatter.forbidden) || [];
      const norm = (a) => [...new Set(a.map((x) => String(x).toLowerCase()))].sort();
      const a = norm(snap);
      const b = norm(fm);
      return a.length !== b.length || a.some((x, i) => x !== b[i]);
    },
    /** #2173: the generation tally's shortfall — the suite record says
     * requested vs kept; a silent shortfall overstated coverage (live
     * 2026-11-25: 24 of 25, no signal). Null when satisfied or absent
     * (legacy suites carry no tally). */
    suiteShortfall() {
      const g = this.suite && this.suite.payload && this.suite.payload.generation;
      if (!g || !g.requested || !g.kept) return null;
      const want = g.requested.positive || 0;
      const got = g.kept.positive || 0;
      if (!(want > 0) || got >= want) return null;
      return { want, got, stalled: !!g.stalled };
    },
    /** #2476: the generation ABORTED — the LLM leg threw (timeout /
     * connection / HTTP status) and the old catch proceeded silently,
     * stamping a 0-positive suite as success. The record now says so:
     * the banner names the error class and carries the retry guidance.
     * Null when the generation completed (or a legacy suite predates it). */
    suiteGenerationFailure() {
      const g = this.suite && this.suite.payload && this.suite.payload.generation;
      if (!g || !g.aborted) return null;
      return { error: g.error || '', guidance: g.guidance || '' };
    },
    /** 1-8d: the Revert panel's entries, display-capped at 10 (the server
     * already bounds its history at 10 — the slice is belt and braces). */
    revertEntries() {
      return (Array.isArray(this.fmHistory) ? this.fmHistory : []).slice(0, 10);
    },
    /** 1-8d: the tripwire strip's text — N positives broke this cycle. */
    tripwireText() {
      const n = this.tripwire ? this.tripwire.dropped : 0;
      return this.translate(
        'okf.testingLab.suites.tripwire',
        'This cycle broke {n} positive tests — the added tags over-suppress. Revert?'
      ).replace('{n}', String(n));
    },
    /** 1-8c: label for the teach-flow long actions (tag save / rebuild +
     * re-run) — the same busy-strip pattern as the tabs' own spinners. */
    teachBusyLabel() {
      if (this.busy === 'save-tag') {
        return this.translate('okf.testingLab.teach.savingTag', 'Saving the forbidden tag…');
      }
      if (this.busy === 'rebuild-rerun') {
        return this.translate('okf.testingLab.teach.rebuildBusy', 'Rebuilding the head and re-running…');
      }
      if (this.busy === 'advisor-apply') {
        return this.translate(
          'okf.testingLab.advisor.applying',
          'Applying: saving tags, rebuilding the head, re-running the suite…'
        );
      }
      return '';
    },
    dialogActions() {
      const actions = [];
      if (!this.readOnly && this.repo && this.repo.lifecycle_state === 'publish' && !this.serving) {
        actions.push({
          key: 'unpublish',
          label: this.translate('okf.testingLab.footer.unpublish', 'Unpublish to review'),
          variant: 'secondary',
          disabled: this.busy !== null
        });
      }
      actions.push({ key: 'close', label: this.translate('common.close', 'Close'), variant: 'secondary' });
      return actions;
    }
  },
  watch: {
    visible: {
      immediate: true,
      async handler(open) {
        if (open && this.repo) {
          // Fresh cancel signal for this session — the close branch (below)
          // aborted the previous one. New polls capture this object.
          this.pollSignal = { aborted: false };
          this.tab = this.initialTab;
          this.error = '';
          // 1-8c: teach state is per-open — isTaught still cross-checks the
          // stored frontmatter, so edits made outside the Lab stay honest.
          this.taughtTags = [];
          this.explanation = null;
          this.batchAdvice = null;
          // Per-open state: nothing has been asked of the NEW repo yet, so the
          // "the explain ran" markers must not survive the reopen either.
          this.explanationLoaded = false;
          this.batchAdviceLoaded = false;
          this.advisorLoaded = false;
          // 1-8d: cycle state is per-open too (the tripwire describes the
          // session's last same-suite comparison; history is cheap).
          this.removedTags = [];
          this.tripwire = null;
          this.revertHighlight = false;
          this.reverted = false;
          this.fmHistory = [];
          // #1647: the three open loads run under the launch overlay, each
          // timed through legTiming (the UX-5 measurement channel) so a slow
          // leg on ANY deployment names itself in the console.
          this.openLoading = true;
          const tOpen = Date.now();
          // Review round (finding 1): a close+reopen while the loads are
          // still pending must not let the OLD invocation's tail clear the
          // NEW open's overlay — only the latest open may settle the flag.
          const openSeq = (this._openSeq = (this._openSeq || 0) + 1);
          const timedLoad = async (leg, load) => {
            const t0 = Date.now();
            try {
              await load;
            } finally {
              this.legTiming(leg, t0);
            }
          };
          const loads = [
            timedLoad('lab-open-runs', this.refreshRuns()),
            timedLoad('lab-open-ragas', this.refreshRagasSuites()),
            this.readOnly ? Promise.resolve() : timedLoad('lab-open-fm-history', this.loadFrontmatterHistory())
          ];
          await Promise.allSettled(loads);
          // Minimum-visible floor: on fast loads the overlay must not flash
          // (a 30 ms blink reads as a glitch, not as feedback).
          const elapsed = Date.now() - tOpen;
          if (elapsed < 250) await new Promise((r) => setTimeout(r, 250 - elapsed));
          this.legTiming('lab-open', tOpen);
          if (openSeq === this._openSeq) this.openLoading = false;
        } else if (!open) {
          // DIALOG CLOSE = stop the polls (round 18, #2101): every host
          // mounts this dialog with :visible, so it NEVER unmounts while the
          // parent lives and beforeUnmount never fires on close — the
          // run/suite/explain polls would keep ticking against the closed
          // dialog. Abort the CURRENT signal object (the loops read
          // this.pollSignal each tick); the open branch re-arms a fresh one.
          this.pollSignal.aborted = true;
        }
      }
    }
  },
  beforeUnmount() {
    // Stop the explain-failures poll when the Lab goes away (round 16,
    // #80124) — the old loop kept polling every 2s for up to 15 min after
    // the dialog closed. The server job is untouched.
    this.pollSignal.aborted = true;
  },
  methods: {
    /** #2276 Req3: resolve a machine code to the structured outcome — the
     * translated plain-language reason + the required next action. Unknown
     * codes answer null (the plain error line carries them). The EN strings
     * are the translate() FALLBACKS: product copy, never blank. */
    outcomeFor(code) {
      return labOutcomeText(code, this.translate);
    },
    /** #2276 Req3: a pairing reason, in plain admin language. */
    pairingReasonLabel(reason) {
      return pairingReasonText(reason, this.translate);
    },
    /** #2276 Req3: set the outcome band when a dispatch surfaces a machine
     * code; the verbatim message stays in this.error beside it. */
    setOutcome(code) {
      this.runOutcome = code ? this.outcomeFor(code) : null;
    },
    /** 1-8b: translated label for a head_claim token (floor | veto |
     * margin | claim) — used by the claims column, the banner suffix and
     * the gate breakdown. */
    claimLabel(claim) {
      const keys = {
        floor: ['okf.testingLab.gate.floor', 'Floor'],
        veto: ['okf.testingLab.gate.veto', 'Forbidden tags'],
        margin: ['okf.testingLab.gate.margin', 'Margin'],
        claim: ['okf.testingLab.gate.claim', 'Claim']
      };
      const hit = keys[claim];
      return hit ? this.translate(hit[0], hit[1]) : claim;
    },
    winnerName(repoId) {
      if (!this.lastResult) return '';
      if (repoId === this.lastResult.under_test.repo_id) return this.lastResult.under_test.name;
      const s = (this.lastResult.siblings || []).find((x) => x.repo_id === repoId);
      return s ? s.name : repoId;
    },
    barWidth(score) {
      const s = Math.max(0, Math.min(1, score || 0));
      return Math.round(s * 100) + '%';
    },
    pct(v) {
      return v === null || v === undefined ? '—' : Math.round(v * 100) + '%';
    },
    /** #2061 phase 1d (E-3): one matrix cell — the count and the rate it
     * carries within its row. An empty cell is "never happened", not zero. */
    cellText(row, col) {
      const c = this.confusionCellMap.get(`${row.key}|${col.key}`);
      if (!c) return '—';
      return `${c.count} (${Math.round(c.rate * 100)}%)`;
    },
    /** #2061 phase 1d (E-3): a cell the wrong repo answered. */
    cellWrong(row, col) {
      const c = this.confusionCellMap.get(`${row.key}|${col.key}`);
      // null = UNKNOWN (the intended repository could not be resolved) —
      // neither right nor wrong, so it is not painted as wrong.
      return !!(c && c.correct === false);
    },
    ledgerRunKey() {
      // the MEASURED run the curator is looking at — the evidence the
      // ledger row carries (never an estimate)
      return (this.runs && this.runs[0] && this.runs[0].run_key) || undefined;
    },
    ledgerChange(r) {
      const fmt = (v) => (v === undefined || v === null ? '—' : Array.isArray(v) ? v.join(', ') : String(v));
      return fmt(r.was) + ' → ' + fmt(r.now);
    },
    shortDate(iso) {
      try {
        return new Date(iso).toLocaleString();
      } catch {
        return iso || '—';
      }
    },
    async onRebuild() {
      this.busy = 'rebuild';
      this.error = '';
      const res = await this.$store.dispatch('okf/headRebuild', { repoId: this.repo.repo_id });
      this.busy = null;
      if (!res.ok) {
        this.error = res.message || this.translate('okf.testingLab.error.rebuild', 'Head rebuild failed');
        return;
      }
      this.$emit('changed', { head: res.result });
    },
    async onRunTest() {
      // STALE-ANSWER GUARD: this changes the SUBJECT every in-flight queryEpoch read
      // is about, so their late answers must be discarded on return.
      this.queryEpoch += 1;
      if (!this.query.trim()) return;
      this.busy = 'test';
      this.error = '';
      this.lastResult = null;
      this.explanation = null; // 1-8c: advice belongs to the previous result
      // Same reasoning for the "the explain RAN" marker: a re-test makes the
      // previous explanation stale, so the new query has NOT been explained.
      this.explanationLoaded = false;
      const res = await this.$store.dispatch('okf/headRoutingTest', {
        repoId: this.repo.repo_id,
        query: this.query.trim()
      });
      this.busy = null;
      if (!res.ok) {
        this.error = res.message || this.translate('okf.testingLab.error.test', 'Routing test failed');
        return;
      }
      this.lastResult = res.result;
    },
    /** 1-8c: claim-side advice (Story 1-8c routing-explain) — when the
     * head claims a query it should suppress, propose forbidden tags. */
    async onExplainClaim() {
      // `!this.query.trim()` is a REAL precondition — there is nothing to
      // explain without a query — and it stays.
      if (!this.query.trim()) return;
      // Deliberately does NOT claim the shared `busy` slot. It did until
      // 2026-10-12, and that silent `return` was the Revert-panel bug
      // (091a182b7): `busy` is ONE string every control claims, so an explain
      // issued while a tag save was in flight was dropped — no queue, no
      // retry, no error. The template then rendered the plain "Explain &
      // suggest" button with no suggestion block, indistinguishable from
      // "never clicked". routing-explain writes nothing; it is a pure
      // advice fetch, so a duplicate is harmless and a silent drop is not.
      // The template's :disabled on the button is the double-submit guard.
      this.error = '';
      this.explainLoading = true;
      // STALE-ANSWER GUARD — see `queryEpoch` in data(). This explain is about
      // ONE query. If the curator edits the query or re-runs the test while it
      // is in flight, the answer describes a question no longer on screen, and
      // its suggestion chip is wired to onTeachTag — a two-write frontmatter
      // mutation. Capture the query itself AND the epoch: the string covers
      // typing, the epoch covers a re-run that does not alter the text.
      const epoch = this.queryEpoch;
      const queryAtDispatch = this.query.trim();
      const res = await this.$store.dispatch('okf/headRoutingExplain', {
        repoId: this.repo.repo_id,
        query: queryAtDispatch
      });
      this.explainLoading = false;
      if (epoch !== this.queryEpoch || this.query.trim() !== queryAtDispatch) {
        this.explanation = null;
        this.explanationLoaded = false;
        return;
      }
      if (!res.ok) {
        this.error = res.message || this.translate('okf.testingLab.error.explain', 'Explain failed');
        return;
      }
      this.explanation = res.result;
      // The explain RAN and completed — even if it came back with no
      // `suggestion` at all. That is a real answer ("nothing to add"), and
      // the template now says so rather than showing the bare button as if
      // nobody had ever asked.
      this.explanationLoaded = true;
    },
    /** 1-8c: the frontmatter shape the Lab's tag writes go through — the
     * doc-field shape (same as FrontmatterPanel), with extraForbidden
     * merged into the stored forbidden list (case-insensitive dedupe) and
     * removeForbidden (1-8d, the removal chips) filtered out of it. The
     * WRITE itself reuses the okf/saveFrontmatter two-write action —
     * no new endpoint. */
    buildFrontmatterShape(extraForbidden = [], removeForbidden = []) {
      const fm = (this.repo && this.repo.frontmatter) || {};
      const arr = (v) => (Array.isArray(v) ? v.slice() : []);
      let forbidden = arr(fm.forbidden);
      for (const t of extraForbidden) {
        if (!forbidden.some((x) => String(x).toLowerCase() === String(t).toLowerCase())) forbidden.push(t);
      }
      if (removeForbidden.length) {
        forbidden = forbidden.filter(
          (x) => !removeForbidden.some((t) => String(x).toLowerCase() === String(t).toLowerCase())
        );
      }
      return {
        topic: arr(fm.topic),
        entity: arr(fm.entity),
        scope: typeof fm.scope === 'string' ? fm.scope : '',
        forbidden,
        summary: typeof fm.summary === 'string' ? fm.summary : '',
        keyword: arr(fm.keyword)
      };
    },
    /** 1-8c: a suggested tag counts as taught when added this session OR
     * already present in the stored frontmatter (the repo prop refreshes
     * asynchronously after a save — taughtTags bridges the gap). */
    isTaught(t) {
      if (this.taughtTags.includes(t)) return true;
      const fm = (this.repo && this.repo.frontmatter) || {};
      return (
        Array.isArray(fm.forbidden) && fm.forbidden.some((x) => String(x).toLowerCase() === String(t).toLowerCase())
      );
    },
    /** 1-8d: a removal chip counts as done when clicked this session OR
     * already absent from the stored forbidden list (mirrors isTaught). */
    isRemoved(t) {
      if (this.removedTags.includes(t)) return true;
      const fm = (this.repo && this.repo.frontmatter) || {};
      return (
        !Array.isArray(fm.forbidden) || !fm.forbidden.some((x) => String(x).toLowerCase() === String(t).toLowerCase())
      );
    },
    /** 1-8d: the removal chip's tooltip — the attribution ("- tag (killed
     * N positives)"), so the curator sees WHY before clicking. */
    removalTip(rm) {
      return this.translate('okf.testingLab.suites.removeTip', 'Remove "{tag}" — it vetoed {n} positive test(s)')
        .replace('{tag}', rm.tag)
        .replace('{n}', String(rm.killed));
    },
    /** 1-8d: REMOVE one vetoed tag from the repo's forbidden tags — the
     * inverse of onTeachTag. Same shared two-write save, shape built with
     * the tag excluded. Afterwards the rebuild + re-run offer appears. */
    async onRemoveTag(tag) {
      if (!tag || this.busy !== null) return;
      this.busy = 'save-tag';
      this.error = '';
      const res = await this.$store.dispatch('okf/saveFrontmatter', {
        repoId: this.repo.repo_id,
        shape: this.buildFrontmatterShape([], [tag]),
        ledgerMeta: { rationale: 'chip-remove', run_key: this.ledgerRunKey() }
      });
      if (res && res.ok) this.loadFrontmatterHistory(); // the ledger shows the row it just minted
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.saveTag', 'Could not save the forbidden tag');
        return;
      }
      if (!this.removedTags.includes(tag)) this.removedTags.push(tag);
      this.taughtTags = this.taughtTags.filter((t) => t !== tag);
      this.$emit('changed', { frontmatter: true });
    },
    /** 1-8d: the positive-regression tripwire — same-suite comparison
     * ONLY. Given the previous run's positive counts (null when there is
     * no comparable run) and the fresh summary, flags a pass-rate drop
     * with a best-effort broken-positive count. */
    checkTripwire(prev, next) {
      this.tripwire = null;
      if (!prev || !next || !prev.total || !next.positive_total) return;
      const prevRate = prev.passed / prev.total;
      const nextRate = next.positive_passed / next.positive_total;
      if (nextRate >= prevRate) return;
      const dropped =
        prev.total === next.positive_total
          ? Math.max(0, prev.passed - next.positive_passed)
          : Math.max(1, Math.round((prevRate - nextRate) * prev.total));
      this.tripwire = { dropped };
    },
    /** 1-8d: load the bounded frontmatter save history for the Revert
     * panel (cheap read; editor sessions only — the panel is hidden in
     * the wizard). */
    async loadFrontmatterHistory() {
      // Deliberately does NOT claim the shared `busy` slot. It did until
      // 2026-10-12, and that silent `return` WAS the Revert-panel bug: a tag
      // chip click sets busy='save-tag', so any history fetch issued while
      // one was in flight was dropped — no queue, no retry, no error — and
      // the panel then rendered a confident "No frontmatter saves recorded
      // yet" for a request that never ran. The data was always there (four
      // snapshots on the Alphabet repo's doc). showRevertPanel's retry hit
      // the same guard, so the empty state was permanent for the session.
      // This is a cheap idempotent read: a duplicate is harmless, a silent
      // drop is not.
      this.error = '';
      this.historyLoading = true;
      // #2335 WI-4a — the ledger rides the same load (a cheap idempotent
      // read; a duplicate is harmless, a silent drop is not).
      // #2335 /simplify: the two reads are INDEPENDENT — disjoint state
      // slots, disjoint loading flags, neither claims the shared busy
      // slot — so they overlap; each failure surfaces independently, the
      // history's first. A failed ledger read must still surface — a
      // silent drop would render a fabricated "no edits recorded" audit
      // (the exact drop class the history load fixed before this).
      const [res, led] = await Promise.all([
        this.$store.dispatch('okf/frontmatterHistory', { repoId: this.repo.repo_id }),
        this.$store.dispatch('okf/headLedger', { repoId: this.repo.repo_id })
      ]);
      this.historyLoading = false;
      this.ledgerLoading = false;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.history', 'Could not load the save history');
        return;
      }
      this.fmHistory = res.entries || [];
      if (!led || !led.ok) {
        this.error =
          (led && led.message) ||
          this.translate('okf.testingLab.suites.ledger.loadError', 'Could not load the applied-edit ledger');
        return;
      }
      this.ledgerRows = (led.result && led.result.rows) || [];
    },
    /** 1-8d: the tripwire's "Revert?" affordance — jump to the Revert
     * panel (Suites tab), highlight it, and make sure its data is in. */
    async showRevertPanel() {
      if (this.readOnly) return;
      if (this.tab !== 'suites') this.tab = 'suites';
      this.revertHighlight = true;
      if (!this.fmHistory.length) await this.loadFrontmatterHistory();
    },
    /** 1-8d: restore the frontmatter snapshotted at the entry's saved_at.
     * The server re-enters update(), so the revert itself is snapshotted
     * (revert-of-revert works). Emits changed so the shell refetches the
     * repo, then offers the rebuild + re-run. */
    async onRevertTo(entry) {
      if (!entry || !entry.saved_at || this.busy !== null) return;
      this.busy = 'revert';
      this.error = '';
      const res = await this.$store.dispatch('okf/frontmatterRevert', {
        repoId: this.repo.repo_id,
        savedAt: entry.saved_at
      });
      this.busy = null;
      if (!res.ok) {
        this.error = res.message || this.translate('okf.testingLab.error.revert', 'Could not revert the frontmatter');
        return;
      }
      this.reverted = true;
      this.revertHighlight = false;
      this.taughtTags = [];
      this.removedTags = [];
      this.$emit('changed', { frontmatter: true });
      await this.loadFrontmatterHistory();
    },
    /** UX-5 (#1516): structured per-leg timing. The ±tag-apply slowness
     * ruling is explicit — INSTRUMENT FIRST (which leg eats the wall clock),
     * then optimize THAT leg; the UI detachment is the fallback. These logs
     * are the measurement points: save vs rebuild vs suite re-run vs advise,
     * per repo, milliseconds, ready to read from the browser console on a
     * live Lab session. */
    legTiming(leg, startedAtMs, extra = {}) {
      const ms = Date.now() - startedAtMs;
      console.debug('[okf-lab-timing]', { repo: this.repo && this.repo.repo_id, leg, ms, ...extra });
      return ms;
    },
    /** 1-8c: add ONE suggested tag to the repo's forbidden tags, then
     * offer the rebuild + re-run. #2337 WI-6: the silences gate lives IN
     * this write primitive, not in a click wrapper — "Add all" and every
     * other caller route through the same fence, so the gate cannot be
     * walked around one click away. A silenced chip opens the confirm;
     * the confirm applies through the same primitives. */
    async onTeachTag(tag, impacts) {
      if (!tag || this.isTaught(tag) || this.busy !== null) return;
      if (this.chipSilenced(impacts, tag)) {
        this.silenceConfirm = { tag, tags: [tag], impacts, pair: null };
        return;
      }
      await this._writeSelfTags([tag], 'teach-tag');
    },
    /** The ONE self-frontmatter write primitive — the single chip and the
     * bulk path land here (one error path, one ledger row shape). */
    async _writeSelfTags(tags, rationale) {
      if (!tags.length || this.busy !== null) return;
      this.busy = 'save-tag';
      this.error = '';
      const res = await timedDispatch(
        this.$store,
        'okf/saveFrontmatter',
        {
          repoId: this.repo.repo_id,
          shape: this.buildFrontmatterShape(tags),
          ledgerMeta: { rationale, run_key: this.ledgerRunKey() }
        },
        rationale + '-save',
        this.legTiming,
        tags.length > 1 ? { tags: tags.length } : undefined
      );
      if (res && res.ok) this.loadFrontmatterHistory(); // the ledger shows the row it just minted
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.saveTag', 'Could not save the forbidden tag');
        return;
      }
      for (const t of tags) if (!this.taughtTags.includes(t)) this.taughtTags.push(t);
      this.$emit('changed', { frontmatter: true });
    },
    /** 1-8c: add every remaining batch tag — split at the silences gate
     * (#2337 WI-6): the safe subset bulk-writes now, the dangerous subset
     * waits for its confirm (the same gate the single chips go through). */
    async onTeachAllTags() {
      const pending = this.batchTags.filter((t) => !this.isTaught(t));
      if (!pending.length || this.busy !== null) return;
      const impacts = this.batchImpacts;
      const safe = pending.filter((t) => !this.chipSilenced(impacts, t));
      const dangerous = pending.filter((t) => this.chipSilenced(impacts, t));
      if (safe.length) await this._writeSelfTags(safe, 'teach-all');
      if (dangerous.length) this.silenceConfirm = { tag: dangerous[0], tags: dangerous, impacts, pair: null };
    },
    /** #2303: the rival chip's write entry — the silences gate lives here
     * (the primitive the chips call), the same fence as the self side. */
    async onTeachRivalTag(tag, pair) {
      if (this.chipSilenced(pair && pair.impacts, tag)) {
        this.silenceConfirm = { tag, tags: [tag], impacts: pair && pair.impacts, pair };
        return;
      }
      await this._writeRivalTag(tag, pair);
    },
    /** #2303: ONE rival write — applyForbiddenToRepo builds the shape from
     * the rival's own frontmatter, never from this repo's. */
    async _writeRivalTag(tag, pair) {
      if (!tag || !pair || !pair.by_repo || this.isRivalTaught(pair.by_repo, tag) || this.busy !== null) return;
      this.busy = 'advisor-apply';
      this.error = '';
      const res = await timedDispatch(
        this.$store,
        'okf/applyForbiddenToRepo',
        {
          ledgerMeta: { rationale: 'teach-rival', run_key: this.ledgerRunKey() },
          repoId: pair.by_repo,
          tags: [tag]
        },
        'rival-tag-save',
        this.legTiming,
        { rival: pair.by_repo }
      );
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.saveTag', 'Could not save the forbidden tag');
        return;
      }
      this.taughtRivalTags.push(pair.by_repo + ':' + tag);
    },
    /** #2303: a rival chip counts as applied when clicked this session. */
    isRivalTaught(repoId, tag) {
      return this.taughtRivalTags.includes(repoId + ':' + tag);
    },
    /** #2337 WI-6: the chip's measured trade-off badge — only the sides
     * that were actually MEASURED render (a missing side shows nothing). */
    impactBadge(impacts, tag) {
      const i = impacts && impacts[tag];
      if (!i) return '';
      const parts = [];
      if (i.recovers !== undefined) {
        parts.push(this.translate('okf.testingLab.suites.impactRecovers', 'recovers {n}', { n: i.recovers }));
      }
      if (i.silences !== undefined) {
        parts.push(this.translate('okf.testingLab.suites.impactSilences', 'silences {m}', { m: i.silences }));
      }
      return parts.join(' · ');
    },
    /** #2337 WI-6: a chip that suppresses measured positives is DANGEROUS —
     * it renders in the warning variant and must be confirmed. */
    chipSilenced(impacts, tag) {
      const i = impacts && impacts[tag];
      return !!(i && i.silences > 0);
    },
    /** #2337 WI-6: the confirm dialog's action — Cancel (or close) drops
     * the pending chip(s); Apply anyway performs the writes they carried,
     * through the SAME write primitives the gated entry would have used. */
    async onSilenceConfirm(action) {
      const c = this.silenceConfirm;
      this.silenceConfirm = null;
      // the DsDialog contract emits the action KEY STRING ($emit('action', a.key))
      if (!c || action !== 'confirm') return;
      if (c.pair) {
        for (const t of c.tags) await this._writeRivalTag(t, c.pair);
      } else {
        await this._writeSelfTags(c.tags, c.tags.length > 1 ? 'teach-all' : 'teach-tag');
      }
    },
    /** 1-8d: the COMPREHENSIVE advisor — one call aggregates every query
     * class across the last N runs, simulates tag-set configurations
     * against the gate, and returns the globally-optimal add/remove set
     * under the zero-positive-harm constraint. Pure advice — nothing is
     * written until the curator clicks a chip or Apply. */
    async onRecommend() {
      // No busy guard — see onExplainClaim. The docblock below already
      // declares this PURE ADVICE ("nothing is written until the curator
      // clicks a chip or Apply"), so it is a read by its own contract.
      // Claiming the shared slot meant an advisor run requested while any
      // other control held `busy` was dropped with no feedback, and the
      // whole v-if="advisor" block (scorecard, verdict chips, Apply) simply
      // never appeared.
      this.error = '';
      this.advisorLoading = true;
      // STALE-ANSWER GUARD — see `suiteEpoch` in data(). The advisor's whole
      // value depends on WHICH suite is loaded, and its Add/Remove chips feed
      // onAdvisorApply, which writes the repository's forbidden set. Advice
      // computed against a suite the curator has since left is worse than none.
      const epoch = this.suiteEpoch;
      const suiteKey = this.suite ? this.suite.suite_key : null;
      const res = await this.$store.dispatch('okf/headRecommend', { repoId: this.repo.repo_id });
      this.advisorLoading = false;
      if (epoch !== this.suiteEpoch || (this.suite && this.suite.suite_key !== suiteKey)) {
        this.advisor = null;
        this.advisorLoaded = false;
        return;
      }
      if (!res.ok) {
        // #80805: the advisor's poll (headTestService.recommendTags) throws
        // with CODES — map them to translated sentences here. ROUND 23
        // (review 81339/82705): the RECOMMEND_FAILED special case is folded
        // into the generic fall-through — translateLabError passes a plain
        // server reason verbatim, TRANSLATES an okf.labErrors.* key (the
        // special arm rendered such keys RAW), and the generic sentence is
        // the fallback when the message is absent. The tests own this
        // contract (verbatim reason kept, empty falls back, key translated).
        this.error =
          res.code === 'ADVISOR_TIMEOUT'
            ? this.translate(
                'okf.testingLab.error.advisorTimeout',
                'The advisor is still running on the model host. Reopen the Lab later to see its result — nothing was lost.'
              )
            : translateLabError(res.message, this.translate) ||
              this.translate('okf.testingLab.error.advisor', 'Advisor failed');
        return;
      }
      this.advisor = res.result;
      this.advisorExtraRemove = [];
      this.advisorNarrowPairs = [];
      // The advisor RAN to completion (see onExplainClaim's explanationLoaded).
      this.advisorLoaded = true;
    },
    /** 1-8g-c: the blocked-removal chips toggle into the Apply set; the
     * narrow chips toggle a remove+add PAIR. Both are curator-confirmed —
     * the advisor itself never auto-applies a curator original. */
    toggleExtraRemove(tag) {
      this.advisorExtraRemove = this.advisorExtraRemove.includes(tag)
        ? this.advisorExtraRemove.filter((t) => t !== tag)
        : [...this.advisorExtraRemove, tag];
    },
    toggleNarrowPair(pair) {
      const has = this.advisorNarrowPairs.some((p) => p.remove === pair.remove && p.add === pair.add);
      this.advisorNarrowPairs = has
        ? this.advisorNarrowPairs.filter((p) => !(p.remove === pair.remove && p.add === pair.add))
        : [...this.advisorNarrowPairs, { remove: pair.remove, add: pair.add }];
    },
    blockedReasonText(reason) {
      if (reason === 'curator_original') {
        return this.translate(
          'okf.testingLab.advisor.reasonCurator',
          'you declared this tag originally — confirm before removing'
        );
      }
      if (reason === 'history_rotated') {
        return this.translate(
          'okf.testingLab.advisor.reasonRotated',
          'the edit history has rotated past the baseline — confirm before removing'
        );
      }
      return reason || '';
    },
    /** 1-8d: apply the advisor's recommendation in ONE frontmatter save
     * (adds and removes together — never two half-states), then hand off
     * to the standard rebuild + re-run-suite leg so the scorecard
     * refreshes against real runs (the tripwire guards this like any
     * other cycle). */
    async onAdvisorApply() {
      // 1-8g-c: the confirmed blocked removals and narrow pairs join the
      // recommendation's own adds/removes in the ONE save.
      const addTags = [...new Set([...this.advisorAddTags, ...this.advisorNarrowPairs.map((p) => p.add)])];
      const removeTags = [
        ...new Set([
          ...this.advisorRemoveTags.map((r) => r.tag),
          ...this.advisorExtraRemove,
          ...this.advisorNarrowPairs.map((p) => p.remove)
        ])
      ].filter((t) => !addTags.includes(t));
      if ((!addTags.length && !removeTags.length) || this.busy !== null) return;
      // 1-8e race fix: ONE busy token owns the whole leg (save → rebuild →
      // re-run). The previous version handed off through
      // onRebuildSuiteRerun/onRunSuite, whose guard clauses return SILENTLY
      // when a precondition flickers — the curator saw the flow just stop
      // after Apply (2026-10-09 live incident). Every failure now surfaces
      // in the error strip; the re-run runs inline, not via guard chains.
      this.busy = 'advisor-apply';
      this.error = '';
      const totalStart = Date.now(); // advisor-total spans save + rebuild + re-run
      const save = await timedDispatch(
        this.$store,
        'okf/saveFrontmatter',
        {
          repoId: this.repo.repo_id,
          shape: this.buildFrontmatterShape(addTags, removeTags),
          ledgerMeta: { rationale: 'advisor-apply', run_key: this.ledgerRunKey() }
        },
        'advisor-save',
        this.legTiming,
        { add: addTags.length, remove: removeTags.length }
      );
      if (!save || !save.ok) {
        this.busy = null;
        this.error =
          (save && save.message) || this.translate('okf.testingLab.error.saveTag', 'Could not save the forbidden tags');
        return;
      }
      for (const t of addTags) if (!this.taughtTags.includes(t)) this.taughtTags.push(t);
      for (const t of removeTags) if (!this.removedTags.includes(t)) this.removedTags.push(t);
      this.advisor = null; // the recommendation is spent — the re-run shows the effect
      this.advisorExtraRemove = [];
      this.advisorNarrowPairs = [];
      this.$emit('changed', { frontmatter: true });
      const reb = await timedDispatch(
        this.$store,
        'okf/headRebuild',
        { repoId: this.repo.repo_id },
        'advisor-rebuild',
        this.legTiming
      );
      if (!reb || !reb.ok) {
        this.busy = null;
        this.error =
          (reb && reb.message) ||
          this.translate(
            'okf.testingLab.error.rebuild',
            'Head rebuild failed — the tags are saved; rebuild from the Head tab.'
          );
        return;
      }
      this.$emit('changed', { head: reb.result });
      if (!this.suite) {
        this.busy = null;
        this.error = this.translate(
          'okf.testingLab.error.applyNoSuite',
          'Tags saved and the head rebuilt — generate a suite, then Run all to see the effect.'
        );
        return;
      }
      const res = await timedDispatch(
        this.$store,
        'okf/headSuiteRun',
        {
          repoId: this.repo.repo_id,
          suiteKey: this.suite.suite_key,
          // #2061 phase 4: the re-run names the suite's OWN context too —
          // the advisor path used to post none, so a context-bound suite's
          // re-run was refused 409 CROSS_CONTEXT_BLOCKED every time.
          contextId: this.suiteContextIdFor(this.suite)
        },
        'advisor-rerun',
        this.legTiming
      );
      this.legTiming('advisor-total', totalStart);
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) ||
          this.translate(
            'okf.testingLab.error.run',
            'Suite run failed — the tags are saved; re-run from the Suites tab.'
          );
        return;
      }
      // Same post-run bookkeeping as onRunSuite (tripwire baseline is null —
      // the tag set changed, so cross-tag-set comparison would be noise).
      this.lastRunSummary = res.result.payload.summary;
      this.lastRunSuiteKey = this.suite.suite_key;
      const results = (res.result.payload && res.result.payload.results) || [];
      this.lastRunSummaryRows = results.map((r, i) => ({
        key: r.query + ':' + i,
        query: r.query,
        kind: r.kind,
        cls: r.cls || null,
        source: r.source,
        error: r.error || null,
        pass: this.outcomeOf(r),
        failLabel: this.failLabelOf(r)
      }));
      this.batchAdvice = null;
      // A fresh run makes the previous batch explain stale, so it has not been
      // run for THIS run either.
      this.batchAdviceLoaded = false;
      this.refreshRuns();
      // the ledger reload rides the leg END (a mid-leg dispatch would
      // interleave with the leg's own calls): the table shows the row the
      // apply just minted
      this.loadFrontmatterHistory();
    },
    /** 1-8c: the fix loop's last leg — rebuild the head from the just-
     * saved tags, then re-run the SAME query through routing-test so the
     * gate breakdown + verdict refresh in place. */
    async onRebuildRerun() {
      if (this.busy !== null || !this.query.trim()) return;
      this.busy = 'rebuild-rerun';
      this.error = '';
      const reb = await this.$store.dispatch('okf/headRebuild', { repoId: this.repo.repo_id });
      if (!reb.ok) {
        this.busy = null;
        this.error = reb.message || this.translate('okf.testingLab.error.rebuild', 'Head rebuild failed');
        return;
      }
      this.$emit('changed', { head: reb.result });
      const res = await this.$store.dispatch('okf/headRoutingTest', {
        repoId: this.repo.repo_id,
        query: this.query.trim()
      });
      this.busy = null;
      if (!res.ok) {
        this.error = res.message || this.translate('okf.testingLab.error.test', 'Routing test failed');
        return;
      }
      this.lastResult = res.result;
      this.explanation = null; // the old advice is spent — re-explain if it still claims
    },
    // ─── #2322: the suite xlsx ───────────────────────────────────────────────
    async onExportSuiteXlsx() {
      if (!this.suite) return;
      this.busy = 'xlsx-export';
      this.error = '';
      try {
        const res = await this.$store.dispatch('okf/headSuiteExportXlsx', {
          repoId: this.repo.repo_id,
          suiteKey: this.suite.suite_key
        });
        if (res.ok) this.downloadWorkbook(res.data, `${this.suite.name || 'suite'}.xlsx`);
        else this.error = res.message;
      } finally {
        this.busy = null;
      }
    },
    async onDownloadSuiteTemplate() {
      this.busy = 'xlsx-template';
      this.error = '';
      try {
        const res = await this.$store.dispatch('okf/headSuiteDownloadTemplate', { repoId: this.repo.repo_id });
        if (res.ok) this.downloadWorkbook(res.data, 'suite-template.xlsx');
        else this.error = res.message;
      } finally {
        this.busy = null;
      }
    },
    async onImportSuiteXlsx(ev) {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (!file) return;
      this.busy = 'xlsx-import';
      this.error = '';
      try {
        const buf = await file.arrayBuffer();
        const res = await this.$store.dispatch('okf/headSuiteImportXlsx', {
          repoId: this.repo.repo_id,
          arrayBuffer: buf
        });
        if (!res.ok) {
          this.error = res.message;
          return;
        }
        // the import response is the receipt, not the doc — load the created
        // suite (necessarily UNBOUND) as current, resetting the run panels
        // exactly like a fresh generation does
        const got = await this.$store.dispatch('okf/headSuiteGet', {
          repoId: this.repo.repo_id,
          suiteKey: res.result.suite_key
        });
        if (got.ok) {
          // the import response is the receipt, not the doc — adopt the
          // created suite (necessarily UNBOUND) through the SAME door as
          // generation and load-suite: epoch bump, run/advisor resets
          this.adoptSuite(got.result);
          this.refreshRuns();
        } else {
          this.error = got.message;
        }
      } finally {
        this.busy = null;
      }
    },
    downloadWorkbook(data, filename) {
      // the shared util (utils/fileDownload.js) — its revoke-on-the-next-task
      // rule is the house pattern; a same-task revoke can cancel the
      // browser's async blob snapshot and the download arrives empty.
      saveBlob(
        new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        filename
      );
    },
    /** #2322 review round: ONE door for "the current suite changed" —
     * generation, load-suite and import all swap this.suite, and each had
     * its own hand-copied reset that was already diverging (the import copy
     * dropped the epoch bump and the advisor resets). The doctrine (data):
     * suiteEpoch is bumped BY ANYTHING THAT SWAPS this.suite, and a subject
     * swap resets the run/advisor panels — the advice belongs to the suite
     * we just left. Sites keep their own refreshRuns/loadLatestRunForSuite. */
    adoptSuite(suite) {
      // STALE-ANSWER GUARD: the subject every in-flight suiteEpoch read is
      // about has changed — their late answers must be discarded on return.
      this.suiteEpoch += 1;
      this.suite = suite;
      this.lastRunSummary = null;
      this.lastRunPairing = null; // #2276: the verdict fields follow the summary
      this.lastRunSummaryRows = [];
      this.batchAdvice = null;
      this.batchAdviceLoaded = false;
      this.tripwire = null;
      this.advisor = null;
      this.advisorLoaded = false;
      this.advisorExtraRemove = [];
      this.advisorNarrowPairs = [];
      this.lastRunSuiteKey = this.suite ? this.suite.suite_key : null;
    },
    async onGenerateSuite() {
      // STALE-ANSWER GUARD: this changes the SUBJECT every in-flight suiteEpoch read
      // is about, so their late answers must be discarded on return.
      this.suiteEpoch += 1;
      this.busy = 'generate';
      this.error = '';
      // 1-8c: per-class counts ride along; undefined lets the server
      // apply its own defaults/clamps. 1-8f: the optional suite name.
      // 1-8f2: generation is ASYNC (202 + poll) — a large ask batches
      // across minutes of LLM calls and the synchronous request died at
      // the gateway before the suite landed (live 2026-10-09).
      const res = await this.$store.dispatch('okf/headSuiteGenerate', {
        repoId: this.repo.repo_id,
        nPositive: this.intOf(this.counts.n_positive),
        nNegative: this.intOf(this.counts.n_negative),
        nNegativeRandom: this.intOf(this.counts.n_negative_random),
        nMeta: this.intOf(this.counts.n_meta),
        nNearMiss: this.intOf(this.counts.n_near_miss),
        name: (this.suiteName || '').trim() || undefined,
        // #2061 phase 4 (E-5): the context this suite is minted FOR.
        contextId: this.suiteContextId || undefined
      });
      this.suiteName = '';
      if (!res.ok) {
        this.busy = null;
        // 1-8g-u (David): a tag-less repo is told NOW what to do — create
        // tags (Frontmatter panel) or use Suggest tags — not left polling.
        this.error =
          res.code === 'NO_FRONTMATTER'
            ? this.translate(
                'okf.testingLab.error.noFrontmatter',
                'This repository has no head tags yet — create tags in the Frontmatter panel (or use Suggest tags), then generate a suite.'
              )
            : res.message || this.translate('okf.testingLab.error.generate', 'Suite generation failed');
        return;
      }
      let suite = null;
      if (res.result && res.result.status === 'generating' && res.result.suite_key) {
        suite = await this.pollForSuite(res.result.suite_key);
        // 1-8g-u: a recorded generation failure surfaces the REAL error.
        if (suite && suite.status === 'failed') {
          this.busy = null;
          // #80805 parity: the failed envelope's message is an
          // okf.labErrors.* key when the store authored it; a server
          // doc.error.message passes through translateLabError verbatim.
          this.error =
            translateLabError(suite.error && suite.error.message, this.translate) ||
            this.translate('okf.testingLab.error.generate', 'Suite generation failed');
          this.refreshRuns();
          return;
        }
      } else if (res.result && res.result.suite_key) {
        suite = res.result; // legacy synchronous response
      }
      this.busy = null;
      if (!suite) {
        this.error = this.translate(
          'okf.testingLab.error.generateTimeout',
          'The suite is taking unusually long — it may still land in Saved suites; check there in a minute.'
        );
        this.refreshRuns();
        return;
      }
      this.adoptSuite(suite);
      this.refreshRuns();
      // 1-8g-v: a REgenerated suite is new (no runs yet), but the async
      // generation may have raced older runs — adopting the latest keeps
      // the columns honest either way (no-op when none exist).
      await this.loadLatestRunForSuite(this.suite.suite_key);
    },
    /** 1-8f2: wait for the async generation to land the suite doc, via the
     * store's pollJob-backed action (round 18, #80465 — same cancel semantics
     * as the round-17 hand-rolled loop, PLUS 60-miss tolerance for transient
     * gateway failures and a first-fetch fast path so a fast generation
     * lands on attempt 0). Returns the suite or null (aborted/timed out). */
    async pollForSuite(suiteKey) {
      const res = await this.$store.dispatch('okf/pollHeadSuite', {
        repoId: this.repo.repo_id,
        suiteKey,
        signal: this.pollSignal
      });
      if (res && res.ok) return res.result;
      // A failed generation keeps onGenerate's contract (round 20, #80778):
      // a doc with status 'failed' whose message is surfaced — NOT the
      // generic "taking unusually long" timeout branch. POLL_ABORTED /
      // SUITE_GEN_TIMEOUT fall through to null → the dialog's friendly
      // "still running server-side" branch, exactly like pollForRun.
      if (res && res.code && res.code !== 'POLL_ABORTED' && res.code !== 'SUITE_GEN_TIMEOUT') {
        return { status: 'failed', error: { code: res.code, message: res.message } };
      }
      return null;
    },
    // suiteContextIdFor: evalContextSurfaceMixin
    async onRunSuite() {
      if (!this.suite) return;
      this.busy = 'run';
      // 1-8g-x: never show the previous run's counts while the new one starts.
      this.runProgress = null;
      this.error = '';
      // #2276 Req3: the band resets with the run — it never describes a
      // dispatch that is no longer in flight.
      this.runOutcome = null;
      // STALE-ANSWER GUARD (round 17, #80355): capture the epoch the run
      // STARTED under. A suite loaded while this run polls must not receive
      // the OLD run's verdicts — merging them corrupted the outcome column
      // and the tripwire baseline of the newly loaded suite.
      const epoch = this.suiteEpoch;
      const suiteKey = this.suite.suite_key;
      // 1-8d: tripwire baseline — the run being REPLACED, only when it
      // belongs to the SAME suite (never compare across suites). The suite
      // key lives in lastRunSuiteKey (the summary payload has no suite_key
      // of its own — round 17, #80355).
      const baseline =
        this.lastRunSummary && this.lastRunSuiteKey === suiteKey
          ? { passed: this.lastRunSummary.positive_passed, total: this.lastRunSummary.positive_total }
          : null;
      const res = await timedDispatch(
        this.$store,
        'okf/headSuiteRun',
        {
          repoId: this.repo.repo_id,
          suiteKey,
          // #2061 phase 4 (E-5): the run names the context it measures over —
          // the suite's OWN binding. Without it the server refuses a bound
          // suite as "cross-context" (the deployment is not the context).
          contextId: this.suiteContextIdFor(this.suite)
        },
        'suite-run',
        this.legTiming,
        { suite: suiteKey }
      );
      if (!res.ok) {
        this.busy = null;
        this.error = res.message || this.translate('okf.testingLab.error.run', 'Suite run failed');
        // #2276 Req3: the structured band beside the verbatim message.
        this.setOutcome(res.code);
        return;
      }
      // 1-8g-v: the run is ASYNC (202 + poll) — large suites outlive the
      // gateway (live: a 100+100 run finished server-side at ~70s but 504'd
      // twice; the results existed and were never shown).
      const started = res.result;
      let runDoc = null;
      if (started && started.status === 'running' && started.run_key) {
        runDoc = await this.pollForRun(suiteKey, started.run_key);
        if (runDoc && runDoc.status === 'failed') {
          this.busy = null;
          // #80805: the failed envelope's message is an okf.labErrors.* key
          // when the store authored it; a server doc.error.message passes
          // through translateLabError verbatim.
          this.error =
            translateLabError(runDoc.error && runDoc.error.message, this.translate) ||
            this.translate('okf.testingLab.error.run', 'Suite run failed');
          // #2276 Req3: the machine code rides the failed envelope now
          // (pollForRun carries it), so the band names the reason + action.
          this.setOutcome(runDoc.error && runDoc.error.code);
          this.refreshRuns();
          return;
        }
      } else if (started && started.payload) {
        runDoc = started; // legacy synchronous response
      }
      this.busy = null;
      // The suite moved while the run was in flight — discard the result
      // rather than merge it into a different suite's rows.
      if (epoch !== this.suiteEpoch || !this.suite || this.suite.suite_key !== suiteKey) return;
      if (!runDoc || !runDoc.payload || !runDoc.payload.summary) {
        this.error = this.translate(
          'okf.testingLab.error.runTimeout',
          'The run is taking unusually long — it keeps going server-side and will appear in the runs history; reopen this suite in a minute.'
        );
        this.setOutcome(runDoc && runDoc.error ? runDoc.error.code : null);
        this.refreshRuns();
        return;
      }
      this.adoptRunDoc(runDoc);
      this.checkTripwire(baseline, this.lastRunSummary);
      this.refreshRuns();
    },
    /** 1-8g-v: wait for the async run to leave 'running', via the store's
     * pollJob-backed action (round 18, #80465 — cancel token, 60-miss
     * transient tolerance, live progress tap). Returns the terminal doc, a
     * {status:'failed'} envelope, or null (aborted/timed out). */
    async pollForRun(suiteKey, runKey) {
      const res = await this.$store.dispatch('okf/pollHeadSuiteRun', {
        repoId: this.repo.repo_id,
        suiteKey,
        runKey,
        signal: this.pollSignal,
        // 1-8g-x: keep the LIVE progress while waiting — the run envelope
        // carries {phase, done, total}, so the bar reflects queries actually
        // scored rather than a spinner that tells the user nothing about a
        // 100+100 run that takes minutes.
        onProgress: (p) => {
          if (p && p.total) this.runProgress = p;
        }
      });
      if (res && res.ok) return res.result;
      // A failed run keeps onRunSuite's contract: a doc with status 'failed'
      // whose error message is surfaced — not the generic timeout branch.
      // POLL_ABORTED / RUN_TIMEOUT fall through to null → the dialog's
      // friendly "still running server-side" timeout branch.
      if (res && res.code && res.code !== 'POLL_ABORTED' && res.code !== 'RUN_TIMEOUT') {
        // #2276 Req3: the machine code travels with the envelope — the
        // outcome band needs it (POOL_EVAPORATED, SUITE_RUN_FAILED, …).
        return { status: 'failed', error: { code: res.code, message: res.message } };
      }
      return null;
    },
    /** 1-8g-v: adopt a completed run doc — the summary line, the per-row
     * OUTCOME column, and the corpus verdicts merged into the suite rows.
     * Shared by the async run and the load-latest-run path. */
    adoptRunDoc(runDoc) {
      this.lastRunSummary = runDoc.payload.summary;
      // #2276 Req3: the pairing rides the run doc — the verdict fields render
      // from it (comparability, reasons, skips, pool coverage).
      this.lastRunPairing = runDoc.payload.pairing || null;
      this.lastRunSuiteKey = runDoc.suite_key || (this.suite && this.suite.suite_key) || null;
      // Map the summary onto the suite's queries for the outcome column.
      const results = runDoc.payload.results || [];
      this.lastRunSummaryRows = results.map((r, i) => ({
        key: r.query + ':' + i,
        query: r.query,
        kind: r.kind,
        cls: r.cls || null, // 1-8c: negative class (near-miss/confusable/…)
        source: r.source,
        error: r.error || null,
        pass: this.outcomeOf(r),
        failLabel: this.failLabelOf(r)
      }));
      // 1-8g: Run All probes every row against the live corpus — merge the
      // verdicts into the suite rows so the Corpus column fills for the
      // whole suite, not only for one-at-a-time click-tests.
      const probes = new Map(results.filter((r) => r.probe).map((r) => [r.query, r.probe]));
      for (const arr of [this.suite.payload.positive, this.suite.payload.negative]) {
        for (const r of arr || []) {
          const p = r && probes.get(r.query);
          if (p) r.lastProbe = p;
        }
      }
      this.batchAdvice = null; // a fresh run makes the previous advice stale
    },
    /** 1-8g-v: after loading/generating a suite, ADOPT its latest completed
     * run — the timed-out runs' results were persisted but forever
     * invisible (live 2026-10-11: the 92.86% Indonesia run existed only in
     * the DB). The Outcome/Corpus columns fill immediately. */
    async loadLatestRunForSuite(suiteKey) {
      if (!suiteKey) return;
      const list = await this.$store.dispatch('okf/headSuiteListRuns', {
        repoId: this.repo.repo_id,
        kind: 'run',
        limit: 50
      });
      if (!list.ok) return;
      const latest = (list.runs || []).find((r) => r.suite_key === suiteKey && r.summary);
      if (!latest) return;
      const res = await this.$store.dispatch('okf/headSuiteGetRun', {
        repoId: this.repo.repo_id,
        suiteKey,
        runKey: latest._key
      });
      if (res.ok && res.result && res.result.payload && res.result.payload.summary && this.suite) {
        this.adoptRunDoc(res.result);
      }
    },
    /** 1-8c: batch advice for the latest run of the current suite — every
     * failing negative, ONE LLM call (the anti-treadmill affordance). */
    async onExplainFailures() {
      // `!this.suite` stays — without a suite there is no suite_key to send.
      // The busy guard does NOT: the batch explain computes advice and writes
      // nothing to the repository. Claiming the shared slot meant a request
      // made while another control held `busy` was dropped silently, and
      // v-if="batchAdvice" — which also carries the positive-failure warning
      // and the failing-query list — never rendered, with no error to show
      // for it. See onExplainClaim.
      if (!this.suite) return;
      this.error = '';
      this.explainFailuresLoading = true;
      // STALE-ANSWER GUARD — see `suiteEpoch` in data(). Dropping the shared
      // `busy` claim removed the only thing that serialized this read against
      // a suite switch, so an explain dispatched for suite A could land after
      // suite B was loaded and render A's advice under B's rows. Those chips
      // are wired to two-write frontmatter mutations, so a stale answer is not
      // cosmetic: it is one click from persisting the wrong suite's tags.
      const epoch = this.suiteEpoch;
      const suiteKey = this.suite.suite_key;
      const res = await this.$store.dispatch('okf/headSuiteExplainFailures', {
        repoId: this.repo.repo_id,
        suiteKey,
        signal: this.pollSignal
      });
      this.explainFailuresLoading = false;
      if (epoch !== this.suiteEpoch || !this.suite || this.suite.suite_key !== suiteKey) {
        // The suite moved while this was in flight. Discard rather than render:
        // the answer belongs to a suite the curator is no longer looking at.
        this.batchAdvice = null;
        this.batchAdviceLoaded = false;
        return;
      }
      if (!res.ok) {
        if (res.code === 'POLL_ABORTED') return; // the Lab closed — nothing to show
        // #80805: EXPLAIN_TIMEOUT/EXPLAIN_FAILED messages are okf.labErrors.*
        // keys; a server message passes through translateLabError verbatim.
        this.error =
          translateLabError(res.message, this.translate) ||
          this.translate('okf.testingLab.error.explain', 'Explain failed');
        return;
      }
      this.batchAdvice = res.result;
      // The batch explain RAN to completion (see onExplainClaim's
      // explanationLoaded) — an empty payload is a real "nothing to explain".
      this.batchAdviceLoaded = true;
    },
    /** 1-8c: batch fix loop — rebuild the head from the just-saved tags,
     * then re-run the SAME suite against the fresh head. */
    async onRebuildSuiteRerun() {
      if (this.busy !== null) return;
      if (!this.suite) {
        this.error = this.translate('okf.testingLab.error.noSuite', 'Generate a suite first, then rebuild + re-run.');
        return;
      }
      this.busy = 'rebuild-rerun';
      this.error = '';
      const reb = await timedDispatch(
        this.$store,
        'okf/headRebuild',
        { repoId: this.repo.repo_id },
        'rebuild-rerun-rebuild',
        this.legTiming
      );
      this.busy = null;
      if (!reb.ok) {
        this.error = reb.message || this.translate('okf.testingLab.error.rebuild', 'Head rebuild failed');
        return;
      }
      this.$emit('changed', { head: reb.result });
      await this.onRunSuite();
    },
    /** 1-8c: counts inputs hold strings (DsInput emits target.value) —
     * coerce to int; undefined lets the server apply its own default. */
    intOf(v) {
      // 0 is a REQUEST (a positives-only suite) — only empty/garbage is
      // undefined (which lets the server apply its fallback).
      const n = parseInt(v, 10);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    },
    /** 1-8c: translated label for a negative class token (near-miss |
     * confusable | forbidden | off-domain | meta). */
    classLabel(cls) {
      const keys = {
        'near-miss': ['okf.testingLab.cls.nearMiss', 'Near miss'],
        confusable: ['okf.testingLab.cls.confusable', 'Confusable'],
        forbidden: ['okf.testingLab.cls.forbidden', 'Forbidden'],
        'off-domain': ['okf.testingLab.cls.offDomain', 'Off-domain'],
        meta: ['okf.testingLab.cls.meta', 'Meta']
      };
      const hit = keys[cls];
      return hit ? this.translate(hit[0], hit[1]) : cls;
    },
    /** 1-8c: pill variant per class — near-miss stands apart (accent) so
     * the new repo-vocabulary class is distinguishable at a glance. */
    classVariant(cls) {
      return (
        {
          'near-miss': 'accent',
          confusable: 'warning',
          forbidden: 'warning',
          'off-domain': 'neutral',
          meta: 'info'
        }[cls] || 'warning'
      );
    },
    /** Pass semantics (server-identical): positive passes when the repo
     * wins the head leg; negative passes when it does NOT — but only if
     * competitors exist (a one-repo race is not a real test → null). */
    outcomeOf(r) {
      if (r.error) return false;
      if (r.kind === 'positive') return !!r.under_test_wins_head;
      // 1-8a: gate-era results know head_claimed — a negative passes when
      // the head does NOT claim the query (works in a one-repo universe).
      // Legacy results (head_claimed null) keep the sibling-gated rank rule.
      if (r.head_claimed !== null && r.head_claimed !== undefined) return r.head_claimed === false;
      if (!r.sibling_count) return null;
      return !r.under_test_wins_head;
    },
    failLabelOf(r) {
      if (r.error) return r.error;
      return this.translate('okf.testingLab.suites.fail', 'fail');
    },
    async onAddQuery() {
      if (!this.suite || !this.manualQuery.trim()) return;
      this.busy = 'add';
      this.error = '';
      const res = await this.$store.dispatch('okf/headSuiteAddQueries', {
        repoId: this.repo.repo_id,
        suiteKey: this.suite.suite_key,
        queries: [{ query: this.manualQuery.trim(), kind: this.manualKind, reason: 'curator probe' }]
      });
      this.busy = null;
      if (!res.ok) {
        this.error = res.message || this.translate('okf.testingLab.error.add', 'Could not add the query');
        return;
      }
      this.suite = res.result;
      this.manualQuery = '';
    },
    async refreshRuns() {
      const res = await this.$store.dispatch('okf/headSuiteListRuns', { repoId: this.repo.repo_id, kind: 'run' });
      // Guard (round 18): an ok envelope without a runs array (a mocked or
      // partial response) must not blank the table — the template reads
      // runs.length unguarded.
      if (res.ok) this.runs = Array.isArray(res.runs) ? res.runs : [];
      // 1-8f: the SAVED SUITES list (kind 'suite') — the load targets for
      // "saved, modified and rerun". Cheap read; kept beside the runs
      // refresh so both stay current after generate/run/edit.
      const suites = await this.$store.dispatch('okf/headSuiteListRuns', { repoId: this.repo.repo_id, kind: 'suite' });
      if (suites.ok) this.savedSuites = suites.runs;
    },
    /** Story 8-6: the RAGAS half of the integrated saved list — fetched
     * SEPARATELY from refreshRuns (its own failure tolerance, no coupling
     * to the head listings) and refreshed when the Benchmarks pane reports
     * a change. */
    async refreshRagasSuites() {
      const ragas = await this.$store.dispatch('okf/ragasListRuns', {
        repoId: this.repo.repo_id,
        kind: 'ragas_suite'
      });
      this.savedRagasSuites = ragas.ok ? ragas.runs : [];
    },
    /** 1-8f: rename a saved suite (inline in the Saved-suites table). */
    async onRenameSuite(suite, value) {
      const name = String(value || '').trim();
      if (!name || name === (suite.name || '') || this.busy !== null) return;
      this.busy = 'suite-edit';
      this.error = '';
      const res = await this.$store.dispatch('okf/headSuiteRename', {
        repoId: this.repo.repo_id,
        suiteKey: suite._key,
        name
      });
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.suiteRename', 'Could not rename the suite');
        return;
      }
      // Adopt the returned doc and refresh the saved list (order can shift
      // when the name changes — keep it simple and re-read).
      const saved = this.savedSuites.find((s) => s._key === suite._key);
      if (saved) saved.name = res.result.name;
    },
    /** 1-8g: delete a saved suite (and its run docs) from the list. The
     * currently-loaded suite may be deleted too — the local copy clears. */
    /** 1-8g-t: the × only ARMS the confirmation — the delete fires solely
     * from the dialog's Confirm button. */
    onDeleteSuite(s) {
      if (this.busy !== null || !s) return;
      this.deleteConfirm = s;
    },
    async onDeleteSuiteConfirm(action) {
      const s = this.deleteConfirm;
      if (action !== 'confirm' || !s) {
        this.deleteConfirm = null;
        return;
      }
      if (this.busy !== null) return;
      this.busy = 'suite-delete';
      this.error = '';
      // Story 8-6: the integrated list deletes through the kind's own action.
      const res = s.__ragas
        ? await this.$store.dispatch('okf/ragasDelete', {
            repoId: this.repo.repo_id,
            suiteKey: s._key
          })
        : await this.$store.dispatch('okf/headSuiteDelete', {
            repoId: this.repo.repo_id,
            suiteKey: s._key
          });
      this.busy = null;
      this.deleteConfirm = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.suiteDelete', 'Could not delete the suite');
        return;
      }
      if (s.__ragas) this.savedRagasSuites = this.savedRagasSuites.filter((x) => x._key !== s._key);
      this.savedSuites = this.savedSuites.filter((x) => x._key !== s._key);
      if (this.suite && this.suite.suite_key === s._key) {
        this.suite = null;
        this.lastRunSummary = null;
        this.lastRunPairing = null; // #2276: the verdict fields follow the summary
        this.lastRunSuiteKey = null;
      }
    },
    /** Story 8-6: load a RAGAS suite from the integrated saved list —
     * switch to the Benchmarks tab and hand the key to the panel. */
    onLoadRagasSuite(s) {
      this.tab = 'ragas';
      if (this.$refs.ragasPanel) this.$refs.ragasPanel.loadSuite(s._key);
    },
    /** 1-8g: the click-test — run THIS row's query against the live corpus
     * (embed → top-K → the pipeline's reranker → coverage verdict). The
     * server persists the probe on every matching row; the local copy is
     * patched from the response. */
    async onProbeRow(row) {
      if (this.busy !== null || !row || !this.suite) return;
      this.busy = 'probe';
      this.error = '';
      const res = await this.$store.dispatch('okf/headSuiteProbe', {
        repoId: this.repo.repo_id,
        suiteKey: this.suite.suite_key,
        query: row.query
      });
      this.busy = null;
      if (!res || !res.ok) {
        this.error = (res && res.message) || this.translate('okf.testingLab.error.probe', 'Corpus test failed');
        return;
      }
      const probe = {
        at: res.result.at,
        docs: res.result.docs,
        top_score: res.result.top_score,
        verdict: res.result.verdict,
        note: res.result.note
      };
      for (const arr of [this.suite.payload.positive, this.suite.payload.negative]) {
        for (const r of arr || []) {
          if (r && r.query === row.query) r.lastProbe = probe;
        }
      }
      // 1-8g: popup the summary panel with ALL statistics for this query.
      this.probePanel = res.result;
      this.$nextTick(() => {
        const el = this.$refs.probePanel;
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    },
    /** 1-8g: hover text for a probe chip — score + doc count + when. */
    probeTip(p) {
      const score = p.top_score != null ? `top=${p.top_score}` : 'no score';
      return `${score} · ${p.docs} docs · ${p.at || ''}${p.note ? ' · ' + p.note : ''}`;
    },
    /** 1-8f: load a saved suite back into the Lab — its rows become the
     * editable current suite (flip kinds, remove rows, re-run). */
    async onLoadSuite(suiteKey) {
      // STALE-ANSWER GUARD: this changes the SUBJECT every in-flight suiteEpoch read
      // is about, so their late answers must be discarded on return.
      this.suiteEpoch += 1;
      // No busy guard — see onExplainClaim. This is a plain GET that
      // REPLACES this.suite wholesale, so dropping it was the worst case of
      // the four: the pane kept rendering the PREVIOUSLY loaded suite's rows
      // (and the Outcome/Corpus columns stayed as dashes because the
      // loadLatestRunForSuite below never ran), which is indistinguishable
      // from "this suite has no runs yet". It also had no spinner at all —
      // busy==='suite-load' had no template binding anywhere.
      this.error = '';
      this.suiteLoading = true;
      const res = await this.$store.dispatch('okf/headSuiteGet', { repoId: this.repo.repo_id, suiteKey });
      this.suiteLoading = false;
      if (!res || !res.ok || !res.result) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.suiteLoad', 'Could not load the suite');
        return;
      }
      this.adoptSuite(res.result);
      // 1-8g-v: loading a suite ADOPTS its latest completed run — a run
      // that timed out at the gateway (or predates the session) still
      // fills the Outcome/Corpus columns instead of reading as dashes.
      await this.loadLatestRunForSuite(suiteKey);
    },
    /** 1-8f: flip a row's kind (positive ↔ negative) — THE mislabel fix.
     * The server searches both arrays (a mislabeled row sits in the wrong
     * one) and returns the updated suite, which becomes the new local copy. */
    async onFlipRow(row) {
      if (this.busy !== null || !this.suite) return;
      this.busy = 'suite-edit';
      this.error = '';
      const res = await this.$store.dispatch('okf/headSuiteUpdateRows', {
        repoId: this.repo.repo_id,
        suiteKey: this.suite.suite_key,
        payload: {
          updates: [
            {
              match: { query: row.query, kind: row.kind },
              set: { kind: row.kind === 'positive' ? 'negative' : 'positive' }
            }
          ]
        }
      });
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.suiteUpdate', 'Could not update the suite');
        return;
      }
      this.suite = res.result;
    },
    /** 1-8g-s: apply an advisor row action — flip a corpus-grounded
     * negative to positive through the normal row endpoint. The action
     * leaves the recommendation list on success. */
    async onAdvisorFlip(ra) {
      if (this.busy !== null || !this.suite) return;
      this.busy = 'suite-edit';
      this.error = '';
      const res = await this.$store.dispatch('okf/headSuiteUpdateRows', {
        repoId: this.repo.repo_id,
        suiteKey: this.suite.suite_key,
        payload: { updates: [{ match: { query: ra.query, kind: 'negative' }, set: { kind: 'positive' } }] }
      });
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.suiteUpdate', 'Could not update the suite');
        return;
      }
      this.suite = res.result;
      this.advisor = {
        ...this.advisor,
        row_actions: this.advisorRowActions.filter((x) => x.query !== ra.query)
      };
    },
    /** 1-8f: remove a row from the suite entirely. */
    async onDeleteRow(row) {
      if (this.busy !== null || !this.suite) return;
      this.busy = 'suite-edit';
      this.error = '';
      const res = await this.$store.dispatch('okf/headSuiteUpdateRows', {
        repoId: this.repo.repo_id,
        suiteKey: this.suite.suite_key,
        payload: { removes: [{ query: row.query, kind: row.kind }] }
      });
      this.busy = null;
      if (!res || !res.ok) {
        this.error =
          (res && res.message) || this.translate('okf.testingLab.error.suiteUpdate', 'Could not update the suite');
        return;
      }
      this.suite = res.result;
    },
    onDialogAction(key) {
      if (key === 'close') this.$emit('close');
      if (key === 'unpublish') this.$emit('request-unpublish', this.repo);
    }
  }
};
</script>

<style scoped>
/* Story 8-6 — the integrated saved-suites list's RAGAS differentiation. */
.okf-headtest__suite-kind {
  margin-right: 6px;
}
.okf-headtest__ragas-name {
  font-size: 13px;
}
.okf-headtest__repo-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-sm);
  margin: 0 0 var(--space-md);
}
.okf-headtest__meta-inline {
  display: inline-flex;
  gap: var(--space-xs);
  align-items: center;
  /* #3176 — the cluster wraps its pills onto further lines instead of
     overflowing: the wrapping repo line bounds the cluster's PLACEMENT,
     not its size, and uncontained nowrap pills made its minimum the sum
     of all of them. inline-flex stays (the cluster rides a text line). */
  flex-wrap: wrap;
}
.okf-headtest__tabs {
  min-height: 320px;
}
.okf-headtest__pane {
  padding-top: var(--space-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.okf-headtest__field {
  display: flex;
  align-items: baseline;
  gap: var(--space-sm);
}
.okf-headtest__field-label {
  min-width: 90px;
  font-weight: 600;
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-headtest__chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
}
.okf-headtest__head-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-md);
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-headtest__stale-note {
  width: 100%;
  color: var(--warning);
}
.okf-headtest__pane-actions {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}
.okf-headtest__query-row {
  display: flex;
  gap: var(--space-sm);
}
.okf-headtest__query-input {
  flex: 1;
}
.okf-headtest__adversarial {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-headtest__verdict {
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-sm);
  font-weight: 600;
  font-size: var(--text-sm);
}
.okf-headtest__verdict--pass {
  background: color-mix(in oklab, var(--success) 14%, transparent);
  color: var(--success);
}
.okf-headtest__verdict--fail {
  background: color-mix(in oklab, var(--danger) 14%, transparent);
  color: var(--danger);
}
.okf-headtest__scores {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.okf-headtest__scores th {
  text-align: left;
  color: var(--muted);
  font-weight: 600;
  padding: var(--space-xs) var(--space-sm);
  border-bottom: 1px solid var(--border);
}
.okf-headtest__scores td {
  padding: var(--space-xs) var(--space-sm);
  border-bottom: 1px solid var(--border);
}
.okf-headtest__row-under-test {
  background: color-mix(in oklab, var(--accent) 8%, transparent);
}
/* 1-8f: per-row edit controls (flip kind / remove row). */
.okf-headtest__file-label {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.okf-headtest__file-label input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}
.okf-headtest__name-input {
  flex: 1 1 240px;
  min-width: 200px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--fg);
  border-radius: var(--radius-sm, 4px);
  padding: var(--space-xs, 2px) var(--space-xs);
  font-size: var(--text-sm);
}
.okf-headtest__name-input--compact {
  min-width: 140px;
  width: 160px;
}
.okf-headtest__row-actions {
  white-space: nowrap;
}
.okf-headtest__row-btn {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--muted);
  border-radius: var(--radius-sm, 4px);
  min-width: var(--space-lg);
  padding: 0 var(--space-xs);
  margin-left: var(--space-xs, 2px);
  cursor: pointer;
  font-size: var(--text-sm);
  line-height: 1.4;
}
.okf-headtest__row-btn:hover:not(:disabled) {
  color: var(--fg);
  border-color: var(--fg);
}
.okf-headtest__row-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.okf-headtest__row-btn--danger:hover:not(:disabled) {
  color: var(--danger);
  border-color: var(--danger);
}
.okf-headtest__under-mark {
  color: var(--accent);
  margin-left: var(--space-xs);
}
.okf-headtest__bar {
  display: inline-block;
  width: 90px;
  height: 6px;
  border-radius: 3px;
  background: var(--bg);
  margin-right: var(--space-xs);
  vertical-align: middle;
  overflow: hidden;
}
.okf-headtest__bar span {
  display: block;
  height: 100%;
  background: var(--accent);
}
.okf-headtest__embedded,
.okf-headtest__provenance {
  font-size: var(--text-sm);
  color: var(--muted);
  margin: 0;
}
.okf-headtest__claim-why {
  margin-left: var(--space-xs);
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-headtest__gate {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-xs) var(--space-sm);
  font-size: var(--text-sm);
  background: var(--bg);
  border-radius: var(--radius-sm);
}
.okf-headtest__gate-title {
  font-weight: 600;
  color: var(--muted);
}
.okf-headtest__gate-check {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
}
.okf-headtest__gate-name {
  color: var(--muted);
}
.okf-headtest__teach {
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}
.okf-headtest__teach-title {
  display: block;
  font-weight: 600;
  margin-bottom: var(--space-xs);
}
.okf-headtest__teach-text {
  margin: 0;
}
.okf-headtest__teach--veto {
  background: color-mix(in oklab, var(--warning) 14%, transparent);
  color: var(--warning);
}
.okf-headtest__teach--floor {
  background: color-mix(in oklab, var(--info) 14%, transparent);
  color: var(--info);
}
.okf-headtest__suite-title {
  margin: var(--space-sm) 0 0;
  font-size: var(--text-sm);
  font-weight: 600;
}
/* 1-8g — the click-test summary panel (all statistics for one query). */
.okf-headtest__probe-panel {
  margin: var(--space-sm) 0;
  padding: var(--space-sm);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--surface);
}
.okf-headtest__probe-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
}
.okf-headtest__probe-query {
  margin: var(--space-xs) 0;
  word-break: break-word;
}
.okf-headtest__probe-query code {
  font-size: var(--text-sm);
}
.okf-headtest__probe-meta {
  display: block;
  margin-top: var(--space-xs);
  color: var(--muted);
  font-size: var(--text-xs);
}
.okf-headtest__probe-legs {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-md);
  margin: var(--space-xs) 0;
}
.okf-headtest__probe-leg {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  font-size: var(--text-sm);
  /* #3176 — the chips are nowrap (ds-pill) and the claim chip's label is
     free text: the leg wraps its chip onto its own line (the legs
     container already wraps the two legs) instead of pushing the chip
     past the dialog. */
  flex-wrap: wrap;
}
.okf-headtest__probe-reason {
  margin: var(--space-xs) 0;
  font-size: var(--text-sm);
  color: var(--muted-soft);
}
.okf-headtest__probe-files {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs);
  margin: var(--space-xs) 0;
  font-size: var(--text-sm);
}
.okf-headtest__probe-preview {
  max-width: 30rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted-soft);
  font-size: var(--text-xs);
}
.okf-headtest__summary {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-md);
  font-size: var(--text-sm);
  padding: var(--space-sm);
  background: var(--bg);
  border-radius: var(--radius-sm);
}
.okf-headtest__steal {
  color: var(--danger);
}
/* #2061 phase 1d (E-3) — the pair-level matrix. It sits BESIDE the pass
   rate, not in place of it: the aggregate hides the pairs, and a pair
   names the fix. */
.okf-headtest__confusion {
  margin-top: var(--space-sm);
  padding: var(--space-sm);
  background: var(--bg);
  border-radius: var(--radius-sm);
}
.okf-headtest__confusion-title {
  margin: 0 0 var(--space-xs);
  font-size: var(--text-sm);
  font-weight: 600;
}
.okf-headtest__confusion-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.okf-headtest__confusion-table th,
.okf-headtest__confusion-table td {
  padding: var(--space-xs);
  text-align: left;
  border-bottom: 1px solid var(--border);
}
.okf-headtest__confusion-total {
  color: var(--muted);
  font-weight: 400;
}
.okf-headtest__confusion-cell--wrong {
  color: var(--danger);
  font-weight: 600;
}
.okf-headtest__confusion-accuracy {
  margin: var(--space-xs) 0 0;
  font-size: var(--text-sm);
}
.okf-headtest__confusion-unresolved {
  color: var(--muted);
  font-style: italic;
}
/* #2061 — the run that does not stand for production says so, loudly,
   instead of letting a Lab verdict be read as a production verdict. */
.okf-headtest__parity {
  margin-top: var(--space-sm);
  padding: var(--space-sm);
  border-radius: var(--radius-sm);
  background: color-mix(in oklab, var(--danger) 10%, transparent);
  color: var(--danger);
  font-size: var(--text-sm);
}
.okf-headtest__parity ul {
  margin: var(--space-xs) 0 0;
  padding-left: var(--space-md);
}
.okf-headtest__muted {
  color: var(--muted);
}
.okf-headtest__counts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-sm);
  align-items: flex-end;
}
.okf-headtest__count {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.okf-headtest__count-label {
  font-size: var(--text-xs);
  color: var(--muted);
}
.okf-headtest__count-input {
  width: 76px;
}
.okf-headtest__counts-hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--muted);
}
/* 1-8c: the claim-side teach panel + the suites batch-advice panel —
   neutral surface so the verdict banner keeps the pass/fail color. */
.okf-headtest__suggestion {
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-sm);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.okf-headtest__add-chip {
  cursor: pointer;
}
/* #2337 WI-6 — the measured recovers/silences badge sits inside the tag,
   visually secondary to the tag name itself */
.okf-headtest__chip-impact {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 600;
  opacity: 0.85;
}
.okf-headtest__failing {
  margin: 0;
  padding-left: var(--space-md);
  font-size: var(--text-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-headtest__failing li {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
}
/* #2338 WI-7 — the six-class failure cards: one quiet surface per
   measured class; the evidence list inherits the failing-list rhythm. */
.okf-headtest__classes {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.okf-headtest__class-card {
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-sm);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-headtest__class-head {
  margin: 0;
  font-size: var(--text-sm);
}
.okf-headtest__class-action {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-headtest__class-histogram {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--muted);
}
.okf-headtest__class-evidence {
  margin: 0;
  padding-left: var(--space-md);
  font-size: var(--text-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
/* 1-8d: the guardrail's rejected proposals — muted, non-interactive
   chips; the reason rides on the title attribute. */
.okf-headtest__rejected {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-headtest__rejected-chip {
  opacity: 0.55;
  cursor: default;
}
/* 1-8f: the rejection reason rides INLINE (naming the offending own tag)
   — buried tooltips read as a wall of unexplained ✕ (David, 2026-10-09). */
.okf-headtest__rejected-reason {
  font-weight: 400;
  text-transform: none;
  letter-spacing: 0;
}
/* 1-8d: the removal chips — the inverse affordance (danger variant,
   clickable like the add chips). */
.okf-headtest__removals {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-headtest__remove-chip {
  cursor: pointer;
}
.okf-headtest__blocked-title {
  margin: var(--space-xs) 0 0;
  font-weight: 600;
}
.okf-headtest__positive-fail {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
/* 1-8d: the positive-regression tripwire — red tint, one clear exit
   (the Revert panel). */
.okf-headtest__tripwire {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-sm);
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  font-weight: 600;
  background: color-mix(in oklab, var(--danger) 14%, transparent);
  color: var(--danger);
}
.okf-headtest__stale-suite {
  font-size: var(--text-xs);
  color: var(--warning);
}
/* #2628/#2663 — the readOnly hint lines + the suites-pane handoff: the
   suiteForbiddenStale pattern — block, warning-red, wrapping inside the
   pane (never a sliver, never muted gray). */
.okf-headtest__ro-hint,
.okf-headtest__ro-handoff {
  display: block;
  font-size: var(--text-xs);
  color: var(--danger);
  overflow-wrap: anywhere;
}
/* 1-8d: the Revert-tags panel — same neutral surface as the advice
   panels; the highlight ring marks the tripwire's jump target. */
.okf-headtest__revert {
  padding: var(--space-sm) var(--space-md);
  border-radius: var(--radius-sm);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.okf-headtest__revert--highlight {
  outline: 2px solid var(--accent);
}
.okf-headtest__revert-list {
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: var(--text-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-headtest__revert-list li {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-sm);
}
.okf-headtest__revert-actor {
  color: var(--muted);
}
.okf-headtest__add-query {
  display: flex;
  gap: var(--space-sm);
  align-items: center;
}
.okf-headtest__kind-select {
  width: 180px;
}
.okf-headtest__empty,
.okf-headtest__empty-pane {
  color: var(--muted);
  font-size: var(--text-sm);
}
.okf-headtest__busy {
  align-self: flex-start;
}
/* 1-8g-x: the run progress bar. Full width under the spinner so a 100+100 run
   shows a real, advancing count instead of an unexplained pause. */
.okf-headtest__run-progress {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  width: 100%;
  padding: var(--space-xs) 0;
}
.okf-headtest__run-progress-label {
  color: var(--muted);
  font-size: var(--text-xs);
}
.okf-headtest__error {
  color: var(--danger);
  font-size: var(--text-sm);
  margin: 0;
}
/* #2276: the help affordance row + the persistent outcome band. */
.okf-headtest__labhead {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  margin: var(--space-xs) 0;
}
.okf-headtest__outcome {
  border: 1px solid var(--border);
  border-left: 4px solid var(--warning);
  border-radius: var(--radius-sm, 4px);
  padding: var(--space-sm) var(--space-md);
  margin: var(--space-xs) 0 var(--space-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
}
.okf-headtest__outcome--danger {
  border-left-color: var(--danger);
}
.okf-headtest__outcome--info {
  border-left-color: var(--info, var(--accent));
}
.okf-headtest__outcome-line {
  font-size: var(--text-sm);
  line-height: 1.45;
}
.okf-headtest__outcome-line strong {
  margin-right: var(--space-xs);
}
.okf-headtest__verdict-fields {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  margin-top: var(--space-xs);
}
</style>
