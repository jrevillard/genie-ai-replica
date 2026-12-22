// The identity capability: decide who a bearer token says the caller is.
//
// The verifier is the ONLY authority on whether a token is accepted: it
// validates the token's integrity and claims against the deployment's trusted
// issuers, and answers the caller's identity plus the claims the token carried.
// Nothing above this port parses a token or talks to the identity provider.
//
// @typedef {Object} VerifiedCaller
// @property {string} iss_sub - stable identity key (`<issuer>#<subject>`)
// @property {string} sub - the subject the issuer assigned
// @property {string} iss - the issuer that signed the token
//   (the remaining properties are the token's own claims, passed through)
//
// @typedef {Object} AccountStatus
// @property {boolean} active - the account can still authenticate
// @property {boolean} disabled - the identity provider reports it disabled
//
// @typedef {Object} TokenVerifier
// @property {(token: string) => Promise<VerifiedCaller>} verify
//   Resolves the verified caller, or rejects with a coded error:
//   `TOKEN_INVALID` (the token is not acceptable), `TOKEN_EXPIRED` (its
//   lifetime ended) or `AUTH_SERVICE_UNAVAILABLE` (the identity provider
//   could not be reached — an outage, not a bad token).
// @property {() => string[]} acceptedIssuers
//   The issuers this deployment trusts, for callers that must not act on an
//   issuer they would not accept.
// @property {(token: string, issuer: string) => Promise<AccountStatus|null>} checkAccountStatus
//   Asks the identity provider about the account behind a token it rejected.
//   Resolves null when the answer cannot be confirmed.
//
// Implemented by the keycloak connector; injected by its consumer (today the
// auth middleware wires it, later the host composition root).
const PORT_MEMBERS = Object.freeze(['verify', 'acceptedIssuers', 'checkAccountStatus']);

module.exports = { PORT_MEMBERS };
