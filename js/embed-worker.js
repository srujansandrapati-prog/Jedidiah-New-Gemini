/* eslint-disable no-restricted-globals */

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';

let extractor = null;
let loadingPromise = null;
let activeMode = 'uninitialized';

async function loadPipeline({ allowRemote = false, localModelPath = '../models/' } = {}) {
  if (extractor) return extractor;
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    let transformers;
    try {
      transformers = await import('../vendor/transformers/transformers.min.js');
    } catch (err) {
      throw new Error(
        `Vendored Transformers.js not found at /vendor/transformers/. Run npm run vendor (${err.message}).`
      );
    }

    const { pipeline, env } = transformers;
    env.allowLocalModels = true;
    env.localModelPath = localModelPath;
    env.allowRemoteModels = Boolean(allowRemote);
    env.useBrowserCache = true;

    if (env.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = '../vendor/transformers/';
    }

    try {
      extractor = await pipeline('feature-extraction', MODEL_ID, {
        quantized: true,
        local_files_only: !allowRemote
      });
      activeMode = allowRemote ? 'hybrid-cached' : 'offline-local';
      return extractor;
    } catch (err) {
      loadingPromise = null;
      throw new Error(
        allowRemote
          ? `Could not load ${MODEL_ID} (${err.message}). Check network once or drop weights into /models/.`
          : `Local model files missing in /models/${MODEL_ID}. Enable one-time download in Search or place MiniLM weights in /models/.`
      );
    }
  })();

  return loadingPromise;
}

async function computeVector(text) {
  const pipe = await loadPipeline();
  const output = await pipe(String(text || '').slice(0, 1200), {
    pooling: 'mean',
    normalize: true
  });
  return Array.from(output.data);
}

self.onmessage = async (event) => {
  const { reqId, type, payload } = event.data || {};

  try {
    if (type === 'init') {
      await loadPipeline(payload || {});
      self.postMessage({ reqId, ok: true, modelId: MODEL_ID, mode: activeMode });
      return;
    }

    if (type === 'embed') {
      const vector = await computeVector(payload?.text || '');
      self.postMessage({ reqId, ok: true, vector, modelId: MODEL_ID });
      return;
    }

    if (type === 'embedBatch') {
      const items = Array.isArray(payload?.items) ? payload.items : [];
      const vectors = [];
      for (let i = 0; i < items.length; i++) {
        const vector = await computeVector(items[i].text || '');
        vectors.push({ id: items[i].id, hash: items[i].hash, vector });
        self.postMessage({ reqId, progress: true, done: i + 1, total: items.length });
      }
      self.postMessage({ reqId, ok: true, vectors, modelId: MODEL_ID });
      return;
    }

    self.postMessage({ reqId, ok: false, error: `Unknown worker message: ${type}` });
  } catch (err) {
    self.postMessage({ reqId, ok: false, error: err?.message || String(err) });
  }
};
