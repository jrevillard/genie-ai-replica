'use strict';

const { logger } = require('../shared-lib');
const { parseAgentSeamLine, seamSpoke } = require('./agent-seam-parser');

/**
 * The seam SSE line pump — the consumption idiom the streaming frame writer
 * (agent-frame-writer.js) and the non-streaming JSON consumer
 * (agent-json-result.js) ran hand-copied (#2841): chunk buffering and
 * splitting, the `data: ` filter, the end-of-stream remainder flush, the
 * bounded `seam_parse_error` log and the content-seen fact. Two copies of
 * one truth predicate drifted once (#2732: the JSON consumer lacked the
 * event-less contract the frame writer had); the pump is the one copy.
 *
 * The consumers keep only their terminal handling — what genuinely differs
 * (error frame vs `AgentJsonTurnError`) — supplied through:
 *
 *   - `onEvent(event)` — a validated seam envelope (see
 *     agent-seam-parser.js for the contract);
 *   - `onUsageRecord(record)` — the terminal usage record;
 *   - `shouldStop()` — optional; when truthy the pump stops mid-chunk, and
 *     lines behind the latch are dead input (the JSON consumer's failure
 *     latch: a run_error makes the rest of its chunk — the terminal usage
 *     record included — unreachable). It is expected to be a PERMANENT
 *     latch: once it turns truthy the pump drops the unread remainder
 *     (partial line included) and never dispatches again, so a resumed
 *     push can never splice live bytes onto dead ones.
 *
 * Whether an ending flushes the remainder stays the consumer's decision:
 * both entries flush the same endings (a clean end, a destroyed stream, the
 * answer-in-hand teardown) and skip a genuine transport failure, so the two
 * entries judge the same bytes the same way.
 */

/**
 * Build one seam stream consumer.
 *
 * @param {Object} params
 * @param {string} params.logPrefix - The consumer's log prefix
 *   (`seam_parse_error` is logged under `<logPrefix>.seam_parse_error`).
 * @param {string} params.queryId - The `queries` doc key, on every log line.
 * @param {Function} params.onEvent - Called with each validated seam event.
 * @param {Function} params.onUsageRecord - Called with the terminal usage
 *   record.
 * @param {Function} [params.shouldStop] - Optional latch; truthy stops the
 *   pump mid-chunk.
 * @returns {Object} `{ push(chunk), flushRemainder(), spoke() }`.
 */
function createSeamStreamConsumer({ logPrefix, queryId, onEvent, onUsageRecord, shouldStop }) {
  let buffer = '';
  // Whether the stream delivered ANY parsed seam content (a seam event or
  // the terminal usage record). The consumers read this at their endings: a
  // stream that spoke never took the error contract, whatever it carried
  // (#2570/#2732).
  let seamContentSeen = false;

  // One seam data line → the consumer's handlers, or the bounded parse-error
  // log. Shared by the chunk handler and the end-of-stream remainder flush.
  const handleSeamDataLine = (dataContent) => {
    const parsed = parseAgentSeamLine(dataContent);
    // The shared depth predicate: ANY parsed seam content counts as spoken.
    seamContentSeen = seamContentSeen || seamSpoke(parsed);
    if (parsed.type === 'event') {
      onEvent(parsed.event);
    } else if (parsed.type === 'usage_record') {
      onUsageRecord(parsed.record);
    } else {
      logger.warn(`${logPrefix}.seam_parse_error`, {
        queryId,
        // Bounded: a misbehaving upstream must not flood the log pipeline
        // with unbounded raw lines.
        raw: parsed.raw.slice(0, 200),
        rawLength: parsed.raw.length
      });
    }
  };

  return {
    /**
     * Feed one transport chunk. Multi-byte UTF-8 characters can split across
     * chunk boundaries — the CONSUMER sets the stream encoding; this pump
     * only splits the decoded text on newlines.
     *
     * @param {string} chunk
     */
    push(chunk) {
      if (shouldStop && shouldStop()) {
        // A stopped consumer takes no further input, newline or not: a
        // newline-less chunk must not grow the buffer behind the latch.
        buffer = '';
        return;
      }
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (shouldStop && shouldStop()) {
          // A stopped consumer takes no further input: drop the unread
          // remainder, partial line included, so nothing dead is ever
          // spliced onto a later chunk.
          buffer = '';
          return;
        }
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;

        handleSeamDataLine(trimmed.slice(6));
      }
    },

    /**
     * A trailing data line that never got its newline is still a frame —
     * flush the remainder through the parser. The chunk handler's guard
     * applies: only a `data: ` line reaches the parser (a trailing SSE
     * comment is dropped, never a spurious `seam_parse_error`).
     */
    flushRemainder() {
      if (shouldStop && shouldStop()) {
        // Behind a permanent latch the remainder is dead input too.
        buffer = '';
        return;
      }
      const remainder = buffer.trim();
      if (remainder.startsWith('data: ')) {
        handleSeamDataLine(remainder.slice(6));
      }
      buffer = '';
    },

    /**
     * Whether the stream delivered ANY parsed seam content (a seam event or
     * the terminal usage record) — the one "did the stream speak?" fact both
     * consumers must not drift on.
     *
     * @returns {boolean}
     */
    spoke: () => seamContentSeen
  };
}

module.exports = { createSeamStreamConsumer };
