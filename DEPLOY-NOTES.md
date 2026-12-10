# GENIE.AI — genie-ai-naat deployment notes

Deployed 2026-10-31 on A9-Mega (192.168.18.16). This file is the operating
reference for this instance. Secrets live ONLY in `.env` — read them with
`grep <VAR> .env`, never copy them elsewhere.

## Branch model (2026-11-12 — NAAT line is live)

| Checkout | Branch | Role |
|---|---|---|
| `~/genie-ai-naat` | **`release/naat`** (→ origin/release/naat) | **deployment mirror** — the compose stack builds from this. Long-term NAAT head, protected (Maintainers push, force-push allowed). Inherits `main` by rebase/merge in THIS checkout: `git fetch origin main && git rebase origin/main` (or merge), then `git push --force-with-lease`. |
| `~/genie-ai-naat/.claude/worktrees/naat` | `dev/naat` (→ origin/dev/naat) | per-cycle development surface off `release/naat`. Reset from `release/naat` at cycle start. One branch per worktree — never `git checkout` inside a worktree. |

Deploys build from `release/naat` content, NOT main. Upstream main remains the
source of inherited features; CI promote tags track upstream main pipelines (the
release/naat pipeline runs on its own pushes).

## QuickHelp — NAAT set (deployed 2026-11-12, MR !861)

`genie-ai-config.json` carries 12 NAAT buttons (composer `just-chat` + 11 tiles
scoped to the KH categories: Quran, Tafsir, Hadith—Sunni/Shia, Fiqh, Fatwa,
Fatwa—MUI, Aqeedah, Seerah, Dua & Dhikr, Dawah & Misconceptions). `serviceLabels`
is now schema-declared + shape-gated (was consumer-only — drift fixed). Config +
icons are **bind-mount-served**: git changes to
`components/gov-chat-frontend/public/config/` go live on browser refresh, NO
container restart. Text is English-canonical; the 14-locale translation pass
(via the gemma-3 translation endpoint) + human review of the Arabic hiddenPrompts
are still pending. First NAAT MR landed via the GitLab **merge train** (train
rewrites commit SHAs — the merged commit cef7ed6e6 differs from the dev/naat
original f33e5b451; content identical).

## NAAT brand identity (deployed 2026-11-12, MR !862 + !864)

App + Keycloak wear the NAAT brand, all through the theme manager config: title
"NAAT Administrator" (navbar + runtime browser tab), TYPE-B-03 green mark as
navbar logo + runtime favicon, splash-naat.png boot splash, brandColor
#609E2F (the artwork's green; accent variants derive from it), bg #f6f8f3,
navbar #3E7A23/white, and the Gemini Noor artwork (white-keyed, `naat-hero.png`)
as the welcome banner. QuickHelp subtitle is knowledge-themed in all 14 locales
("Ask about the Quran, Hadith, Tafsir, Fiqh and more."; man/st flagged for
native review).

**Keycloak theme (!864):** all four theme types (login/account/admin/email)
green light+dark, NAAT logo set, Noor artwork in the login brand panel, NAAT
lockup in the form card, admin artwork = Noor banner, realm displayName "NAAT
Administrator", console titles "NAAT Administrator Console". Login theme
resources renamed (`naat.css`/`naat-dark.css`/`naat-art.png`/`naat-brand.png`)
so immutable resource caching cannot serve GENIE-era assets. MRs !861/!862/!864
landed via the merge train (train rewrites SHAs — merged commits differ from
dev/naat originals; content identical). `release/naat` then inherited main
(a99e63679) — admin-UX phases W+X — frontend rebuilt + deployed. Then
(2026-11-13) `55df39a95` inherited main `67c82f490` — #1834 Keycloak SSO
session lifetimes (idle 30 min→8 h, wall 10 h→7 d; realm applied + verified
via admin API) and #1822 testid audit — frontend + keycloak-config rebuilt,
deployed, gateway 200/200/401. Note: the realm YAML is BAKED into the
keycloak-config image (no bind mount) — any genie-realm.yaml change needs a
keycloak-config rebuild or the import silently re-applies the old file.

