'use strict';

/**
 * The ONE fixed client-facing sentence for the unhandled-fault class
 * (#2988): every 500 fallback on the wire — the routers' `respondInternalError`
 * and the global error middleware's masked arm alike — answers it, so the
 * same fault reads the same regardless of which router served the request.
 */
const INTERNAL_ERROR_MESSAGE = 'Internal server error';

/**
 * The 500 fallback every router's catch answers once its typed arms are
 * exhausted: one fixed sentence. The raw text is already in the catch's own
 * log line (the operator's diagnostic) and never reaches the client.
 *
 * @param {Object} res - The response.
 * @returns {void}
 */
function respondInternalError(res) {
  res.status(500).json({ message: INTERNAL_ERROR_MESSAGE });
}

module.exports = { INTERNAL_ERROR_MESSAGE, respondInternalError };
