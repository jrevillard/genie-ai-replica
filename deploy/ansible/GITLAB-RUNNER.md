# GENIE.AI - GitLab Runner Deployment

Ansible playbook to install and configure a GitLab Runner with Docker executor for CI/CD jobs, including testcontainers support.

## Architecture

```
10.0.0.100 (dedicated runner host)
├── Docker Engine (userns-remap DISABLED — see note below)
│   └── daemon.json: {} (no userns-remap; required for docker buildx)
├── docker-socket-proxy (tecnativa/docker-socket-proxy)
│   ├── Listens on 127.0.0.1:2375
│   ├── Mounts /var/run/docker.sock:ro
│   └── Filters Docker API (default-deny)
├── gitlab-runner (binary, systemd service)
│   └── config.toml
│       ├── executor = "docker"
│       ├── DOCKER_HOST=tcp://127.0.0.1:2375
│       ├── privileged = false, devices = ["/dev/kvm"] (Android emulator)
│       └── concurrent = 2, limit = 2, 4g RAM, 2 CPUs
└── CI jobs → socket proxy → Docker Engine
```

### Security layers

| Layer | Mechanism | Purpose |
|-------|-----------|---------|
| API filtering | docker-socket-proxy | Default-deny; CONTAINERS/IMAGES/NETWORKS/VOLUMES/EXEC/POST/BUILD/AUTH/DISTRIBUTION allowed (AUTH + DISTRIBUTION required for CI registry login/push) |
| Container restrictions | config.toml | `privileged=false`, memory/CPU limits, KVM device passthrough |
| Socket proxy isolation | `userns_mode: host` on proxy | Proxy container runs in host user namespace to reach the docker socket |
| Network isolation | 127.0.0.1 binding | Proxy only accessible from localhost |
| Host isolation | Dedicated VM | Runner host is single-purpose; no other workload shares the daemon |

**Why userns-remap is disabled**: it was fundamentally incompatible with every container-based BuildKit mode (`docker buildx` docker-container driver needs privileged; rootless needs a nested userns), blocking the CI image-build pipeline entirely. Isolation is retained via the socket proxy (API filtering) + the dedicated VM. See `docs/adr/0001-gitlab-registry-build-scan-pipeline.md` for the full conflict analysis.

**Registration:** The runner is created manually in GitLab UI (Settings > CI/CD > Runners > New project runner). GitLab generates an authentication token (`glrt-xxx`) which is stored in the Ansible vault and deployed to `config.toml` (mode `0600`, owned by `gitlab-runner`).

## Prerequisites

### Control machine (where you run ansible-playbook)

The collections come from `galaxy.ansible.com`. While its API is
unreachable (HTTP 503, official maintenance), the install falls back to
the git-pinned `requirements-git.yml`, which needs **git** and **network
access to github.com**:

```bash
ansible-galaxy collection install -r requirements.yml \
  || ansible-galaxy collection install --offline --force -r requirements-git.yml
```

The first command stays the normal one — when galaxy answers it succeeds
and the fallback is not used. `--offline` keeps the fallback off galaxy
entirely, so a fallback manifest that forgot a dependency fails naming
the requirement it could not satisfy; `--force` makes the fallback work
over a collection that is already installed — the state a control machine
is left in when the first command failed part-way through the set, and the
state it is in when the installed version no longer satisfies the range
(a pre-outage deploy, before the range was tightened).

