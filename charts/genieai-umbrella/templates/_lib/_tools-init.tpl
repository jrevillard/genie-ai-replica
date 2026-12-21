{{/*
toolsInitContainer — the init container that downloads kubectl into
a shared emptyDir at /tools (so the main container has sh and kubectl via
PATH=/tools/bin:...). Nothing in the hook Jobs or the test pods shells
out to jq, so it is not downloaded — a second binary would be a second
external fetch and a second mirror requirement for no consumer.
Renders ONLY the initContainers entry. The caller
is responsible for adding `volumes: - name: tools emptyDir: {}` to the
pod spec and `volumeMounts: - name: tools mountPath: /tools` plus
`env: - name: PATH value: /tools/bin:...` to the main container.
The kubeletToolsMirror values key lets air-gapped clusters point the
URL at a single internal mirror.
*/}}

{{- /*
  toolingImage — the one image every hook, wait-probe and helm-test
  pod runs on. busybox, not curlimages/curl: the curl images ship
  layers whose PAX headers carry the build host's overlayfs xattrs
  (SCHILY.xattr.user.overlay.*, measured on 8.10.1 AND 8.14.1), and
  storage stacks that refuse user.* setxattr (fuse-overlayfs in an
  unprivileged nest — the class of venue this chart dev-deploys to)
  fail the extraction with EPERM: ImagePullBackOff on every hook.
  busybox:1.36 carries no such records (control-measured); it runs no
  TLS certificate validation, so downloads verify against pinned
  checksums where authenticity matters (the kubectl fetch below).
*/}}
{{- define "genieai-umbrella.toolingImage" -}}
{{- $global := .Values.global | default dict -}}
{{ $global.toolingImageRegistry | default "docker.io" }}/busybox:1.36
{{- end -}}

{{- define "genieai-umbrella.toolsInitContainer" -}}
{{- $global := .Values.global | default dict -}}
- name: tools
  image: {{ include "genieai-umbrella.toolingImage" . }}
  imagePullPolicy: IfNotPresent
  securityContext:
    allowPrivilegeEscalation: false
    readOnlyRootFilesystem: true
    runAsNonRoot: true
    runAsUser: 65534
    capabilities:
      drop:
        - ALL
  volumeMounts:
    - name: tools
      mountPath: /tools
  command:
    - /bin/sh
    - -c
    - |
      set -eu
      mkdir -p /tools/bin
      BASE="{{ $global.kubeletToolsMirror | default "https://dl.k8s.io" }}"
      # The node's architecture, detected at runtime unless the operator
      # forces one: an arm64 cluster (Apple Silicon minikube) cannot
      # execute the amd64 binary, and the pod that needs it — the
      # helm-test pod, the pre-upgrade drift hook — never starts.
      ARCH="{{ $global.toolingArch }}"
      if [ -z "$ARCH" ]; then
        case "$(uname -m)" in
          x86_64|amd64) ARCH=amd64 ;;
          aarch64|arm64) ARCH=arm64 ;;
          *) ARCH=amd64 ;;
        esac
      fi
      # Three attempts per download, back-to-back sleeps: these pods run
      # as hook Jobs whose backoffLimit is 0-1, and a single transient
      # failure on dl.k8s.io or github.com would fail the init container,
      # fail the Job, and abort the whole helm upgrade — for the drift
      # hook, a check whose script ends in `exit 0` precisely so it can
      # never block.
      fetch() {
        for i in 1 2 3; do
          if wget -q -O "$2" "$1"; then
            return 0
          fi
          rm -f "$2"
          sleep 2
        done
        return 1
      }
      # kubectl only: nothing in the hook Jobs or test pods shells out to
      # jq (the pre-upgrade detect hook parses with grep/sed), so
      # downloading it paid a second external fetch — and a second
      # mirror requirement for air-gapped installs — for an unused
      # binary.
      # busybox wget performs NO TLS certificate validation, and the
      # dl.k8s.io CDN intermittently drops its handshakes (measured:
      # the .sha256 side-fetch failed 3 of 4 consecutive runs — and a
      # failed fetch shipped as a failed install twice). The release
      # path is pinned to v1.33.0 and the published binary is
      # immutable, so the expected sha256 is PINNED HERE instead of
      # fetched: authenticity without a second network fetch, and the
      # download can no longer be verified against a file the same
      # flaky channel just served.
      case "$ARCH" in
        amd64) expected="9efe8d3facb23e1618cba36fb1c4e15ac9dc3ed5a2c2e18109e4a66b2bac12dc" ;;
        arm64) expected="48541d119455ac5bcc5043275ccda792371e0b112483aa0b29378439cf6322b9" ;;
        *) echo "no pinned kubectl checksum for arch $ARCH" >&2; exit 1 ;;
      esac
      fetch "$BASE/release/v1.33.0/bin/linux/$ARCH/kubectl" /tools/bin/kubectl
      # Compare hex digests directly: busybox `sha256sum -c` resolves
      # the checksum line's filename against the CURRENT DIRECTORY, and
      # the init container's cwd is not /tools/bin (the live pass caught
      # installs failing checksums on perfectly fine bytes).
      actual="$(sha256sum /tools/bin/kubectl | cut -d' ' -f1)"
      if [ "$actual" != "$expected" ]; then
        echo "kubectl checksum mismatch against $BASE — refusing to use the download" >&2
        exit 1
      fi
      chmod +x /tools/bin/kubectl
{{- end -}}

