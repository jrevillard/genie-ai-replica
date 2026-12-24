{{/*
Shared env-row emitters for values the whole chart wires identically.
genieai-umbrella.secretKeyRefEnv emits a JSON OBJECT (one env row);
wrap with list/include:
  $secretEnv := list (include "genieai-umbrella.secretKeyRefEnv" (dict ...) | fromJson)
genieai-umbrella.gpuApiKeyEnv emits a JSON ARRAY of rows.

genieai-umbrella.secretKeyRefEnv — one env row from a Secret key.
Context keys: var (env var name), secret, key, optional (bool, omit for
mandatory).

genieai-umbrella.gpuApiKeyEnv — the vllm-api-key rows every GPU consumer
mounts. Context keys: `keys` — a list of env var names among HF_TOKEN,
VLLM_API_KEY, HUGGINGFACEHUB_API_TOKEN, OPENAI_API_KEY. Every name
resolves to the same-named key on the vllm-api-key Secret, except the
HUGGINGFACEHUB_API_TOKEN and OPENAI_API_KEY aliases, which both read the
VLLM_API_KEY key.

genieai-umbrella.envMapRows — the rows of a MAP of environment variables,
as a JSON ARRAY. The chart takes the operator's environment as a map, not a
list: Helm merges maps key by key, so an overlay that sets one variable
replaces that one and keeps every default the chart declares beside it. A
list would be replaced wholesale — an overlay setting one variable would
silently drop all the others, and the deployment would come up with a
different configuration than the chart documents. The values are stringified:
a container env value is always a string, and `true`/`3` in the values file
would otherwise render as a YAML boolean or number that the API server
rejects.
*/}}
{{- define "genieai-umbrella.secretKeyRefEnv" -}}
{{- $ref := dict "name" .secret "key" .key -}}
{{- if hasKey . "optional" -}}{{- $_ := set $ref "optional" .optional -}}{{- end -}}
{{- dict "name" .var "valueFrom" (dict "secretKeyRef" $ref) | toJson -}}
{{- end -}}

{{- define "genieai-umbrella.gpuApiKeyEnv" -}}
{{- $rows := list -}}
{{- range .keys -}}
{{- $secretKey := . -}}
{{- if eq $secretKey "HUGGINGFACEHUB_API_TOKEN" -}}{{- $secretKey = "VLLM_API_KEY" -}}{{- end -}}
{{- if eq $secretKey "OPENAI_API_KEY" -}}{{- $secretKey = "VLLM_API_KEY" -}}{{- end -}}
{{- $rows = append $rows (dict "name" . "valueFrom" (dict "secretKeyRef" (dict "name" "vllm-api-key" "key" $secretKey))) -}}
{{- end -}}
{{- $rows | toJson -}}
{{- end -}}

{{- define "genieai-umbrella.envMapRows" -}}
{{- if kindIs "slice" . -}}
{{- fail "the environment map must be a MAP ({NAME: value}), not a list of {name, value} rows — a list renders one variable named 0 whose value is the Go-map string, and every default the chart declares beside it disappears" -}}
{{- end -}}
{{- $rows := list -}}
{{- range $name, $value := . -}}
{{- /* A nil value is an operator's typo, not an empty string: sprig's
`toString nil` produces the four-character text "<nil>", which would
reach the pod as a real value. The list path (envRows) rejects it for
the same reason — an environment variable is either set or absent. */ -}}
{{- if kindIs "invalid" $value -}}
{{- fail (printf "the environment variable %q has no value: declare an empty string if you mean an empty value" $name) -}}
{{- end -}}
{{- $rows = append $rows (dict "name" $name "value" (toString $value)) -}}
{{- end -}}
{{- toJson $rows -}}
{{- end -}}

