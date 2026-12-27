import { createSHA256 } from "hash-wasm";
import { MODEL_FILES, MODEL_SIZES } from "./clip-model.js";

const CHUNK_SIZE = 4 * 1024 ** 2;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function digestResponse(response) {
  const hash = await createSHA256();
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return hash.digest("hex");
      hash.update(value);
    }
  } finally { reader.releaseLock(); }
}

async function downloadRange(url, start, end, total) {
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal: AbortSignal.timeout(180000),
        cache: "no-store",
      });
      if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${start}-${end}/${total}`) {
        await response.body?.cancel();
        throw new Error("CDN did not return the requested model range.");
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== end - start + 1) throw new Error("Incomplete model download.");
      return bytes;
    } catch (failure) {
      error = failure;
      if (attempt < 2) await pause(500 * (attempt + 1));
    }
  }
  throw error;
}

// Store a verified complete response using the same key as Transformers.js.
// Small independent ranges allow a failed segment to be downloaded again.
export async function cacheModel(url, file, progress) {
  const expected = MODEL_SIZES[file], checksum = MODEL_FILES[file];
  return cacheVerifiedAsset(url, file, expected, checksum, progress);
}

export async function cacheVerifiedAsset(url, file, expected, checksum, progress) {
  const cache = await caches.open("transformers-cache");
  const existing = await cache.match(url);
  if (existing && Number(existing.headers.get("Content-Length")) === expected) {
    if (await digestResponse(existing).catch(() => "") === checksum) return cache.match(url);
  }
  if (existing) await cache.delete(url);
  const parts = [], hash = await createSHA256();
  let loaded = 0;
  const ranges = Array.from({ length: Math.ceil(expected / CHUNK_SIZE) }, (_, index) => {
    const start = index * CHUNK_SIZE;
    return [start, Math.min(start + CHUNK_SIZE, expected) - 1];
  });
  for (let offset = 0; offset < ranges.length; offset += 3) {
    const chunks = await Promise.all(ranges.slice(offset, offset + 3).map(([start, end]) =>
      downloadRange(url, start, end, expected)));
    for (const bytes of chunks) {
      hash.update(bytes);
      parts.push(bytes);
      loaded += bytes.length;
    }
    progress({ status: "progress", file, progress: loaded / expected * 100 });
  }
  if (loaded !== expected || hash.digest("hex") !== checksum) throw new Error("CLIP model checksum mismatch.");
  const body = new Blob(parts, { type: "application/octet-stream" });
  const response = new Response(body, {
    headers: { "Content-Type": body.type, "Content-Length": String(expected) },
  });
  await cache.put(url, response);
  return cache.match(url);
}
