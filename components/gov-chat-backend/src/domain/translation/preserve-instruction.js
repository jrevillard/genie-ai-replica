// #2593 — the preserve requirement (David, 2026-12-12): text in a document
// that is NOT in the predominant language is there ON PURPOSE — quoted
// statutes, foreign-language names, terms of art — and must NOT be
// translated. This module is the canonical sentence the prompt-based
// translation shapes compose: it names the source language so the model
// knows which text to translate and which to copy through untouched. One
// home, so the wording cannot drift between the prompt shapes.
function preserveInstruction(sourceLangName) {
  return (
    'Any passage that is not in ' +
    sourceLangName +
    ' is in the text on purpose ' +
    '(quoted statutes, foreign-language names, terms of art). Translate ONLY the ' +
    sourceLangName +
    ' text; copy every passage in another language through ' +
    'verbatim, unchanged, in its original script.'
  );
}

module.exports = { preserveInstruction };
