# Story — #2197: the instance-sizing guide for large OKF repositories

**Status:** IN PROGRESS (2026-11-28)
**Issue:** #2197 (`docs(deploy)`)
**Branch:** `feat/okf-sizing-guide` (off main `b56ea4c1e`)
**Worktree:** `D:\ITU-Gitlab\.claude\worktrees\okf-sizing-guide`

## Intent (David, 2026-11-26)

Curation against 10k-concept repositories measured six UI waits and a 1–3 h
topic-link job. The code fixes land separately; several levers are **pure
deployment configuration** and nothing documents them together. This wave
writes the guide twice — human docs and AI docs — so a fresh large-capacity
deployment avoids the measured waits **without any code change**.

## What the issue asked for, and what the wave found

The issue's parameter table named seven topic-link knobs. Checking them
against the code:

- `OKF_TOPIC_LINK_BATCH` (8), `_LANES` (4), `_MAX_TOKENS` (2000),
  `_TIMEOUT_MS` (60000), `_SNIPPET_CHARS` (700), `_NEIGHBORS` (12),
  `_CATALOG_CAP` (60) — the CODE read all seven
  (`topic-link-authoring-service.js:68-75`).
- The `env` file declared only three of them (`BATCH`, `_LANES`,
  `_TIMEOUT_MS`, plus `_ENABLED` and `_MAX_PER_CONCEPT`).
- The compose `okf-server` block passed through only those.
- The Ansible `env.j2` emitted only those.

So **four knobs the code reads were neither documented nor settable** —
`OKF_TOPIC_LINK_MAX_TOKENS`, `_SNIPPET_CHARS`, `_NEIGHBORS`,
`_CATALOG_CAP`. A guide that documents them would have been unactionable on
both deployment paths. The wave therefore wires them: the `env` file, the
compose block and the Ansible template.

The Kong row had the same shape: the shipped stack sets **no** proxy-buffer
knob, so nginx's defaults apply and a multi-megabyte response is spooled to
a temp file on the proxy host. The three `KONG_NGINX_HTTP_PROXY_*` knobs are
wired the same way.

## The measurements (local build, 13 repositories, 2026-11-28)

Taken against the running local build with a real session token, so the
numbers are what a browser actually receives:

| Endpoint | Payload |
|---|---:|
| `GET /okf/repos` (13 repositories) | 59,060 bytes |
| `GET /okf/repos/:id/links` — 6,352 concepts | 1,724,893 bytes |
| `GET /okf/repos/:id/links` — 1,112 concepts | 3,539,066 bytes |
| `GET /okf/repos/:id/links` — 997 concepts | 1,082,020 bytes |
| `GET /okf/repos/:id/links?summary=1` | 88–90 bytes |
| `GET /okf/repos/:id/concepts?limit=200` | 225,520 – 267,817 bytes |

**The payload follows the graph DENSITY, not the concept count** — the
1,112-concept repository ships twice the bytes of the 6,352-concept one.
That is why the guide says "dense", not "big".

The Kong lever was verified, not assumed:

- `docker run --rm -e KONG_DATABASE=off -e KONG_NGINX_HTTP_PROXY_BUFFER_SIZE= kong:3.9.3 kong config parse` → **parse successful** — an EMPTY value is treated as unset, so the compose passthrough is safe.
- The same container with the three knobs set generated
  `/usr/local/kong/nginx-kong.conf` containing exactly
  `proxy_buffer_size 1m;`, `proxy_buffers 8 1m;` and
  `proxy_max_temp_file_size 0;` — the three `nginx_http_*` names land in the
  nginx block, as Kong's injection mechanism documents.

## What the wave ships

1. **`site/content/en/docs/operate/okf-large-repositories.md`** (new) — the
   human guide: the measured corpus, the measured waits, the parameter
   table, and a lever per lever (the topic-link arithmetic with a worked
   table on 8,014 concepts, the proxy buffers with the verification command,
   the poll, and the recall knobs).
2. **`.claude/rules/OKF-SIZING.md`** (new) — the AI twin: the same table in
   compact form, the three traps, and the measured numbers.
3. **Pointers**: `CLAUDE.md` (a new "Sizing a large OKF repository" block) and
   `.claude/rules/ENVIRONMENT.md` (next to the import-capacity section).
   The two documents cross-link to each other and to the site page.
4. **The `env` file** — the four topic-link knobs and the three proxy-buffer
   knobs, with their defaults and their Compose/Ansible reality.
5. **The compose `okf-server` block** — the four topic-link knobs as empty
   passthroughs (unset = the code's own default).
6. **The compose `kong` block** — the three proxy-buffer knobs as empty
   passthroughs.
7. **The Ansible `env.j2`** — the same seven knobs, guarded.
8. **A stale comment corrected** — `topic-link-authoring-service.js:50` said
   `OKF_TOPIC_LINK_MAX_TOKENS` defaulted to 1500; the code has used 2000.

## Verification

- The **config-validator** suite: 671 passed, the same 5 failures as the
  untouched baseline (Windows path separators in the e2e scanners and the
  Playwright-lint control, which needs `tests/e2e/node_modules` this
  worktree does not have). The compose ↔ `env.j2` parity check and the
  env → compose "unwired knob" gate both pass with the seven new variables.
- The **site builds** in the CI image (`hugomods/hugo:exts`, Hugo 0.154.5):
  142 pages, no errors, and the new page renders at
  `/docs/operate/okf-large-repositories/` with its five tables and its
  cross-links.