## Mobile OIDC client → NAAT identity

`.env` `KC_MOBILE_CLIENT_ID=genie-mobile-naat` + `KC_MOBILE_REDIRECT_SCHEME=com.naat.app`
(env-substituted into the realm YAML's `$(env:KC_MOBILE_CLIENT_ID)` client block:
env change + `docker compose up -d keycloak-config`, no image rebuild). Verified
live after re-import: client public, PKCE S256 enforced, RT rotation
(`client.credentials.use.refresh.token: true`; realm-level `revokeRefreshToken`
stays false by design), redirect `com.naat.app://callback` as the ONLY redirect,
old `genie-mobile-dev` client removed, old scheme rejected. Realm settings held
via compose defaults (token 300 s, SSO idle 28800 / max 604800, registration on);
users untouched (genie-admin wildcard scope re-granted by the entrypoint's
post-import step). Mobile-integration brief for the NAAT engineer:
`~/Documents/naat-mobile-integration-brief.md` (+ repo-root `naat-mobile-integration-brief.html`).
Drift: `mobile/genie_ai_mobile/lib/config/dev_config.dart` still names the removed
`genie-mobile-dev`/`com.itu.genieai.dev` — dead on this instance.

## What this is

| Item | Value |
|---|---|
| Upstream | https://opensource.unicc.org/un/itu/genie-ai · branch `main` @ `67c82f490` (updated 2026-11-13; KC SSO session lifetimes #1834 + e2e testid audit #1822; deployed per the user's standing rebase-and-deploy cadence — promote tag outstanding, CI promote stage chronically backlogged, MR pipelines green, local CI-equivalent gates green) |
| Mode | `docker compose` (plain, no Swarm) — profiles via `COMPOSE_PROFILES=opea,observability,okf` in `.env` |
| App layer | Core (NGINX→Kong→backend/doc-repo, Keycloak, ArangoDB, Redis, PG) + OPEA orchestrators, **all local** |
| Model layer | **Remote** shared GPU node `ai.assembly.govstack.global:444` (granite-4.1-8b / gemma-3-4b-it / bge-large / bge-reranker-v2-m3) — verified serving 2026-10-31 |
| Mail | Local **mailpit** catcher (`docker-compose.override.yaml`) — nothing leaves the host |
| Purpose | Base for NAAT integration (see final section) |

## URLs

| What | URL | Auth |
|---|---|---|
| Web UI | https://192.168.18.16/ | genie-admin (below) |
| API health | https://192.168.18.16/api/health | — |
| API docs | https://192.168.18.16/api-docs | — |
| Keycloak admin console | https://192.168.18.16/auth/admin/ | `admin` / `grep KEYCLOAK_ADMIN_PASSWORD .env` |
| GENIE realm user | username `genie-admin` | `grep GENIE_ADMIN_PASSWORD .env` |
| Grafana | https://192.168.18.16/grafana/ | Keycloak SSO (`admin` login also works: `grep GRAFANA_ADMIN_PASSWORD .env`) |
| Mailpit (all outgoing mail) | http://192.168.18.16:8025 | — |

Self-signed TLS: browser warning is expected. Verification emails sent to
newly-registered users appear in Mailpit — open the link from there.

## Day-to-day commands

```bash
cd ~/genie-ai-naat
docker compose ps          # status
docker compose logs -f backend   # logs (any service)
docker compose up -d       # start / apply .env changes
docker compose down        # stop (volumes kept)
docker compose down -v     # WIPE (data loss)
```

