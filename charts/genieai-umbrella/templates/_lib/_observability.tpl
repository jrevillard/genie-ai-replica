{{- /*
  OTLP exporter endpoint for the in-cluster OpenTelemetry Collector.

  The OpenTelemetry Operator creates a Service named `<cr-name>-collector`
  inside the collector's namespace. The CR deployed by the umbrella
  chart is named `genieai-collector` by default, so the service hostname
  is `genieai-collector-collector`. Operators that rename the CR (for
  parallel stacks, multi-region installs, or upgrade-in-place) override
  `Values.observability.collectorCRName`; the helper does the rename for
  them everywhere the endpoint is referenced.

  The Collector OTLP/HTTP listener port (default 4318) is also a
  values override (`Values.observability.collectorPort`): a cluster
  with a non-default `spec.ports[0].port` on the operator-managed
  Service would otherwise see every span dropped at the source with
  no obvious error.

  Returns the full http URL: scheme + authority only — no path, no port
  beyond the collector's listener. The path component is appended by
  the OTel SDK at export time.
*/}}
{{- define "genieai-umbrella.otlpEndpoint" -}}
{{- $obs := .Values.observability | default dict -}}
{{- $cr := include "genieai-umbrella.collectorCRName" . -}}
{{- $port := $obs.collectorPort | default 4318 -}}
{{- printf "http://%s-collector.%s.svc.cluster.local:%d" $cr .Values.namespace (int $port) -}}
{{- end -}}

{{/*
genieai-umbrella.collectorCRName — the OpenTelemetry Collector CR's
metadata.name, the name half of otlpEndpoint. The gateway CR, its
prerequisite skip record and every endpoint derivation read the name
from here, so a renamed collector is one edit, not one per surface.
*/}}
{{- define "genieai-umbrella.collectorCRName" -}}
{{- $obs := .Values.observability | default dict -}}
{{- $obs.collectorCRName | default "genieai-collector" -}}
{{- end -}}

{{- /*
  Shared log transform processors — included by BOTH collector
  pipelines (filelog agent and OTLP gateway) so every log source gets
  the same treatment:

  - transform/pii_redact: cross-cutting string-value redaction
    (passwords, bearer tokens, API keys, JWTs, emails) ported
    VERBATIM from configs/otel/otel-collector-config.yaml. The
    double-escape trap (\\s, \\. inside YAML single-quoted scalars)
    is preserved as-is — tests/otel-collector/run-pii-smoke.sh
    validates this copy before it ships. The in-process
    PIIRedactionProcessor (backend + document-repository tracing.js)
    remains the structured-log coverage; this collector regex is the
    defence for everything that reaches the pipeline as a string.
  - transform/extract_envelope_trace_context: lift trace/span ids
    embedded in log bodies into native trace context fields.
  - transform/stamp_log_metadata_from_msg: derive severity and a
    clean message from JSON or level-prefixed bodies.
  - transform/normalize_log_body: backend HTTP_REQUEST/INFO line
    parsing into structured http.* attributes.
  - transform/strip_python_log_prefix: drop CRITICAL/INFO/... prefixes
    from Python service lines.

  Deliberately NOT ported from the source config: the docker-label
  service.name stamp (fluentd/Compose labels do not exist here — the
  filelog agent stamps from k8s.container.name and OTLP SDKs set
  service.name in their Resource) and transform/kong_span_names
  (Kong is not deployed on the Kubernetes path; re-add from
  configs/otel/otel-collector-config.yaml if it ever is).

  Returns YAML at zero indent; callers nindent to their processors
  map (6 spaces).
*/}}
{{- define "genieai-umbrella.otelLogTransformProcessors" -}}
transform/pii_redact:
  error_mode: ignore
  log_statements:
    - context: log
      statements:
        - 'replace_pattern(body, "(?i)\"((?:password|api[_-]?key|apikey|session[_-]?id|user[_-]?id|email|mail|auth[_-]?token|bearer[_-]?token|authorization|token|secret|api[_-]?secret|credential(?:_id|s|)|openai[_-]?api[_-]?key|anthropic[_-]?api[_-]?key|private[_-]?key|secret[_-]?value|user[_-]?query|llm[_-]?response|document[_-]?text))\"\\s*[:=]\\s*\"[^\"]*\"", "\"$1\":\"[REDACTED]\"") where IsString(body)'
        - 'replace_pattern(body, "(?i)bearer\\s+[a-z0-9\\-_]{20,}", "bearer [REDACTED_BEARER]") where IsString(body)'
        - 'replace_pattern(body, "sk-[a-z0-9]{20,}", "[REDACTED_APIKEY]") where IsString(body)'
        - 'replace_pattern(body, "eyJ[A-Za-z0-9_\\-]+\\.[A-Za-z0-9_\\-]+\\.[A-Za-z0-9_\\-]+", "[REDACTED_JWT]") where IsString(body)'
        # Bare email addresses in prose (tracebacks, access logs, generic
        # error lines) carry no "email":"..." JSON pair for the key rule to
        # match. Ported verbatim from configs/otel/otel-collector-config.yaml.
        - 'replace_pattern(body, "(?i)[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}", "[REDACTED_EMAIL]") where IsString(body)'
    - context: log
      statements:
        - 'replace_all_patterns(attributes, "value", "(?i)(?<p>(?:^|[^A-Za-z0-9]))(?<t>eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]+|sk-[A-Za-z0-9]{16,}|pk-[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}|[A-Za-z0-9_=-]{40,})(?<s>(?:$|[^A-Za-z0-9]))", "${p}[REDACTED]${s}") where IsMap(attributes)'