{{/*
genieai-umbrella.boolEnvValue — a boolean values knob as an env STRING,
with an explicit default for the unset case. The realm's env rows carry
this in two dialects (a `ternary` over `kindIs "invalid"` and an `eq`
over `default false`); both reduce to this, and the default is an
argument so the two families keep their distinct values.

The mapping is case-insensitive "true" — the SAME predicate every
compose-side consumer applies (`X.lower() == "true"`, Keycloak's
`Boolean.parseBoolean` agrees) — so a quoted `retrieverHybridRetrievalEnabled: "True"`
renders `"true"` on the chart lane exactly as compose reads it. `"1"`
and any other string map to `"false"` for the same reason: compose reads
`=1` as OFF, and accepting it here would create the divergence the
case-insensitivity removes. The schema types the boolean knobs as
[boolean, string] for the same parity; numbers stay rejected outright.
*/}}
{{/*
genieai-umbrella.envRows — the container env list, normalized and checked.

The chart hands the service factory a LIST of {name, value} or
{name, valueFrom} rows. This helper is the boundary where those rows
are validated and stringified, so a non-string value can never reach the
manifest: `v1.EnvVar.value` is typed `string`, and the API server
rejects a number or a boolean at apply time — minutes after the
install, with the pod's manifest as the only clue.

Rules:
  - a MAP env (the operator-facing shape) is rejected. `toYaml` of a map
    renders a YAML MAPPING under `env:`, which the API server rejects
    with a schema error naming neither the service nor the key. The map
    shape is converted first by genieai-umbrella.envMapRows.
  - every row must carry a name, and either a value or a valueFrom. A
    row with neither renders an env entry the kubelet ignores — a
    variable the chart documents but the pod never receives.
  - a value is stringified; a NIL value is an error, because an
    operator's `FOO:` with no value is a typo, not an empty string.

Usage: {{ include "genieai-umbrella.envRows" ($svc.env | default list) | fromJsonArray | toYaml }}
*/}}
{{- define "genieai-umbrella.envRows" -}}
{{- $env := . -}}
{{- if kindIs "map" $env -}}
{{- fail "the environment must be a LIST of {name, value} rows; a map renders as a YAML mapping under env:, which the API server rejects. Convert it with the genieai-umbrella.envMapRows helper." -}}
{{- end -}}
{{- if not (kindIs "slice" $env) -}}
{{- fail (printf "the environment must be a LIST of {name, value} rows, not %s" (kindOf $env)) -}}
{{- end -}}
{{- $rows := list -}}
{{- range $row := $env -}}
{{- if not (kindIs "map" $row) -}}
{{- fail (printf "each environment row must be a {name, value} map, not %s" (kindOf $row)) -}}
{{- end -}}
{{- if not (hasKey $row "name") -}}
{{- fail "each environment row must carry a name" -}}
{{- end -}}
{{- if hasKey $row "value" -}}
{{- $value := get $row "value" -}}
{{- if kindIs "invalid" $value -}}
{{- fail (printf "the environment row %q carries a nil value; declare an empty string instead" (get $row "name")) -}}
{{- end -}}
{{- $rows = append $rows (dict "name" (get $row "name") "value" (toString $value)) -}}
{{- else if hasKey $row "valueFrom" -}}
{{- $rows = append $rows (dict "name" (get $row "name") "valueFrom" (get $row "valueFrom")) -}}
{{- else -}}
{{- fail (printf "the environment row %q carries neither a value nor a valueFrom" (get $row "name")) -}}
{{- end -}}
{{- end -}}
{{- toJson $rows -}}
{{- end -}}


