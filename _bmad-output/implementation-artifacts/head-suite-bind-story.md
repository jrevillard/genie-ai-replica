# Story — #2225: the unscoped head-suite generation binds what its query declares

**Evidence (2026-11-30, live):** every test-suite generation that runs
WITHOUT an evaluation context failed with a 500:
`ArangoError: bind parameter 'ids' was not declared in the query`. The
client-visible result was `head-suite.generate.async_failed` — the suite
key was minted and the generation aborted.

## Root cause

`components/okf-server/services/head-suite-service.js` →
`loadSiblingContext()` builds its AQL CONDITIONALLY — the
`FILTER r._key IN @ids` clause appears only for a scoped scan — and bound
the `ids` variable UNCONDITIONALLY:

```js
(scoped ? 'FILTER r._key IN @ids ' : '') + '…',
{ me: underTestId, cap: SIBLING_CONTEXT_LIMIT, ids: scoped || [] }
```

ArangoDB refuses a bound variable the query text never declares. The
scoped path declared `@ids` and bound it — so it worked. The unscoped
path (a suite minted straight from a repository: the normal path) omitted
the filter and still bound `ids` — so it failed.

## Delivered (TDD — the pin watched RED first)

- **The bind variables match the query text.** The variable is bound
  exactly when the filter is in the text:

  ```js
  const bindVars = { me: underTestId, cap: SIBLING_CONTEXT_LIMIT };
  if (scoped) bindVars.ids = scoped;
  ```

- **A new pin at the owner boundary** —
  `components/okf-server/__tests__/head-suite-sibling-bind.test.js`. It
  drives the public `generateSuite()` twice (unscoped, scoped) and
  asserts BOTH halves of the contract: the unscoped scan carries no `ids`
  variable and its query declares none, and the scoped scan still binds
  `ids` (so the fix cannot be "never bind it"). RED against the old code
  (`["me", "cap", "ids"]` against a query declaring two), GREEN after.

  The general form is asserted too: every bind variable a scan carries is
  declared by its text — the rule the engine enforces, stated once.

## The audit the issue asked for

The issue's follow-up — "audit other call sites that interpolate AQL
conditionally while passing a static bindVars object" — was run over
`components/okf-server`, `components/gov-chat-backend` and
`components/document-repository` (scanner:
`C:\Dev\builds\tooling\audit-conditional-binds.js`, which reports the
candidates and lets each be read).

**One candidate: `services/head-test-service.js:338`** — the head-TEST
service's sibling scan builds its AQL the same way. It is already
CORRECT: its bind variables follow the query's shape
(`scoped ? { me: underTestId, ids: scoped } : { me: underTestId }`), which
is the pattern this fix adopts. **No second instance of the drift
exists** — the #2225 site was the only one.

## Notes

- No API change, no config change, no i18n string.
- The scoped path is untouched: the same query text, the same filter, the
  same bound value.