transform/extract_envelope_trace_context:
  error_mode: ignore
  log_statements:
    - context: log
      statements:
        # trace_id and span_id are pcommon.TraceID / pcommon.SpanID, not
        # strings: assigning the extracted string is REJECTED by OTTL
        # ("expects pcommon.TraceID but got string") and, under
        # error_mode: ignore, the failure is swallowed — the record is
        # emitted with an EMPTY trace id, so the log-to-trace link (the
        # Grafana datasource derivedField, the `trace_id:*` variable in
        # service-logs.json) never resolves. The converters build the
        # typed value from the hex string.
        - 'set(trace_id, TraceID(ExtractPatterns(body, "trace_id[\": ]+(?P<tid>[0-9a-f]{32})")["tid"])) where IsString(body) and IsMatch(body, "trace_id[\": ]+[0-9a-f]{32}")'
        - 'set(span_id, SpanID(ExtractPatterns(body, "span_id[\": ]+(?P<sid>[0-9a-f]{16})")["sid"])) where IsString(body) and IsMatch(body, "span_id[\": ]+[0-9a-f]{16}")'
# The run-event trace's attributes (ADR-018 R2, #2409): the agent's
# run-event lines are JSON envelopes whose inner `message` the stamp
# transform below keeps as `_msg` — everything else in the envelope
# would be DROPPED. This transform lifts the closed model's fields into
# LogRecord attributes BEFORE that rewrite, so a run's trace is
# reconstructable at the sink by `run_id` ordered by `seq`. The compose
# config (configs/otel/otel-collector-config.yaml) carries the SAME
# statements — the second copy R2 names;
# tests/otel-collector/run-run-event-smoke.sh is the consumer-side gate
# over both.
transform/extract_run_event_attributes:
  error_mode: ignore
  log_statements:
    - context: log
      statements:
        # OTTL has no statement-local variable binding (`let` is not in
        # the grammar), so each statement parses the body once more; the
        # guards keep a non-JSON body a no-op (error_mode: ignore skips
        # the failed parse, the batch is never dropped).
        - 'set(attributes["run_id"], ParseJSON(body)["run_id"]) where IsString(body) and Substring(body, 0, 1) == "{" and IsString(ParseJSON(body)["run_id"])'
        - 'set(attributes["seq"], ParseJSON(body)["seq"]) where IsString(body) and Substring(body, 0, 1) == "{" and ParseJSON(body)["seq"] != nil'
        - 'set(attributes["kind"], ParseJSON(body)["kind"]) where IsString(body) and Substring(body, 0, 1) == "{" and IsString(ParseJSON(body)["kind"])'
        - 'set(attributes["call_id"], ParseJSON(body)["call_id"]) where IsString(body) and Substring(body, 0, 1) == "{" and IsString(ParseJSON(body)["call_id"])'
        - 'set(attributes["tool"], ParseJSON(body)["tool"]) where IsString(body) and Substring(body, 0, 1) == "{" and IsString(ParseJSON(body)["tool"])'