{{- /*
  waitForArangoInitContainer — the initContainer that waits for ArangoDB to
  answer before a migration Job connects. Helm's --wait tracks BUILT-IN
  kinds only (the ArangoDeployment is a custom resource), so a hook can
  start while ArangoDB is still bootstrapping; the migration script
  connects with no retry, and a failed hook aborts the install with a
  message pointing nowhere near the cause. Renders ONLY the initContainers
  entry (the caller owns the `initContainers:` key). All three migrate
  Jobs (db-migrations, run-store-migrations and provision-service-users)
  include it: one copy of the probe, whose busybox userinfo decoding and
  escape order were hard-won.
*/}}
{{- define "genieai-umbrella.waitForArangoInitContainer" -}}
- name: wait-for-arango
  {{- /* busybox — see the toolingImage helper for why not curlimages/curl. */}}
  image: {{ include "genieai-umbrella.toolingImage" . }}
  imagePullPolicy: IfNotPresent
  securityContext:
    allowPrivilegeEscalation: false
    capabilities:
      drop: ["ALL"]
  env:
    # The probe must present the same credentials the migration run itself
    # uses: an auth-enabled ArangoDB (the default here) answers 401 to an
    # anonymous /_api/version, and an unauthenticated wget probe can then
    # never see the 200 it waits for.
    - name: ARANGO_USER
      value: "root"
    - name: ARANGO_PASSWORD
      valueFrom:
        secretKeyRef:
          name: arango-root-secret
          key: password
  command:
    - sh
    - -c
    - |
      url="{{ include "genieai-umbrella.arangoURL" . }}/_api/version"
      # busybox wget has no --user/--password: the basic-auth pair rides in
      # the userinfo form instead (busybox wget decodes %XX escapes there).
      # The root Secret is operator-provided (bootstrap.passwordSecretNames
      # in the ArangoDeployment), so its charset is not ours to guarantee:
      # encode the four userinfo-delimiter characters, % first.
      prefix="${url%%://*}"
      upw="$ARANGO_USER:$ARANGO_PASSWORD"
      upw="${upw//%/%25}"; upw="${upw//@/%40}"; upw="${upw//:/%3A}"; upw="${upw//\//%2F}"
      authurl="${prefix}://${upw}@${url#*://}"
      i=0
      # 200 iterations x 3s = 600s: on a fresh install the ArangoDeployment
      # CR is applied by the arango-bootstrap hook (#3052) and the operator
      # pulls library/arangodb:3.12.14 before the first member answers —
      # a cold-node pull can outlast the old 300s budget on exactly the
      # install this wait now front-runs.
      while [ "$i" -lt 200 ]; do
        if wget -q -O /dev/null "$authurl" >/dev/null 2>&1; then
          echo "arangodb is up: $url"
          exit 0
        fi
        i=$((i+1))
        sleep 3
      done
      echo "arangodb did not answer $url within 600s" >&2
      exit 1
{{- end -}}
