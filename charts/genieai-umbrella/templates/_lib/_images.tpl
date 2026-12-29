{{/*
genieai-umbrella.imageTagBase — the tag WITHOUT the variant suffix.

The variant suffix ("-slim") rides on the VERSION tag, and the pull policy
decides Always-vs-IfNotPresent on MUTABILITY: every tag that is not a
release version (`MAJOR.MINOR` or `MAJOR.MINOR.PATCH`, optionally
`v`-prefixed and `-prerelease` / `+build`-suffixed) moves with its
branch's builds, a release version does not. The
suffix must not change that verdict — "main-slim" is as mutable as "main",
and "v2.1.0-slim" as immutable as "v2.1.0" — so the policy judges the BASE
tag.

*/}}
{{- define "genieai-umbrella.imageTagBase" -}}
{{- $tag := .tag | default "" -}}
{{- $suffix := .suffix | default "" -}}
{{- if and $suffix $tag (hasSuffix $suffix $tag) -}}
{{- trimSuffix $suffix $tag -}}
{{- else -}}
{{- $tag -}}
{{- end -}}
{{- end -}}

{{/*
genieai-umbrella.imageTag — the version tag an image is pulled with.

Precedence: the per-service pin (services.<svc>.image.tag) wins, then the
global `imageTag` (ONE line to bump the whole stack), then "main".

The per-service values carry "" and not "main": a literal "main" there
would shadow the global forever, and the global is the point of the knob.
An empty per-service tag is not an error — it is how a service says "I
follow the global".

global.imageTag (the Helm `global.*` convention) wins over the top-level
imageTag, like global.imageRegistry does over imageRegistry.
*/}}
{{- define "genieai-umbrella.imageTag" -}}
{{- $root := .root -}}
{{- $serviceTag := .serviceTag | default "" -}}
{{- if $serviceTag -}}
{{- $serviceTag -}}
{{- else -}}
{{- $global := $root.Values.global | default dict -}}
{{- $global.imageTag | default $root.Values.imageTag | default "main" -}}
{{- end -}}
{{- end -}}

{{/*
genieai-umbrella.opeaImageTag — the tag an OPEA service image is pulled
with: the version tag, plus the VARIANT suffix for the images the CI
publishes a slim build of (issue #2000).

The slim-capable SET is a BUILD FACT — the CI's slim lane exists for
exactly ONE image now (dataprep; the legacy-query family's slim lanes
died with the family, #3143/#3144) — so it lives here and NOT in the
values: a value the operator could set wrong would break the pull of an
image that has no slim build. The operator's knob is the CHOICE
(`opea.imageTagSuffix`), not the membership.

The other OPEA images are excluded on purpose: the CI publishes a slim
build for dataprep only, so there is no slim variant of the others to
select (okf-server, pii-service, ragas-service, translation).

A per-service pin (opea.<svc>.image.tag) names the EXACT tag and is
therefore never given the suffix — the same rule the compose path follows.
*/}}
{{- define "genieai-umbrella.opeaImageTag" -}}
{{- $root := .root -}}
{{- $key := .key -}}
{{- $serviceTag := .serviceTag | default "" -}}
{{- $capable := dict "dataprep" true -}}
{{- if $serviceTag -}}
{{- $serviceTag -}}
{{- else -}}
{{- $tag := include "genieai-umbrella.imageTag" (dict "root" $root "serviceTag" "") -}}
{{- if hasKey $capable $key -}}
{{- /* Parent-first: a CLEARED `opea` (null) reads as an empty map, so the
suffix resolves to "" instead of crashing the template engine. */ -}}
{{- $opeaVals := $root.Values.opea | default dict -}}
{{- $suffix := $opeaVals.imageTagSuffix | default "" -}}
{{- printf "%s%s" $tag $suffix -}}
{{- else -}}
{{- $tag -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
genieai-umbrella.agentImageTag — the tag the agent-server image is
pulled with: the version tag, plus the VARIANT suffix for the runtime
variant the CI publishes per harness (agent.runtime.imageTagSuffix — the
"-pydantic-ai" / "-deep-agents" builds).

The same three rules the opeaImageTag helper enforces, on the agent
tier's own values knob: the per-service pin (agent.server.image.tag)
names the EXACT tag and is therefore never given the suffix; the knob
applies to the ONE agent image (a build fact — the CI publishes a
variant build for exactly one); the suffix composes onto the version
tag, and the pull policy keeps judging the BASE tag.
*/}}
{{- define "genieai-umbrella.agentImageTag" -}}
{{- $root := .root -}}
{{- $serviceTag := .serviceTag | default "" -}}
{{- if $serviceTag -}}
{{- $serviceTag -}}
{{- else -}}
{{- $tag := include "genieai-umbrella.imageTag" (dict "root" $root "serviceTag" "") -}}
{{- /* Parent-first: a CLEARED `agent` (null) reads as an empty map, so
the suffix resolves to "" instead of crashing the template engine. */ -}}
{{- $agentVals := $root.Values.agent | default dict -}}
{{- /* The suffix rides the tier's ONE runtime value (agent.runtime) —
the value that carries the image's variant AND the runtime the
deployment serves. */ -}}
{{- $agentRuntime := index $agentVals "runtime" | default dict -}}
{{- $suffix := index $agentRuntime "imageTagSuffix" | default "" -}}
{{- printf "%s%s" $tag $suffix -}}
{{- end -}}
{{- end -}}