transform/stamp_log_metadata_from_msg:
  error_mode: ignore
  log_statements:
    - context: log
      statements:
        - 'set(severity_text, ToUpperCase(ParseJSON(body)["level"])) where (severity_text == "" or severity_text == nil) and IsString(body) and Substring(body, 0, 1) == "{"'
        - 'set(severity_text, ToUpperCase(ExtractPatterns(body, "(?i)^(?P<sev>info|warn|warning|error|debug|fatal|trace)[: ]")["sev"])) where (severity_text == "" or severity_text == nil) and IsString(body) and IsMatch(body, "(?i)^(info|warn|warning|error|debug|fatal|trace)[: ]")'
        - 'set(severity_text, ToUpperCase(body["level"])) where (severity_text == "" or severity_text == nil) and IsMap(body) and IsString(body["level"])'
        - 'set(body, ParseJSON(body)["message"]) where IsString(body) and Substring(body, 0, 1) == "{" and IsString(ParseJSON(body)["message"])'
        - 'set(body, body["message"]) where IsMap(body) and IsString(body["message"])'
        - 'set(severity_number, 9) where severity_text == "INFO"'
        - 'set(severity_number, 13) where severity_text == "WARN"'
        - 'set(severity_number, 13) where severity_text == "WARNING"'
        - 'set(severity_number, 17) where severity_text == "ERROR"'
        - 'set(severity_number, 5) where severity_text == "DEBUG"'
        - 'set(severity_number, 21) where severity_text == "FATAL"'
        - 'set(severity_number, 1) where severity_text == "TRACE"'
        - 'set(severity_number, 21) where severity_text == "FATAL"'
        - 'set(severity_number, 1) where severity_text == "TRACE"'
