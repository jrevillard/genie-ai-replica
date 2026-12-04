{{/*
Expand the name of the chart.
*/}}
{{- define "genieai-common.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Create a default fully qualified app name.
Truncate at 40 chars: the name budget reserves 23 chars of headroom under
the 63-char K8s object-name limit for the longest suffix the chart appends
(currently "-clusterprofile-detect", 22 chars — the pre-upgrade drift hook).
*/}}
{{- define "genieai-common.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Chart name and version label.
*/}}
{{- define "genieai-common.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Common labels — applied to all umbrella resources.
Includes helm.sh/chart, app.kubernetes.io/name, app.kubernetes.io/instance,
app.kubernetes.io/version, app.kubernetes.io/managed-by, plus genie-ai-specific
labels for Prometheus / OpenTelemetry service discovery.

Call sites pass the per-template component name in the context dict
(`(dict "Chart" .Chart "Release" .Release "Values" .Values
"component" <name>)`); the helper emits both component labels from that
single value. The component is read directly — never merged with
.Values — because sprig `merge` gives precedence to the FIRST argument,
so a merge that intended the per-call value to win would still fall
back to any top-level `.Values.component` set via `--set`.
*/}}
{{- define "genieai-common.labels" -}}
helm.sh/chart: {{ include "genieai-common.chart" . }}
{{ include "genieai-common.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/component: {{ .component | default "umbrella" | quote }}
genieai.io/component: {{ .component | default "umbrella" | quote }}
genieai.io/managed-by: helm
{{- end -}}

{{/*
Selector labels — used in Deployment selectors and Service selectors.
Note: must NOT include version (selector is immutable).
*/}}
{{- define "genieai-common.selectorLabels" -}}
app.kubernetes.io/name: {{ include "genieai-common.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
Service selector labels — used in Deployment selectors, Service selectors,
and pod template labels. Includes name, instance, and component labels;
omits chart, version, and managed-by (those mutate across chart upgrades
and would break selector immutability).

Call sites pass the per-template component name in the context dict
(`(dict "Chart" .Chart "Release" .Release "Values" .Values
"component" <name>)`); the helper emits both component labels from that
single value, matching `genieai-common.labels`.
*/}}
{{- define "genieai-common.serviceSelector" -}}
{{- include "genieai-common.selectorLabels" . }}
app.kubernetes.io/component: {{ .component | default "umbrella" | quote }}
genieai.io/component: {{ .component | default "umbrella" | quote }}
{{- end -}}

{{/*
The Victoria tiers' `spec.extraArgs` mapping (VLSingle / VMSingle /
VTSingle). The vmoperator renders each key as "-<key>=<value>", so keys
carry the flag name WITHOUT its leading dash.

Exactly ONE mapping: the release's post-render decode (helm-controller's
kustomize step) refuses a duplicate mapping key and the upgrade fails.
NAME and VALUE are quoted: the operator decodes extraArgs as a map of
strings, and an unquoted key that reads like a YAML scalar (`true:`,
`123:`) parses as a bool or an int.

The guards refuse the inputs the range would otherwise stringify into a
bogus flag — each fails the render instead of installing a pod that
crashloops on a flag the binary does not know:
  * a non-map value (helm's `--set x.extraArgs={}` lands as {"0": ""});
  * a nested map or list value (helm's `--set x.extraArgs.key=false`
    merges the key as a nested map — the natural spelling of the
    documented escape hatch);
  * an empty string value (every flag renders as -<key>=<value>, so an
    empty value names no flag).

Context: (dict "args" <the map> "path" <the values path, for the
messages>).
*/}}
{{- define "genieai-common.victoriaExtraArgs" -}}
{{- $args := .args -}}
{{- $path := .path -}}
{{- if not (kindIs "map" $args) }}
{{- fail (printf "%s must be a map of flag name to string value, got %s" $path (typeOf $args)) }}
{{- end }}
  extraArgs:
{{- range $arg, $value := $args }}
{{- if or (kindIs "map" $value) (kindIs "slice" $value) }}
{{- fail (printf "%s.%s must be a scalar: a nested map or list renders a bogus flag (an unescaped --set merges the key as a nested map), got %s" $path $arg (typeOf $value)) }}
{{- end }}
{{- if eq (toString $value) "" }}
{{- fail (printf "%s.%s is empty: every flag renders as -<key>=<value>, so an empty value names no flag" $path $arg) }}
{{- end }}
    {{ $arg | quote }}: {{ $value | quote }}
{{- end }}
{{- end -}}
