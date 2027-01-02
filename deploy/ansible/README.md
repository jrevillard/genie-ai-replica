# GENIE.AI - Ansible Deployment

Automated Docker Swarm deployment for GENIE.AI using Ansible with per-environment secrets.

## Prerequisites

- **ansible-core 2.19+** (control machine) — the floor `community.general`
  14.1.0 declares (>=2.19 for the 14.x line). Below it the collections still
  install and only warn at load time; see [Collection install](#collection-install)
- **community.docker** collection (installed from the git-pinned offline
  manifest `requirements-git.yml` during the `galaxy.ansible.com` incident)
- **SSH access** to the target node (password or key-based)
- **Ansible Vault password** per environment
- **Git deploy key** on the target node (for `git clone`)
- **git** on the control machine, and **network access to github.com** —
  required by the active offline install (see [Collection install](#collection-install))

#### SSH Key Setup

```bash
# Generate a deploy key (if you don't have one)
ssh-keygen -t ed25519 -f ~/.ssh/deploy-key -N ""

# Copy public key to the target host
ssh-copy-id -i ~/.ssh/deploy-key.pub <user>@<host>

# Verify connectivity
ssh <user>@<host> "docker --version"
```

Set `ansible_ssh_private_key_file` in your inventory `[all:vars]` if using a non-default key path (see `inventory/inventory.example`).

> **WSL users:** If keys are on a Windows mount (permissions 777), SSH refuses them. Copy to WSL home: `cp -r /mnt/c/Users/<you>/.ssh ~/.ssh && chmod 700 ~/.ssh && chmod 600 ~/.ssh/*`

#### Collection install

> **Security notice (#3429 — `galaxy.ansible.com` supply-chain incident):**
> During the `galaxy.ansible.com` compromise, do **not** download collections
> from `galaxy.ansible.com` even while it answers HTTP 200. Install ONLY from
> the git-pinned offline manifest (`requirements-git.yml`), which fetches exact
> commit SHAs directly from GitHub with `--offline` so `ansible-galaxy` never
> contacts `galaxy.ansible.com`.

```bash
cd deploy/ansible
ansible-galaxy collection install --offline --force -r requirements-git.yml
```

`--offline` keeps `ansible-galaxy` off `galaxy.ansible.com` entirely: its
resolver never contacts galaxy for any dependency, so a manifest that forgot
one fails loudly naming the requirement it could not satisfy. `--force`
reinstalls the pinned commit over any previously installed collection (without
it, ansible-core compares the commit SHA against the installed version string
through `LooseVersion`, which raises on a SHA).

Three things to know about the git-pinned manifest:

- **It installs the verified upstream release commits directly from GitHub.**
  `requirements-git.yml` pins the exact peeled release-tag commits
  (`community.general` 14.1.0, `community.docker` 5.4.2,
  `community.library_inventory_filtering_v1` 1.1.5), and the `docs:validate`
  CI job verifies those commits against the upstream tags on every pipeline.
- **Its pins are commits, so they are immutable.** A git tag can be moved; a
  commit SHA cannot. Upgrading collections while on this manifest is a
  deliberate edit of the SHA in `requirements-git.yml`.
- **Re-enabling `galaxy.ansible.com` after the incident is cleared is an
  explicit opt-in.** Do not switch back while the incident is active — galaxy
  answering HTTP 200 does not make it trustworthy. Once the incident is
  resolved:
  - In GitLab CI (`docs:validate`), set `ANSIBLE_GALAXY_SOURCE=galaxy` (it
    tries `requirements.yml` with a 900 s timeout and falls back to
    `requirements-git.yml` only on galaxy endpoint failure shapes; unknown
    values fail loudly, and the default is `git`).
  - On a control machine, once the incident is cleared, run
    `ansible-galaxy collection install -U -r requirements.yml` (the `-U` picks
    up newer releases; the `">=4.0.0"` range is already satisfied by the
    pinned versions, so a plain re-run without `-U` prints "Nothing to do").
    Never chain `requirements.yml || requirements-git.yml` during the incident,
    as the first command contacts `galaxy.ansible.com` immediately.

> **A galaxy version range does not adapt the install to your
> controller.** It resolves the newest release matching it —
> `community.general` 14.1.0 on every controller — and ansible-core only
> started excluding a collection whose `requires_ansible` the controller
> cannot satisfy in 2.21; before that the check was a load-time warning.
> So `community.general` 14.x needs ansible-core **>=2.19** and
> `community.docker` 5.4.2 needs **>=2.17**, wherever they are installed.
> A controller below the floor installs them and the collection warns at
> load time — measured on ansible-core 2.17.12, where the install
> succeeds and the `cartesian` lookup resolves. Raise the controller to
> the floor if you want the collection's own support.

## Quick Start

```bash
cd deploy/ansible

# 1. Install Ansible collections (git-pinned offline manifest during the galaxy incident)
ansible-galaxy collection install --offline --force -r requirements-git.yml

# 2. Create inventory for your environment
cp inventory/inventory.example inventory/my-env.ini
# Edit inventory/my-env.ini with your host IP and environment group

# 3. Create environment config directory
mkdir -p group_vars/my-env

# 4. Set non-secret config
cp group_vars/itu_rtx_test/vars.yml group_vars/my-env/vars.yml
# Edit: set domains, ports, email, OPEA settings, etc.

# 5. Create encrypted secrets
ansible-vault create group_vars/my-env/vault.yml
# Fill in all required secrets (see "Required Vault Secrets" below)

# 6. Place SSL certificates (or set self_signed_certs: true)
mkdir -p files/certificates/my-env
cp server.crt server.key files/certificates/my-env/
# Alternatively: enable Let's Encrypt in vars.yml (see Let's Encrypt section below)

# 7. Deploy
ansible-playbook -i inventory/my-env.ini deploy.yml --vault-id my-env@prompt
```

## Multi-Environment Setup

Each environment uses a **directory** under `group_vars/` containing:

| File | Purpose |
|------|---------|
| `group_vars/<env>/vars.yml` | Non-secret config (domains, ports, email, OPEA) |
| `group_vars/<env>/vault.yml` | Encrypted secrets (Ansible Vault) |

Plus shared config from `group_vars/all.yml` (always loaded).

Other per-environment files:
- **Inventory** (`inventory/<env>.ini`)
- **SSL certificates** (`files/certificates/<env>/`)

### Environment group naming

Use **underscores** in group names (e.g. `itu_rtx_test`, not `itu-rtx-test`). Hyphens in group names cause Ansible warnings.

### Creating a new environment

```bash
# 1. Create inventory
cp inventory/inventory.example inventory/staging.ini
# Edit: set [staging] group, update host IP

# 2. Create environment config directory
mkdir -p group_vars/staging
cp group_vars/itu_rtx_test/vars.yml group_vars/staging/vars.yml
# Edit: set staging-specific values (domains, ports, email, etc.)

# 3. Create encrypted secrets
ansible-vault create group_vars/staging/vault.yml
# Fill in all required secrets (see below)

# 4. Place SSL certificates (or enable Let's Encrypt in vars.yml)
mkdir -p files/certificates/staging
cp server.crt server.key files/certificates/staging/

# 5. Deploy to staging
ansible-playbook -i inventory/staging.ini deploy.yml --vault-id staging@prompt
```

### Vault passwords

Each environment uses its own vault password. Two methods:

**Interactive (prompts per environment):**
```bash
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --vault-id itu_rtx_test@prompt
```

**Password files (for CI/CD or automation):**
```bash
# Store passwords (gitignored)
echo "test-vault-password" > .vault-pass-itu_rtx_test

# Use them
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --vault-id itu_rtx_test@.vault-pass-itu_rtx_test
```

**Legacy `--ask-vault-pass` (single password for all environments):**
```bash
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --ask-vault-pass
```

## Inventory Setup

Each inventory file puts the host in an environment group. Ansible automatically loads all files from `group_vars/<group>/`.

```ini
# inventory/itu_rtx_test.ini
[itu_rtx_test]
genieai-test ansible_host=10.0.0.110

[swarm_managers]
genieai-test

[gpu_nodes]
genieai-test

[all:vars]
ansible_user=jerome
```

## Required Vault Secrets

Set in `group_vars/<env>/vault.yml`:

| Variable | Required | Description |
|----------|----------|-------------|
| `arango_password` | always | ArangoDB root password |
| `translation_cache_password` | always | Redis cache password |
| `postgres_password` | always | PostgreSQL superuser password |
| `kong_db_password` | always | PostgreSQL dedicated Kong user password (must differ from `postgres_password`) |
| `keycloak_admin_password` | always | Keycloak master admin console password |
| `genie_admin_password` | always | GENIE realm admin user password (frontend admin) |
| `genie_admin_email` | always | GENIE realm admin user email (required for email verification) |
| `keycloak_db_password` | always | PostgreSQL dedicated Keycloak user password |
| `keycloak_client_secret` | always | OIDC client secret for genie-app |
| `keycloak_proxy_client_secret` | always | Service account secret for admin API proxy |
| `kc_dataprep_client_secret` | always | Dataprep service account secret (client_credentials grant) |
| `kc_mobile_client_id` | always | Mobile app Keycloak client ID (Flutter, public client with PKCE) |
| `kc_mobile_redirect_scheme` | always | Mobile app redirect scheme (e.g. `genieai://`) |
| `email_password` | user registration | SMTP password (omit if `keycloak_verify_email: false`) |
| `hugging_face_hub_token` | GPU node | Hugging Face Hub token (model downloads) |
| `vllm_api_key` | remote GPU | API key for GPU node nginx auth (set in `group_vars/<env>/vault.yml`) |
| `grafana_admin_password` | observability | Grafana admin password (required when `enable_observability=1`) |
| `grafana_client_id` | observability | Keycloak OIDC client ID for Grafana SSO (default: `grafana`, required when `enable_observability=1`) |
| `grafana_client_secret` | observability | Grafana OIDC client secret (required when `enable_observability=1`) |

## Environment Variables (Non-Secret)

Set in `group_vars/<env>/vars.yml`:

### Deployment Options

| Variable | Default | Description |
|----------|---------|-------------|
| `deploy_opea` | `1` | Deploy OPEA/AI services (GPU) |

> **Warning:** `deploy_opea` controls whether the `opea` profile's services (dataprep) are included in the stack, the GPU-tier and dataprep replica counts on Swarm (`DEPLOY_OPEA`), and whether the playbook installs the NVIDIA Container Toolkit on the GPU nodes. It does **not** configure GPU placement or remote GPU endpoints — those are handled by `gpu_node_host` and inventory groups. Setting `deploy_opea: "0"` does not imply "no GPU"; it means "no AI pipeline services".
| `enable_observability` | `0` | Deploy OTel Collector + VictoriaMetrics + VictoriaLogs + VictoriaTraces + Grafana |
| `grafana_admin_user` | `admin` | Grafana admin username |
| `victoriametrics_retention` | `30d` | VictoriaMetrics data retention period |
| `victorialogs_retention` | `30d` | VictoriaLogs data retention period |
| `victoriatraces_retention` | `30d` | VictoriaTraces data retention period |
| `otel_traces_sampler_rate` | `100.0` | Trace sampling percentage (0.0–100.0) |
| `kong_tracing_instrumentations` | `request` | Kong tracing instrumentations (`off`, `request`, `all`). Default `request` — negligible overhead when OTel plugin disabled. |
| `kong_tracing_sampling_rate` | `1.0` | Kong internal trace sampling rate (0.0–1.0). Default `1.0` = 100%, aligned with `otel_traces_sampler_rate`. |
| `otel_exporter_otlp_endpoint` | `http://otel-collector:4318` | OTLP Collector base URL — used by backend (Node.js), OPEA services (Python), and Kong OTel plugin (via restore script). Override for external collectors. |
| `grafana_alert_webhook_url` | `""` | Webhook URL for Grafana alert notifications (empty = disabled) |
| `grafana_alert_email` | `""` | Email address for Grafana alert notifications (empty = disabled) |
| `gpu_env_file` | `env.t4` | GPU defaults file (empty = none). Loaded first; Ansible `.env` takes precedence. |

### Flag values

The deployment compares its flags as strings, and a value written as a
bare YAML integer (`okf_enabled: 1`) is an integer: `1 == '1'` is
false, so a gate that read it raw would take the OFF branch and the
deployment would run green with the tier silently dropped. Every
profile-flag gate normalises the value it reads, so a quoted and an
unquoted value behave identically.

The deployment also **refuses a flag value it cannot interpret** — naming
the flag and the values it accepts — instead of taking the wrong branch
in silence:

| Flag | Accepted values |
|------|-----------------|
| `agent_web_search_enabled`, `enable_observability`, `okf_enabled`, `okf_topic_link_enabled` | `true` or `false` (or `1` / `0`), quoted or not |
| `deploy_opea`, `certbot_replicas` | a non-negative integer (`0` = not deployed) |
| `certbot_staging` | `true` or `false` (or `1` / `0`), quoted or not |
| `chat_streaming_enabled` | `true` or `false` (or `1` / `0`), quoted or not |
| `translation_cache` | `on` or `off` (or `yes` / `no`, `true` / `false`, `1` / `0`), quoted or not |
| `email_secure` | `true` or `false` (or `1` / `0`, `yes` / `no`, `on` / `off`), quoted or not |
| `rocm_pooling` | `true` or `false` (or `1` / `0`), quoted or not (ROCm only; unset = pooling on; validated on the app host only) |

An UNSET flag keeps the deployment's own default. A flag set to an EMPTY
value is refused like any other unreadable value.

The switch flags accept the YAML-idiomatic boolean the operator wrote
unquoted (`okf_enabled: true`). The three profile switches
(`agent_web_search_enabled`, `enable_observability`, `okf_enabled`) render
the CANONICAL `1` / `0` into the `.env` — the spelling every consumer
compares against — and the two of them that feed a derivation
(`okf_enabled` and `agent_web_search_enabled`) read the same spelling as
the `PII_SERVICE_ENABLED` row derives from, so a flag and its derivation
cannot disagree. `okf_topic_link_enabled` renders the canonical `1` / `0`
the same way; UNSET it renders no row at all, and the consumer's own
default is ON (#3364). The boolean flags (`certbot_staging`, `chat_streaming_enabled`)
render the canonical lowercase `true` / `false` their own consumers
compare against, `translation_cache` renders the `on` / `off` the backend
compares against and `email_secure` the `true` / `false` the realm and
the compose SMTP pin share (#3389, #3390 — the word forms map by their
YAML-1.1 reading), and `rocm_pooling` gates the ROCm tier without an `.env`
row of its own.

Set them to one of the accepted values in `group_vars/<env>/vars.yml`.
The Compose side reads some of these same variables as a REPLICA count
(`${OKF_ENABLED:-0}`); the Ansible gates are switches, so a count above
1 is refused rather than silently dropping the tier.

### API Gateway (NGINX)

| Variable | Default | Description |
|----------|---------|-------------|
| `nginx_public_domain` | `localhost` | Public domain/IP |
| `nginx_http_port` | `80` | HTTP port (only set if non-default) |
| `nginx_https_port` | `443` | HTTPS port (only set if non-default) |
| `nginx_permissions_policy` | `camera=(), microphone=(), geolocation=()` | Nginx Permissions-Policy header |
| `kong_trusted_ips` | `10.0.0.0/8` | CIDR range for X-Forwarded-* header passthrough. Kong trusts these IPs for `X-Forwarded-Proto/Host/Port/Prefix`. Docker Compose: `172.16.0.0/12`, Swarm overlay: `10.0.0.0/8` |

### Frontend Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `vue_app_api_url` | `""` | Frontend API URL |
| `vue_app_csp_connect_src` | `""` | Frontend CSP connect sources |

### Backend Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `context_option` | `conversation-with-context-labels` | Conversation mode: `conversation-with-context-labels` (full context) or `single-message` (legacy) |
| `cors_allowed_origins` | `""` | CORS allowed origins |
| `csp_connect_src` | `""` | Nginx CSP connect sources |
| `log_level` | `info` | Log level for backend and document-repository: `error`, `warn`, `info`, `debug` |

### Email Configuration (non-secret)

| Variable | Default | Description |
|----------|---------|-------------|
| `email_host` | `""` | SMTP server |
| `email_port` | `587` | SMTP port |
| `email_secure` | `false` | SMTP TLS (true/false) |
| `email_user` | `""` | SMTP username |
| `email_from` | `""` | Sender email address |

### ArangoDB Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `arango_db` | `genie-ai` | ArangoDB database name (default: `genie-ai` in code) |
| `arango_graph_name` | `GRAPH` | ArangoDB graph name (used by retriever and dataprep) |
| `arango_port` | `8529` | ArangoDB port exposed on host |
| `translation_cache` | `on` | Translation cache toggle (`on`/`off`). Uses Redis with `translation_cache_password` |

### LLM Model Configuration (vLLM)

| Variable | Default | Description |
|----------|---------|-------------|
| `vllm_llm_model_id` | _(MANDATORY on the GPU node — no template default, `deploy-gpu.yml` asserts it before any node change (#2119); undefined stays valid on the app tier, where services auto-discover the served model at `/v1/models`)_ | On the GPU overlay it is rendered verbatim into `--model`/`--served-model-name`. Define it (must match what the GPU serves) in `group_vars/itu_rtx_gpu_api/vars.yml` (NVIDIA) or `vars/rocm_gpu_nodes.yml` (ROCm). |
| `vllm_model_id` | _(undefined)_ | The raw pin spelling — okf-server's escape hatch for a deployment whose OKF legs talk to another server (a proxy whose `/v1/models` is not readable). Applied only while `vllm_llm_model_id` is undefined, and it must name a model the called endpoint serves. |
| `vllm_max_model_len` | `65536` | Maximum context length (template default; not set in group_vars) |
| `vllm_gpu_utilization` | `0.55` | GPU memory fraction (0.1-1.0) |
| `vllm_dtype` | `auto` | Data type (auto, half, bfloat16, float32) |
| `vllm_api_key` | `""` | Optional vLLM API key |

### Translation Model Configuration (vLLM)

| Variable | Default | Description |
|----------|---------|-------------|
| `vllm_translation_model_id` | `google/gemma-3-4b-it` | Translation model. MANDATORY on the GPU node (no template default — `deploy-gpu.yml` asserts it, #2119); defined in `group_vars/all.yml` (NVIDIA) / `vars/rocm_gpu_nodes.yml` (ROCm). |
| `vllm_tool_call_parser` | _(unset — derived: `granite4` for a Granite 4.x `vllm_llm_model_id`, no pin otherwise)_ | The ansible spelling of the main compose's `VLLM_TOOL_CALL_PARSER` lever (#2052) — note the empty-value semantics differ: compose's `${VAR:-...}` treats empty as unset, while here an explicit empty string forces the flags OFF. Unset renders `--enable-auto-tool-choice --tool-call-parser granite4` ONLY for Granite 4.x ids; set it to the model's documented parser to enable tool calling on another model (a Granite 3.x id additionally needs the `granite` parser's chat template, which this surface cannot reference — such a combo boots an unusable tool-calling setup). |
| `vllm_translation_max_model_len` | `8192` | Maximum context length |
| `vllm_translation_dtype` | `auto` | Data type |
| `vllm_translation_gpu_utilization` | `0.9` | GPU memory fraction |
| `vllm_translation_kv_cache_dtype` | `auto` | KV cache data type |

### Embedding & Reranking Models (TEI)

| Variable | Default | Description |
|----------|---------|-------------|
| `embedding_model_id` | `BAAI/bge-large-en-v1.5` | Embedding model for vector search |
| `embedding_query_instructions` | _(unset — built-in table applies)_ | Per-model query-instruction overrides for contrastive / instruction-tuned embedders (issue #1035). Comma-separated `substring=instruction` pairs; substring matched case-insensitively against `TEI_EMBED_MODEL`. Built-in coverage: `BAAI/bge-{large,base,small}-{en,zh}-v1.5`, `hkunlp/instructor`, `nomic-ai/nomic-embed`. Trailing spaces in the instruction value are preserved; commas inside the instruction value are not supported. Example: `"my-org/bge-finetune=Custom instruction: "`. |
| `reranker_model_id` | `BAAI/bge-reranker-v2-m3` | Reranking model |
| `reranking_strategy` | `slice` | Reranker strategy: `slice` (default; top-N), `threshold`, `slice_threshold`, `knee_threshold`, `adaptive` |
| `reranker_top_n` | `3` | Chunks kept for slice/slice_threshold strategies |
| `reranking_threshold` | `0.75` | Threshold for threshold-based strategies |
| `novelty_sigmoid_a` | `20.0` | Adaptive: novelty-to-weight logistic steepness |
| `novelty_sigmoid_b` | `0.25` | Adaptive: novelty-to-weight logistic midpoint |
| `context_decay_factor` | `0.0025` | Adaptive: per-token context-window cost coefficient |
| `min_value_threshold` | `-1.0` | Adaptive: select a chunk only if marginal value > threshold |
| `confidence_rank_decay` | `0.5` | Confidence: exponential rank-decay weight (rank 0 = best doc) |
| `reranker_score_calibration` | `none` | Confidence: `none` \| `sigmoid` — enable sigmoid only if TEI returns raw logits |
| `reranker_score_temperature` | `1.0` | Confidence: temperature for sigmoid calibration |
| `llm_self_confidence_enabled` | `0` | Confidence: opt-in LLM self-grade (`[[CONF:0-100]]` → `self_confidence`); off by default |

### Chat streaming and multi-turn retrieval

| Variable | Default | Description |
|----------|---------|-------------|
| `chat_streaming_enabled` | `true` | Enable SSE streaming for chat responses (`CHAT_STREAMING_ENABLED`). Set to `false` to disable; the web and mobile clients dial only the streaming route, so `false` makes every chat message fail with 501 |
| `multi_turn_mode` | `blend` | Multi-turn retrieval strategy (issue #1091). `condense` = one short LLM call rewrites each follow-up into a standalone retrieval query (retrieval and rerank use the rewritten query); `blend` = the vector-space blending below. Only the exact value `condense` activates condense; a typo'd value skips condense and falls through to stateless retrieval unless the blend flag is on. `condense` overrides `multi_turn_blend_enabled` (a warning names both variables). Fail-closed: a failed rewrite fails the turn with HTTP 503. |
| `multi_turn_condense_history_turns` | `8` | Conversation segments (USER and ASSISTANT messages) fed to the condense rewrite. `0` disables the rewrite (stateless retrieval). Independent of `multi_turn_history_turns` (blend's knob). |
| `multi_turn_condense_max_tokens` | `256` | Output cap (tokens) for the condense rewrite LLM call. A rewrite longer than the cap truncates the guided JSON mid-string → `bad_body` → fail-closed 503. Raise if valid rewrites of multi-clause follow-ups keep failing. |
| `multi_turn_condense_timeout_seconds` | `5.0` | Fail-closed budget (seconds) for the condense rewrite call. A timeout fails the turn (503). Raise for slow GPU nodes. |
| `multi_turn_condense_system_prompt` | *(built-in)* | Overrides the condense rewrite prompt. A custom prompt must still demand JSON-only output — the response is parsed as `{"standalone_query": "..."}` and anything else fails the turn (503). |
| `multi_turn_blend_enabled` | `false` | Multi-turn vector-space blending (issue #833): blend the query embedding with the previous N turns (`V = α·EQ + (1-α)·EH`) so pronoun-heavy follow-ups retrieve the prior turn's subject. Off by default. Only the dense retrieval leg is blended. Ignored when `multi_turn_mode` is `condense`. |
| `multi_turn_blend_alpha` | `0.7` | Query weight α for blending. `1.0` = query-only (equivalent to disabled), `0.0` = history-only. |
| `multi_turn_history_turns` | `1` | Number of prior turns blended. `0` disables even if `multi_turn_blend_enabled` is true. |

### Retriever Configuration

#### Vector Search Tuning

| Variable | Default | Description |
|----------|---------|-------------|
| `retriever_arango_k` | `4` | Top-K results before reranking |
| `retriever_arango_fetch_k` | `20` | K results fetched from ArangoDB |
| `retriever_arango_score_threshold` | `0.1` | Minimum score for retrieval |
| `retriever_arango_distance_threshold` | `1` | Maximum distance threshold |
| `retriever_arango_lambda_mult` | `0.5` | Hybrid search lambda (0=vector only, 1=BM25 only) |
| `retriever_arango_search_start` | `chunk` | Search start node (chunk, document) |
| `retriever_arango_search_mode` | `vector` | Search mode (vector, bm25, hybrid) |
| `retriever_arango_use_approx_search` | `false` | Use approximate search |
| `retriever_arango_distance_strategy` | `COSINE` | Distance strategy (COSINE, DOT, L2, EUCLIDEAN) |
| `retriever_arango_num_centroids` | `1` | Number of centroids for approximate search |
| `retriever_arango_filter_strategy` | `OR` | Filter strategy (OR, AND) |
| `retriever_summarizer_enabled` | `false` | Enable result summarization |

#### ArangoDB Graph Traversal

| Variable | Default | Description |
|----------|---------|-------------|
| `retriever_arango_traversal_enabled` | `false` | Enable ArangoDB graph traversal |
| `retriever_arango_traversal_max_depth` | `2` | Max traversal depth |
| `retriever_arango_traversal_max_returned` | `3` | Max returned results per traversal |
| `retriever_arango_traversal_score_threshold` | `0.5` | Minimum score threshold for traversal results |
| `retriever_arango_traversal_concurrent_batches` | `1` | Concurrent traversal batches |

### Dataprep Configuration (Document Ingestion)

| Variable | Default | Description |
|----------|---------|-------------|
| `labeling_strategy` | `auto` | Document labeling strategy (auto, manual, none) |
| `embedding_label_threshold` | `0.7` | Embedding similarity threshold for labeling |
| `bm25_label_threshold` | `5.0` | BM25 score threshold for labeling |
| `content_extraction_method` | `docling` | Content extraction method (docling, unstructured) |
| `docling_device` | `cpu` | Docling processing device (cpu, cuda, mps) |
| `dataprep_chunk_size_pdf` | `1000` | Chunk size for PDF documents (characters) |
| `dataprep_chunk_size_docx` | `1000` | Chunk size for DOCX documents (characters) |
| `dataprep_chunk_size_xlsx` | `1000` | Chunk size for XLSX documents (characters) |
| `dataprep_chunk_size_pptx` | `1000` | Chunk size for PPTX documents (characters) |
| `dataprep_chunk_size_html` | `1000` | Chunk size for HTML documents (characters) |
| `dataprep_chunk_size_txt` | `1000` | Chunk size for TXT documents (characters) |
| `dataprep_chunk_size_md` | `1000` | Chunk size for Markdown documents (characters) |
| `dataprep_chunk_overlap` | `50` | Overlap between chunks (characters) |
| `dataprep_max_concurrent_batches` | `20` | Max concurrent LLM label batches (code default 20) |

> **Single-replica contract (#1247):** when enabled (`DEPLOY_OPEA=1`), the
> dataprep service runs at most ONE replica. Its ingestion task registry
> (ingest 409 idempotency, `kill_ingest`, `task_status`), the boot-time
> stuck-`Ingesting` recovery and the flock ingest slot pool are all
> per-process. Scaling beyond one replica (`docker service scale`, or editing
> `replicas` in the compose deploy block) breaks them silently — double
> ingests and cross-replica status release. A normal single-replica rolling
> update is safe by design: Swarm's stop-first order (no `update_config` in
> the compose deploy block) stops the old task before the replacement boots,
> and the boot-time recovery releases the orphaned ingest row. Do not scale
> dataprep: multi-replica-safe shared state for all three behaviours (task
> registry, recovery ownership, slot pool) is the prerequisite for scaling
> (#1390), and nothing enforces the limit today — scaling silently breaks
> ingestion correctness.

### Label Selector Prompt

| Variable | Default | Description |
|----------|---------|-------------|
| `label_selector_system_prompt` | (built-in) | System prompt for automatic document labeling (optional, has built-in default with `{labels_list}` placeholder) |

### Contextual Retrieval (ON by default)

Per-chunk LLM document-context prefix → embedding, so chunks carry the document's subject. Labels run on the raw chunk. See `site/content/en/docs/rag-pipeline/contextual-retrieval.md` + `_bmad-output/archived/opea-1.5-upgrade/implementation-artifacts/spec-contextual-retrieval.md`.

Every variable below is emitted by `env.j2` with the value in the "Default" column, so a swarm `.env` states each one explicitly rather than inheriting it. `tests/config-validator` (AC8) fails the build if this table and `docker-compose.yaml` disagree.

| Variable | Default | Description |
|----------|---------|-------------|
| `contextual_retrieval_enabled` | `true` | Prepend an LLM document-context prefix to each chunk so it carries the document's subject. `false` is a true no-op |
| `contextual_strategy` | `per_chunk` | `per_chunk` (one call per batch, section-tailored) or `doc_level` (one call per document, same context on every chunk — N× cheaper) |
| `contextual_label_raw` | `true` | Decoupled mode: label the RAW chunk, use the context ONLY for the embedding (keeps label precision while propagating the subject via the vector) |
| `dataprep_contextual_model` | (empty) | Model for context generation; empty = discover the served model; must support guided JSON |
| `dataprep_contextual_doc_budget` | `0` | `0` = **derived** from the window the endpoint SERVES, discovered at runtime from `VLLM_ENDPOINT` (not from `vllm_max_model_len`, which is only the vLLM-side knob). The context call carries system prompt + document context + batch chunk text and reserves `dataprep_contextual_max_tokens` **per chunk in the batch**; all of that is subtracted from the window and the remainder is the budget. Set `>0` only deliberately — a budget copied from a larger-window deployment overflows this one and the rejected calls fall back to raw chunks silently |
| `dataprep_contextual_doc_budget_doc_level` | `100000` | Max chars of doc text fed to the doc_level context LLM (one call — can afford a larger window). A maximum, not a pin: the window the endpoint serves caps it, so the default cannot overflow a smaller deployment |
| `dataprep_max_model_len` | `0` | `0` = discover the served context window at runtime (from `VLLM_ENDPOINT`): the window of the model the requests name (`dataprep_contextual_model`, else `VLLM_MODEL_ID`), even when the endpoint lists that model after another one. Set `>0` to state the window the endpoint serves — the only lever on a strict OpenAI-compatible provider (its `/v1/models` carries no `max_model_len`). An override wins over discovery, so it also disables the per-model lookup: state it only when discovery cannot answer. An override larger than the served window makes the calls overflow (they fall back to raw chunks) and is warned about |
| `dataprep_contextual_max_tokens` | `512` | Max OUTPUT tokens **per chunk in the batch** for the context-generation LLM. The legacy cap of 200 truncated the JSON under load; 512 = safe margin (model stops early at ~196). A batch of 4 reserves 4× this |
| `contextual_retrieval_prompt` | (built-in) | Prompt for per-chunk context generation (has `{document_context}` placeholder) |

`vllm_max_model_len` (`env.t4` 2048, `env.rtx6000` 65536, compose default 65536) is the vLLM-side memory knob (`--max-model-len`) only. The ingestion budget follows the window the endpoint ACTUALLY SERVES, discovered at runtime — normally the same value, but never a stale copy of it. Note that a 2048-token window is too small to contextualize at all, because the output reservation alone consumes it; that profile ingests raw chunks by design.

### Keycloak Identity Provider (Required)

| Variable | Default | Description |
|----------|---------|-------------|
| `keycloak_realm` | `genie` | Keycloak realm name |
| `keycloak_client_id` | `genie-app` | OIDC client ID |
| `keycloak_valid_redirect_uris` | `http://<domain>:<port>/*` | Valid redirect URIs for OIDC |
| `keycloak_web_origins` | `http://<domain>:<port>` | Allowed web origins |
| `keycloak_additional_realms` | — | Additional realms to configure (optional) |
| `keycloak_google_client_id` | — | Google IdP client ID (optional) |
| `keycloak_google_client_secret` | — | Google IdP client secret (optional, in vault) |
| `keycloak_microsoft_client_id` | — | Microsoft IdP client ID (optional) |
| `keycloak_microsoft_client_secret` | — | Microsoft IdP client secret (optional, in vault) |

**Keycloak Realm Behavior** (configured automatically by `keycloak-config` service, override in `vars.yml`):

| Variable | Default | Required | Description |
|----------|---------|----------|-------------|
| `genie_admin_username` | `genieadmin` | no | Admin username created in GENIE realm |
| `kc_dataprep_client_id` | `genie-dataprep` | no | Keycloak client ID for dataprep service account |
| `keycloak_ssl_skip_verify` | `""` | no | Skip SSL verification for Keycloak API calls (set `"true"` for self-signed certs) |
| `keycloak_password_policy` | — | no | Password policy string (e.g. `length(8) and notUsername`) |
| `keycloak_theme` | `genie` | no | Keycloak theme for every surface the realm serves (login, account, admin, email) — must name a theme the deployed branch ships under `configs/keycloak/themes/`. A deployment spanning several inventory groups must set the same value in each of them |
| `config_bootstrap_allow_rebrand` | `false` | no | Allow a branch whose `app.title` differs from the one the host serves. The guard compares the branch with the copy the host still serves — the copy the mirror is about to replace — so a rename committed in the repository blocks the deploy until the flag is set: set it to `true`, deploy (every node takes the new title), then set it back to `false`. Leaving it on disables the re-brand guard for later branches too |
| `config_bootstrap_theme_entrypoints` | `[login, account, admin, email]` | no | The theme subtrees the deployment's theme must carry. Narrow it for a theme that serves only some of the realm's screens |
| `keycloak_access_token_lifespan` | — | no | Access token lifespan (e.g. `300` seconds, `5m`) |
| `keycloak_sso_session_idle_timeout` | — | no | SSO session idle lifespan in seconds; after this much idle time the browser session dies and the next page load requires a full re-login (#1834). Compose default `28800` (8 h); unset leaves Keycloak's built-in 30-minute default in force |
| `keycloak_sso_session_max_lifespan` | — | no | SSO session maximum lifespan in seconds — the hard wall after which every user logs in again regardless of activity (#1834). Compose default `604800` (7 d); unset leaves Keycloak's built-in 10-hour default in force |
| `keycloak_registration_enabled` | — | no | Enable user self-registration (`true`/`false`) |
| `keycloak_verify_email` | — | no | Require email verification for new users |
| `keycloak_reset_password` | — | no | Allow users to reset their password |
| `keycloak_login_with_email` | — | no | Allow email-based login |
| `keycloak_duplicate_emails` | — | no | Allow duplicate emails across users |
| `keycloak_brute_force` | — | no | Enable brute-force attack protection |
| `keycloak_i18n_enabled` | — | no | Enable internationalization in login UI |
| `keycloak_locale` | — | no | Default locale for login UI |

Keycloak is proxied by NGINX at `/auth/*`. The `keycloak-config` service automatically applies realm configuration (clients, roles, mappers) on startup.

See `site/content/en/docs/configure/keycloak-admin-guide.md` for admin console access and `site/content/en/docs/configure/external-idp-integration-guide.md` for external IdP setup.

### Let's Encrypt Certificate Management (optional)

| Variable | Default | Description |
|----------|---------|-------------|
| `certbot_email` | — | Email for Let's Encrypt notifications (required to enable) |
| `certbot_replicas` | `0` | Set to `1` to deploy the certbot service (Swarm activation) |
| `certbot_staging` | `false` | Use Let's Encrypt staging server (avoids rate limits). Accepts `true`/`false` (or `1`/`0`), quoted or not; the rendered `.env` always carries the lowercase spelling the certbot entrypoint compares against |

To enable automatic SSL certificates via Let's Encrypt, set `certbot_email` and `certbot_replicas: "1"` in `group_vars/<env>/vars.yml`:

```yaml
certbot_email: "admin@example.com"
certbot_replicas: "1"
```

When enabled:
1. The certbot service starts alongside the stack (on the gateway node)
2. It obtains a Let's Encrypt certificate for `nginx_public_domain` via HTTP-01 challenge
3. Certificates are written to `secrets/ssl/server.crt` and `server.key` (replacing self-signed or manual certs)
4. Automatic renewal runs every 12 hours with nginx reload

**Requirements:**
- Port 80 must be accessible from the internet (for HTTP-01 challenge)
- `nginx_public_domain` must be a valid FQDN with DNS A/AAAA record pointing to the server
- First-time setup: set `certbot_staging: "true"` to test without hitting Let's Encrypt rate limits

**Note:** When Let's Encrypt is enabled, the `self_signed_certs` setting still applies as an initial fallback — Ansible generates self-signed certs during `prepare`, then certbot replaces them after deployment.

### Docker Swarm Multi-Node

| Variable | Default | Description |
|----------|---------|-------------|
| `swarm_registry_url` | `registry.gitlab.com/international-telecommunications-union/genie-ai` | Container registry URL (GitLab Container Registry) |
| `data_dir` | `./data` | Data directory (relative to deploy_dir) |

Shared variables in `group_vars/all.yml`:

| Variable | Default | Description |
|----------|---------|-------------|
| `deploy_dir` | `/opt/genieai` | Deploy path |
| `data_dir` | `./data` | Data directory (relative to deploy_dir) |
| `repo_url` | — | Git repository URL |
| `repo_branch` | `main` | Git branch |
| `stack_name` | `genieai` | Docker Swarm stack name |
| `compose_file` | `docker-compose.yaml` | Compose file name |
| `self_signed_certs` | `true` | Auto-generate self-signed certs |
| `deploy_stabilization_timeout` | `900` | Max seconds to wait for services |
| `docker_version_pin` | `5:28.5.*` | Docker package version pin |
| `nvidia_version_pin` | `1.18.*` | NVIDIA toolkit version pin |
| `nvidia_driver_branch` | `"580"` | NVIDIA driver branch locked on the GPU node — selects the pinning package AND the driver meta installed when missing (never upgrades an installed driver) |

### Agent Tier (agentic chat)

The agent tier is always on (#3127 Phase 2: the agentic path is the only
answering path).

| Variable | Default | Description |
|----------|---------|-------------|
| `agent_web_search_enabled` | `"0"` | Run the agent's web-search sub-tier (searxng + the PII sidecar) |
| `agent_arango_password` | — | The agent run store's own ArangoDB credential (required) |
| `agent_audit_key` | — | The run store's integrity key (ADR-018 R9) — required: a run whose evidence cannot be keyed is refused (503 naming the knob) |
| `agent_runtime_id` | `custom-minimal-loop` | The runtime the agent-service serves (`custom-minimal-loop` / `pydantic-ai` / `deep-agents`); it must match the IMAGE the deployment pulls. The default names the BASE image's runtime — set it when the deployment pulls a VARIANT build; the deploy REFUSES an emptied value (it has no render step, so the refusal belongs there — the #2507 assert in `deploy.yml`) |
| `agent_run_max_*`, `agent_tool_*`, `agent_verdict_judge_timeout_ms` | the reference budget | The run's own budget (steps, model calls, tool calls, tokens, evidence bytes, wall clock) and the per-tool bounds. They ship with the deployment: a venue that switches the tier on needs the two credentials, not a hand-sized budget — override a knob in the venue's `group_vars` when it sizes its own runs. Sizing guidance: `docs/agent-budget-deadline-pairs.md` |
| `agent_translation_max_tokens`, `agent_translation_max_calls` | `40000` / `34` | The backend's answer-translation allowances. The allowance is the TURN's budget — the run's own usage is spent from it — so the reference covers the run's own spend plus the translation's pass (the call side counts the run's charged calls, which the residual contract charges twice over for the auxiliary calls, plus the pass's core count); an allowance below the run's own spend leaves the translation nothing to spend (the answer silently stays English) |

Three facts the operator needs:

- **Swarm carries no ordering.** The resolved compose file the stack
  deploys has no `depends_on` (the play strips it — `docker stack deploy`
  rejects it): the agent-service may start before the run-store one-shot
  has provisioned the agent's database and credential. Until it has, the
  agent's corpus reads are refused by ArangoDB and the retrieval comes
  back empty (the leg logs the error). The deploy therefore checks that
  the one-shot COMPLETED before it reports success — a failed
  provisioning stops the deploy instead of leaving an unprovisioned store
  behind a green deployment.
- **The retrieval knobs stay at the agent's own values.**
  `retriever_arango_search_mode` and its siblings tune the legacy
  retriever; the agent's adapter serves `vector` / `chunk` / `COSINE` /
  `AND|OR` only, so the deploy refuses a combination the agent lane
  cannot serve (the chart refuses the same ones at render). The agent
  lane runs hybrid retrieval by default while
  `RETRIEVER_HYBRID_RETRIEVAL_ENABLED` is on (it is on by default), so
  leaving the search mode at `vector` costs no hybrid recall.

### OKF Tier (knowledge base)

The OKF tier is dark by default; `okf_enabled: "1"` (or `okf_enabled: true`)
turns it on.

| Variable | Default | Description |
|----------|---------|-------------|
| `okf_enabled` | `"0"` | Run the OKF tier (okf-server, ragas-service; the PII sidecar runs when this OR `agent_web_search_enabled` is on) |

**The compose profile follows the flag, exactly like the agent tier.**
The tier's services are `profiles: [okf]`, and `docker compose config`
drops a profile-gated service unless the profile is active — so the
deploy play adds `--profile okf` to its compose commands when
`okf_enabled` is `"1"`. Without it the deployment runs green, every OKF
surface outside the containers answers, and the containers themselves
are absent.

## Playbook Tags

| Tag | Description |
|-----|-------------|
| `install` | Docker, NVIDIA toolkit, Swarm init, registry |
| `prepare` | Git clone, directories, SSL certs |
| `build` | Docker login to GitLab Container Registry (no longer builds — pulls pre-built CI images) |
| `deploy` | Generate .env, validate, deploy stack, verify |

```bash
# Full deployment
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --vault-id itu_rtx_test@prompt

# Rebuild and redeploy (no install/prepare)
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --tags build,deploy --vault-id itu_rtx_test@prompt

# Redeploy only (existing images and .env)
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --tags deploy --vault-id itu_rtx_test@prompt
```

### Git credentials with `--tags deploy`

The `prepare` play prompts for git credentials via `vars_prompt`. When using `--tags deploy` only, these prompts still appear (Ansible evaluates `vars_prompt` before tag filtering). To avoid the prompts, pass credentials as extra vars:

```bash
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --tags deploy --vault-id itu_rtx_test@prompt \
  --extra-vars "git_username=YOUR_USER git_token=YOUR_TOKEN"
```

## Image Tags and Per-Service Overrides

By default every service pulls the same registry tag via `genie_ai_image_tag`
(the branch-name tag is mutable and always points at the branch's latest CI
build; the `<branch>-<sha>` tag is immutable). `genie_ai_global_tag` is the
former name — still read as a fallback for one release, then removed.

To pin only specific images to a different tag while the rest keep the
global one, pass `image_tag_overrides`:

```bash
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --vault-id itu_rtx_test@prompt \
  --extra-vars '{"repo_branch":"main","genie_ai_image_tag":"main","image_tag_overrides":{"genie-ai-reranker":"dev-el-salvador"}}'
```

An `image_tag_overrides` entry names the EXACT tag: it is never given the
variant suffix below.

### The slim variant

The model-serving images (the reranker, the retriever, the dataprep) are also
published under a slim tag — the same service code without the model stack
(no PyTorch, no CUDA wheels, no local weights). On a node whose model calls
all go to an external GPU API they are ~10x smaller, which is what keeps the
node's image disk out of the eviction range.

```bash
ansible-playbook -i inventory/itu_rtx_test.ini deploy.yml --vault-id itu_rtx_test@prompt \
  --extra-vars '{"repo_branch":"main","genie_ai_image_tag":"main","genie_ai_opea_image_tag_suffix":"-slim"}'
```

It applies to those three images and to nothing else: the CI publishes a
slim build for exactly those three, so there is no slim variant of the
others to select. The slim dataprep delegates the document conversion to a
remote docling-serve, so it needs `DOCLING_ENDPOINT` set (see the
environment file's Section 14).

The suffix COMPOSES onto the version tag: the version it is applied to must
be a tag the CI publishes a slim build of (the branch tag, a release tag).
It does not compose the immutable sha-pinned form (`:main-slim-<sha>`) — the
CI publishes that one with the suffix BEFORE the sha — so pin it by name in
the per-image override.

- **Keys** must be image names from `deploy/ansible/tasks/deploy-shared-facts.yml`
  (`genieai_images`). The deploy fails with `Validate image_tag_overrides keys
  against known image names` on a typo'd key or an empty value — the override
  never silently falls back to the global tag.
- **Pass `--extra-vars` as a single JSON object.** ansible-core 2.20 silently
  drops nested dicts in mixed `key=value` CLI strings: the override dict arrives
  empty, the validation task is skipped, and everything deploys on the global
  tag. Symptom: `Validate image_tag_overrides keys against known image names`
  missing from the deploy output.
- The rendered `.env` gets `GENIE_AI_<NAME>_IMAGE_TAG` per service; CI
  (`tests/config-validator/`) cross-checks those var names against
  docker-compose references, so a template/compose drift fails the pipeline
  instead of silently reverting to the global tag.

## GPU Configuration

To deploy without GPU/OPEA services, set in `group_vars/<env>/vars.yml`:
```yaml
deploy_opea: "0"
gpu_env_file: ""
```

GPU env file options (provide GPU-specific defaults in `docker-compose.yaml`):
- `env.t4` — NVIDIA T4 (16GB VRAM)
- `env.rtx6000` — RTX 6000 ADA (48GB VRAM)

The GPU env file is loaded first, then the Ansible-generated `.env` is loaded on top.
**Ansible `.env` values take precedence** over GPU env file values for any duplicate variables.
This allows per-environment tuning via Ansible while keeping GPU defaults in the committed files.

### Remote GPU Node (Optional)

GENIE.AI supports a standalone GPU node architecture. Instead of running
AI services alongside the app stack, deploy a dedicated GPU node with its own compose file
and nginx reverse proxy. The app node connects to the GPU node via HTTPS (configurable via `gpu_https_port`, default 443)
with path-based routing and API key authentication.

#### Deploy the GPU Node

The GPU node has its own Ansible playbook (`deploy-gpu.yml`) and inventory group:

```bash
# 1. Create inventory (separate group for the GPU node)
cp inventory/inventory.example inventory/my-gpu.ini
# Edit: set [my-gpu] group, update host IP

# 2. Create environment config directory
mkdir -p group_vars/my-gpu
cp group_vars/itu_rtx_gpu_api/vars.yml group_vars/my-gpu/vars.yml
# Edit: set gpu_public_domain, certbot_email, etc.

# 3. Create encrypted secrets (GPU node vault)
ansible-vault create group_vars/my-gpu/vault.yml
# Required: hugging_face_hub_token, gpu_api_keys (list of {name, key} entries)

# 4. Deploy
ansible-playbook -i inventory/my-gpu.ini deploy-gpu.yml --vault-id my-gpu@prompt
```

Tagged re-runs:
```bash
ansible-playbook -i inventory/my-gpu.ini deploy-gpu.yml --vault-id my-gpu@prompt --tags install    # Docker + NVIDIA toolkit + driver version locking
ansible-playbook -i inventory/my-gpu.ini deploy-gpu.yml --vault-id my-gpu@prompt --tags prepare    # Render configs (nginx, API keys, compose)
ansible-playbook -i inventory/my-gpu.ini deploy-gpu.yml --vault-id my-gpu@prompt --tags deploy     # Deploy + smoke tests
```

#### GPU Node Services

| Path | Backend | Description |
|------|---------|-------------|
| `/llm/` | vLLM (LLM inference) | OpenAI-compatible chat completions |
| `/translation/` | vLLM (Translation) | Translation model inference |
| `/embed/` | TEI (Embedding) | Text embedding for vector search — the TEI request shape (`{inputs, truncate}`) |
| `/v1/embeddings/` | TEI (Embedding) | The same embedder in the OpenAI request shape (`{model, input}`) — what the GPU pooling instance serves. The upstream is selectable per deployment: `tei-embedding:80` on NVIDIA, `vllm-embedding:8000` on ROCm while `rocm_pooling` is true (`gpu_embedding_upstream`), and `tei-embedding:80` again when `rocm_pooling: false` |
| `/rerank/` | TEI (Reranking) | Result reranking |
| `/docling/` | docling-serve | Document extraction |

All services are behind nginx with TLS termination and API key authentication (default port 443, configurable via `gpu_https_port`).

#### GPU Node Vault Secrets

| Variable | Description |
|----------|-------------|
| `hugging_face_hub_token` | Hugging Face Hub token (model downloads) |
| `gpu_api_keys` | List of API keys: `[{name: "key-name", key: "actual-api-key"}]` |

#### GPU Node Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `gpu_public_domain` | `gpu.example.com` | Public domain (CN in TLS cert) |
| `gpu_self_signed_certs` | `true` | Generate self-signed certs (set `false` for Let's Encrypt) |
| `gpu_env_file` | `""` | GPU defaults file (empty = none) |
| `gpu_node_host` | `""` | Remote GPU node hostname/IP (set in app node env to route AI services) |
| `vllm_api_key` | `""` | API key for GPU node nginx auth (set in app node vault) |
| `model_ssl_skip_verify` | `""` | Disable SSL cert verification for model-calling services (`"1"` for self-signed certs, empty = verify) |
| `opea_api_key` | `""` | API key injected into OPEA outbound HTTP calls (typically same as `vllm_api_key`) |

#### Connect the App Node to the GPU Node

When `gpu_node_host` is set in `group_vars/<env>/vars.yml`, Ansible automatically:

1. Sets `GPU_MODEL_REPLICAS=0` (skips GPU-heavy containers on the app node)
2. Generates endpoint URLs: `VLLM_ENDPOINT`, `VLLM_TRANSLATION_ENDPOINT`, `EMBEDDING_SERVICE_URL`, `RERANKER_SERVICE_URL`, `DOCLING_ENDPOINT`
3. Propagates `VLLM_API_KEY` from vault

For manual setup (Compose mode), set in `.env` (Section 14):

```bash
GPU_NODE_HOST=<gpu-node-host>       # GPU node IP or hostname
GPU_MODEL_REPLICAS=0                # Skip local GPU containers
VLLM_API_KEY=<your-api-key>         # API key from GPU node (sent as Authorization: Bearer)
MODEL_SSL_SKIP_VERIFY=1             # If GPU node uses self-signed certs
```

> **Note:** `MODEL_SSL_SKIP_VERIFY` is independent of `gpu_node_host`.
> It controls SSL bypass baked into the model-calling Docker images via `genie_ssl_patch.py`.
> Use `MODEL_SSL_SKIP_VERIFY=1` only with self-signed certs — omit for Let's Encrypt or public CAs.

#### Self-Signed Certificates — Decision Matrix

Three Ansible variables control TLS verification for self-signed certificates in services not covered by NGINX termination. Each covers a different layer:

| Ansible Variable | Environment Variable | Services | When to set |
|---|---|---|---|
| `node_tls_reject_unauthorized` | `NODE_TLS_REJECT_UNAUTHORIZED` | backend, document-repository | `self_signed_certs: true` (set to `"0"`) |
| `model_ssl_skip_verify` | `MODEL_SSL_SKIP_VERIFY` | model-calling services | Remote GPU node uses self-signed cert |
| `keycloak_ssl_skip_verify` | `KEYCLOAK_SSL_SKIP_VERIFY` | dataprep-arango-service | Keycloak behind NGINX with self-signed cert |

**Quick reference — which variables to set by scenario:**

| Scenario | `node_tls_...` | `opea_ssl_...` | `keycloak_ssl_...` |
|---|---|---|---|
| Local, self-signed NGINX, no remote GPU | `"0"` | — | — |
| Local, remote GPU, self-signed cert | `"0"` | `"1"` | — |
| Production, real CA certificates | — | — | — |
| Production/air-gapped, self-signed NGINX + remote GPU | `"0"` | `"1"` | `"1"` |

`—` = use default (verify certs). All three are opt-in via `group_vars/<env>/vars.yml`.

For detailed explanations of each variable and the underlying mechanisms, see [Self-Signed Certificates](../../site/content/en/docs/deploy/docker-compose-setup.md#option-a--self-signed-default-dev-only).

### ROCm GPU Node (AMD Strix Halo — gfx1151)

The ROCm path is the SAME playbook as the NVIDIA one — one file set, the
vendor axis is the host's inventory group:

```bash
# 1. Inventory (add the node to gpu.ini — both vendor groups may share it)
cp inventory/gpu.ini.example inventory/gpu.ini     # add the node under [rocm_gpu_nodes]

# 2. Non-secret config lives in vars/rocm_gpu_nodes.yml
#    (image pins, GIDs, ports, gpu_embedding_upstream, TEI caps — edit per host)

# 3. Encrypted secrets (ROCm GPU node vault)
#    NOTE: this vault is NOT in the repository — the other environments'
#    vaults are committed encrypted, but the ROCm node's secrets are
#    per-GPU-node, so the file is created here and loaded via the plays'
#    vars_files (NOT group_vars/: a directory there must match an inventory
#    group name, which is how an earlier revision silently loaded nothing).
ansible-vault create vars/vault-rocm-gpu.yml --vault-id rocm@prompt
# Required: hugging_face_hub_token, gpu_api_keys (list of {name, key})

# 4. Deploy (same tags as the NVIDIA path: install / prepare / deploy)
ansible-playbook -i inventory/gpu.ini deploy-gpu.yml --tags install,prepare,deploy --vault-id rocm@prompt
```

The playbook renders the GPU-node stack from ONE template —
`docker-compose.gpu.yaml.j2`, whose `gpu_vendor == 'rocm'` branch renders
the image pins, the device rows, the pooling service (`vllm-embedding`) —
plus the gpu-proxy template, whose `/rerank/` route stays on the TEI
reranker (`tei-reranker:80`; the remaining caller is retrieval-service,
which speaks the TEI `/rerank` shape) and whose `/v1/embeddings/` route
flips its upstream to the vLLM pooling instance via
`gpu_embedding_upstream` (default `vllm-embedding:8000` — the node's
third vLLM instance; the TEI-shaped `/embed/` route stays on the CPU TEI,
because retrieval-service's TEI embedding adapter and the okf-server's
frontmatter service speak that shape and vLLM serves no TEI `/embed`
route). The
deploy plays pass `--profile rocm-models` when `rocm_pooling` is true
(the default; there is no COMPOSE_PROFILES shortcut — it is a CLI-level
variable). Every reader of the flag — these plays, the compose and proxy
templates, and `env.j2` for the app `.env`'s embedding pin — applies the
profile flags' spelling test, so `false` gates the same quoted or not.
With `rocm_pooling: false` the template omits `vllm-embedding`
and the proxy keeps `/v1/embeddings` on TEI. The TEI batch
caps (`tei_embedding_max_batch_tokens`, `tei_reranking_max_batch_tokens`,
`tei_reranking_max_concurrent_requests`) are mirrored in
`vars/rocm_gpu_nodes.yml` — CPU TEI inflates candle buffers at the
GPU-sized defaults (16.3 GiB RSS measured at 8192/32); if you lower the
caps, also set `tei_reranking_auto_truncate: true` (the template defaults
it to `false`).

Two flags wire the APP stack to this node (both render app-side `.env`
sections in `templates/env.j2`):

| Flag | Where | Renders | Notes |
|------|-------|---------|-------|
| `rocm_gpu_node_local: true` (+ `gpu_https_port`) | the ROCm host's own `vars/rocm_gpu_nodes.yml`, mirrored in the app host's `group_vars` (`deploy.yml` does not read the vars file) | **Section 18B** — co-located endpoints (`https://<ansible_host>:<port>/...`), `MODEL_SSL_SKIP_VERIFY=1` (unconditional — the node cert is self-signed), `GPU_MODEL_REPLICAS=0`, and the embedding rows: the vLLM pair (`EMBEDDING_BACKEND=vllm` + `EMBEDDING_VLLM_ENDPOINT`) when `rocm_pooling` is true, plus `RAGAS_EMBED_BASE_URL` + `RAGAS_EMBED_API=openai` in both states. Also **suppresses Section 20** (`model_ssl_skip_verify`) so dotenv last-wins cannot undo the forced skip | single-server: app stack shares the host with the GPU-node stack |
| `rocm_gpu_node_remote: true` | the APP host's `group_vars` (plus `gpu_node_host`, and `rocm_pooling` when disabling pooling) | **Section 18** — remote endpoint overrides plus the same embedding rows (forced SSL skip — the node cert is self-signed) | GPU node is a separate machine |
The vLLM pair moves dataprep's corpus embedding onto the node's GPU
pool (`EMBEDDING_VLLM_ENDPOINT`); retrieval-service's query embedding and
reranking stay on the node's TEI endpoints (`EMBEDDING_SERVICE_URL` /
`RERANKER_SERVICE_URL`, TEI shape). Unset = the NVIDIA path,
byte-identical: the node keeps the CPU TEI and dataprep keeps the TEI
embedding endpoint. With `rocm_pooling: false`, the vLLM pair is omitted
and dataprep also stays on the TEI `/embed/` route.

The RAGAS embedder follows the node's proxy: both sections render
`RAGAS_EMBED_BASE_URL=<node>/v1` **with** `RAGAS_EMBED_API=openai`. The
pair must move together — the shared default (`tei`) posts `{base}/embed`,
and the proxy answers 404 on `/v1/embed`. The OpenAI dialect is right in
both pooling states, because `/v1/embeddings` fronts the vLLM pooling
instance while `rocm_pooling` is true and TEI's own OpenAI-compatible
route when it is false.

Section 19 (`node_tls_reject_unauthorized`) and Section 21
(`keycloak_ssl_skip_verify`) behave as documented in the self-signed
decision matrix above. Sizing (GTT claims, windows, the three-vLLM
fleet): see the ROCm section of
`site/content/en/docs/deploy/gpu.md`.

## Port Configuration

If ports 80/443 are occupied (e.g. by another stack), override them in your environment config:

```yaml
# group_vars/<env>/vars.yml
nginx_http_port: "1080"
nginx_https_port: "1443"
```

The playbook generates `.env` with these values, and `docker-compose.yaml` uses them as published ports. Only set non-default values — defaults (80, 443, 5000) are omitted from `.env` automatically.

## Docker and NVIDIA Version Pinning

Docker and NVIDIA Container Toolkit packages are **version-pinned** and **held** via `dpkg --set-selections` to prevent accidental upgrades breaking the deployment.

| Package group | Pin | Config |
|---------------|-----|--------|
| Docker | `5:28.5.*` | `docker_version_pin` in `all.yml` |
| NVIDIA toolkit | `1.18.*` | `nvidia_version_pin` in `all.yml` |

To upgrade: change the pin value in `all.yml`, then run with `--tags install`. The playbook will unhold, upgrade, and re-hold the packages.

### NVIDIA driver branch locking

The DRIVER follows a different model — NVIDIA's official
[version-locking](https://docs.nvidia.com/datacenter/tesla/driver-installation-guide/latest/version-locking.html)
mechanism, no `dpkg` holds: the play installs the
`nvidia-driver-pinning-<nvidia_driver_branch>` package from the CUDA apt
repository (added by the play), which pins the whole driver family — bare
metapackages included — to the branch. The play verifies the lock (the
`apt-cache policy` candidate of a bare meta must match the branch) and keeps
the driver family out of `unattended-upgrades` (the drop-in
`51-nvidia-unattended-blacklist` owns the package blacklist via `#clear` —
entries defined in earlier `apt.conf.d` files are wiped; migrate live entries
into it). It also makes the driver **presence** declared state: the play
installs the branch-appropriate driver meta when missing and marks it
manual — its strict `Depends:` chain carries the whole family, so `apt
autoremove` can never sweep the driver (it ships as auto-installed
`cuda` dependents, and a toolkit jump orphans it — how the GPU node
lost it, 2026-12-29; the old `cuda-*` toolkits keep being autoremovable,
they name no nvidia package). It does **not** upgrade the driver: a
branch change stays a deliberate maintenance action, and the play REFUSES
(by design) when the installed branch differs from the knob — the refusal
lands AFTER the pin has been swapped, and the message names the exact meta
to install by hand. The branch-switch order is: edit
`nvidia_driver_branch` → run the play (refuses, pin swapped) →
`apt install` the printed driver meta (`nvidia-driver-<new>-open` below
590; unsuffixed `nvidia-driver-open` from 590) → re-run the play (family
converges, DKMS rebuilds, the play loads the module and proves
`nvidia-smi` on a repaired node; a reboot at a quiet moment remains the
clean path for a live driver change). The old branch's packages become
`rc` dpkg tombstones — inert for the play's detection; purge them at
leisure. The play asserts the node runs Ubuntu 22.04 — the CUDA pool and
pinning packages are release-pinned.

## Post-Deploy Verification

The `deploy` tag automatically verifies:

1. **Service stabilization** — waits for all services to appear in Swarm
2. **Replica health** — checks all running services have at least 1 replica (excludes one-shot init services and disabled 0/0 services)
3. **Backend health** — polls `/api/health` via HTTPS
4. **Frontend** — polls `/` via HTTPS

If any running service has 0 replicas, the playbook fails. One-shot services (`kong-config`, `kong-migrations`, `postgres-init`, `keycloak-config`) and intentionally disabled services (0/0 replicas) are excluded.

### Keycloak Verification

After deployment, verify Keycloak is running:
```bash
# Check Keycloak service health
ssh node "docker service ls --filter name=genieai_keycloak"

# Access master admin console
# URL: https://<NGINX_PUBLIC_DOMAIN>/auth/admin/
# Username: admin
# Password: <keycloak_admin_password from vault>
# Note: GENIE realm admin (genie-admin) has separate credentials (genie_admin_password)
```

### Variable Substitution and Resolved Compose File

Docker Swarm (`docker stack deploy`) does **not** automatically load `.env` files like Docker Compose does. To ensure environment variables are correctly substituted:

1. The playbook verifies that critical vault variables (ARANGO_PASSWORD, POSTGRES_PASSWORD, KC_DATAPREP_CLIENT_SECRET) are set in the `.env` file before deployment
2. It generates a resolved `docker-compose.resolved.yaml` with all variables substituted using `docker compose config` (the source template is never modified)
3. Post-processing fixes known `docker compose config` issues:
   - **Port integers**: `docker compose config` converts published ports to strings (e.g. `"80"` instead of `80`), which Swarm rejects. A `sed` fix restores them to integers.
   - **`name:` properties**: `docker compose config` adds `name:` properties that Swarm does not support. A `sed` fix removes them.
4. The resolved file is deployed to the Swarm
5. The resolved file is set to mode `0600` since it contains secrets

The source template (`docker-compose.yaml`) is never modified — resolved output is written to `docker-compose.resolved.yaml`. Tagged re-runs (`--tags build,deploy`) correctly re-resolve variables since the source always contains template references.

**Note on CSP values**: Variables containing CSP keywords like `'self'` must be quoted in the `.env` file (e.g. `CSP_CONNECT_SRC="'self' https://example.com"`). Without quotes, `docker compose config`'s YAML parser strips the single quotes, breaking the CSP directive. The Ansible template handles this automatically.

## Teardown

```bash
# Remove stack (preserve volumes)
ansible-playbook -i inventory/itu_rtx_test.ini teardown.yml --vault-id itu_rtx_test@prompt

# Remove stack + volumes
ansible-playbook -i inventory/itu_rtx_test.ini teardown.yml --vault-id itu_rtx_test@prompt \
  -e "teardown_remove_volumes=true"

# Remove stack + volumes (+ legacy local registry if present)
ansible-playbook -i inventory/itu_rtx_test.ini teardown.yml --vault-id itu_rtx_test@prompt \
  -e "teardown_remove_volumes=true" \
  -e "teardown_remove_registry=true"  # only needed for old deployments with localhost:5000
```

## Troubleshooting

### "Missing required vault variable"
```bash
ansible-vault edit --vault-id <env>@prompt group_vars/<env>/vault.yml
# Ensure all secrets listed in the Vault Secrets table are set
```

### `'swarm_registry_url' is undefined` or `'image_tag' is undefined`

These variables are computed by `tasks/deploy-shared-facts.yml` during the `build` tag. If you skip the build tag and go directly to `deploy`, the facts are missing.

**Fix:** Always include `build` before `deploy`, or run both together:
```bash
ansible-playbook -i inventory/<env>.ini deploy.yml --tags build,deploy --vault-id <env>@prompt
```

### `'nginx_permissions_policy' is undefined`

The `nginx_permissions_policy` variable has a default in `group_vars/all.yml`. This error occurs if a custom `group_vars/<env>/vars.yml` explicitly sets `nginx_*` variables but omits this one, or if `all.yml` was removed.

**Fix:** Add to `group_vars/<env>/vars.yml`:
```yaml
nginx_permissions_policy: "camera=(), microphone=(), geolocation=()"
```

### `Permission denied (publickey)`

SSH key not configured on the target host, or connecting with wrong user.

**Fix:**
```bash
# Copy your public key to the target host
ssh-copy-id <user>@<host>

# WSL users: if keys are on a Windows mount (permissions 777), SSH refuses them
# Copy to WSL home instead:
cp -r /mnt/c/Users/<you>/.ssh ~/.ssh
chmod 700 ~/.ssh && chmod 600 ~/.ssh/*
```

### Keycloak realm import fails with "Invalid sender address 'null'"

The `smtpServer` block in the Keycloak realm template (`configs/keycloak/genie-realm.yaml`) is always present. If `EMAIL_FROM` is empty (the default), Keycloak rejects the realm configuration during import.

**Fix:** Set `email_host` and `email_from` in your group_vars:

```yaml
# group_vars/<env>/vars.yml
email_host: "smtp.example.com"
email_from: "noreply@example.com"
```

This is required when `keycloak_verify_email` or `keycloak_reset_password` is set to `true`.

### "Missing required vault variable: kc_mobile_client_id"

The `kc_mobile_client_id` and `kc_mobile_redirect_scheme` vault variables are validated by the playbook but may be missing from older vault files.

**Fix:** Add them to your vault:
```bash
ansible-vault edit --vault-id <env>@prompt group_vars/<env>/vault.yml
```
```yaml
kc_mobile_client_id: "genie-mobile"       # Keycloak public client ID for Flutter app
kc_mobile_redirect_scheme: "genieai://"    # Mobile app redirect URI scheme
```

### Docker build fails
```bash
ssh node "cd /opt/genieai && docker build -f components/gov-chat-frontend/Dockerfile -t test:latest components/gov-chat-frontend/"
```

### Services keep restarting
```bash
ssh node "docker service ps genieai_<service> --no-trunc"
ssh node "docker service logs genieai_<service> --tail 50"
```

### GPU not detected
```bash
ssh node "docker run --rm --gpus all nvidia/cuda:12.0-base nvidia-smi"
```

### No space left on device
```bash
ssh node "docker system prune -a"
# Then redeploy with --tags build,deploy
```

### Verify deployment
```bash
ssh node "docker service ls"
ssh node "curl -sk https://localhost/api/health"
```
