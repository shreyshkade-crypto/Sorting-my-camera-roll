import {
  env, AutoTokenizer, AutoProcessor, CLIPTextModelWithProjection,
  CLIPVisionModelWithProjection, RawImage,
} from "@huggingface/transformers";
import { MODEL, REVISION } from "./clip-model.js";
import { cacheModel } from "./model-download.js";

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.wasmPaths = new URL("./ort/", import.meta.url).href;

let tokenizer, processor, textModel, visionModel;
let assetsChecked = false;
let stage = "Loading CLIP";
const progress = info => self.postMessage({
  progress: info.status === "progress" ? Math.round(info.progress || 0) : null,
  file: info.file || "",
  status: info.status,
});

async function loadModels() {
  if (!assetsChecked) {
    assetsChecked = true;
    try {
      const response = await fetch(new URL("./model-assets.json", import.meta.url));
      const manifest = await response.json();
      if (manifest.available && manifest.revision === REVISION) {
        env.allowLocalModels = true;
        env.localModelPath = new URL(`./models/${REVISION}/`, import.meta.url).href;
      }
    } catch { /* The remote, pinned model remains available if local assets are absent. */ }
  }
  const options = { device: "wasm", dtype: "q8", revision: REVISION, progress_callback: progress };
  stage = "Loading CLIP tokenizer";
  tokenizer ??= await AutoTokenizer.from_pretrained(MODEL, options);
  stage = "Loading CLIP image processor";
  processor ??= await AutoProcessor.from_pretrained(MODEL, options);
  if (!textModel) {
    stage = "Downloading CLIP text model";
    await prepareModel("onnx/text_model_quantized.onnx");
    stage = "Initializing CLIP text model";
    textModel = await CLIPTextModelWithProjection.from_pretrained(MODEL, options);
  }
  if (!visionModel) {
    stage = "Downloading CLIP vision model";
    await prepareModel("onnx/vision_model_quantized.onnx");
    stage = "Initializing CLIP vision model";
    visionModel = await CLIPVisionModelWithProjection.from_pretrained(MODEL, options);
  }
}

async function prepareModel(file) {
  if (!env.allowLocalModels) return;
  try {
    const url = new URL(`${MODEL}/${file}`, env.localModelPath).href;
    await cacheModel(url, file, progress);
  } catch {
    // A browser without Cache Storage, or a CDN without range support, can use the normal fetch path.
    self.postMessage({ progress: null, status: "retry", file });
  }
}

function normalizedRows(tensor) {
  const width = tensor.dims.at(-1);
  const rows = [];
  for (let offset = 0; offset < tensor.data.length; offset += width) {
    const row = Float32Array.from(tensor.data.subarray(offset, offset + width));
    const length = Math.hypot(...row) || 1;
    for (let i = 0; i < row.length; i++) row[i] /= length;
    rows.push(row);
  }
  return rows;
}

self.onmessage = async ({ data: { id, action, payload } }) => {
  try {
    await loadModels();
    stage = "Running CLIP";
    let result = true;
    if (action === "text") {
      result = [];
      for (let offset = 0; offset < payload.length; offset += 16) {
        const input = tokenizer(payload.slice(offset, offset + 16), {
          padding: true, truncation: true, max_length: 77,
        });
        const { text_embeds } = await textModel(input);
        result.push(...normalizedRows(text_embeds));
      }
    } else if (action === "image") {
      const image = new RawImage(payload, 224, 224, 4).rgb();
      const { image_embeds } = await visionModel(await processor(image));
      result = normalizedRows(image_embeds)[0];
    }
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: `${stage}: ${error.message || String(error)}` });
  }
};
