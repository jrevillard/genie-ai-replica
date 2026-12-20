'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ADAPTER — the TEI /embed wire over axios (MR 4n of the hexagonal
// carry-over, #2711). Carried verbatim from the axios.post inside
// services/frontmatter-service.js teiEmbed(): the URL, the JSON body
// ({ inputs, truncate }) and the caller headers/timeout ride unchanged.
// The credential SCOPING (which Authorization header, if any) is the
// DOMAIN decision — this adapter carries no credential logic.

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/tei-embed');

/**
 * @param {{ axiosImpl: object }} deps — axios is injected by the shim
 *   (C3: the adapter imports neither packages nor shared-lib).
 */
function createTeiEmbed({ axiosImpl }) {
  /** The raw /embed POST; returns the axios response unchanged (the
   * decode — {data:[[…]]} vs flat — is the domain). */
  async function postEmbed(url, body, opts) {
    return axiosImpl.post(url, body, opts);
  }

  const port = { postEmbed };
  assertPort(port, 'tei-embed', PORT_MEMBERS);
  return port;
}

module.exports = { createTeiEmbed };