transform/normalize_log_body:
  error_mode: ignore
  log_statements:
    - context: log
      statements:
        - 'set(severity_text, "INFO") where IsString(body) and Substring(body, 0, 13) == "HTTP_REQUEST:"'
        - 'set(severity_number, 9) where severity_text == "INFO" and severity_number == 0'
        - 'set(attributes["http.method"], ExtractPatterns(body, "^HTTP_REQUEST: (?P<m>[A-Z]+) ")["m"]) where IsString(body) and Substring(body, 0, 13) == "HTTP_REQUEST:"'
        - 'set(attributes["http.path"], ExtractPatterns(body, "^HTTP_REQUEST: [A-Z]+ (?P<p>[^ ?]+)")["p"]) where IsString(body) and Substring(body, 0, 13) == "HTTP_REQUEST:"'
        - 'set(attributes["http.status_code"], ExtractPatterns(body, "^HTTP_REQUEST: [A-Z]+ [^ ]+( [?] [^ ]*)? (?P<s>[0-9]+) ")["s"]) where IsString(body) and Substring(body, 0, 13) == "HTTP_REQUEST:"'
        - 'set(attributes["http.response_time_ms"], ExtractPatterns(body, "^HTTP_REQUEST: [A-Z]+ [^ ]+( [?] [^ ]*)? [0-9]+ (?P<ms>[0-9.]+) ms")["ms"]) where IsString(body) and Substring(body, 0, 13) == "HTTP_REQUEST:"'
        - 'set(attributes["http.user_agent"], ExtractPatterns(body, "Headers:[ ](?:-|[^ ]+)[ ](?P<ua>.+)$")["ua"]) where IsString(body) and Substring(body, 0, 13) == "HTTP_REQUEST:"'
        - 'set(body, Concat([ExtractPatterns(body, "^HTTP_REQUEST: (?P<m>[A-Z]+) ")["m"], " ", ExtractPatterns(body, "^HTTP_REQUEST: [A-Z]+ (?P<p>[^ ?]+)")["p"], " ", ExtractPatterns(body, "^HTTP_REQUEST: [A-Z]+ [^ ]+( [?] [^ ]*)? (?P<s>[0-9]+) ")["s"], " ", ExtractPatterns(body, "^HTTP_REQUEST: [A-Z]+ [^ ]+( [?] [^ ]*)? [0-9]+ (?P<ms>[0-9.]+) ms")["ms"], " ms"], "")) where IsString(body) and Substring(body, 0, 13) == "HTTP_REQUEST:"'
        - 'set(attributes["http.client_ip"], ExtractPatterns(body, "(?P<ip>[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+):[0-9]+")["ip"]) where IsString(body) and Substring(body, 0, 5) == "INFO:" and IsMatch(body, "^[A-Z]+:[ ]+[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+:")'
        - 'set(attributes["http.method"], ExtractPatterns(body, "\" (?P<m>[A-Z]+) (?P<p>[^ ?\"]+)")["m"]) where IsString(body) and Substring(body, 0, 5) == "INFO:" and IsMatch(body, "^[A-Z]+:[ ]+[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+:")'
        - 'set(attributes["http.path"], ExtractPatterns(body, "\" (?P<m>[A-Z]+) (?P<p>[^ ?\"]+)")["p"]) where IsString(body) and Substring(body, 0, 5) == "INFO:" and IsMatch(body, "^[A-Z]+:[ ]+[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+:")'
        - 'set(attributes["http.status_code"], ExtractPatterns(body, "\" (?P<s>[0-9]{3}) ")["s"]) where IsString(body) and Substring(body, 0, 5) == "INFO:" and IsMatch(body, "^[A-Z]+:[ ]+[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+:")'
        - 'set(body, Concat([ExtractPatterns(body, "\" (?P<m>[A-Z]+) ")["m"], " ", ExtractPatterns(body, "\" (?P<m>[A-Z]+) (?P<p>[^ ?\"]+)")["p"], " ", ExtractPatterns(body, "\" (?P<s>[0-9]{3}) ")["s"]], "")) where IsString(body) and Substring(body, 0, 5) == "INFO:" and IsMatch(body, "^[A-Z]+:[ ]+[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+:")'
        - 'set(body, ExtractPatterns(body, "^\\[[^]]+\\][ ](?P<m>.+)$")["m"]) where IsString(body) and IsMatch(body, "^\\[[0-9]{4}-[0-9]{2}-[0-9]{2}[ ][0-9]{2}:[0-9]{2}:[0-9]{2}\\][ ]")'
transform/strip_python_log_prefix:
  error_mode: ignore
  log_statements:
    - context: log
      statements:
        - 'set(body, ExtractPatterns(body, "^(CRITICAL|ERROR|WARNING|INFO|DEBUG|TRACE)[: ]+(?P<m>.*)$")["m"]) where IsString(body) and IsMatch(body, "^(CRITICAL|ERROR|WARNING|INFO|DEBUG|TRACE)[: ]+")'
{{- end -}}

{{/*
genieai-umbrella.otlpPort — the Collector's OTLP/HTTP listener port, the
port half of otlpEndpoint. Every NetworkPolicy egress rule that admits
telemetry reads the port from here, so a non-default collectorPort is
one edit, not one per policy.
*/}}
{{- define "genieai-umbrella.otlpPort" -}}
{{- $obs := .Values.observability | default dict -}}
{{- $obs.collectorPort | default 4318 -}}
{{- end -}}

{{/*
genieai-umbrella.observabilityEnabledFlag — the value of the
ENABLE_OBSERVABILITY env row: "1" when any signal tier is on. One
definition for every service that carries the row.
*/}}
{{- define "genieai-umbrella.observabilityEnabledFlag" -}}
{{- /* Normalized before it is read: a cleared observability tier (or a
cleared signal block) must degrade to "0" instead of crashing the
template engine on a nil parent. */ -}}
{{- $obs := .Values.observability | default dict -}}
{{- $logs := $obs.logs | default dict -}}
{{- $metrics := $obs.metrics | default dict -}}
{{- $traces := $obs.traces | default dict -}}
{{- /* The switch is coerced to a BOOL: sprig's `ternary` refuses a
non-bool argument ("invalid value; expected bool"), and a CLEARED
signal block leaves `enabled` nil — the tier is off, not broken. */ -}}
{{- $on := or (and (kindIs "bool" $logs.enabled) $logs.enabled) (and (kindIs "bool" $metrics.enabled) $metrics.enabled) (and (kindIs "bool" $traces.enabled) $traces.enabled) -}}
{{- ternary "1" "0" $on -}}
{{- end -}}

