const { test, expect } = require('@playwright/test');
const {
  loginViaUI,
  navigateToChatbot,
  sendMessage,
  waitForBotResponse,
  getLastBotMessage,
  readStreamingState,
  lastBotGroundingStatusOf,
  NOT_READABLE,
  LOGIN_BUDGET_TIMEOUT_MS,
  ANSWER_BUDGET_MS
} = require('../helpers/chatbot');

// The question the seed corpus cannot answer: the WHO air quality
// guidelines are not in any ingested document, so only the agent's
// web_search can source the answer. The claim under test is the REAL
// chain — the page drives the app's own endpoints; nothing on the wire
// is scripted (no page.route anywhere in this file).
const QUESTION = 'What are the WHO air quality guidelines for PM2.5?';

// A real agentic turn (retrieval, the SearXNG search, the PII scan on the
// results, LLM generation over both) waits on a possibly loaded shared
// venue — the wait is the shared ANSWER_BUDGET_MS (sized in helpers/chatbot.js to cover the agent's MODEL_LLM_TIMEOUT_SECONDS bound); an
// expiry is the failure, never a tolerance.

test.describe('Chatbot — a real answer cites the web through the real agent chain', () => {
  // The agent capability carries NO skip here: this spec ships with the
  // venue configuration that runs it. A venue without the agent answers
  // from the corpus, no WEB badge renders, and the group REDS — the
  // honest signal that the venue's premise is absent, never a skip that
  // hides it.
  test.describe.configure({ timeout: LOGIN_BUDGET_TIMEOUT_MS });

  test('the answer answers from the web and at least one source card carries the WEB badge', async ({ page }) => {
    // The login's worst-case budgets (loginViaUI's two attempts) and the
    // answer's own wait compose under one ceiling.
    test.setTimeout(LOGIN_BUDGET_TIMEOUT_MS + ANSWER_BUDGET_MS);

    await loginViaUI(page);
    await navigateToChatbot(page);

    await sendMessage(page, QUESTION);
    await waitForBotResponse(page, { timeout: ANSWER_BUDGET_MS });

    // The turn produced content — the raw answer travels in the failure
    // message so an empty or degraded answer stays visible.
    const answer = await getLastBotMessage(page);
    expect(answer, `the agent produced an answer (raw answer: ${JSON.stringify(answer)})`).not.toBe('');

    // The VERDICT premise comes first: the turn's grounding_status, read
    // from the metadata frame, asserted exact before anything else about
    // the sources section (#3054). The card list's DEFAULT state follows
    // this verdict, not this spec's guess about the corpus (#2366: the
    // store opens the basis of every answer whose grounding_status is not
    // 'ungrounded'). The question is unanswerable from the corpus, but
    // the agent's evidence pool is POOL-WIDE — retrieval rows AND SearXNG
    // rows are citable evidence, so a web-only-sourced answer is verdicted
    // `grounded` by design and its panel opens (operator ruling:
    // spec-side). The premise is the verdict itself: read it, assert it,
    // and never assume which verdict this venue records.
    const read = await page.evaluate(readStreamingState);
    const groundingStatus = lastBotGroundingStatusOf(read);
    expect(
      ['grounded', 'unverified', 'ungrounded'],
      `the turn carries a tri-state grounding verdict (observed: ${
        groundingStatus === NOT_READABLE ? 'NOT_READABLE (broken store contract)' : JSON.stringify(groundingStatus)
      })`
    ).toContain(groundingStatus);

    // The turn served citations: the sources section renders. A turn that
    // served none (a legitimate `unverified` verdict rides no sources)
    // cannot carry the WEB badge this spec exists for — it reds HERE,
    // naming the verdict it read, instead of a causeless 45 s timeout.
    await expect(
      page.locator('[data-testid="answer-sources"]'),
      `the turn served citations to read (verdict: ${groundingStatus})`
    ).toBeVisible({
      timeout: 45000
    });

    const toggle = page.locator('[data-testid="answer-sources-toggle"]');
    await expect(toggle, `the sources panel follows the recorded verdict (${groundingStatus})`).toHaveAttribute(
      'aria-expanded',
      groundingStatus === 'ungrounded' ? 'false' : 'true'
    );
    if (groundingStatus === 'ungrounded') {
      // The user's door: an ungrounded answer keeps its rows collapsed,
      // and this spec opens them through the app's own toggle before
      // reading the cards.
      await toggle.click();
    }

    // At least one projected source card renders. The card set is
    // handle-resolved; the count is not pinned to one — the agent may cite
    // corpus documents beside the web rows, and SearXNG's engines vary per
    // run, so the URLs and page titles are never asserted.
    const cards = page.locator('[data-testid^="answer-source-card-"]');
    await expect(cards.first(), 'at least one source card renders').toBeVisible({ timeout: 15000 });

    // The card carries its source KIND in the handle
    // (answer-source-card-<kind>-<i>): the kind is the declared handle —
    // the rendered badge copy ('WEB') is design text, never a locator (#2826).
    const webCards = page.locator('[data-testid^="answer-source-card-web-"]');
    await expect(webCards.first(), 'a source card renders with the web-kind handle').toBeVisible({
      timeout: 15000
    });
  });
});
