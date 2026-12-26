const { readFileOrThrow } = require('./parse-env-template');

/**
 * Extract environment variable references from docker-compose.yaml using regex.
 *
 * IMPORTANT: docker-compose.yaml contains ${VAR:-default} shell substitution
 * which is NOT valid YAML. Use regex pattern matching on raw file content,
 * NOT js-yaml for variable extraction.
 *
 * Regex: /\$\{([A-Z_][A-Z0-9_]*)(?::?-((?:[^{}]|\$\{[^}]*\})*))?\}/g
 *   Group 1: variable name
 *   Group 2: default value (optional, may be empty string for ${VAR:-})
 *
 * Both compose separator forms are accepted:
 *   ${VAR:-default} — default applies when VAR is unset OR empty
 *   ${VAR-default}  — default applies when VAR is unset ONLY (an explicitly
 *                     empty value passes through; used by OKF_SCOPE_MODE,
 *                     where empty must reach the container as explicit
 *                     garbage, not be silently defaulted)
 *
 * @param {string} filePath - Path to docker-compose.yaml
 * @returns {Array<{ name: string, default: string|null, hasDefault: boolean, raw: string }>}
 */
function parseComposeEnvVars(filePath) {
  const content = readFileOrThrow(filePath, 'docker-compose file');
  // Filter out comment lines to avoid false positives from documentation text
  const codeLines = content
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  // Regex: /\$\{([A-Z_][A-Z0-9_]*)(?::?-((?:[^{}]|\$\{(?:[^{}]|\$\{[^}]*\})*\})*))?\}/g
  // Default group uses (?:[^{}]|\$\{(?:[^{}]|\$\{[^}]*\})*\})* to handle
  // TWO levels of nested ${...} in a default — the shape the image-tag
  // knobs use: ${GENIE_AI_<SVC>_IMAGE_TAG:-${GENIE_AI_IMAGE_TAG:-${GENIE_AI_GLOBAL_TAG:-latest}}}
  // (the per-service pin, the current global, the deprecated global). One
  // level was not enough: the extraction stopped one brace short and the
  // cross-reference then read the compose default as DIFFERENT from the
  // env template's (identical) value — a false "conflicting defaults" on
  // every image line. The separator is :?- (optional colon, required
  // dash) so both ${VAR:-d} and ${VAR-d} (unset-only) parse.
  const regex = /\$\{([A-Z_][A-Z0-9_]*)(?::?-((?:[^{}]|\$\{(?:[^{}]|\$\{[^}]*\})*\})*))?\}/g;
  const seen = new Map();

  let match;
  while ((match = regex.exec(codeLines)) !== null) {
    const name = match[1];
    const rawDefault = match[2];
    // Group PARTICPATION distinguishes the forms (match[0].includes(':')
    // would misclassify the unset-only ${VAR-default} as "no default"):
    //   ${VAR}    → group undefined → no default
    //   ${VAR:-}  → group ''        → default is empty string
    //   ${VAR-d}  → group 'd'       → default 'd' (unset-only)
    const hasDefault = match[2] !== undefined;
    const defaultVal = hasDefault ? rawDefault : null;

    if (!seen.has(name)) {
      seen.set(name, {
        name,
        default: defaultVal,
        hasDefault,
        raw: match[0]
      });
    } else {
      // If we see the same var with and without a default, prefer the one with default
      const existing = seen.get(name);
      if (!existing.hasDefault && hasDefault) {
        seen.set(name, {
          name,
          default: defaultVal,
          hasDefault,
          raw: match[0]
        });
      }
    }
  }

  return Array.from(seen.values());
}

/**
 * Cross-reference docker-compose vars against env template vars.
 *
 * Flags:
 *   - Orphaned: vars in env template but never referenced in docker-compose.yaml
 *   - Undocumented: vars in docker-compose.yaml but not in env template
 *   - Conflicting: same variable with different defaults in compose vs env
 *
 * @param {Array<{ name: string, default: string|null, hasDefault: boolean }>} composeVars
 * @param {{ variables: Array<{ name: string, value: string }> }} envParsed
 * @returns {{ orphaned: string[], undocumented: string[], conflicting: Array<{ name: string, composeDefault: string, envDefault: string }> }}
 */
