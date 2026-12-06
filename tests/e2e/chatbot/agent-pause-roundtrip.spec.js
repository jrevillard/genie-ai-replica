const { test, expect } = require('@playwright/test');
const {
  loginViaUI,
  navigateToChatbot,
  LOGIN_BUDGET_TIMEOUT_MS,
  ANSWER_BUDGET_MS,
  sendMessage,
  sendMessageWithPlan,
  waitForAgentPause,
  clickAgentPauseOption,
  waitForBotResponse,
  getLastBotMessage,
  AGENT_PAUSE_CARD
} = require('../helpers/chatbot');
const { SESSION_MINT_TIMEOUT_MS } = require('../helpers/auth');
const {
  skipUnlessVenue,
  agentBranchReady,
  agentBranchMissingReason,
  AGENT_PROBE_BUDGET_MS
} = require('../helpers/venue-profile');

// ── what this spec proves ────────────────────────────────────────────────
//
// The pause round trip over the REAL stack, E2E mocks NOTHING (operator
// ruling 2026-11-27): the errand pipeline pauses on the real mock-scheduler
// upstream, the pause card renders on the web client, the decision POSTs to
// the BFF's decision endpoint, and the resumed run books, reads the
// appointment back and delivers the confirm step's verdict. The mock
// scheduler IS the real upstream — provisioned on the venue, never stubbed.
// No route interception, no fulfillment (real-rag-citation.spec.js's
// posture); the plan leg rides the outgoing request body only.
//
// ── the venue provisioning recipe (the precondition, all of it) ──────────
//
// The spec runs ONLY on a venue provisioned for it — the skip hook reads
// the agentic branch's presence (venue-profile's agentBranchReady); the
// rest of the posture has no read-only surface, so these checks are the
// OPERATOR's before the run (a venue that skips one fails this spec
// honestly at the run itself, never silently):
//
//   1. The stack builds FROM THE BRANCH CARRYING THE PAUSE PATH — backend,
//      frontend and agent-service (the pause frame, the decision endpoint
//      and the errand pipeline are unmerged; a main-built image answers
//      every question from the legacy relay).
//   2. `.env` carries the posture:
//          AGENT_ENABLED=1
//          AGENT_PAUSE_SECRET=<non-empty — the continuation's signing key>
//          AGENT_MCP_SERVER_SCHEDULER_URL=http://mock-scheduler:8090/mcp
//   3. The agent tier is up: `docker compose --profile agent up -d`
//      (agent-service + mock-scheduler; the catalog mounts read-only at
//      /app/config/tool-catalog.json and declares list_slots,
//      get_appointment, book_slot — book_slot requires_approval, the pause
//      path's declared input).
//   4. The model behind the agent's endpoint answers: the find step needs a
//      REAL model to call list_slots for the pinned date and emit ONLY the
//      JSON array of slot ids. A marginal model fails the spec HONESTLY
//      (find refuses an unparseable or empty reply as a step failure) —
//      that outcome is recorded, never retried.
//   5. The mock's calendar is IN-MEMORY: seed_slots() seeds 2026-12-01
//      (s1–s6) and 2026-12-02 (s7, s8) at the mock's start, and list_slots
//      offers OPEN slots only (a booked one leaves the list until a
//      cancellation frees it). The spec resets the calendar ITSELF in the
//      group's second beforeAll (POST /reset — the reset door, item 6), so
//      consecutive runs start from the known calendar without a restart;
//      a restart is no longer the reset path. Only a dead reset door — a
//      non-200, an off-contract summary, a missing E2E_MOCK_SCHEDULER_URL —
//      lands the honest red at setup, never a stale-calendar run.
//
//   6. The reset door is reachable FROM THE RUNNER: export
//      E2E_MOCK_SCHEDULER_URL=<origin of the venue's mock-scheduler>.
//      Compose: the service publishes NO host port — tunnel to the
//      container's 8090 (e.g. a socat/ssh forward into genieai_network).
//      k8s venue: the chart ships NO mock-scheduler — the venue carries
//      the server the OPERATOR deployed (this campaign venue: a manual
//      Service `mock-scheduler` in genieai, outside the HelmRelease);
//      port-forward THAT Service (`kubectl port-forward -n genieai
//      svc/mock-scheduler 18090:<service-port>` where it exists) then
//      E2E_MOCK_SCHEDULER_URL=http://127.0.0.1:18090. The endpoint is
//      UNAUTHENTICATED — an ops door on the deployment's own network,
//      never routed at the edge.
//
// ── the pinned question and its date ─────────────────────────────────────
//
// The question is PINNED VERBATIM with an explicit LITERAL date (never a
// relative "today": the venue model must turn the date into list_slots's
// YYYY-MM-DD argument without guessing). The pinned date is 2026-12-01 —
// the near-future day the venue's mock scheduler seeds (the task brief's
// "literal today", 2026-11-28, seeds NO slots: list_slots returns an empty
// calendar and the find step fails by construction, so the seeded day is
// the honest pin). The model's reply order decides which slot id lands in
// option-0 — the spec asserts the id SHAPE the mock's calendar defines,
// never one ordering.

