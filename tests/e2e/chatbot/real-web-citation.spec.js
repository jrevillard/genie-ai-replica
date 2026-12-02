const { test, expect } = require('@playwright/test');
const {
  loginViaUI,
  navigateToChatbot,
  sendMessage,
  waitForBotResponse,
  getLastBotMessage,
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
// venue — the wait is the shared ANSWER_BUDGET_MS (bounded; an expiry is
// the failure, never a tolerance), sized to cover the agent's own
// MODEL_LLM_TIMEOUT_SECONDS bound (#2181).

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

    // The metadata frame rode the turn: the sources section renders.
    await expect(page.locator('[data-testid="answer-sources"]'), 'the metadata frame rode the turn').toBeVisible({
      timeout: 45000
    });

    // At least one projected source card renders. The card set is
    // handle-resolved; the count is not pinned to one — the agent may cite
    // corpus documents beside the web rows, and SearXNG's engines vary per
    // run, so the URLs and page titles are never asserted.
    const cards = page.locator('[data-testid^="answer-source-card-"]');
    await expect(cards.first(), 'at least one source card renders').toBeVisible({ timeout: 15000 });

    // The badge is OUR rendering of the entry's source: 'web' marker — the
    // one stable name across runs, asserted on the card the badge lives in.
    await expect(cards.filter({ hasText: 'WEB' }).first(), 'a source card renders under the WEB badge').toBeVisible({
      timeout: 15000
    });
  });
});
