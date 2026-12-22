// The key/value cache the translation pipeline reads before spending a model
// call. The endpoint, the driver and its resilience (retry, offline queue)
// belong to the connector; what is cached and when it is invalidated stay
// with the domain that owns the key.
//
// `get`/`set` are the need here, not a leak of one tool: a key/value cache is
// addressed that way by every store, and the domain owns the key's meaning.
// The consumer also uses the connector's endpoint and lifecycle events while
// the host wiring is transitional; those are the connector's extras, not part
// of this contract.
//
// @typedef {Object} CacheClient
// @property {(key: string) => Promise<string|null>} get
//   The stored value, null on a miss.
// @property {(key: string, value: string) => Promise<void>} set
//   Stores the value.
//
// `on` is part of the contract, not a connector extra: the consumer attaches
// an 'error' listener, and a driver 'error' event with no listener kills the
// process.
//
// Implemented by adapters/redis/cache-client.
const PORT_MEMBERS = Object.freeze(['get', 'set', 'on']);

module.exports = { PORT_MEMBERS };