{{/*
genieai-umbrella.validatedConvergenceEnvSecrets — the operator-declared
rows of the Keycloak convergence Job, VALIDATED, as a JSON list.

Every row is OPERATOR-FACING: each overlay hand-writes five of them
(data.keycloak.convergence.envSecrets), and a typo'd key (`envvar`
instead of `envVar`) rendered `name: null` and reached the API server,
which rejects the whole Job at apply time with "spec.template.spec.
containers[0].env[N].name: Required value": a message naming neither
the values key nor the row. A row that is a SCALAR (the classic
missing-dash YAML mistake) crashed the render with a raw Go-template
error in whichever template read it first.

The validation therefore lives in ONE place, and every consumer of the
rows goes through it — the emitters, the placeholder-completeness guard
and the helm test that lists the Secrets the Job reads. A validator
that only the emitter runs is a validator the other readers bypass.

The envVar is also checked for shape: it is an environment variable
NAME, and the realm's `$(env:VAR)` substitution and the Kubernetes
EnvVar both expect one. A numeric name ("90210") passes a non-empty
check and renders as a YAML integer, which the API server rejects at
apply time.

Usage:
  {{- $rows := include "genieai-umbrella.validatedConvergenceEnvSecrets" .Values.data.keycloak.convergence.envSecrets | fromJsonArray }}
*/}}
{{- define "genieai-umbrella.validatedConvergenceEnvSecrets" -}}
{{- $rows := . | default list -}}
{{- range $i, $row := $rows -}}
{{- if not (kindIs "map" $row) -}}
{{- fail (printf "data.keycloak.convergence.envSecrets[%d] must be a map {envVar, secretName, secretKey}, got %s" $i (kindOf $row)) -}}
{{- end -}}
{{- range $key := list "envVar" "secretName" "secretKey" -}}
{{- if not (hasKey $row $key) -}}
{{- fail (printf "data.keycloak.convergence.envSecrets[%d] has no %q — every row needs {envVar, secretName, secretKey}" $i $key) -}}
{{- end -}}
{{- $value := get $row $key -}}
{{- if or (kindIs "invalid" $value) (eq (toString $value) "") -}}
{{- fail (printf "data.keycloak.convergence.envSecrets[%d].%s is empty" $i $key) -}}
{{- end -}}
{{- end -}}
{{- if not (regexMatch "^[A-Za-z_][A-Za-z0-9_]*$" (toString (get $row "envVar"))) -}}
{{- fail (printf "data.keycloak.convergence.envSecrets[%d].envVar (%q) is not an environment variable name: it must start with a letter or an underscore and hold only letters, digits and underscores" $i (toString (get $row "envVar"))) -}}
{{- end -}}
{{- /* The helper RETURNS the validated name; here it is called for its
fail side-effect only, so the return value is captured and discarded —
an uncaptured include would print the name into the rows' JSON. */ -}}
{{- $validated := include "genieai-umbrella.validatedSecretName" (dict "name" (get $row "secretName") "key" (printf "data.keycloak.convergence.envSecrets[%d].secretName" $i)) -}}
{{- end -}}
{{- toJson $rows -}}
{{- end -}}

{{/*
genieai-umbrella.convergenceEnvSecretRows — the same rows, rendered as
the Job's env entries. The envVar is QUOTED: an unquoted numeric name
renders as a YAML integer, and the API server rejects the EnvVar name
at apply time.

Usage: {{ include "genieai-umbrella.convergenceEnvSecretRows" .Values.data.keycloak.convergence.envSecrets | nindent 12 }}
*/}}
{{- define "genieai-umbrella.convergenceEnvSecretRows" -}}
{{- $rows := include "genieai-umbrella.validatedConvergenceEnvSecrets" . | fromJsonArray -}}
{{- $out := list -}}
{{- range $row := $rows -}}
{{- $out = append $out (printf "- name: %s\n  valueFrom:\n    secretKeyRef:\n      name: %s\n      key: %s" (get $row "envVar" | quote) (get $row "secretName" | quote) (get $row "secretKey" | quote)) -}}
{{- end -}}
{{- join "\n" $out -}}
{{- end -}}

