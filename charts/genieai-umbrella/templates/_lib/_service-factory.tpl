{{/*
Standard Deployment body for umbrella-managed services. Reads
`.Values.services.<name>` entries; the caller passes a context with
`.component` set to the workload class and `.name` to the service slug.

Usage:
  {{- include "genieai-umbrella.serviceDeployment" (dict "name" "backend" "component" "backend" "Values" .Values "Chart" .Chart "Release" .Release) | nindent 0 }}

The `.component` key is passed at the TOP level of the dict (not merged
into `.Values`) because the `genieai-common.labels` and
`genieai-common.serviceSelector` helpers read `.component` directly from
the dot context. A merge into `.Values` would put the per-call value
where nothing reads it, and the helpers would fall back to the
top-level `.Values.component` (default: "umbrella") instead.
*/}}

{{- define "genieai-umbrella.serviceDeployment" -}}
{{- $ctx := . -}}
{{- $global := $ctx.Values.global | default dict -}}
{{- $svcName := $ctx.name -}}
{{- /* The service entry is copied before it is defaulted: the copy
keeps the defaulting local to this render (no write-back into the
chart's values), and the image block is materialized so a cleared
`image` reads as an empty map — the guard below then reports it BY
NAME instead of the template engine crashing on a nil parent. */ -}}
{{- $services := $ctx.Values.services | default dict -}}
{{- $svc := deepCopy (index $services $svcName | default dict) -}}
{{- $_ := set $svc "image" ($svc.image | default dict) -}}
{{- $replicas := include "genieai-umbrella.resolveReplicas" (dict "Values" $ctx.Values "service" $svcName) | int -}}
{{- $component := $ctx.component | default $svcName -}}
{{- $objectName := lower $svcName -}}
{{- if not $svc.image.repository -}}
{{- fail (printf "services.%s.image.repository is required — the chart carries no default image for this service; set services.%s.image.repository and services.%s.image.tag" $svcName $svcName $svcName) -}}
{{- end -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "genieai-common.fullname" $ctx }}-{{ $objectName }}
  namespace: {{ $ctx.Values.namespace }}
  labels:
    {{- include "genieai-common.labels" (dict "Chart" $ctx.Chart "Release" $ctx.Release "Values" $ctx.Values "component" $component) | nindent 4 }}
