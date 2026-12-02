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
//   5. The mock's calendar is IN-MEMORY and resets on restart: seed_slots()
//      seeds 2026-12-01 (s1, s2) and 2026-12-02 (s3, s4) at the mock's
//      start. A booking an earlier run made persists until that restart —
//      option-0 would then be a booked slot, book_slot refuses
//      SLOT_ALREADY_BOOKED and the confirm step refuses the unsettled
//      booking (honest red). RESTART THE MOCK for a clean calendar before a
//      fresh run.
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

// Real model work on a possibly loaded shared venue — an agent run's find
// leg (tool-call turns + the pause mint), the resume leg (execute + confirm
// dispatches through the scheduler) and the negative control's simple run
// each get ONE hard bound; an expiry is the failure, never a tolerance.
// The bound is the shared ANSWER_BUDGET_MS: the surface's budget must cover
// the agent's own MODEL_LLM_TIMEOUT_SECONDS bound (#2181), on every leg.
const PLAIN_BUDGET_MS = ANSWER_BUDGET_MS;
const PAUSE_BUDGET_MS = ANSWER_BUDGET_MS;
const RESUME_BUDGET_MS = ANSWER_BUDGET_MS;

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

  test.describe.configure({ timeout: LOGIN_BUDGET_TIMEOUT_MS });

  test('an errand question pauses, the chosen slot books, the resumed answer confirms', async ({ page }) => {
    // The login's worst case, the plain question, the pause wait and the
    // resumed answer each carry their own bound above; the ceiling
    // composes them with margin.
    test.setTimeout(LOGIN_BUDGET_TIMEOUT_MS + PLAIN_BUDGET_MS + PAUSE_BUDGET_MS + RESUME_BUDGET_MS + 120000);

    await loginViaUI(page);
    await navigateToChatbot(page);

    // THE NEGATIVE CONTROL (the plan's one extra assertion, not a second
    // spec): a plain question — no plan leg — runs the simple pipeline and
    // never renders the decision surface. The turn completes first, so the
    // pause frame, had one been coming, has already landed.
    await sendMessage(page, PLAIN_QUESTION);
    await waitForBotResponse(page, { timeout: PLAIN_BUDGET_MS });
    await expect(page.locator(AGENT_PAUSE_CARD), 'a plain question leaves no pause card behind').toHaveCount(0, {
      timeout: 5000
    });

    // The errand turn: the question pinned above, the plan leg added to the
    // outgoing body by the helper's fetch wrapper. The find step lists the
    // pinned date on the real mock-scheduler; the pause mints over
    // book_slot; the agent_pause frame renders the card.
    await sendMessageWithPlan(page, ERREND_QUESTION, 'errand');
    await waitForAgentPause(page, { timeout: PAUSE_BUDGET_MS });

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
    await waitForBotResponse(page, { timeout: RESUME_BUDGET_MS });
    const resumed = await getLastBotMessage(page);
    expect(
      resumed,
      `the resumed answer settles the booking with the confirm step's verdict (raw answer: ${JSON.stringify(resumed)})`
    ).toContain(CONFIRM_VERDICT_PREFIX);
  });
});