function crossReference(composeVars, envParsed) {
  const envNames = new Set(envParsed.variables.map((v) => v.name));
  const envDefaults = new Map();
  for (const v of envParsed.variables) {
    envDefaults.set(v.name, v.value);
  }

  const composeNames = new Set(composeVars.map((v) => v.name));

  const orphaned = [...envNames].filter((name) => !composeNames.has(name));

  const undocumented = [...composeNames].filter((name) => !envNames.has(name));

  // GENIE_AI_REGISTRY is an indirection knob: compose defaults use
  // ${GENIE_AI_REGISTRY:-<fallback>}/<image> while the env template expands each
  // per-service GENIE_AI_*_IMAGE to the literal form. Resolve that one variable
  // (using its env value, or the fallback if unset) before comparing so
  // equivalent values are not flagged as conflicting.
  const registryVal = envDefaults.get('GENIE_AI_REGISTRY') || '';
  const resolveRegistry = (val) =>
    val
      .replace(/\$\{GENIE_AI_REGISTRY:-([^}]*)\}/g, (_m, fallback) => registryVal || fallback)
      .replace(/\$\{GENIE_AI_REGISTRY\}/g, registryVal);

  const conflicting = [];
  for (const cv of composeVars) {
    if (cv.hasDefault && envNames.has(cv.name)) {
      const envVal = envDefaults.get(cv.name);
      const resolvedDefault = resolveRegistry(cv.default);
      // Only flag as conflicting if both have non-empty values and they differ
      if (envVal !== '' && resolvedDefault !== '' && resolvedDefault !== null && envVal !== resolvedDefault) {
        conflicting.push({
          name: cv.name,
          composeDefault: cv.default,
          envDefault: envVal
        });
      }
    }
  }

  return { orphaned, undocumented, conflicting };
}

/**
 * Extract all image references from a docker-compose file.
 *
 * Returns every `image:` line parsed as { service, image, isVariableRef }.
 * - `service` is the enclosing service name (best-effort via 2/4-space YAML indent).
 * - `image` is the raw image string (may contain ${} substitutions).
 * - `isVariableRef` is true when the image starts with `${` (i.e. the whole value
 *   is a variable reference; the fallback `:latest` in those expressions is the
 *   documented local-dev escape hatch and is NOT flagged by the `:latest` test).
 *
 * Follows the same regex-on-raw-YAML approach as parseGpuCompose() in
 * validate-gpu-node.js — compose files contain ${VAR:-default} shell substitutions
 * that are not valid YAML, so we cannot use js-yaml here.
 *
 * @param {string} filePath - Path to a docker-compose file
 * @returns {Array<{ service: string|null, image: string, isVariableRef: boolean }>}
 */
function parseComposeImages(filePath) {
  const content = readFileOrThrow(filePath, 'compose file');

  const lines = content.split('\n');
  const results = [];
  let currentService = null;
  let inServices = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip comment lines and blank lines
    if (trimmed.startsWith('#') || trimmed === '') continue;

    // Detect top-level `services:` block
    if (line.match(/^services:\s*$/)) {
      inServices = true;
      continue;
    }
    // Detect any other top-level block (networks, volumes, configs, secrets, etc.)
    if (line.match(/^[a-z][\w-]*:\s*$/) && !line.startsWith(' ')) {
      inServices = trimmed === 'services:';
      continue;
    }

    if (!inServices) continue;

    // Service definition: 2-space indent + name
    const serviceMatch = line.match(/^ {2}([\w-]+):\s*$/);
    if (serviceMatch) {
      currentService = serviceMatch[1];
      continue;
    }

    // Image reference: 4-space (or deeper) indent inside a service block
    const imageMatch = line.match(/^ {4,}image:\s*(.+)$/);
    if (imageMatch && currentService) {
      const image = imageMatch[1]
        .trim()
        .replace(/\s+#.*$/, '')
        .trim();
      results.push({
        service: currentService,
        image,
        isVariableRef: image.startsWith('${')
      });
    }
  }

  return results;
}

/**
 * Parse image references from Ansible group_vars (YAML).
 *
 * Looks for lines matching `<name>_image: <value>` and returns them as
 * { name, image }. The Ansible group_vars file is plain YAML with no ${}
 * substitutions, so simple line parsing is sufficient.
 *
 * @param {string} filePath - Path to an Ansible group_vars YAML file
 * @returns {Array<{ name: string, image: string }>}
 */