Profiles come from `COMPOSE_PROFILES=opea,observability,okf` in `.env` — bare
`docker compose` is correct. **Do NOT pass `--profile` on the command line:**
the CLI flag *replaces* `COMPOSE_PROFILES` entirely (it does not union), so
`--profile opea` would silently drop observability AND okf. Verified 2026-11-03
on Compose v5.5.1.

**After an upgrade that recreates backend/okf-server**: if `/api` suddenly
502s while the containers answer 200 internally, Kong is holding stale
container IPs — `docker compose restart kong` clears it (~10 s blip).
Seen 2026-11-05.

## OKF (enabled 2026-11-03)

`OKF_ENABLED=1` in `.env`; the `okf` compose profile starts `okf-server`,
`pii-service`, `ragas-service` (all internal — no host ports; Kong routes
`/api/okf` to okf-server:3002 only when the flag is 1). Required secrets:
`OKF_INTERNAL_SECRET` (shared okf-server↔dataprep, fail-closed) and
`KC_OKF_SERVER_CLIENT_SECRET` (okf-server Keycloak client, baked into the realm
at import). `KC_OKF_ACCESS_CLIENT_SECRET` mirrors `KEYCLOAK_PROXY_CLIENT_SECRET`
(grant/revoke facility). Admin UI: **OKF Studio** + **Models** tabs, visible for
`genie-admin` (wildcard `okf:*:*:admin` scope + `tools-admin` role, granted by
the keycloak-config entrypoint at import). Repository scope default is `open` —
new repos are queryable by every signed-in user until restricted.
Chat retrieval: **okf_only** (`OKF_RETRIEVAL_MODE=okf_only`, set 2026-11-04) —
answers ground ONLY in published OKF repositories; the legacy free-form graph
is excluded. Scope mode is **closed** (`OKF_SCOPE_MODE=closed`): a caller
reaches exactly what its `okf_scopes` grant — today only `genie-admin` (wildcard
`okf:*:*:admin`); every other user needs scopes set via the Keycloak admin API
until granted. Other tuning: `OKF_INGEST_MAX_CONCEPTS=10000`,
`RERANKING_STRATEGY=adaptive` (retriever + chatqna + okf-server).

## OKF + remote-GPU wiring (fixed 2026-11-04, from `sample-env.txt` reference)

**Incident:** the Testing Lab's repository-head rebuild failed with
`getaddrinfo ENOTFOUND tei` — okf-server defaulted to `http://tei:80`
(a compose service name from the reference build) because `TEI_EMBED_HOST`
was never set, and the Lab rerank/judge legs were unconfigured. The remote
TEI itself was never broken (verified `/embed` + `/rerank` 200 directly).

**Adopted from `sample-env.txt`** (the reference build's measured config for
the SAME shared GPU node — treat that file as the source of truth for
remote-service wiring):

- `TEI_EMBED_HOST=https://ai.assembly.govstack.global:444` — BASE only,
  okf-server appends `/embed` (client-side chunk 32)
- `EMBEDDING_MODEL_ID=BAAI/bge-large-en-v1.5` — keys the BGE query prefix in
  head tests; must reach okf-server
- `OKF_RERANK_ENDPOINT=...:444/rerank/rerank` (double segment, reference path)
  + `OKF_RERANK_TOKEN=$VLLM_API_KEY`
- RAGAS judge/embed (`RAGAS_JUDGE_BASE_URL/MODEL/API_KEY`, `RAGAS_EMBED_*`,
  `RAGAS_LLM_CACHE_LEGACY=1`, eval sizing 24/2/24/240s)
- Ingest capacity: `OKF_INGEST_MAX_CONCEPTS=12000`,
  `OKF_INGEST_MAX_ZIP_BYTES=2147483648` (10k-concept zips exceed the defaults)
- Parallel pairs 12/12: `OKF_INGEST_CONCURRENCY`=`DATAPREP_INGEST_CONCURRENCY`,
  `OKF_IMPORT_CONCURRENCY`=`PII_WEB_CONCURRENCY` (~7.7 GB PII workers)
