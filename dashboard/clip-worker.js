import {
  env, AutoTokenizer, AutoProcessor, CLIPTextModelWithProjection,
  CLIPVisionModelWithProjection, RawImage,
} from "@huggingface/transformers";

const MODEL = "Xenova/clip-vit-base-patch32";
const REVISION = "6b7c523703ae26e39be4b03774966f8571c7f523";
env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.wasmPaths = new URL("./ort/", import.meta.url).href;

let tokenizer, processor, textModel, visionModel;
const progress = info => self.postMessage({
  progress: info.status === "progress" ? Math.round(info.progress || 0) : null,
  file: info.file || "",
  status: info.status,
});

async function loadModels() {
  const options = { device: "wasm", dtype: "q8", revision: REVISION, progress_callback: progress };
  tokenizer ??= await AutoTokenizer.from_pretrained(MODEL, options);
  processor ??= await AutoProcessor.from_pretrained(MODEL, options);
  textModel ??= await CLIPTextModelWithProjection.from_pretrained(MODEL, options);
  visionModel ??= await CLIPVisionModelWithProjection.from_pretrained(MODEL, options);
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
    self.postMessage({ id, error: error.message || String(error) });
  }
};