const ERREND_QUESTION =
  'Please book me a demo appointment: find an open slot on 2026-12-01 and book the first one for me.';
const PLAIN_QUESTION = 'What is the capital of France?';

// The pause card's own copy — the en locale's strings, read from
// src/i18n/locales/en.js (chatbot.agentPause.*). The card's TITLE is the
// decision surface's identity; the item label comes from the errand
// pipeline's PauseSpec (components/agent-service/pipelines/errand.py).
const PAUSE_TITLE = 'Your decision is needed';
const PAUSE_ITEM_LABEL = 'book the appointment slot';

// The confirm step's delivery is the pipeline driver's rule: the FINAL
// step's output verbatim (components/agent-service/pipelines/driver.py) —
// for the errand, the confirm step's JSON, whose first key/value pair is
// the settled fact. That prefix is DETERMINISTIC (json.dumps's separators,
// Python's true); the appointment id is not (it names whichever slot the
// model listed first), so the exact assertion stops at the fact.
const CONFIRM_VERDICT_PREFIX = '{"booked": true';

// The reset door (issue #2364): the spec resets the venue's mock-scheduler
// calendar ITSELF, in the group's second beforeAll — the last
// order-dependence gone: consecutive full-suite runs start from the known
// calendar no matter what a previous run booked. The door lives on the
// deployment's own network (the agent's own route to the scheduler), never
// at the edge; the runner names it with E2E_MOCK_SCHEDULER_URL, an http(s)
// ORIGIN — unauthenticated, which is exactly why it stays off the edge.
// The provisioning recipe (item 6 above) owns the reachability spellings.
const RESET_BUDGET_MS = 15000;
// The hook's own bound sits ABOVE the fetch's abort budget so a slow door
// surfaces the NAMED timeout (the abort), never the generic hook expiry.
const RESET_HOOK_BUDGET_MS = RESET_BUDGET_MS + 5000;
const E2E_MOCK_SCHEDULER_URL = 'E2E_MOCK_SCHEDULER_URL';
// The summary POST /reset must answer — the seeded pinned day, computed
// server-side from the state the reset re-seeded.
const RESET_SUMMARY = { date: '2026-12-01', slots: 6 };

// Real model work on a possibly loaded shared venue — an agent run's find
// leg (tool-call turns + the pause mint), the resume leg (execute + confirm
// dispatches through the scheduler) and the negative control's simple run
// each leg gets ONE hard bound — the shared ANSWER_BUDGET_MS (sized in helpers/chatbot.js to cover the agent's MODEL_LLM_TIMEOUT_SECONDS bound).
// An expiry is the failure, never a tolerance.