- Shared-GPU call levers: `DATAPREP_LLM_LABEL_BATCH_SIZE=16`,
  `DATAPREP_MAX_CONCURRENT_BATCHES=12`, `DATAPREP_CHUNK_SIZE_MD=1000`,
  `CONTENT_EXTRACTION_METHOD=opea` (skip remote docling for .md)
- Retrieval: `RETRIEVER_ARANGO_USE_APPROX_SEARCH=true` (exact full-scans
  timeout on big repos), `RETRIEVER_ARANGO_K=20`, `RETRIEVER_ARANGO_FETCH_K=30`,
  `RETRIEVER_ROUTE_*` (Story 1.3), pinned `RERANKING_STRATEGY=adaptive` +
  `RERANKING_THRESHOLD=0.75`

Note: `ARANGO_AGENT_TIMEOUT_MS=600000` is in `.env` but NOT wired in this
compose file (no service reads it) — harmless orphan, kept for parity.

## Knowledge hierarchy (NAAT spine, created 2026-11-04)

`kh-naat-hierarchy.json` (repo root) defines the 12-category / 64-service
knowledge hierarchy (from `naat-data/docs/handoffs/testing-kh.md`); it was
loaded with `kh-bootstrap.runner.js` run INSIDE the backend container
(`KH_PHASE=create` then `KH_PHASE=translate`; both idempotent/resumable).
Translations exist in all 14 languages (12×13 + 64×13 = 988 docs in
`serviceCategoryTranslations`/`serviceTranslations` + edges), translated via
the deployment's own `/api/translate` (gemma-3 on the shared GPU node).
Verified served per-locale through `/api/service-categories/categories?locale=…`.
Two known curation nits: id "Prayer" rendered as "Doa" (should be Salat) and
ar "Ibadi" transliterated loosely — edit the single translation doc to fix.

## Deviations from upstream defaults (everything else = gazetted default)

1. `VLLM_LLM_MODEL_ID=ibm-granite/granite-4.1-8b` (default: Meta-Llama-3.1-8B)
   — what the shared GPU node serves; docs-validated for guided-JSON labelling.
2. `NGINX_PUBLIC_DOMAIN=192.168.18.16` + derived CORS/CSP/API-URL — LAN exposure.
3. `ENABLE_OBSERVABILITY=1` (default 0) — Grafana + Victoria* on, per reference build.
4. mailpit sidecar in `docker-compose.override.yaml` — dev email catcher.
5. TLS verification skipped (`NODE_TLS_REJECT_UNAUTHORIZED=0`,
   `OPEA_SSL_SKIP_VERIFY=1`, `KEYCLOAK_SSL_SKIP_VERIFY=1`) — self-signed local
   NGINX + non-CA GPU-node cert. Private-network dev posture only. **The
   NGINX cert is now persistent** (2026-11-07): `secrets/ssl/server.{crt,key}`
   holds a SAN'd self-signed cert (`CN=192.168.18.16`, SAN
   `IP:192.168.18.16, IP:127.0.0.1, DNS:localhost`, 825 days) — the entrypoint
   uses it instead of minting a throwaway on every start (previously every
   nginx recreate regenerated the cert and broke every browser's
   accept-once exception, killing all SPA fetches with
   `ERR_CERT_AUTHORITY_INVALID` until re-accepted). Import
   `~/genie-naat.crt` (a copy) into the browser's trusted authorities once
   and the interstitial disappears for good. Certbot is NOT applicable on
   this host: Let's Encrypt cannot issue for a bare LAN IP with no public
   domain.
6. `NGINX_PERMISSIONS_POLICY=camera=(), microphone=(), geolocation=(self)`
   (default blocks geolocation) — lets the weather panel prompt for location.
