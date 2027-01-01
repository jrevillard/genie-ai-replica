const fs = require('fs');

/**
 * Valid ranges for GPU parameters.
 */
const GPU_RANGES = {
  // Main LLM
  VLLM_GPU_UTILIZATION: { min: 0.1, max: 0.95, type: 'float' },
  VLLM_MAX_MODEL_LEN: { min: 512, max: 131072, type: 'int' },
  VLLM_MAX_NUM_SEQS: { min: 1, max: 2048, type: 'int' },
  VLLM_DTYPE: {
    type: 'enum',
    values: ['half', 'auto', 'float16', 'bfloat16']
  },
  // Translation LLM
  VLLM_TRANSLATION_GPU_UTILIZATION: { min: 0.1, max: 0.95, type: 'float' },
  VLLM_TRANSLATION_MAX_MODEL_LEN: { min: 512, max: 8192, type: 'int' },
  VLLM_TRANSLATION_MAX_NUM_SEQS: { min: 1, max: 2048, type: 'int' },
  VLLM_TRANSLATION_DTYPE: {
    type: 'enum',
    values: ['half', 'auto', 'float16', 'bfloat16']
  },
  VLLM_TRANSLATION_KV_CACHE_DTYPE: {
    type: 'enum',
    values: ['fp8', 'auto', 'fp16', 'bf16'],
    optional: true
  },
  // ROCm (Strix Halo) profile overlay extras
  DOCLING_DEVICE: {
    type: 'enum',
    values: ['cpu', 'cuda'],
    optional: true
  },
  RENDER_GID: { type: 'int', min: 1, max: 65535, optional: true },
  VIDEO_GID: { type: 'int', min: 1, max: 65535, optional: true },
  NGINX_HTTP_PORT: { type: 'int', min: 1, max: 65535, optional: true },
  NGINX_HTTPS_PORT: { type: 'int', min: 1, max: 65535, optional: true },
  ARANGO_PORT: { type: 'int', min: 1, max: 65535, optional: true },
  GPU_HTTPS_PORT: { type: 'int', min: 1, max: 65535, optional: true },
  GPU_HTTP_PORT: { type: 'int', min: 1, max: 65535, optional: true },
  // Sizing model IDs (the split GPU-node stack defaults to different models;
  // the Strix Halo profile pins both to the spike-measured pair)
  VLLM_LLM_MODEL_ID: { type: 'string', optional: true },
  VLLM_TRANSLATION_MODEL_ID: { type: 'string', optional: true },
  // Tool-call parser served by the vLLM container: must match the
  // served model family (granite4 = Granite 4.x default; granite = 3.x) —
  // free-form string, vLLM ships parsers for many model families
  VLLM_TOOL_CALL_PARSER: { type: 'string', optional: true },
  // TEI CPU-image batch caps (the Strix Halo profile runs TEI on the CPU
  // image; GPU-sized batch knobs inflate candle's buffer pools on CPU —
  // the reranker measured 16.3 GiB RSS at 8192/32)
  TEI_RERANKING_MAX_BATCH_TOKENS: { type: 'int', min: 128, max: 131072, optional: true },
  TEI_RERANKING_MAX_CONCURRENT_REQUESTS: { type: 'int', min: 1, max: 512, optional: true },
  TEI_EMBEDDING_MAX_BATCH_TOKENS: { type: 'int', min: 128, max: 131072, optional: true },
  TEI_RERANKING_AUTO_TRUNCATE: { type: 'enum', values: ['true', 'false'], optional: true },
  // Image pins (string-typed: registry refs, range-checked only for presence
  // by the profile guard — no value validation here). The vendor axis lives
  // in the BASE compose files as values: VLLM_IMAGE names the vLLM build for
  // every GPU-tier vLLM service (default: the NVIDIA image), and the TEI
  // rows name the TEI builds (default: the NVIDIA-capable image). The old
  // VLLM_ROCM_IMAGE / TEI_ROCM_* names were overlay-owned and died with the
  // overlays (MR review: one file set, no vendor file axis).
  VLLM_IMAGE: { type: 'string', optional: true },
  TEI_EMBEDDING_IMAGE: { type: 'string', optional: true },
  TEI_RERANKING_IMAGE: { type: 'string', optional: true },
  // Vendor device passthrough values (base compose `devices:` rows are
  // interpolated from these; unset on every NVIDIA host, so the defaults
  // there are /dev/null and /dev/zero — paths that exist everywhere).
  GPU_DEVICE_KFD: { type: 'string', optional: true },
  GPU_DEVICE_DRI: { type: 'string', optional: true },
  // The NVIDIA device claim, as a profile value: the Strix Halo profile
  // pins it to `void` (claim no GPU even on a host that has one).
  NVIDIA_VISIBLE_DEVICES: { type: 'enum', values: ['all', 'void', '0', '1', '2', '3'], optional: true },
  // Task 14 — vLLM reranker backend (the overlay wrapper still supports it,
  // but no shipped deployment pins it since #3142 removed `vllm-reranker`:
  // retrieval-service and the rerank route stay on TEI).
  RERANKER_BACKEND: { type: 'enum', values: ['tei', 'vllm'], optional: true },
  RERANKER_VLLM_ENDPOINT: { type: 'string', optional: true },
  RERANKER_VLLM_MODEL: { type: 'string', optional: true },
  VLLM_RERANKER_MODEL_ID: { type: 'string', optional: true },
  VLLM_RERANKER_GPU_UTILIZATION: { min: 0.01, max: 0.95, type: 'float', optional: true },
  VLLM_RERANKER_MAX_MODEL_LEN: { min: 512, max: 131072, type: 'int', optional: true },
  // The CLIENT-side pin of the rerank window used by the overlay wrapper.
  // Same range as the server knob.
  RERANKER_VLLM_MAX_MODEL_LEN: { min: 512, max: 131072, type: 'int', optional: true },
  // Task-14 mirror — vLLM embedding backend (ROCm path). tei stays the
  // default backend everywhere; the Strix Halo profile flips to vllm
  // because the TEI ROCm image cannot run on gfx1151 (spike results).
  EMBEDDING_BACKEND: { type: 'enum', values: ['tei', 'vllm'], optional: true },
  EMBEDDING_VLLM_ENDPOINT: { type: 'string', optional: true },
  VLLM_EMBEDDING_MODEL_ID: { type: 'string', optional: true },
  VLLM_EMBEDDING_GPU_UTILIZATION: { min: 0.01, max: 0.95, type: 'float', optional: true },
  VLLM_EMBEDDING_MAX_MODEL_LEN: { min: 512, max: 131072, type: 'int', optional: true },
  // Split-URL OIDC legs (backend / okf-server / document-repository). The
  // Strix Halo profile pins the in-network pair (venue-independent values);
  // the browser-edge alias needs the venue's domain, so it stays in the
  // venue .env.
  KEYCLOAK_DISCOVERY_URL: { type: 'string', optional: true },
  KEYCLOAK_JWKS_URL: { type: 'string', optional: true },
  // Base-file sizing knobs the collapsed scan now reaches (they were
  // invisible while this gate only scanned the ROCm overlays): the dataprep
  // completion window (0 = unset) and the textgen window override.
  DATAPREP_MAX_MODEL_LEN: { min: 0, max: 131072, type: 'int', optional: true },
  MAX_MODEL_LEN_TEXTGEN: { min: 0, max: 131072, type: 'int', optional: true },
  // #2844 — the embed window override dataprep sizes chunks against when the
  // embedding endpoint's /info does not answer (0 = derive from discovery).
  // Same 0-means-derived shape as DATAPREP_MAX_MODEL_LEN above.
  DATAPREP_EMBED_MAX_INPUT_LENGTH: { min: 0, max: 131072, type: 'int', optional: true }
};