test.describe('Chatbot — an errand run pauses for the choice and the decision completes the booking', () => {
  // The venue premise runs FIRST: without the agentic branch serving runs,
  // this spec's premise is absent, not broken. The skip hook is the group's
  // first beforeAll, so the guarded setup after it never runs on a venue
  // without the branch.
  test.beforeAll(async () => {
    // The premise's real cost is a browser login (the realm refuses direct
    // grants — the probe mints through the browser, SESSION_MINT_TIMEOUT_MS)
    // PLUS the canary's own simple run (the probe's budget). The hook runs
    // under the PROJECT's timeout otherwise, and a hook cut mid-probe
    // ERRORS the group instead of skipping it.
    test.setTimeout(SESSION_MINT_TIMEOUT_MS + AGENT_PROBE_BUDGET_MS + ANSWER_BUDGET_MS);
    await skipUnlessVenue(test, agentBranchReady, agentBranchMissingReason)();
  });

  // THE RESET (issue #2364): after the branch premise passes, the calendar
  // goes back to the seeded day before the first turn. SETUP, bounded,
  // loud: an unset variable, a non-200 or an off-contract summary is a
  // FAIL naming what was observed — a stale calendar must never ride
  // into the run, and no catch-and-continue exists here.
  test.beforeAll(async () => {
    test.setTimeout(RESET_HOOK_BUDGET_MS);
    const raw = process.env[E2E_MOCK_SCHEDULER_URL];
    if (!raw) {
      throw new Error(
        `${E2E_MOCK_SCHEDULER_URL} is not set — the spec cannot reset the venue's mock-scheduler ` +
          'calendar before the run. The provisioning recipe above names the door: an http(s) ORIGIN ' +
          "the RUNNER can reach (compose: a tunnel to the container's 8090 — the service publishes no " +
          'host port; k8s venue: a port-forward of the Service the operator deployed the mock with).'
      );
    }
    let base;
    try {
      base = new URL(raw);
    } catch {
      throw new Error(
        `${E2E_MOCK_SCHEDULER_URL} is not a URL: ${JSON.stringify(raw)} — the reset door needs an ` +
          'http(s) ORIGIN: scheme, host and port only (the recipe names the spellings).'
      );
    }
    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      throw new Error(`${E2E_MOCK_SCHEDULER_URL} must be an http(s) ORIGIN, got ${base.protocol}`);
    }
    if (base.pathname !== '/') {
      throw new Error(
        `${E2E_MOCK_SCHEDULER_URL} must be an ORIGIN — scheme, host and port only; it carries a path ` +
          `(${base.pathname}), and a door behind a path prefix would reset the wrong surface`
      );
    }
    const res = await fetch(`${base.origin}/reset`, {
      method: 'POST',
      signal: AbortSignal.timeout(RESET_BUDGET_MS)
    });
    if (res.status !== 200) {
      throw new Error(
        `the calendar reset answered HTTP ${res.status} (expected 200) — the run would start on a ` +
          'stale calendar, so it fails here, naming the observed status'
      );
    }
    const rawBody = await res.text();
    let summary;
    try {
      summary = JSON.parse(rawBody);
    } catch {
      throw new Error(
        `the calendar reset answered HTTP 200 with a body that is not JSON (first bytes: ` +
          `${JSON.stringify(rawBody.slice(0, 80))}) — the door answered something other than the ` +
          'seeded summary, and the run fails here naming what was observed'
      );
    }
    expect(summary, `the reset must answer the seeded summary (observed: ${JSON.stringify(summary)})`).toEqual(
      RESET_SUMMARY
    );
  });

  test.describe.configure({ timeout: LOGIN_BUDGET_TIMEOUT_MS });

  test('an errand question pauses, the chosen slot books, the resumed answer confirms', async ({ page }) => {
    // The login's worst case, the plain question, the pause wait and the
    // resumed answer each carry their own bound above; the ceiling
    // composes them with margin.
    test.setTimeout(LOGIN_BUDGET_TIMEOUT_MS + 3 * ANSWER_BUDGET_MS + 120000); // three answer legs + margin

    await loginViaUI(page);
    await navigateToChatbot(page);

    // THE NEGATIVE CONTROL (the plan's one extra assertion, not a second
    // spec): a plain question — no plan leg — runs the simple pipeline and
    // never renders the decision surface. The turn completes first, so the
    // pause frame, had one been coming, has already landed.
    await sendMessage(page, PLAIN_QUESTION);
    await waitForBotResponse(page, { timeout: ANSWER_BUDGET_MS }); // the plain leg
    await expect(page.locator(AGENT_PAUSE_CARD), 'a plain question leaves no pause card behind').toHaveCount(0, {
      timeout: 5000
    });

    // The errand turn: the question pinned above, the plan leg added to the
    // outgoing body by the helper's fetch wrapper. The find step lists the
    // pinned date on the real mock-scheduler; the pause mints over
    // book_slot; the agent_pause frame renders the card.
    await sendMessageWithPlan(page, ERREND_QUESTION, 'errand');
    await waitForAgentPause(page, { timeout: ANSWER_BUDGET_MS }); // the pause leg

    const card = page.locator(AGENT_PAUSE_CARD);
    // The decision surface is the card's own copy: the title the locale
    // ships, the item label the pipeline's PauseSpec declares.
    await expect(card, 'the card carries the decision title').toContainText(PAUSE_TITLE);
    await expect(
      page.locator('[data-testid="agent-pause-item-0"]'),
      'the paused call is named by its label'
    ).toContainText(PAUSE_ITEM_LABEL);
    // The options are the slot ids the find step returned — the mock's
    // calendar shape (s-prefixed ids), whichever order the model listed
    // them in.
    await expect(
      page.locator('[data-testid="agent-pause-option-0"]'),
      'the first option is a slot id from the scheduler calendar'
    ).toHaveText(/^s\d+$/);

    // THE DECISION: option-0, posted to the decision endpoint. The client
    // clears the card on SERVER ACCEPTANCE (the resumed stream's start —
    // never on the tap: a refusal must leave the card for another attempt,
    // the web/mobile acceptance contract); a card still present past this
    // bound means the decision never took.
    await clickAgentPauseOption(page, 0);
    await expect(card, 'the decision dismisses the pause card').toHaveCount(0, { timeout: 5000 });

    // The resumed run: the stored plan + continuation replayed, the pending
    // book_slot dispatched with the chosen slot, the confirm step reading
    // the appointment back — and the delivery is the confirm output's
    // settled fact, verbatim.
    await waitForBotResponse(page, { timeout: ANSWER_BUDGET_MS }); // the resumed-answer leg
    const resumed = await getLastBotMessage(page);
    expect(
      resumed,
      `the resumed answer settles the booking with the confirm step's verdict (raw answer: ${JSON.stringify(resumed)})`
    ).toContain(CONFIRM_VERDICT_PREFIX);
  });
});
