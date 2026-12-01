# [okf-server] Unscoped head-suite generation always fails: "bind parameter 'ids' was not declared in the query"

## Summary

Every test-suite generation that runs **without** an evaluation context fails with a 500.
`loadSiblingContext()` in `components/okf-server/services/head-suite-service.js`
conditionally adds an `@ids` filter to its AQL but **unconditionally** binds the
`ids` parameter. ArangoDB's strict bind-parameter validation rejects a bound
variable the query text never declares:

```
ArangoError: bind parameter 'ids' was not declared in the query
```

The client-visible result is the testing lab's
`head-suite.generate.async_failed` (suite key minted, generation aborted).

## Environment

- Branch: `main` (as of 2026-11-30 checkout)
- Service: `okf-server`
- Database: ArangoDB (strict bind-var mode, the default)
- Reproduced on a from-source compose deployment; the bug is in the source,
  not the environment.

## Affected code

`components/okf-server/services/head-suite-service.js`, function
`loadSiblingContext()`:

```js
const scoped = Array.isArray(opts.repoIds) ? opts.repoIds : null;
const cursor = await db.query(
  'FOR r IN okf_repositories ' +
    (scoped ? 'FILTER r._key IN @ids ' : '') +      // @ids in the query ONLY when scoped ...
    'FILTER r._key != @me FILTER r.head != null ' +
    'SORT r.name LIMIT @cap RETURN { repo_id: r._key, name: r.name, text: r.head.text || "" }',
  { me: underTestId, cap: SIBLING_CONTEXT_LIMIT, ids: scoped || [] } // ... but ids ALWAYS bound
);
```

When `opts.repoIds` is absent — the normal path for a suite minted directly
from a repository — the `FILTER r._key IN @ids` clause is omitted, yet `ids`
is still passed in `bindVars`. ArangoDB answers:

```
[DB_EXECUTE] Non-connection error for query on default:
  bind parameter 'ids' was not declared in the query
head-suite.generate.async_failed
```

## Reproduction

1. Create an OKF repository (e.g. from a document crawl) — no evaluation context.
2. Open the testing lab and generate a test suite (head leg).
3. Generation fails immediately with the error above; okf-server logs
   `head-suite.generate.async_failed` with
   `"bind parameter 'ids' was not declared in the query"`.

Suites generated with a scoped evaluation context (`opts.repoIds` present)
do NOT reproduce — the query text then declares `@ids`, so the bind is valid.

## Fix

Declare the bind var only when the query text declares it:

```js
const scoped = Array.isArray(opts.repoIds) ? opts.repoIds : null;
// The bind vars must carry `ids` ONLY when the query text declares @ids
// (the scoped scan): ArangoDB strict mode rejects a bound parameter the
// query never mentions ("bind parameter 'ids' was not declared"), which
// killed every unscoped head-suite generation.
const bindVars = { me: underTestId, cap: SIBLING_CONTEXT_LIMIT };
if (scoped) bindVars.ids = scoped;
const cursor = await db.query(
  'FOR r IN okf_repositories ' +
    (scoped ? 'FILTER r._key IN @ids ' : '') +
    'FILTER r._key != @me FILTER r.head != null ' +
    'SORT r.name LIMIT @cap RETURN { repo_id: r._key, name: r.name, text: r.head.text || "" }',
  bindVars
);
```

Diff (unified, 5 changed lines):

```diff
 async function loadSiblingContext(db, underTestId, opts = {}) {
   const scoped = Array.isArray(opts.repoIds) ? opts.repoIds : null;
+  // The bind vars must carry `ids` ONLY when the query text declares @ids
+  // (the scoped scan): ArangoDB strict mode rejects a bound parameter the
+  // query never mentions ("bind parameter 'ids' was not declared"), which
+  // killed every unscoped head-suite generation (demo-caught 2026-11-30).
+  const bindVars = { me: underTestId, cap: SIBLING_CONTEXT_LIMIT };
+  if (scoped) bindVars.ids = scoped;
   const cursor = await db.query(
     'FOR r IN okf_repositories ' +
       (scoped ? 'FILTER r._key IN @ids ' : '') +
       'FILTER r._key != @me FILTER r.head != null ' +
       'SORT r.name LIMIT @cap RETURN { repo_id: r._key, name: r.name, text: r.head.text || "" }',
-    { me: underTestId, cap: SIBLING_CONTEXT_LIMIT, ids: scoped || [] }
+    bindVars
   );
   return cursor.all();
 }
```

## Verification

- Rebuilt okf-server from source with the patch; container healthy.
- Unscoped head-suite generation on a repository created from a crawl no
  longer errors — generation proceeds (the sibling scan simply runs
  deployment-wide, which is what the unscoped path has always meant).
- Scoped generation unchanged.

## Suggested follow-ups (optional)

- A unit test exercising `loadSiblingContext` with **no** `opts.repoIds`
  would have caught this; the existing tests appear to cover only the
  scoped branch.
- A quick audit of other call sites that interpolate AQL conditionally
  while passing a static `bindVars` object — the same drift pattern.

## Resolution (2026-11-30, updated)

**Fixed upstream as #2225** — `f3ca866f fix(okf-server): the unscoped
head-suite generation binds what its query declares (#2225)`, inherited
from `main`. The fix logic is byte-identical to our local `d8c82f9b`
(`if (scoped) bindVars.ids = scoped;`); upstream's version carries the
file (their comment wording, plus their new test
`head-suite-sibling-bind.test.js` covers the unscoped branch — the
exact follow-up this report suggested). Our duplicate commit `d8c82f9b`
was **dropped in the 2026-12-01 rebase of `release/belarus` onto
`upstream/main`** (gitflow: fixes land on main, release branches
inherit them; branch-specific work stays).