7. All secrets freshly generated 2026-10-31 (12 strong values in `.env`).
   The GPU-node `VLLM_API_KEY` + `HUGGING_FACE_HUB_TOKEN` were reused from the
   reference build (they authenticate to the shared GPU node). OKF secrets
   (`OKF_INTERNAL_SECRET`, `KC_OKF_SERVER_CLIENT_SECRET`) generated 2026-11-03
   at first OKF enablement.
8. `KEYCLOAK_INTERNAL_URL=http://keycloak:8080` (2026-11-06) — split-URL OIDC
   for chatqna/dataprep/okf-server. **MUST stay set**: compose passes the var
   explicitly (`${KEYCLOAK_INTERNAL_URL:-}` → empty string when unset), and
   chatqna's JWKS validator uses it unconditionally — `os.getenv`'s code
   default (`http://keycloak:8080`) only fires when the var is *absent*, not
   empty, so an unset `.env` value yields a protocol-less JWKS URL and chatqna
   answers **503 on every authenticated query** (`QueryService.
   stream_setup_error` in the backend log; "Keycloak JWKS unavailable:
   Request URL is missing an 'http://' or 'https://' protocol" in chatqna's).
   Symptom appeared 2026-11-06 on the first real chat query after the OKF
   merge (the var landed with OKF MR1, `3d3f4c484`; ingestion kept working
   because dataprep/okf-server have their own empty-safe fallbacks).
9. `CHATQNA_SYSTEM_PROMPT` pinned in `.env` (2026-11-07) — granite-4.1-8b
   turned the built-in default ("friendly and polite information assistant"
   + "use the user's name … personalise") into letter format: answers opened
   "Dear David Forden", signed "Best regards, [Your Name] / Friendly
   Information Assistant". The override pins the deployment persona: **Noor**
   ("light") — a serious, deeply experienced Muslim scholar providing
   enlightenment through tafsir, the light of interpretation. Structure:
   important information FIRST, then cited evidence, then brief
   clarification. Mandatory citations (surah:ayah, hadith collection+number,
   fatwa reference). Tone: calm, confident, plain-language explanations of
   terms of art, no letter formatting, no signature, name used only when
   asked. KB-grounding rules retained (never invent; disclose ungrounded
   fill-ins per abstention instructions). Multi-line quoted value works in
   this compose (v5.5.1) — verified via `docker compose config` +
   in-container readback. Old conversations keep their email-style turns in
   history and may still imitate them; judge the persona in a NEW
   conversation.

## HOST DEPENDENCY — ufw rule (required)

This host runs ufw, which drops container→host traffic. The stack's
backend/doc-repo/dataprep fetch Keycloak via the public IP
(https://192.168.18.16), and with an IP-literal domain the upstream
extra_hosts host-gateway mapping is bypassed (literal IPs never consult
/etc/hosts). Without the rule below, every API call 401s with
"Token verification failed" (OIDC init can't reach NGINX).

Applied 2026-10-31 (the compose network subnet is pinned to 172.20.0.0/16
in the override file to keep this rule valid):

```
sudo ufw allow from 172.20.0.0/16 to any port 80,443 proto tcp \
  comment 'genie-ai-naat containers to host nginx'
```

## Remote GPU node

Endpoints (all bearer-auth with `VLLM_API_KEY`):

```
https://ai.assembly.govstack.global:444/llm          # vLLM granite-4.1-8b
https://ai.assembly.govstack.global:444/translation  # vLLM gemma-3-4b-it
https://ai.assembly.govstack.global:444/embed        # TEI bge-large-en-v1.5
https://ai.assembly.govstack.global:444/rerank       # TEI bge-reranker-v2-m3
https://ai.assembly.govstack.global:444/docling      # docling-serve
```

Shared node — bound by call count, not local concurrency. If labelling/ingest
gets slow, reduce concurrent calls (see `DATAPREP_MAX_CONCURRENT_BATCHES` and
the reference build's notes in the old `.env`), don't add lanes.

## NAAT smoke test (set up 2026-11-06, plan: `naat-data/docs/handoffs/smoke-test-plan.md`)

Ready state: Phase 0 switches green (`closed`/`okf_only`/access-secret/`adaptive`);
all 5 repos published `okf:v1`, ingest completed 0 failed, heads built (dim 1024);
KH binding paths exist (Quran/{Study,Translations}, Hadith/Sunni,
Fatwa/Indonesia—MUI, Reference/Practical). Keycloak: groups `naat-curation`
(genie-admin member), `naat-base`, `naat-smoke-sunni`, `naat-smoke-shia`; users
`smoke-sunni` (4 read scopes) + `smoke-shia` (3, no nawawi) with `okf_scopes`
+ `sect` attributes; passwords in `.env` (`SMOKE_*_PASSWORD`).

**DEVIATION from the plan:** this build keys repos by UUID (`repo_id`), not
slugs — no `slug` field exists on repo docs. Scope repo segment matches
`repo_id` exactly (tenant ignored), so the smoke scopes are
`okf:naat:<repo-uuid>:read`, NOT the plan's `okf:naat:<slug>:read`. The
bundles' own stamps (`okf:t:<domain>:admin` in `acl.required_scopes`) are
inert — enforced only when `acl.restricted` is set (unset here). Concept
counts run manifest+2 on every repo (server-minted `index`/`sources`
concepts): living-reference 5, quran-core-en 6352, pickthall 6238, nawawi 44,
mui 135. Remaining: Phase 5 probes (UI logins as smoke users) + Phase 6
teardown.

## NAAT integration (next step, not yet done)

- This repo/checkout is the place to create the NAAT integration branch
  (`git checkout -b naat-integration` off `release/3.0`).
- NAAT in k3d on this host should call Genie at `https://192.168.18.16/api`
  (stable, routable from containers via the host LAN IP; k3d pods must trust
  or skip the self-signed cert).
- CORS currently allows only `https://192.168.18.16`. If NAAT's web frontend
  is served from a different origin, append it to `CORS_ALLOWED_ORIGINS` in
  `.env` and re-run `up -d`.
- Keycloak realm `genie` is the IdP — create a dedicated OIDC client for NAAT
  rather than reusing `genie-app`.
- k3d cluster exists already (`k3d-dev-cluster`); the long-term target remains
  a NAAT backend deployable on Kubernetes (Genie stays on compose here).

## Known caveats

- Host ports in use: 80/443 (NGINX), **8530** (ArangoDB — remapped from 8529 in
  `docker-compose.override.yaml` so the k3d cluster's own ArangoDB can claim
  8529 later), 8025 (Mailpit UI), 127.0.0.1:24224 (fluentd → collector).
- `KC_MOBILE_CLIENT_ID` / `KC_MOBILE_REDIRECT_SCHEME` MUST be set in `.env` —
  keycloak-config fails the realm import ("clients require client id or name")
  when they're blank. (Fixed 2026-10-31.)
- Images are **locally built** from source (all 15), not pulled: the UNICC
  registry's S3 blob storage (eu-west-1) throttles to ~67 KB/s per connection
  and the docker daemon caps at 3 concurrent downloads → ~17 h estimated pull.
  Local build via `docker compose build` took ~30 min. To refresh: rebuild the
  affected service; a full `pull` is only worthwhile on a fast link.
- `docker compose config > /dev/null` validates any future `.env` edits
  before `up -d` (compose silently substitutes empty for missing vars).
- Pipeline-success check: the promote tag uses the **8-char** short SHA —
  `main-<8-char-sha>` (e.g. `main-43af9e8e`), not 9. A 9-char probe always
  returns "not found" and reads as a failed pipeline.
- If the host LAN IP changes (DHCP), update `NGINX_PUBLIC_DOMAIN`, the CSP/CORS
  vars and `VUE_APP_API_URL` in `.env`, then `up -d`.
