// The user's question, picked from a request: the explicit field wins when it
// is a non-empty string; otherwise the last user-role message with content,
// then the tail message's content. Pure: the caller passes the logger the
// warning goes to (see sanitizePath for the same shape).

/**
 * @param {Array<{role: string, content: string}>|undefined} messages
 * @param {*} explicit - the caller's userQuestion field, in any shape
 * @param {{warn: Function}} logger - where a dropped non-string value is reported
 * @returns {string} the question, '' when nothing usable was sent
 */
function pickUserText(messages, explicit, logger) {
  if (explicit != null) {
    if (typeof explicit === 'string' && explicit.trim()) {
      return explicit.trim();
    }
    // Reached only for a non-null, non-empty-string explicit: null and
    // undefined never enter this branch.
    logger.warn('pickUserText.ignored_non_string_userQuestion', {
      type: typeof explicit,
      isArray: Array.isArray(explicit)
    });
  }
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const content = m && typeof m.content === 'string' ? m.content.trim() : '';
      if (m && m.role === 'user' && content) return content;
    }
    const tail = messages[messages.length - 1];
    const tailContent = tail && typeof tail.content === 'string' ? tail.content.trim() : '';
    if (tailContent) return tailContent;
  }
  return '';
}

module.exports = { pickUserText };
