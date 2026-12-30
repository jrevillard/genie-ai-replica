# Translation Cache — Agent Guide

This directory implements markdown translation for the chat streaming path
(issue #829) and the post-stream batch path. Translations are cached in Redis
**permanently** (`SET` with no TTL). Getting cache invalidation wrong silently
serves stale/buggy translations — this file exists so that doesn't happen
again.

## Cache key — five invalidation dimensions

`translation:<md5(content)>:<sourceLangCode>:<targetLangCode>:<modelId>:<logicVersion>`
(see `src/domain/translation/translation-cache-key.js`)

| Dimension                                    | What invalidates                                                                         | Action needed                          |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| `md5(content)`                               | Source text changes (different chatqna output, prompt change that changes the EN answer) | **Automatic** — new hash → new key     |
| `sourceLangCode`                             | Different source language for the same content                                           | **Automatic**                          |
| `targetLangCode`                             | Different UI language                                                                    | **Automatic**                          |
| `modelId`                                    | Switching `VLLM_TRANSLATION_MODEL_ID` (GPU) or the CPU NLLB model                        | **Automatic** — model id is in the key |
| `logicVersion` (`TRANSLATION_LOGIC_VERSION`) | Translation **logic** change in source code                                              | **Manual — bump the constant**         |

The two language dimensions carry the **model-specific** code (`eng_Latn`), not
the canonical one (`en`). Two languages the model is asked for with the same
code — `man` and `mnk` are both `dyu_Latn` in the NLLB map — are the same
request to the model, so they are the same translation and belong in the same
entry.

**A version number is never reused for a different key shape.** The cache has
no TTL: the entries a released deployment wrote stay in Redis forever, so a
version that deployment used has to keep meaning what it meant then. Bump
past the highest released version, never back onto it.

## When to bump `TRANSLATION_LOGIC_VERSION`

Bump it (in `src/domain/translation/translation-cache-key.js`) whenever the translation OUTPUT for the
same `(content, lang, model)` could change. Examples:

- Changes to `src/domain/translation/text-edges.js` (`splitEdges` — lead/core/trail handling).
- Changes to `src/domain/translation/markdown-normalize.js` (`normalizeInlineSpacing` — run-in bold fix, script gate).
- Changes to the LLM prompt (`src/adapters/vllm/translation.js` `formatRequest`, or `CHATQNA_*` prompt env vars that affect translation).
- Changes to how text nodes are extracted/replaced in `translation-service.js`.
- Changes to the `src/domain/translation/stream-boundary.js` separator logic that affects what units reach the translator.

Source-content changes do **not** need a bump (md5 handles those). Only
logic/algorithm changes do.

## The stale-cache gotcha (why this exists)

The cache is permanent. If you fix a translation bug and redeploy, **cached
entries from before the fix are still served** — the fix only applies to cache
MISSES. This produced an confusing symptom during #829: some sections rendered
correctly (cache miss → fresh fix) while others stayed broken (cache hit → stale
pre-fix output), making it look like the fix was intermittently broken.

**Prevention:** bump `TRANSLATION_LOGIC_VERSION` on any logic change. That makes
every key change, forcing fresh translations on the next request — no manual
flush needed.

## A bump orphans the previous entries (they are not deleted)

The cache has **no TTL**: an entry written under one version stays in Redis
until it is flushed. Bumping the version changes every key, so the entries
of the previous generation are never read again — but they are not removed
either. They keep occupying Redis memory, one entry per (document,
language pair, model), until a manual flush deletes them (command below).

Version 3 (the language boundary of issue #1097) therefore left the version-2
entries behind. This is the intended trade-off: an orphaned entry costs
memory, a stale entry costs a wrong translation. When a deployment has been
running several versions, flush the `translation:*` keys once to reclaim the
space.

## Manual cache flush (emergency / one-off)

If stale entries are already cached and you cannot bump the version (or want a
clean slate), flush from the backend container (correct Redis auth via env;
`redis-cli` shell-escapes the password poorly). The backend service name varies
per deployment (`genieai_<env>_backend`), so match it generically and exclude
the chatqna backend:

```bash
C=$(docker ps --format '{{.Names}}' | grep -E 'genieai.*_backend\.' | head -1)
docker exec "$C" node -e "const {createRedisCacheClient}=require('/app/src/adapters/redis/cache-client');const r=createRedisCacheClient({enableOfflineQueue:true,maxRetriesPerRequest:null});(async()=>{const k=await r.keys('translation:*');console.log('deleting',k.length);if(k.length)await r.del(k);r.disconnect();})().catch(e=>{console.error(e.message);process.exit(1);});"
```

This deletes only `translation:*` keys (not other Redis data). `TRANSLATION_CACHE=on`
enables the cache; the key prefix is always `translation:`.

The command uses the shared client factory, with two deliberate divergences:
`enableOfflineQueue` is on, so the command waits for the socket instead of
being rejected the moment the client is created; and the per-command retry
cap is off (`maxRetriesPerRequest: null`), so a queued command is not flushed
with an error after a few seconds of reconnects — the command waits out a
Redis that is still coming up, for as long as it takes. The service clients
keep the fail-fast contract (a Redis outage surfaces as a failed command); a
one-off operator script must not race the connection handshake.

## Files in this directory

| File                                                    | Purpose                                                                                                                                                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `translation-service.js`                                | Orchestrates: parse → normalize → splitEdges → translate cores → reapply → stringify. Owns the cache.                                                                                                |
| `src/domain/translation/text-edges.js`                                         | `splitEdges` (lead/core/trail) + `startsWithWordSpacedScript` (CJK/Thai script gate).                                                                                                                |
| `src/domain/translation/markdown-normalize.js`                                 | `normalizeInlineSpacing` — inject space for run-in `**bold**Text`.                                                                                                                                   |
| `src/domain/translation/translation-cache-key.js`                              | `translationCacheKey` + `TRANSLATION_LOGIC_VERSION`.                                                                                                                                                 |
| `src/domain/translation/preserve-instruction.js`                                | The canonical preserve sentence the prompt shapes compose (#2593 - text not in the source language passes through verbatim).                                                                         |
| `src/domain/translation/stream-boundary.js`                                    | Streaming unit boundary detection (used by `routes/query-routes.js`).                                                                                                                                |
| `src/adapters/vllm/translation.js` / `src/adapters/cpu-translation/translation.js` | Translation backends (vLLM / NLLB).                                                                                                                                                                  |
| `language-maps/`                                        | Per-model language code maps, derived from `language-registry.json` — the single source of the supported languages (canonical code, name, script, per-model codes), shared with the legacy chatqna service (deleted with the legacy-query family, #3143 — the registry remains the BFF's single source). |
