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
  botBubbleCount,
  botBubbleTextAt,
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
// The pause's honesty against a NEWER turn (#2743), over the REAL stack —
// E2E mocks NOTHING (operator ruling 2026-11-27): while an errand run is
// paused on its decision card, a plain question asked afterwards completes
// as its own turn, the pause card SURVIVES that newer turn (it stays
// visible and decidable — the pre-fix client deleted the pause state only
// from the LAST message, so a card above the tail went stale and deciding
// it streamed the resumed answer into the newer turn's placeholder), and
// deciding the pause afterwards lands the resumed answer as its OWN new
// bubble below the newer turn, never mixed into it.
//
// The pre-condition recipe (venue posture, AGENT_PAUSE_SECRET, the
// mock-scheduler upstream, the seeded 2026-12-01 calendar and its reset
// door) is the pause round-trip spec's — agent-pause-roundtrip.spec.js,
// items 1–6 — and the pinned question and date are the SAME constants:
// this spec runs the same errand, one turn later in the conversation.

const ERREND_QUESTION =
  'Please book me a demo appointment: find an open slot on 2026-12-01 and book the first one for me.';
const PLAIN_QUESTION = 'What is the capital of France?';

const PAUSE_TITLE = 'Your decision is needed';
const CONFIRM_VERDICT_PREFIX = '{"booked": true';

const RESET_BUDGET_MS = 15000;
const RESET_HOOK_BUDGET_MS = RESET_BUDGET_MS + 5000;
const E2E_MOCK_SCHEDULER_URL = 'E2E_MOCK_SCHEDULER_URL';
const RESET_SUMMARY = { date: '2026-12-01', slots: 6 };

test.describe('Chatbot — a pause survives a newer turn and the resumed answer lands in its own bubble', () => {
  // The venue premise first, exactly as the round-trip spec runs it: no
  // agentic branch serving runs means this spec's premise is absent, not
  // broken.
  test.beforeAll(async () => {
    test.setTimeout(SESSION_MINT_TIMEOUT_MS + AGENT_PROBE_BUDGET_MS + ANSWER_BUDGET_MS);
    await skipUnlessVenue(test, agentBranchReady, agentBranchMissingReason)();
  });

  // The calendar reset — the same door, the same strictness: an unset
  // variable, a non-200 or an off-contract summary is a FAIL naming what
  // was observed (the round-trip spec carries the full provisioning
  // commentary; this block is its contract, byte for byte).
  test.beforeAll(async () => {
    test.setTimeout(RESET_HOOK_BUDGET_MS);
    const raw = process.env[E2E_MOCK_SCHEDULER_URL];
    if (!raw) {
      throw new Error(
        `${E2E_MOCK_SCHEDULER_URL} is not set — the spec cannot reset the venue's mock-scheduler ` +
          'calendar before the run. The round-trip spec (agent-pause-roundtrip.spec.js, item 6) ' +
          'names the door: an http(s) ORIGIN the RUNNER can reach.'
      );
    }
    let base;
    try {
      base = new URL(raw);
    } catch {
      throw new Error(
        `${E2E_MOCK_SCHEDULER_URL} is not a URL: ${JSON.stringify(raw)} — the reset door needs an ` +
          'http(s) ORIGIN: scheme, host and port only.'
      );
    }
    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      throw new Error(`${E2E_MOCK_SCHEDULER_URL} must be an http(s) ORIGIN, got ${base.protocol}`);
    }
    if (base.pathname !== '/') {
      throw new Error(
        `${E2E_MOCK_SCHEDULER_URL} must be an ORIGIN — it carries a path (${base.pathname}), and a ` +
          'door behind a path prefix would reset the wrong surface'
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

  test('a newer plain turn completes under a pending pause; the card stays decidable; the resumed answer is its own bubble', async ({
    page
  }) => {
    // The login's worst case, the pause leg, the newer turn, the resumed
    // answer — each carries its own bound above; the ceiling composes them
    // with margin.
    test.setTimeout(LOGIN_BUDGET_TIMEOUT_MS + 3 * ANSWER_BUDGET_MS + 120000);

    await loginViaUI(page);
    await navigateToChatbot(page);

    // The errand turn mints the pause over book_slot on the real
    // mock-scheduler; the card renders on the paused turn's message.
    await sendMessageWithPlan(page, ERREND_QUESTION, 'errand');
    await waitForAgentPause(page, { timeout: ANSWER_BUDGET_MS }); // the pause leg

    const card = page.locator(AGENT_PAUSE_CARD);
    await expect(card, 'the pause card is up before the newer turn').toContainText(PAUSE_TITLE);

    // THE NEWER TURN: a plain question asked WHILE the pause is pending.
    // It completes as its own turn — the send flow pushes the user message
    // and the bot placeholder and the answer streams in; the pause-holding
    // message is no longer the last one.
    const bubblesBefore = await botBubbleCount(page);
    await sendMessage(page, PLAIN_QUESTION);
    // The newer turn's OWN bubble: without the count the wait can pass on
    // the pause turn's bubble while the new placeholder mounts.
    await waitForBotResponse(page, { timeout: ANSWER_BUDGET_MS, sinceCount: bubblesBefore });
    const newerAnswer = await botBubbleTextAt(page, 0);
    expect(newerAnswer, `the newer turn produced its own answer (observed: ${JSON.stringify(newerAnswer)})`).not.toBe(
      ''
    );

    // THE SURVIVAL: the pause card is still up — visible, titled,
    // decidable — on its own message above the newer turn. The pre-fix
    // client let it go stale here.
    await expect(card, 'the pause card survives the newer turn').toBeVisible();
    await expect(card, 'the surviving card keeps the decision title').toContainText(PAUSE_TITLE);

    // THE DECISION, after the newer turn: the option posts to the decision
    // endpoint; the client clears the card on SERVER ACCEPTANCE (the
    // resumed stream's start).
    await clickAgentPauseOption(page, 0);
    await expect(card, 'the decision dismisses the surviving pause card').toHaveCount(0, { timeout: 5000 });

    // THE RESUMED ANSWER lands as its OWN new bubble BELOW the newer turn:
    // the last bot bubble is the confirm verdict, and the newer turn's
    // bubble — now the second from the end — still carries exactly the
    // answer it served before the decision. The pre-fix client streamed
    // the resumed chunks into the newer turn's placeholder instead.
    await waitForBotResponse(page, { timeout: ANSWER_BUDGET_MS }); // the resumed-answer leg
    const resumed = await getLastBotMessage(page);
    expect(
      resumed,
      `the resumed answer settles the booking with the confirm step's verdict (raw answer: ${JSON.stringify(resumed)})`
    ).toContain(CONFIRM_VERDICT_PREFIX);
    const newerAfterResumption = await botBubbleTextAt(page, 1);
    expect(
      newerAfterResumption,
      `the newer turn's answer is untouched by the resumed stream (observed: ${JSON.stringify(newerAfterResumption)})`
    ).toBe(newerAnswer);
  });
});
