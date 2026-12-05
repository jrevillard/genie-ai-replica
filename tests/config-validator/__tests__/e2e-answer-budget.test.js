'use strict';

const fs = require('fs');
const path = require('path');

const { stripJsComments } = require('../validators/js-files');
const { stripCommentLines } = require('../validators/parse-env-template');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const CHATBOT_HELPER = path.join(ROOT, 'tests/e2e/helpers/chatbot.js');
const AGENT_CONFIG = path.join(ROOT, 'components/agent-service/noagent/config.py');

// The e2e chat specs' answer wait must never expire before a run that is
// still inside its own bounds (#2181): the WHY and the stage list live at
// the constant (tests/e2e/helpers/chatbot.js), which names this gate back.
// This file owns only the machinery: the stage margin floor and the two
// shaped parses. The gate ties the two shipped defaults — move one number
// without the other and the config:validate stage fails.
//
// The stage margin the gate demands is the constant's own comment
// arithmetic: today, 240 s covers the 180 s model budget plus 60 s of
// stages and render. It is a FLOOR on the margin, not a derivation — a
// deployment that grows the model budget must grow the e2e budget to
// model + 60 s or more, or lower the model budget.
const STAGE_MARGIN_MS = 60000;

// Both reads are shaped parses of the LIVE sources, not copies of the
// numbers: the gate fails when either declaration moves or renames (a
// vacuous pass would leave the relation unchecked — the exact defect this
// gate exists to close). Python comments are stripped first: a commented-out
// statement reads nothing.
const ANSWER_BUDGET_RE = /const ANSWER_BUDGET_MS = (\d+);/;
const MODEL_TIMEOUT_RE = /_env_float\(\s*\w+,\s*"MODEL_LLM_TIMEOUT_SECONDS",\s*([\d.]+)\s*\)/;

/**
 * Read one numeric declaration out of a stripped source, failing loudly —
 * never vacuously — when the declaration the gate watches is gone.
 *
 * @param {string} source - The comment-stripped file content
 * @param {RegExp} re - The shaped parse (first capture group = the number)
 * @param {string} failMsg - The parse-failure message (names file + remedy)
 * @returns {number} The parsed value
 */
function extractNumber(source, re, failMsg) {
  const match = source.match(re);
  if (!match) {
    throw new Error(failMsg);
  }
  return Number(match[1]);
}

describe('e2e answer budget vs agent model budget (#2315)', () => {
  let answerBudgetMs;
  let modelTimeoutSeconds;

  beforeAll(() => {
    const helperSource = stripJsComments(fs.readFileSync(CHATBOT_HELPER, 'utf8'));
    answerBudgetMs = extractNumber(
      helperSource,
      ANSWER_BUDGET_RE,
      'Cannot find "const ANSWER_BUDGET_MS = <ms>" in tests/e2e/helpers/chatbot.js — ' +
        'the gate watches the live constant; update the parse in ' +
        __filename +
        ' if the declaration moved.'
    );

    const configSource = stripCommentLines(fs.readFileSync(AGENT_CONFIG, 'utf8'));
    modelTimeoutSeconds = extractNumber(
      configSource,
      MODEL_TIMEOUT_RE,
      'Cannot find the MODEL_LLM_TIMEOUT_SECONDS default ' +
        '(_env_float(..., "MODEL_LLM_TIMEOUT_SECONDS", <seconds>)) in ' +
        'components/agent-service/noagent/config.py — the gate watches the live ' +
        'default; update the parse in ' +
        __filename +
        ' if the read moved.'
    );
  });

  test('the e2e answer budget covers the agent model budget plus the stage margin', () => {
    const requiredMs = modelTimeoutSeconds * 1000 + STAGE_MARGIN_MS;
    // A hand-built failure, not a bare matcher: the fixer needs both numbers,
    // both files and the direction of the move in one read.
    if (answerBudgetMs < requiredMs) {
      throw new Error(
        'ANSWER_BUDGET_MS (' +
          answerBudgetMs +
          ' ms in tests/e2e/helpers/chatbot.js) ' +
          'no longer covers the agent model budget MODEL_LLM_TIMEOUT_SECONDS ' +
          '(' +
          modelTimeoutSeconds +
          ' s in components/agent-service/noagent/config.py) ' +
          '+ ' +
          STAGE_MARGIN_MS +
          ' ms stage margin — the client gives up first on a busy venue (#2181). ' +
          'Raise ANSWER_BUDGET_MS to at least ' +
          requiredMs +
          ', or lower the agent model budget.'
      );
    }
  });
});