spec:
  replicas: {{ $replicas }}
  progressDeadlineSeconds: {{ include "genieai-umbrella.progressDeadlineSeconds" (dict "Values" $ctx.Values "service" $svcName) }}
{{- $selectorLabels := include "genieai-common.serviceSelector" (dict "Chart" $ctx.Chart "Release" $ctx.Release "Values" $ctx.Values "component" $component) }}
  selector:
    matchLabels:
      {{- $selectorLabels | nindent 6 }}
  template:
    metadata:
      labels:
        {{- $selectorLabels | nindent 8 }}
      {{- with $svc.podAnnotations }}
      annotations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
    spec:
      {{- /* The stop grace: how long kubelet waits between SIGTERM and
      SIGKILL. The agent tier sizes it to ONE TURN (ADR-018: a French
      turn held its admission slot 47 s against the 30 s default, so a
      rollout would kill a mid-turn pod); every other service leaves it
      unset and gets the kubelet default. The gate reads PRESENCE, not
      truthiness — an explicit 0 means "no grace" and is a legal value
      (the same falsy-0 trap the PDB generator's comment documents). */}}
      {{- if and (hasKey $svc "terminationGracePeriodSeconds") (not (kindIs "invalid" (index $svc "terminationGracePeriodSeconds"))) }}
      terminationGracePeriodSeconds: {{ index $svc "terminationGracePeriodSeconds" }}
      {{- end }}
      # Pod-level securityContext: seccompProfile is part of the
      # `restricted` profile the services opt into (the namespace itself
      # enforces `baseline` — see _model-deployment.tpl for why it cannot
      # go stricter). The
      # runAsUser/runAsNonRoot defaults that previously sat here
      # are removed: each service declares its own identity via
      # `securityContext` (container level) in values.yaml, pinned to
      # the USER its image ships (frontend 101, clamav 1000, backend
      # 1000, the OPEA wrappers' `user`). Some OPEA wrapper images
      # ship no USER directive and run as root — the container-level
      # drop below is safe on them (bare interpreters, no
      # cap-dependent entrypoints); the non-root posture of the
      # operator-managed tiers is tracked separately.
      #
      # `podSecurityContext` (e.g. fsGroup on documentRepository) is
      # merged into the same `securityContext:` block — emitting two
      # sibling `securityContext:` keys is invalid YAML and the helm
      # post-render unmarshaller rejects it with 'mapping key
      # "securityContext" already defined'.
      securityContext:
        seccompProfile:
          type: RuntimeDefault
        {{- with $svc.podSecurityContext }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- with $svc.volumes }}
      volumes:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- /* Per-service initContainers (the same pass-through shape as
      `volumes` above — e.g. #3102's frontend branding copier): the
      caller's entries render verbatim; the factory adds no policy of
      its own here. NOTE the pod-level securityContext above carries
      ONLY seccompProfile — runAsNonRoot/runAsUser live on the service
      container and do NOT reach an init container, so a caller whose
      init must not run as root sets the container-level
      securityContext itself (the branding copier does). */}}
      {{- with $svc.initContainers }}
      initContainers:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- /* The pod spread constraint (a per-service knob): a tier that
      runs several replicas declares it so the replicas land on DIFFERENT
      nodes — without it, a second replica buys nothing against a node
      loss. Absent for every other service (the knob is optional, and the
      render is byte-identical when it is).
      The release labels are MERGED into whatever label selector the
      constraint carries — an ABSENT one, an explicitly null one, or a
      partial one is completed with them. Upstream resolves a nil selector
      to labels.Nothing(), which matches NO pods: such a constraint counts
      nothing and never binds. And a constraint that does not carry the
      release's labels would count pods this workload does not own — on a
      multi-release cluster another release's pods would be spread against
      this workload's disruption budget. An operator who names extra labels
      narrows the constraint; nobody can empty it. */}}
      {{- with $svc.topologySpreadConstraints }}
      topologySpreadConstraints:
        {{- $spreadLabels := dict
            "app.kubernetes.io/name" (include "genieai-common.name" $ctx)
            "app.kubernetes.io/instance" $ctx.Release.Name
            "app.kubernetes.io/component" $component
        -}}
        {{- $filled := list -}}
        {{- range . -}}
        {{- $own := deepCopy (.labelSelector | default dict) -}}
        {{- /* `merge` and a deepCopy of the destination: sprig's merge
            functions mutate their first argument in place, and $spreadLabels
            outlives this loop iteration — without the copy, a constraint
            whose operator labels override a release label would leak that
            override into every LATER constraint's selector. `merge` (not
            `mergeOverwrite`) keeps the RELEASE labels authoritative on a
            conflict: the operator narrows, never empties. */}}
        {{- $match := merge (deepCopy $spreadLabels) ($own.matchLabels | default dict) -}}
        {{- $_ := set $own "matchLabels" $match -}}
        {{- $filled = append $filled (merge (omit (deepCopy .) "labelSelector") (dict "labelSelector" $own)) -}}
        {{- end -}}
        {{- toYaml $filled | nindent 8 }}
      {{- end }}
      {{- with $global.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- /* global.imageRegistry (the documented install knob, the Helm
      convention) wins over the top-level imageRegistry; both target only
      the genie-ai-* factory images. */}}
      {{- $registry := $global.imageRegistry | default $ctx.Values.imageRegistry }}
      {{- /* The tag this image is pulled with: the per-service pin, else
      the global `imageTag` (one line to bump the whole stack), else
      "main". The per-service values ship EMPTY, so the global applies. */}}
      {{- $imgTag := include "genieai-umbrella.imageTag" (dict "root" $ctx "serviceTag" ($svc.image.tag | default "")) }}
      {{- /* The pull policy judges MUTABILITY, and the variant suffix must
      not change it: "main-slim" is as mutable as "main", "v2.1.0-slim" as
      immutable as "v2.1.0". The policy therefore reads the BASE tag. */}}
      {{- /* The strip tries EACH tier's suffix straight from the values
      (the OPEA tier's knob, then the agent tier's — the same paths the
      tier helpers compose FROM, so one channel carries the value):
      imageTagBase strips only when the tag actually carries it, so a
      service never carries both and a tier at "" changes nothing. A
      third variant tier costs one symmetric line here and its own
      composition helper — nothing else. The values.schema enums keep
      the two vocabularies tail-disjoint: a custom suffix that is a
      TAIL of the other tier's (opea "-agents" inside agent
      "-deep-agents") would let the first strip eat the second's tail
      and flip the pull policy. */}}
      {{- $opeaVals := $ctx.Values.opea | default dict }}
      {{- $baseTag := include "genieai-umbrella.imageTagBase" (dict "tag" $imgTag "suffix" ($opeaVals.imageTagSuffix | default "")) }}
      {{- $agentVals := $ctx.Values.agent | default dict }}
      {{- $agentRuntime := index $agentVals "runtime" | default dict }}
      {{- $baseTag := include "genieai-umbrella.imageTagBase" (dict "tag" $baseTag "suffix" (index $agentRuntime "imageTagSuffix" | default "")) }}
      containers:
        - name: {{ $objectName }}
          image: {{- if $registry }} {{ $registry }}/{{ $svc.image.repository }}{{ else }} {{ $svc.image.repository }}{{ end }}:{{ $imgTag }}
          # Per-service pullPolicy wins; global pullPolicy follows; the
          # tag decides otherwise (mutable tags pull Always — see the
          # helper).
          imagePullPolicy: {{ include "genieai-umbrella.imagePullPolicy" (dict "tag" $baseTag "pullPolicy" ($svc.image.pullPolicy | default $global.imagePullPolicy)) }}
          {{- with $svc.workingDir }}
          workingDir: {{ . }}
          {{- end }}
          {{- with $svc.command }}
          command:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          {{- with $svc.args }}
          args:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          ports:
            - name: http
              containerPort: {{ $svc.port }}
          env:
            {{- /* The PROCESS must listen on the port the plumbing dials:
            containerPort, Service targetPort, NetworkPolicy and probes
            all move with `services.<svc>.port`, and an application that
            reads `PORT` would otherwise stay on the image's own default
            — the pod would never go Ready, with nothing in the render
            to say why. Services whose image takes the port another way
            (clamd reads clamd.conf, redis-server takes --port) simply
            ignore this variable. */ -}}
            {{- /* PORT rides envRowsDedupe like every other derived row:
            an operator who names PORT in `services.<svc>.env` gets ONE
            row (their value wins) — SSA is a name-keyed merge, two rows
            would fail the install (issue #1362). */ -}}
            {{- include "genieai-umbrella.envRowsDedupe" (concat (list (dict "name" "PORT" "value" ($svc.port | toString))) (include "genieai-umbrella.envRows" ($svc.env | default list) | fromJsonArray) | toJson) | fromJsonArray | toYaml | nindent 12 }}
          {{- with $svc.secrets }}
          envFrom:
            {{- range . }}
            # optional: true — the chart references secrets the
            # deployment does NOT create (operator-provided contract
            # for arango-root-secret, translation-cache-password,
            # etc.). Without optional, a missing Secret produces
            # CreateContainerConfigError at pod start and the
            # operator can only fix it by creating the Secret by
            # hand, defeating the chart-driven install path.
            # With optional: true, the Secret's keys are exposed
            # when the Secret exists and silently absent when it
            # doesn't — the pod runs and the application code
            # decides what to do with unset env vars.
            - secretRef:
                name: {{ .name }}
                optional: true
            {{- end }}
          {{- end }}
          resources:
            {{- toYaml $svc.resources | nindent 12 }}
          securityContext:
            # Per-service `services.<svc>.securityContext` overrides
            # entirely. The default below carries the bits that are
            # safe regardless of UID: no privilege escalation, and no
            # capabilities kept. Services pin their runAsUser to the
            # USER their image ships; the OPEA wrappers run bare
            # interpreters with no cap-dependent entrypoints, so drop
            # ALL holds for the root-running ones too. seccomp is NOT
            # set here — the pod-level block above already carries it
            # for every container, and repeating it per container is
            # dead YAML with a second placement to keep in sync.
            {{- $scc := $svc.securityContext | default (dict "allowPrivilegeEscalation" false "capabilities" (dict "drop" (list "ALL"))) -}}
            {{- toYaml $scc | nindent 12 }}
          {{- with $svc.volumeMounts }}
          volumeMounts:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          {{- /* Normalized: a CLEARED probes block (`probes: null`) means
          "no probes", the same degrade-gracefully contract every other
          clearable block follows — a bare $svc.probes.readiness crashed
          the render with a nil-pointer error instead. */ -}}
          {{- $probes := $svc.probes | default dict -}}
          {{- /* The 5 s default is applied HERE, once, for every service the
          factory renders: the Kubernetes default timeout is 1 s and a
          loaded node kills a pod whose probe needed longer. A probe that
          carries its own timeoutSeconds keeps it (sprig merge keeps the
          destination's non-empty values). */ -}}
          {{- with $probes.readiness }}
          readinessProbe:
            {{- toYaml (merge (dict "timeoutSeconds" 5) .) | nindent 12 }}
          {{- end }}
          {{- with $probes.liveness }}
          livenessProbe:
            {{- toYaml (merge (dict "timeoutSeconds" 5) .) | nindent 12 }}
          {{- end }}
          {{- with $probes.startup }}
          startupProbe:
            {{- toYaml (merge (dict "timeoutSeconds" 5) .) | nindent 12 }}
          {{- end }}
{{- end -}}