function parseAnsibleImages(filePath) {
  const content = readFileOrThrow(filePath, 'Ansible file');

  const results = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed === '') continue;
    const match = trimmed.match(/^([\w]+_image):\s*(.+)$/);
    if (match) {
      results.push({
        name: match[1],
        image: match[2]
          .trim()
          .replace(/\s+#.*$/, '')
          .trim()
      });
    }
  }
  return results;
}

/**
 * Parse image references from GitLab CI configuration (.gitlab-ci.yml).
 *
 * Looks for lines matching `image: <value>` (with any indentation) and returns
 * them as { job, image }. GitLab CI files are plain YAML with no ${} substitutions,
 * so simple line parsing is sufficient.
 *
 * @param {string} filePath - Path to a .gitlab-ci.yml file
 * @returns {Array<{ job: string|null, image: string }>}
 */
function parseGitlabCiImages(filePath) {
  const content = readFileOrThrow(filePath, 'GitLab CI file');

  const lines = content.split('\n');
  const results = [];
  let currentJob = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed === '') continue;

    // Detect job definition (top-level key with 0 indent)
    const jobMatch = line.match(/^([\w-]+):\s*$/);
    if (jobMatch) {
      currentJob = jobMatch[1];
      continue;
    }

    // Detect image reference (any indent)
    const imageMatch = trimmed.match(/^image:\s*(.+)$/);
    if (imageMatch) {
      results.push({
        job: currentJob,
        image: imageMatch[1]
          .trim()
          .replace(/\s+#.*$/, '')
          .trim()
      });
    }
  }
  return results;
}

/**
 * Extract the `rules[].changes` path filters of named jobs from a
 * .gitlab-ci.yml file.
 *
 * Line-based, like parseGitlabCiImages: a top-level key at indent 0 starts a
 * job; inside a wanted job, a `changes:` key starts a filter and the
 * ` - <path>` lines indented at or deeper than that key are its entries. A
 * sibling key or the next rule's `- if:` list item sits shallower than the
 * key and ends the block; every `changes:` block of a wanted job is unioned.
 * Hidden anchor keys (`.name: &name`) hold their list directly under the key
 * and parse the same way. `changes: {paths: *alias}` blocks are opaque to
 * line parsing (the alias is never expanded) and yield no entries —
 * assert the alias reference textually instead. Entries are expected
 * unquoted (house style); a quoted path containing ' #' would truncate at
 * the hash. Assumes the plain-list form
 * otherwise (no inline `paths:`/`compare_to:` lists).
 *
 * @param {string} filePath - Path to a .gitlab-ci.yml file
 * @param {string[]} jobNames - Top-level job keys to extract (e.g. ['e2e:integration'])
 * @returns {Map<string, string[]>} job name → changes paths (missing job → empty list)
 */
