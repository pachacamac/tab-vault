import { pipeline, env, type FeatureExtractionPipeline } from '@huggingface/transformers';

// Point ONNX runtime to locally bundled WASM files inside dist/wasm/
env.allowLocalModels = false;
env.backends.onnx.wasm!.wasmPaths = chrome.runtime.getURL('wasm/');
env.backends.onnx.wasm!.numThreads = 1;

let extractor: FeatureExtractionPipeline | null = null;

async function getExtractor(): Promise<FeatureExtractionPipeline> {
  if (!extractor) {
    extractor = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
      dtype: 'q8', // Quantized (~23MB), fast CPU/WASM inference
    });
  }
  return extractor;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen' || message?.type !== 'EMBED_TEXT') {
    return false;
  }

  (async () => {
    try {
      const model = await getExtractor();
      const output = await model(message.text, { pooling: 'mean', normalize: true });
      // Convert Float32Array to plain number[] for Chrome runtime JSON serialization
      const vector = Array.from(output.data as Float32Array);
      sendResponse({ ok: true, embedding: vector });
    } catch (err) {
      console.error('[Offscreen] Embedding failed:', err);
      sendResponse({ ok: false, error: String(err) });
    }
  })();

  return true; // Keep message channel open for async response
});