The control machine needs **ansible-core 2.19+** — the floor
`community.general` 14.1.0 declares (`--offline` itself is known to
ansible-core since 2.14; the floor is the collection's, not the flag's). A
controller below the floor still installs the collection and only warns at
load time that it does not support that ansible-core — see
[Collection install](README.md#collection-install).

One deliberate difference from CI: CI falls back only when the failure is
one of the endpoint failure shapes ansible-core raises, so a canonical
manifest broken for another reason fails the job loudly — the contract and
its rationale live in
[Collection install](README.md#collection-install). The command above
falls back on any failure of the first command — if the fallback was not
needed and the first command failed, read the error rather than assuming
the outage.

### Target host

- Ubuntu 22.04+ (tested)
- SSH access with sudo privileges
- No Docker pre-installed (the playbook handles it)
- **Dedicated host recommended** (single-purpose; no other workload shares the daemon — this is the primary isolation layer now that userns-remap is disabled)

### GitLab

The runner must be created in GitLab **before** deploying:

1. Navigate to **Project > Settings > CI/CD > Runners**
2. Click **New project runner**
3. Set tags (e.g. `docker`, `genie-ai`), choose **Run untagged jobs** or not
4. Click **Create runner**
5. Copy the authentication token (starts with `glrt-`)

This token goes into the Ansible vault (see Quick Start below).

## Quick Start

```bash
cd deploy/ansible

# 1. Install Ansible collections (the fallback covers a galaxy outage)
ansible-galaxy collection install -r requirements.yml \
  || ansible-galaxy collection install --offline --force -r requirements-git.yml

# 2. Create inventory (or use existing gitlab-runner.ini)
# Edit inventory/gitlab-runner.ini with your host IP

# 3. Set runner tokens in the vault (one glrt- per host, keyed by inventory hostname)
# Edit group_vars/gitlab_runners/vault.yml:
#   gitlab_runner_tokens:
#     genieai-runner:     "glrt-<token for 10.0.0.100>"
#     genieai-runner-gpu: "glrt-<token for 10.0.0.110>"

# 4. Encrypt the vault
ansible-vault encrypt group_vars/gitlab_runners/vault.yml --vault-id gitlab@prompt

# 5. Deploy
ansible-playbook -i inventory/gitlab-runner.ini gitlab-runner.yml --vault-id gitlab@prompt
```

## File Structure

```
deploy/ansible/
├── gitlab-runner.yml                    # Runner playbook
├── inventory/gitlab-runner.ini          # Runner target host
├── group_vars/
│   ├── all.yml                          # Shared: gitlab_url
│   └── gitlab_runners/
│       ├── vars.yml                     # runner overrides (userns-remap disabled)
│       └── vault.yml                    # Encrypted: gitlab_runner_tokens dict
└── roles/
    ├── docker/                          # Shared: Docker installation (reused by deploy.yml)
    │   ├── defaults/main.yml            # docker_userns_remap: false (disabled by default)
    │   ├── tasks/main.yml               # Install + daemon.json (userns-remap on/off)
    │   └── handlers/main.yml            # Restart Docker
    ├── docker_socket_proxy/             # Socket proxy deployment
    │   ├── defaults/main.yml            # API permissions
    │   ├── tasks/main.yml               # Deploy via docker compose
    │   └── templates/docker-compose-socket-proxy.yml.j2
    └── gitlab_runner/
        ├── tasks/main.yml               # Install binary + deploy config
        ├── defaults/main.yml            # Default runner settings
        ├── templates/config.toml.j2     # Runner configuration template
        └── handlers/main.yml            # Restart gitlab-runner
```

## Variables

### Shared (group_vars/all.yml)

| Variable | Default | Description |
|----------|---------|-------------|
| `gitlab_url` | `https://gitlab.com` | GitLab instance URL (the legacy self-hosted default stays configured until cutover) |

### Secrets (group_vars/gitlab_runners/vault.yml)

| Variable | Description |
|----------|-------------|
| `gitlab_runner_tokens` | Dict of runner auth tokens (`glrt-xxx`), keyed by inventory hostname for the legacy shape and by the entry's `token_key` for the multi-instance shape |

### Runner Instances — multi-instance shape (group_vars/gitlab_runners/vars.yml)

One `[[runners]]` section per entry in the host's `config.toml`. The dict is
keyed by **inventory_hostname** (same pattern as the token vault); the template
consumes the derived `gitlab_runner_instances` lookup:

```yaml
gitlab_runner_instances_by_host:
  genieai-runner:
    - { name: "genie-ai-runner-cpu", url: "https://gitlab.com", token_key: "gitlab-com-cpu" }
gitlab_runner_instances: "{{ gitlab_runner_instances_by_host[inventory_hostname] | default([], true) }}"
```

- **Legacy shape** — `gitlab_runner_instances` empty (the role default): one
  entry is built from `gitlab_url` + `gitlab_runner_tokens[inventory_hostname]`.
  The rendered `config.toml` is byte-identical to the pre-multi-instance
  template (gated by a render test).
- **Missing host key** — a host absent from `gitlab_runner_instances_by_host`
  fails loudly before any template is written.
- **Missing token** — the per-instance assert fails on a `token_key` that does
  not resolve in the vault; it never renders a broken `config.toml`.
- **Cutover** (GitLab.com migration): the runners serve gitlab.com only —
  each host's list carries its single gitlab.com entry, and the legacy
  self-hosted instance is gone. `concurrent`/`limit` stay daemon-wide.

### Security (group_vars/gitlab_runners/vars.yml)

| Variable | Default | Description |
|----------|---------|-------------|
| `docker_userns_remap` | `false` | UID remapping. **Disabled** — incompatible with container-based BuildKit (`docker buildx`), which the CI image pipeline requires. Re-enabling breaks the build pipeline. Isolation via socket proxy + dedicated VM. |
| `gitlab_runner_use_socket_proxy` | `true` | Route Docker access through socket proxy |
| `docker_manage_daemon_json` | `true` | Role owns daemon.json; set `false` on co-managed hosts (e.g. GPU node) |
| `docker_upgrade_enabled` | `true` | Role may upgrade Docker packages; set `false` on co-managed hosts |

### Runner Configuration (roles/gitlab_runner/defaults/main.yml)

Override in `group_vars/gitlab_runners/vars.yml` if needed:

| Variable | Default | Description |
|----------|---------|-------------|
| `gitlab_runner_concurrent` | `2` | Max parallel jobs (global) |
| `gitlab_runner_limit` | `2` | Max jobs for this runner |
| `gitlab_runner_memory_limit` | `8g` | Memory limit per job container |
| `gitlab_runner_cpu_limit` | `2.0` | CPU limit per job container |
| `gitlab_runner_docker_image` | `docker:28` | Default image for jobs without `image:` |
| `gitlab_runner_kvm_device` | `/dev/kvm` | KVM device passthrough (set to `""` to disable) |
| `gitlab_runner_docker_runtime` | `""` | Docker runtime for CI containers (`runc` bypasses a nvidia default-runtime) |

## Shared / Co-managed Host (e.g. GPU node)

The playbook targets a **dedicated** runner host by default. To also run a runner on a host
whose Docker is owned by another playbook (e.g. `deploy-gpu.yml` on the GPU node
`bb-ai-gpu-01`, which runs the vLLM/TEI inference API), set two flags so the docker role
cannot disrupt that host's daemon:

- `docker_manage_daemon_json=false` — skip the daemon.json write/clear tasks (they call
  `notify: Restart Docker`; clobbering the GPU node's `nvidia` runtime + DNS would kill the
  inference API and prevent it restarting).
- `docker_upgrade_enabled=false` — skip the unhold / `state: latest` / hold block (upgrading
  `docker-ce` restarts the daemon via its postinst).

The role's safe tasks (apt packages, repo/pin, `python3-docker`, docker-group membership,
`state: started`) still run for consistency. To isolate CI from the GPU API, also set on
that host:

- `gitlab_runner_docker_runtime="runc"` — CI containers use `runc`, bypassing the daemon's
  `default-runtime: nvidia` so a job can never touch the GPU.
- `gitlab_runner_concurrent` / `gitlab_runner_limit` / `gitlab_runner_memory_limit` /
  `gitlab_runner_cpu_limit` — cap CI load so it never starves vLLM model loads.
- The socket proxy still applies, so a CI job cannot `docker rm` the API containers (the
  proxy's `--remove-orphans` is scoped to its own project and never touches the GPU stack).

See `inventory/gitlab-runner.ini` (`genieai-runner-gpu`) for the worked example.

## Playbook Tags

| Tag | Description |
|-----|-------------|
| `docker` | Install Docker only |
| `proxy` | Deploy Docker socket proxy only |
| `runner` | Install and configure GitLab Runner only |

```bash
# Re-run only runner configuration (skip Docker + proxy)
ansible-playbook -i inventory/gitlab-runner.ini gitlab-runner.yml --tags runner --vault-id gitlab@prompt

# Dry run
ansible-playbook -i inventory/gitlab-runner.ini gitlab-runner.yml --check --diff --vault-id gitlab@prompt
```

## Verification

After deployment, verify the runner is working:

```bash
ssh govstack@10.0.0.100

# Check runner service
sudo gitlab-runner status

# Verify socket proxy
curl -sf http://127.0.0.1:2375/_ping  # Should print: OK

# Verify userns-remap is OFF (required for docker buildx — the image pipeline)
cat /etc/docker/daemon.json           # should be {} (no userns-remap)
docker run --rm alpine cat /proc/self/uid_map   # should show 0 0 4294967295 (host identity)

# Verify runner connection
sudo gitlab-runner verify
```

In GitLab: navigate to **Settings > CI/CD > Runners** — the runner should appear with a green status indicator.

### Test CI job

Create a `.gitlab-ci.yml` in your project:

```yaml
test:
  stage: test
  image: docker:28
  tags:
    - docker
    - genie-ai
  variables:
    DOCKER_HOST: tcp://127.0.0.1:2375
  script:
    - docker info
    - docker run --rm alpine echo "testcontainers works"
```

## Idempotency

The playbook is idempotent — re-running it:

- **Docker role**: Skips if packages are already installed and pinned
- **Socket proxy**: Re-deploys compose file, `docker compose up -d` is idempotent
- **gitlab-runner binary**: Skips if already installed via apt
- **config.toml**: Only triggers a restart if the template content changes

## Disabling Security Features

To disable the socket proxy (mount docker.sock directly), add to `group_vars/gitlab_runners/vars.yml`:

```yaml
gitlab_runner_use_socket_proxy: false
```

**userns-remap is DISABLED by default** (`docker_userns_remap: false`). The docker role writes `/etc/docker/daemon.json` as `{}` when disabled (no manual removal needed). To **re-enable** (not recommended — breaks `docker buildx` and the CI image pipeline):

```yaml
docker_userns_remap: true   # WARN: incompatible with container-based BuildKit
```

Then re-deploy (`--tags docker`). See `docs/adr/0001-gitlab-registry-build-scan-pipeline.md` for the conflict analysis.

### Why no `cap_drop = ["ALL"]`

`cap_drop = ["ALL"]` is intentionally not set in the runner config. Dropping all capabilities inside containers breaks CI jobs that need `setuid`/`setgid` for package installation (`apt-get`, `pip`) in their `before_script`. The security model relies on the **socket proxy** (API filtering) + the **dedicated VM** (host isolation) rather than in-container capability dropping. (userns-remap was previously part of this model but is disabled — it conflicts with buildkit.)

## KVM Passthrough (Android Emulator)

The runner supports KVM device passthrough for Android emulator workloads (e.g. Patrol E2E tests). This is enabled by default when `/dev/kvm` exists on the host.

**How it works:**

- `devices = ["/dev/kvm"]` is added to `config.toml` `[runners.docker]` section
- The `gitlab-runner` user is added to the `kvm` group automatically
- CI jobs needing KVM should use `tags: [kvm]` to target runners with KVM support
- No `privileged = true` required — KVM is a fine-grained device passthrough

**Verify KVM on the host:**

```bash
# Check /dev/kvm exists
ls -la /dev/kvm

# Check KVM is usable
kvm-ok  # or: cat /proc/cpuinfo | grep -c 'vmx\|svm'
```

**To disable KVM passthrough**, add to `group_vars/gitlab_runners/vars.yml`:

```yaml
gitlab_runner_kvm_device: ""
```

**After changes**, re-deploy:

```bash
ansible-playbook -i inventory/gitlab-runner.ini gitlab-runner.yml --tags runner --vault-id gitlab@prompt
```

## Rotating the Runner Token

If the runner token is compromised or expired:

1. In GitLab UI: **Settings > CI/CD > Runners** > select the runner > **Reset authentication token**
2. Copy the new `glrt-xxx` token
3. Update the vault: `ansible-vault edit group_vars/gitlab_runners/vault.yml --vault-id gitlab@prompt`
4. Re-deploy: `ansible-playbook -i inventory/gitlab-runner.ini gitlab-runner.yml --tags runner --vault-id gitlab@prompt`

## Network Requirements (MTU/MSS Clamping)

The runner host uses an overlay network with a reduced MTU (e.g. 1342 on OpenStack/Hetzner Cloud). Docker containers default to MTU 1500, which causes large TCP transfers (Flutter SDK downloads, `pub get`, large `git clone`) to fail with `Connection reset by peer` after a few minutes. Small requests (HEAD, small GETs) work fine — only sustained large transfers break.

**Fix:** MSS clamping via iptables ensures TCP negotiates the correct segment size through the overlay. The runner hosts use **systemd-networkd**, so the rule MUST be applied via a **systemd service** — the legacy `/etc/network/if-pre-up.d/` hook does **not fire** under systemd-networkd (it only fires under legacy ifupdown), so the rule would silently disappear after a reboot. (This was the root cause of a CI flap where `git clone` from containers died with `Connection reset by peer`.)

Create `/etc/systemd/system/mss-clamp.service`:

```ini
[Unit]
Description=MSS clamping for overlay network (ens3, MTU 1342)
After=network-online.target systemd-networkd.service
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c "/sbin/iptables -t mangle -C POSTROUTING -o ens3 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu 2>/dev/null || /sbin/iptables -t mangle -A POSTROUTING -o ens3 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu"

[Install]
WantedBy=multi-user.target
```

Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mss-clamp.service
```

This rule:
- **Persists across reboots** (systemd service, fires on boot after network-online) — unlike the if-pre-up.d hook, which systemd-networkd ignores
- Is **idempotent** (`-C` checks before `-A` adds)
- Adjust `ens3` to match the VM's primary interface name (`ip route get 1.1.1.1`)

**Symptoms without it:**
- `curl: (56) Recv failure: Connection reset by peer` after ~3min on large HTTPS downloads from CI containers
- `git clone` of the repo failing mid-clone from CI containers
- `flutter pub get` hanging for 1 hour then timing out
- Small HTTP/HTTPS requests work fine, only large sustained transfers fail

> **Note:** This must be applied on every runner VM with a non-standard MTU. Check with `ip link show ens3 | grep mtu`.

## Troubleshooting

### Runner shows offline in GitLab

```bash
ssh govstack@10.0.0.100
sudo gitlab-runner verify
sudo gitlab-runner restart
sudo journalctl -u gitlab-runner -n 50
```

### "Forbidden" or authentication errors

The runner token is invalid or expired. Reset it in GitLab UI and update the vault (see Rotating the Runner Token).

### Socket proxy issues

```bash
# Check proxy container
docker ps --filter name=docker-socket-proxy
docker compose -f /opt/docker-socket-proxy/docker-compose.yml logs

# Test proxy directly
curl -sf http://127.0.0.1:2375/_ping
curl -sf http://127.0.0.1:2375/v1.24/containers/json | python3 -m json.tool
```

### userns-remap / buildkit issues

userns-remap is **disabled** (incompatible with container-based BuildKit). If `docker buildx build` fails with `privileged mode is incompatible with user namespaces`, userns-remap was re-enabled — disable it (`docker_userns_remap: false`, redeploy `--tags docker`):

```bash
cat /etc/docker/daemon.json   # should be {} (no userns-remap) for buildx to work
```

### Config.toml changes not applied

The handler restarts `gitlab-runner` when `config.toml` changes. If changes are not picked up:

```bash
sudo gitlab-runner restart
```
