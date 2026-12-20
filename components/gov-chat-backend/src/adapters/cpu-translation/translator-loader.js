/**
 * Load the CPU translation pipeline (ONNX runtime + transformers.js).
 * Kept in a sibling module so the worker's tests can replace the model
 * load with a controlled translator or failure.
 */
async function loadTranslator({ modelId, threads }, logger) {
  // Import ONNX runtime first
  const ort = await import('onnxruntime-web');
  ort.env.logLevel = 'fatal';
  ort.env.debug = false;
  logger.debug('[CPU-WORKER] Set ONNX global log level to fatal');

  // Dynamically import the ESM-only transformers.js library
  const { pipeline } = await import('@xenova/transformers');
  logger.debug('[CPU-WORKER] Loaded transformers.js pipeline');

  // Load the quantized translation pipeline
  return pipeline('translation', modelId, {
    quantized: true,
    session_options: {
      executionMode: 'parallel',
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
      logSeverityLevel: 4
    }
  });
}

module.exports = { loadTranslator };