{{/*
genieai-umbrella.envKnobProblems — the REQUIRED knobs an operator's map does
not carry a usable value for.

Signature:
  {{ include "genieai-umbrella.envKnobProblems" (dict "map" <map> "knobs" (list "<name>")) }}

Returns {"missing": [<name>...], "invalid": ["<name>=<value>"...]}: the
names with NO value (absent or emptied) and the names whose value is not
a number of at least 1. ONE home for the check: the agent tier's ten
budget knobs and the backend's two translation allowances are the same
class (a fail-closed reader that needs a positive number - nine of them
read it as an integer, one as a float), and two copies of the loop had
already drifted - one checked the shape, the other only the emptiness.

Two rules make the answer the same on every map shape:

  - the ABSENT key is read with hasKey, not with `default ""`: sprig's
    default treats the integer 0 as EMPTY, so a `0` would have been
    reported as "not set" on a raw map and as "not a number" on a
    pre-stringified one - the same value, two diagnoses. The operator
    set a number; the refusal must say so.
  - the floor is 1, not "greater than zero": the readers refuse a value
    below 1 - the integer readers do (the agent's required_positive_int
    rejects "0.5" outright, the backend's parsePositiveInt truncates it
    to 0 and refuses that), and the ONE float reader (the wall-clock
    ceiling) would accept it, but a wall clock under a second is a
    nonsense budget, so the stricter floor errs in the safe direction.
    The chart refuses at render instead of letting a pod refuse it at
    run time.
  - the SHAPE is a WHOLE number: nine of the ten agent knobs are read by
    required_positive_int, and int("8.0") RAISES - the runtime refuses a
    decimal spelling of an integer knob outright. The backend's two
    allowances go through parsePositiveInt, whose parseInt TRUNCATES one
    ("8.0" becomes 8) - a budget that changes silently is exactly what
    this render guard exists to catch, so the decimal is refused here and
    NAMED. The ONE float reader (the wall-clock ceiling) would take a
    fraction, but a whole number of seconds is the unit every shipped
    value uses. The rule is therefore the STRICTEST of the three
    readers, and the invariant it holds is the one that matters:
    whatever the chart accepts, every reader accepts - a value the chart
    admits is a value no pod refuses at run time.
*/}}
{{- define "genieai-umbrella.envKnobProblems" -}}
{{- $map := .map | default dict -}}
{{- $missing := list -}}
{{- $invalid := list -}}
{{- range $_ := (.knobs | default list) -}}
{{- $raw := "" -}}
{{- if hasKey $map . -}}
{{- $raw = toString (index $map .) -}}
{{- end -}}
{{- $value := trim $raw -}}
{{- if eq $value "" -}}
{{- $missing = append $missing . -}}
{{- else if not (regexMatch "^[0-9]+$" $value) -}}
{{- $invalid = append $invalid (printf "%s=%s" . $value) -}}
{{- else if lt (float64 $value) (float64 1) -}}
{{- $invalid = append $invalid (printf "%s=%s" . $value) -}}
{{- end -}}
{{- end -}}
{{- dict "missing" $missing "invalid" $invalid | toJson -}}
{{- end -}}

{{- define "genieai-umbrella.envRowsDedupe" -}}
{{- /* Input: a JSON ARRAY of env rows. Output: the same rows with ONE
entry per `name` — the LAST row for a name wins, emitted at the first
occurrence's position. Every env-merge concat site in the chart runs
through this before the rows reach the container. helm-controller
installs HelmReleases with server-side apply, and SSA merges `env` as a
list of dicts keyed by `name`: two rows sharing a name are a hard error
there, not the last-wins merge a plain `kubectl apply` performs — so the
documented "the operator's value wins" override is unreachable without
this dedupe (issue #1362: a derived CORS_ALLOWED_ORIGINS plus an
operator override for the same name failed the install). */ -}}
{{- $rows := . | fromJsonArray -}}
{{- $byName := dict -}}
{{- $order := list -}}
{{- range $rows -}}
{{- $name := .name -}}
{{- if not (hasKey $byName $name) -}}{{- $order = append $order $name -}}{{- end -}}
{{- $_ := set $byName $name . -}}
{{- end -}}
{{- $out := list -}}
{{- range $order -}}{{- $out = append $out (index $byName .) -}}{{- end -}}
{{- $out | toJson -}}
{{- end -}}