/**
 * Strict numeric parse for a profile value: the WHOLE trimmed string must
 * be a number. `parseFloat` alone reads '0.28abc' as 0.28 and yields NaN
 * for anything non-numeric-leading - and NaN makes every comparison false,
 * so a malformed pin would pass in silence.
 *
 * @param {string} value - the raw profile value
 * @returns {number|null} the parsed number, or null when not strictly numeric
 */
function parseStrictNumber(value) {
  const trimmed = value.trim();
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : null;
}

/**
 * Parse a GPU profile file (env.t4, env.rtx6000 or env.strixhalo;
 * an unrecognized suffix throws at parse time, so a new profile fails
 * the gate loudly instead of printing 'Unknown:' in every message).
 *
 * @param {string} profilePath - Path to the GPU profile file
 * @returns {{ variables: Array<{ name: string, value: string }>, profileName: string }}
 */
function parseGpuProfile(profilePath) {
  let content;
  try {
    content = fs.readFileSync(profilePath, 'utf-8');
  } catch (err) {
    throw new Error(`Failed to read GPU profile file: ${profilePath}`, { cause: err });
  }
  const lines = content.split('\n');
  const variables = [];

  const profileName = profilePath.endsWith('env.t4')
    ? 'T4 (16GB VRAM)'
    : profilePath.endsWith('env.rtx6000')
      ? 'RTX6000 ADA (48GB VRAM)'
      : profilePath.endsWith('env.strixhalo')
        ? 'STRIX HALO (iGPU unified memory)'
        : null;

  if (profileName === null) {
    throw new Error(
      `Unrecognized GPU profile suffix: ${profilePath} (expected a path ending in env.t4, env.rtx6000 or env.strixhalo)`
    );
  }

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const match = trimmed.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (match) {
      variables.push({ name: match[1], value: match[2] });
    }
  }

  return { variables, profileName };
}

