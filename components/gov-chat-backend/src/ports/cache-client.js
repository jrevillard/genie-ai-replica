// The key/value cache the translation pipeline reads before spending a model
// call. The endpoint, the driver and its resilience (retry, offline queue)
// belong to the connector; what is cached and when it is invalidated stay
// with the domain that owns the key.
//
// @typedef {Object} CacheClient
// @property {(key: string) => Promise<string|null>} get
//   The stored value, null on a miss.
// @property {(key: string, value: string, options?: {ttlSeconds?: number}) => Promise<void>} set
//   Stores the value, optionally expiring.
//
// Implemented by adapters/redis/cache-client.
module.exports = {};
