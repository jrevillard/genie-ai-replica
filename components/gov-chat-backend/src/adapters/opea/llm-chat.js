// The OPEA connector of the llm-chat port: one chat request, run in a worker
// thread so a slow upstream never starves the main loop.
const path = require('path');
const { Worker } = require('worker_threads');

const WORKER_PATH = path.join(__dirname, 'worker.js');

/**
 * @param {{url: string, payload: Object, headers?: Object}} request
 * @returns {Promise<{response: string|null, metadata: Object|null, responseTime: number}>}
 */
function chat({ url, payload, headers = null }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH);

    worker.on('message', (msg) => {
      if (msg.status === 'success') {
        resolve(msg.data);
      } else {
        reject(new Error(msg.error ? msg.error.message : 'Worker execution failed'));
      }
      worker.terminate();
    });

    worker.on('error', (err) => {
      reject(err);
      worker.terminate();
    });

    worker.on('exit', (code) => {
      if (code !== 0) reject(new Error(`Worker stopped with exit code ${code}`));
    });

    worker.postMessage({ url, payload, headers });
  });
}

module.exports = { chat };