/**
 * Validate GPU profile values fall within valid ranges.
 * The human-readable profile name is DERIVED from the profile path
 * (parseGpuProfile), never caller-supplied: a hand-passed label can
 * drift from the derivation and print a stale figure in gate output (#3334).
 *
 * @param {string} profilePath - Path to the GPU profile file
 * @returns {{ errors: string[], warnings: string[], variables: Array }}
 */
function validateHardwareProfile(profilePath) {
  const { variables, profileName } = parseGpuProfile(profilePath);
  const errors = [];
  const warnings = [];

  for (const v of variables) {
    const range = GPU_RANGES[v.name];
    if (!range) {
      warnings.push(`${profileName}: Unknown GPU parameter '${v.name}' in profile`);
      continue;
    }

    if (range.type === 'enum') {
      // Trim like the numeric branch below: padding around an enum value is
      // tolerated the same way, and the error still quotes the raw value.
      if (!range.values.includes(v.value.trim())) {
        errors.push(`${profileName}: ${v.name}='${v.value}' not in valid values: [${range.values.join(', ')}]`);
      }
    } else if (range.type === 'float' || range.type === 'int') {
      // The whole value must be a number of the declared type.
      // `parseFloat` alone would accept '0.28abc' (it reads 0.28) and
      // '49152.5' for an int knob (it reads 49152.5) - both reach vLLM as a
      // malformed flag. An int knob also rejects an integral fractional
      // spelling like '2048.0': vLLM's argparse type=int rejects it the
      // same way (a plain Number() would fold 2048.0 to an integer).
      const trimmed = v.value.trim();
      const numVal = parseStrictNumber(trimmed);
      if (numVal === null) {
        errors.push(`${profileName}: ${v.name}='${v.value}' is not a valid number`);
        continue;
      }
      if (range.type === 'int' && (!/^-?\d+$/.test(trimmed) || !Number.isInteger(numVal))) {
        errors.push(`${profileName}: ${v.name}='${v.value}' is not an integer`);
        continue;
      }
      if (numVal < range.min || numVal > range.max) {
        errors.push(`${profileName}: ${v.name}=${numVal} out of range [${range.min}, ${range.max}]`);
      }
    }
  }

  return { errors, warnings, variables };
}

/**
 * Validate T4 uses conservative settings vs RTX6000 aggressive.
 * T4 has 16GB VRAM, RTX6000 has 48GB — so T4 should have lower values.
 *
 * @param {{ variables: Array }} t4 - Parsed T4 profile
 * @param {{ variables: Array }} rtx - Parsed RTX6000 profile
 * @returns {{ warnings: string[] }}
 */
function validateProfileConsistency(t4, rtx) {
  const warnings = [];
  const t4Map = new Map(t4.variables.map((v) => [v.name, v.value]));
  const rtxMap = new Map(rtx.variables.map((v) => [v.name, v.value]));

  // Values are read with the range gate's strict parse: parseFloat alone
  // yields NaN for a malformed pin, and NaN makes both `>` and `<` false,
  // so every comparison would pass in silence. The surface stays
  // warnings-only.
  const compareConservative = (name) => {
    const t4Raw = t4Map.get(name);
    const rtxRaw = rtxMap.get(name);
    if (t4Raw === undefined || rtxRaw === undefined) return;

    const t4Val = parseStrictNumber(t4Raw);
    const rtxVal = parseStrictNumber(rtxRaw);
    if (t4Val === null || rtxVal === null) {
      warnings.push(`${name} value is not a valid number (T4='${t4Raw}', RTX6000='${rtxRaw}') - comparison skipped`);
      return;
    }
    if (t4Val > rtxVal) {
      warnings.push(`T4 ${name} should be <= RTX6000 (conservative vs aggressive)`);
    }
  };

  // GPU utilization: T4 should be <= RTX6000
  compareConservative('VLLM_GPU_UTILIZATION');

  // Max model len: T4 should be <= RTX6000
  compareConservative('VLLM_MAX_MODEL_LEN');

  return { warnings };
}

module.exports = {
  validateHardwareProfile,
  validateProfileConsistency,
  parseGpuProfile,
  GPU_RANGES
};
