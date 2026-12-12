// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2457 - the OKF schema lives in the migrate tier now: okf-server only
// DEMANDS it. The migration's definitions are a transcription (the
// migrations image ships only the backend's scripts, so it cannot require
// these constants); this suite is the drift guard between the two.

const path = require('path');
const { COLLECTIONS, INDEXES, EXTERNAL_INDEXES } = require('../db/collections');
const ddl = require(path.join(__dirname, '../../gov-chat-backend/scripts/provision/ddl/okf-server'));

describe('the migrate tier carries the OKF schema okf-server demands', () => {
  test('every demanded control-plane collection is provisioned', () => {
    for (const name of COLLECTIONS) expect(ddl.COLLECTIONS).toContain(name);
  });

  test('the control-plane indexes are transcribed exactly', () => {
    for (const [name, indexes] of Object.entries(INDEXES)) {
      expect({ name, indexes: ddl.INDEXES[name] }).toEqual({ name, indexes });
    }
  });

  test('the external files indexes are transcribed exactly', () => {
    expect(ddl.EXTERNAL_INDEXES).toEqual(EXTERNAL_INDEXES);
  });
});