{{/*
genieai-umbrella.vlTenantParts — the VictoriaLogs tenant split, ONE
derivation for every consumer (the collector exporter's write headers,
the Grafana datasource's query headers, the backend and
document-repository reader env rows): _env-rows.tpl's
arangoCredentialIdentity records the same lesson — hand-copied
derivations drift.

Input: the chart context (`.`). Reads
Values.observability.logs.tenantId ("account:project", default "0:0")
and returns a JSON object {"account": "...", "project": "..."}.

Edge semantics — the shared contract every lane renders:
  - an EMPTY part falls back to "0" ("42:" → 42:0), matching the
    backend client (`part || '0'`, victorialogs-client.js) and the
    Ansible split (`default('0', true)`, deploy/ansible/templates/env.j2);
  - a tenant without a colon is guarded by the part count ("42" → 42:0)
    — Helm's `index` ERRORS on an out-of-range position;
  - a third colon segment FAILS the render (VictoriaLogs' tenant is
    exactly account:project; silently dropping parts would mis-tenant).
VictoriaLogs defines AccountID/ProjectID as 32-bit unsigned integers
(docs.victoriametrics.com/victorialogs "Multitenancy"; the server parses
`strconv.ParseUint(s, 10, 32)`): a non-numeric or oversized part renders
fine and then VL rejects EVERY log write — the exporter retries for
max_elapsed_time (300s) and then the sending_queue sheds its batches,
the whole logs tier dark with only collector-log noise as the
symptom. The check is
two-tier ON PURPOSE: the regex bounds the digit count so the `int`
conversion cannot overflow, and the range comparison enforces the
32-bit bound — `^[0-9]+$` alone passes 4294967296. `or` short-circuits,
so the `int` conversion only ever sees a regex-passed ≤10-digit string.

The render fails BY NAME on any of these, wherever the value is
consumed — including renders where the collector CR is skipped (no
operator CRD) but the Grafana datasource still queries. The helm error
reports whichever consumer's include ran first (any of the four files);
the knob name in the message is the stable identifier, not the file.
*/}}
{{- define "genieai-umbrella.vlTenantParts" -}}
{{- $obs := .Values.observability | default dict -}}
{{- $obsLogs := $obs.logs | default dict -}}
{{- $parts := splitList ":" (toString ($obsLogs.tenantId | default "0:0")) -}}
{{- if gt (len $parts) 2 -}}
{{- fail (printf "observability.logs.tenantId (%q) must be exactly \"account:project\": it carries %d colon-separated parts and the extra ones would be silently dropped" (toString $obsLogs.tenantId) (len $parts)) -}}
{{- end -}}
{{- $vlTenantAccount := default "0" (index $parts 0) -}}
{{- $vlTenantProject := "0" -}}
{{- if gt (len $parts) 1 }}{{- $vlTenantProject = default "0" (index $parts 1) }}{{- end -}}
{{- range $name, $part := dict "AccountID" $vlTenantAccount "ProjectID" $vlTenantProject -}}
{{- if or (not (regexMatch "^[0-9]{1,10}$" $part)) (gt (int $part) 4294967295) -}}
{{- fail (printf "observability.logs.tenantId (%q) must be \"account:project\" of 32-bit unsigned integers (VictoriaLogs multitenancy): the %s part %q is not a 32-bit unsigned integer" (toString $obsLogs.tenantId) $name $part) -}}
{{- end -}}
{{- end -}}
{{- dict "account" $vlTenantAccount "project" $vlTenantProject | toJson -}}
{{- end -}}
