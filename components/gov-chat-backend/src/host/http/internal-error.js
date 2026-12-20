'use strict';

/**
 * The 500 fallback every router's catch answers once its typed arms are
 * exhausted: one fixed sentence. The raw text is already in the catch's own
 * log line (the operator's diagnostic) and never reaches the client.
 *
 * @param {Object} res - The response.
 * @returns {void}
 */
function respondInternalError(res) {
  res.status(500).json({ message: 'Internal server error' });
}

module.exports = { respondInternalError };