{{- define "genieai-umbrella.boolEnvValue" -}}
{{- $v := .value -}}
{{- if kindIs "invalid" $v -}}{{- $v = .default -}}{{- end -}}
{{- ternary "true" "false" (eq (lower ($v | toString)) "true") -}}
{{- end -}}
{{- define "genieai-umbrella.strictBoolEnvValue" -}}
{{- /* args: value (any), default (bool), path (string — names the knob in
  the render failure). STRICT: a PRESENT non-boolean fails the render —
  Sprig's default/coalesce treat false as empty, so a lenient coercion
  would silently enable a behavior against an operator's explicit off
  switch (the streaming switch lived this trap in backend.yaml before the
  helper existed). Absent (kindIs "invalid" — the key removed or the
  whole block cleared) falls back to the declared default; the guard
  exists for the fat-fingered value, not for the cleared block.
  Returns "1"/"0" — the env-row convention. */ -}}
{{- $v := .value -}}
{{- if and (not (kindIs "invalid" $v)) (not (kindIs "bool" $v)) -}}
{{- fail (printf "%s must be a YAML boolean (true or false)" .path) -}}
{{- end -}}
{{- if kindIs "invalid" $v -}}{{- $v = .default -}}{{- end -}}
{{- ternary "1" "0" $v -}}
{{- end -}}
{{- define "genieai-umbrella.numEnvValue" -}}
{{- /* args: value (any), default (string). Renders the operator's value
  VERBATIM when the key is present — Sprig's default/coalesce treat a
  numeric 0 as empty, so a `| default` on a numeric knob silently
  dropped an operator's zero (a legitimate tuning value: a 0 weight is
  pure-lexical retrieval, a 0 temperature greedy reranking) — while the
  compose lane honors the same value. ABSENT (kindIs "invalid" — the
  key removed or the whole block cleared) falls back to the declared
  default. An explicit empty string renders empty: the code default
  applies on both surfaces, compose included.

  An INTEGRAL float64 renders through its int form: values-sourced
  numbers decode as float64 and toString/%v spell integers >= 1e6 in
  scientific notation ("1e+06"), which a prefix-parsing consumer reads
  as 1 (#2800). A true fraction keeps the float spelling. Below 1e6 the
  int form is byte-identical to the float64 spelling. The guard covers
  the int64 range: a value beyond 2^63 typically fails the equality (the
  float→int conversion is out of range; the exact 2^63 boundary is
  arch-dependent) and falls back to the float spelling — no env knob
  the chart serves can carry one (the values schema bounds every
  consumer far below it), so the float spelling is the honest fallback
  there, not a regression. */ -}}
{{- $v := .value -}}
{{- if kindIs "invalid" $v -}}{{- $v = .default -}}{{- end -}}
{{- $iv := int $v -}}
{{- if and (kindIs "float64" $v) (eq $v (float64 $iv)) -}}
{{- $iv | toString -}}
{{- else -}}
{{- $v | toString -}}
{{- end -}}
{{- end -}}

{{- /* One credential's resolved identity, as JSON {"user","secret","key"} - the
ONE derivation the workloads, the provisioning Job and the test hook consume
(they used to derive it three times, in three code paths).
Args: root, credential (a key of data.arangodb.arangoCredentials). */ -}}
{{- define "genieai-umbrella.arangoCredentialIdentity" -}}
{{- $data := .root.Values.data | default dict -}}
{{- $arangodb := $data.arangodb | default dict -}}
{{- $credentials := $arangodb.arangoCredentials | default dict -}}
{{- $cred := index $credentials .credential | default dict -}}
{{- $user := $cred.user | default .credential -}}
{{- dict
    "user" $user
    "secret" ($cred.secretName | default (printf "arango-%s-secret" $user))
    "key" ($cred.passwordKey | default (printf "%s_ARANGO_PASSWORD" (upper (replace "-" "_" $user))))
  | toJson -}}
{{- end -}}

{{/*
One service's ArangoDB credential rows (#2457): the user (as a literal - the
user the migrate tier provisions) under `userVar`, plus ARANGO_PASSWORD from
the service's own Secret. The identity comes from arangoCredentialIdentity, so
the workloads, the provisioning Job and the test hook cannot drift on it.
Args: root, credential (a key of data.arangodb.arangoCredentials), userVar (the env name the service reads its user from; default ARANGO_USER - the spelling the shared db-connection-service reads in every Node service).
*/}}
{{- define "genieai-umbrella.arangoCredentialEnv" -}}
{{- /* The defaults derive from the USER name - the same rule the provisioner
  manifest follows (<USER with '-' as '_', upper>_ARANGO_PASSWORD,
  arango-<user>-secret): a cleared value must never make the workload read a
  Secret the provisioner does not write. One derivation for every consumer:
  arangoCredentialIdentity. */ -}}
{{- $identity := include "genieai-umbrella.arangoCredentialIdentity" (dict "root" .root "credential" .credential) | fromJson -}}
{{- $user := $identity.user -}}
{{- $secret := $identity.secret -}}
{{- $key := $identity.key -}}
{{- $userVar := .userVar | default "ARANGO_USER" -}}
{{- list
    (dict "name" $userVar "value" $user)
    (dict "name" "ARANGO_PASSWORD" "valueFrom" (dict "secretKeyRef" (dict "name" $secret "key" $key)))
  | toJson -}}
{{- end -}}
