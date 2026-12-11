// The ArangoDB collection names more than one connector reads, in one place:
// a rename must not be applied to one connector and missed in another.
const SESSIONS_COLLECTION = 'sessions';

module.exports = { SESSIONS_COLLECTION };