{{/*
genieai-umbrella.imagePullPolicy — the pull policy for a service image.
Takes `{"tag": <tag>, "pullPolicy": <override or nil>}`.

A tag that moves under its own name — a branch tag, a sha-suffixed branch
tag, `main`, `latest`, `stable*` — keeps serving whatever digest the first
deploy cached when it pulls IfNotPresent: a green reconcile over stale
code. Measured on the shared venue: the branch tag
`feat-agentic-foundations-prd` is floating, and both the agent image and
the run-store migration hook Job ran STALE digests — the migration
provisioned an OLD manifest, succeeded, and was deleted by its
hook-succeeded policy, and the agent then refused every run.

So the default follows the tag the other way round from a name
allow-list: ONLY a RELEASE VERSION names one build, and everything else
is mutable. A release version is `MAJOR.MINOR` or `MAJOR.MINOR.PATCH`,
each optionally prefixed with `v` and followed by a `-prerelease` /
`+build` suffix — `2.1.0`, `v2.1.0-rc.1`, `1.3` and `7.2-alpine` are
pinned (IfNotPresent); `main`, `latest`, `stable-debian`, a branch tag
and a sha-suffixed branch tag are not (Always).

The TWO-component half is load-bearing, not a nicety. The third-party
images carry their own version axis — the translation image is pinned
`1.3`, redis `7.2-alpine` — and those call sites hand the helper only the
global pullPolicy, so a rule that read them as mutable flipped them to
Always with no per-image way back except flipping every image. On a
mirrored, air-gapped or rate-limited registry (Docker Hub answers an
anonymous client with 100 pulls per 6 h) the cached digest used to be
enough; re-pulling a PINNED third-party image on every pod start is a
regression, not a fix. The root cause this rule fixes is the GENIE.AI
floating branch tags, which are not versions. An explicit per-service
`image.pullPolicy` (or the global one) still wins over both.
*/}}
{{- define "genieai-umbrella.imagePullPolicy" -}}
{{- $tag := .tag | default "latest" -}}
{{- $release := regexMatch "^v?[0-9]+([.][0-9]+){1,2}([-+].*)?$" $tag -}}
{{- .pullPolicy | default (ternary "IfNotPresent" "Always" $release) -}}
{{- end -}}