function parseGitlabCiJobChanges(filePath, jobNames) {
  const content = readFileOrThrow(filePath, 'GitLab CI file');

  const wanted = new Set(jobNames);
  const result = new Map(jobNames.map((name) => [name, []]));
  let currentJob = null;
  // Indent of the list-owning key (`changes:` or a hidden anchor); null =
  // not inside a filter block. Entries sit at or deeper than the key's
  // indent — both sequence forms are valid YAML.
  let listIndent = null;

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    // Top-level key (indent 0) — starts a job (or ends the previous one).
    // Exception: an entry of a hidden anchor whose sequence sits at indent 0
    // (valid YAML) would otherwise be mistaken for a top-level key line.
    if (indent === 0 && !(listIndent === 0 && /^-\s+/.test(trimmed))) {
      const jobMatch = trimmed.match(/^([\w:.-]+):\s*(?:&[\w-]+)?\s*(?:#.*)?$/);
      currentJob = jobMatch ? jobMatch[1] : null;
      listIndent = jobMatch && currentJob.startsWith('.') ? 0 : null;
      continue;
    }

    if (!wanted.has(currentJob)) continue;

    if (listIndent !== null) {
      const entryMatch = trimmed.match(/^-\s+(.+)$/);
      // A block sequence may sit deeper than its key or at the same indent —
      // both are valid YAML for a `changes:` filter; the next rule's `- if:`
      // item is always shallower and ends the block.
      if (entryMatch && indent >= listIndent) {
        result.get(currentJob).push(
          entryMatch[1]
            .replace(/\s+#.*$/, '')
            .replace(/^['"]|['"]$/g, '')
            .trim()
        );
      } else {
        listIndent = null;
      }
    } else if (/^changes:\s*(?:#.*)?$/.test(trimmed)) {
      listIndent = indent;
    }
  }
  return result;
}

/** A compose agent-service row that pipes a knob in with its
 * deployment default, the list form the block uses:
 * `- NAME=${...:-default}`. The env NAME the container receives is the
 * contract; the HOST variable piped in may be the deployment's own
 * name for the same fact (TEI_EMBED_MODEL rides EMBEDDING_MODEL_ID),
 * so the interpolation target is not pinned — the resolved default is.
 * Shared by every gate that reads a knob row out of a service block
 * (the parity manifest's forward-parity gate, the agent retrieval-knob
 * gate): one copy of the row contract, never two.
 *
 * `sameTarget` demands that the host variable carry the SAME name as
 * the container's env var. It is a demand, not the default: the shared
 * contract above leaves the target free, but a knob the operator sizes
 * by its own name needs the row to read THAT name — a row piped from
 * another knob's variable takes that knob's value, and nothing else in
 * the pipeline sees it (the env-template rows of a commented knob are
 * absent from the cross-reference). */
const composeAgentRow = (name, options = {}) => {
  const target = options.sameTarget ? name : '[A-Za-z0-9_]+';
  return new RegExp(`^[ \\t]*- ${name}=\\$\\{${target}:-([^}\\n]*)\\}[ \\t]*$`, 'm');
};

/** Strip ONE MATCHING pair of surrounding quotes — the same spelling
 * compose's dotenv parser applies before interpolation. A non-matching
 * or absent pair passes through: an unquoted value keeps trailing quote
 * characters verbatim, exactly as the container would receive them. */
function stripQuotes(text) {
  const t = text.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  return t;
}

module.exports = {
  parseComposeEnvVars,
  crossReference,
  parseComposeImages,
  parseAnsibleImages,
  parseGitlabCiImages,
  parseGitlabCiJobChanges,
  parseComposeServiceContracts,
  parseComposeServiceBlock,
  composeAgentRow,
  stripQuotes
};

/**
 * Extract ONE service's raw block from docker-compose.yaml.
 *
 * The block of the named service: the file from its `  <service>:` line up
 * to (not including) the next 2-space-indented top-level key. Raw text, for
 * regex assertions on a service's own lines — the same caveat as everywhere
 * in this file: compose ${} substitution is not valid YAML, so the scan is
 * line-based over the raw file. NOTE the boundary is any 2-space-indented
 * NON-BLANK line, so a 2-space-indented COMMENT under a service would also
 * end the block; no service carries one today — indent comments deeper.
 *
 * @param {string} composeText - The raw docker-compose.yaml content
 * @param {string} service - The service name
 * @returns {string|null} The service's block, or null when absent
 */
function parseComposeServiceBlock(composeText, service) {
  const lines = composeText.split('\n');
  const start = lines.findIndex((line) => line === `  ${service}:`);
  if (start === -1) {
    return null;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line));
  return rest.slice(0, end === -1 ? rest.length : end).join('\n');
}

/**
 * Extract per-service structural contracts (profiles + deploy.replicas) from
 * docker-compose.yaml.
 *
 * Used by config-validator tests to assert always-on invariants — e.g. that
 * the admin-logs substrate (VL + OTel Collector + otel-collector-init) has
 * no `profiles: [observability]` and that `victorialogs.deploy.replicas` is
 * the literal `1` rather than `${ENABLE_OBSERVABILITY:-0}`.
 *
 * Pure line-scan over the raw file (compose has ${} substitutions, so js-yaml
 * is unsafe here — same caveat as parseComposeEnvVars).
 *
 * Returns:
 *   [{ service, profiles: string[], replicas: string|null, replicasLine: number|null, envVars: string[] }]
 *
 * - `profiles`: list of profile names declared on the service. Empty if no
 *   `profiles:` key (means default profile = always-on in compose mode).
 * - `replicas`: raw replicas value (may contain `${VAR:-default}`).
 * - `replicasLine`: 1-indexed line number of the `replicas:` line, for error
 *   messages.
 * - `envVars`: names of the variables the service receives through its
 *   `environment:` block. A variable reaches a container only through that
 *   block, so the names of the whole file say nothing about which container
 *   gets which one. The block is read in the forms this file uses — the
 *   mapping form (`NAME: value`) and the list form (`- NAME=value`), at
 *   their usual indentation; YAML anchors (`environment: *shared-env`) and
 *   inline values are not recognised, and a service wired that way reports
 *   no variables.
 *
 * @param {string} filePath - Path to a docker-compose.yaml file
 * @returns {Array<{ service: string, profiles: string[], replicas: string|null, replicasLine: number|null, envVars: string[] }>}
 */
function parseComposeServiceContracts(filePath) {
  const content = readFileOrThrow(filePath, 'docker-compose file');

  const lines = content.split('\n');
  const contracts = [];
  let currentService = null;
  let inServices = false;
  let currentProfiles = null;
  let currentReplicas = null;
  let currentReplicasLine = null;
  let currentEnvVars = [];
  let inEnvironment = false;

  const flush = () => {
    if (currentService) {
      contracts.push({
        service: currentService,
        profiles: currentProfiles || [],
        replicas: currentReplicas,
        replicasLine: currentReplicasLine,
        envVars: currentEnvVars
      });
    }
    currentProfiles = null;
    currentReplicas = null;
    currentReplicasLine = null;
    currentEnvVars = [];
    inEnvironment = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith('#') || trimmed === '') continue;

    // Detect top-level `services:` block
    if (line.match(/^services:\s*$/)) {
      flush();
      inServices = true;
      currentService = null;
      continue;
    }
    // Detect any other top-level block (networks, volumes, configs, secrets, etc.)
    if (line.match(/^[a-z][\w-]*:\s*$/) && !line.startsWith(' ')) {
      flush();
      inServices = trimmed === 'services:';
      continue;
    }

    if (!inServices) continue;

    // Service definition: 2-space indent + name
    const serviceMatch = line.match(/^ {2}([\w-]+):\s*$/);
    if (serviceMatch) {
      flush();
      currentService = serviceMatch[1];
      continue;
    }

    // environment: block — the variables the service receives
    if (/^ {4}environment:\s*$/.test(line)) {
      inEnvironment = true;
      continue;
    }
    if (inEnvironment) {
      // The block ends at the first line that is not an entry of it: an
      // entry is indented deeper than the `environment:` key, in the mapping
      // form (NAME: value) or the list form (- NAME=value, quoted or not).
      if (!/^ {6}/.test(line)) {
        inEnvironment = false;
      } else {
        const mappingEntry = line.match(/^ {6,}([A-Za-z_][A-Za-z0-9_]*):/);
        const listEntry = line.match(/^ {6,}-\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*(?:=|$)/);
        if (mappingEntry) {
          currentEnvVars.push(mappingEntry[1]);
          continue;
        }
        if (listEntry) {
          currentEnvVars.push(listEntry[1]);
          continue;
        }
      }
    }

    // profiles: [name1, name2] or profiles: name1
    const profilesMatch =
      trimmed.match(/^profiles:\s*\[([^\]]*)\]\s*$/) || trimmed.match(/^profiles:\s*\[?\s*([^\]]+?)\s*\]?\s*$/);
    if (profilesMatch && currentService) {
      const raw = profilesMatch[1];
      currentProfiles = raw
        .split(',')
        .map((p) => p.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
      continue;
    }

    // deploy.replicas: — 6-space indent (4 for `deploy:`, 6 for `replicas:`)
    const replicasMatch = trimmed.match(/^replicas:\s*(.+)$/);
    if (replicasMatch && currentService) {
      // Only treat as deploy.replicas if we're inside a `deploy:` block (indented ≥ 6 spaces)
      const indentMatch = line.match(/^( +)replicas:/);
      if (indentMatch && indentMatch[1].length >= 6) {
        currentReplicas = replicasMatch[1]
          .trim()
          .replace(/\s+#.*$/, '')
          .trim();
        currentReplicasLine = i + 1;
      }
    }
  }

  flush();
  return contracts;
}
