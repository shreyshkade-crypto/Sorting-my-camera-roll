import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MODEL, REVISION, MODEL_FILES } from "../dashboard/clip-model.js";

async function verified(file, checksum) {
  try {
    if (!(await stat(file)).size) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest("hex") === checksum;
  } catch { return false; }
}

export async function buildModelAssets(output) {
  let available = false;
  const include = process.argv.includes("--bundle-model") || process.env.VERCEL === "1" || process.env.PHOTO_SORTER_BUNDLE_MODEL === "1";
  const root = resolve(output, "models", REVISION, MODEL);
  if (include) {
    console.log("Preparing public CLIP model assets for the CDN...");
    const files = Object.entries(MODEL_FILES);
    const results = await Promise.allSettled(files.map(async ([name, checksum]) => {
      const target = resolve(root, name);
      if (await verified(target, checksum)) return;
      const temporary = target + ".part";
      await mkdir(dirname(target), { recursive: true });
      try {
        const response = await fetch(`https://huggingface.co/${MODEL}/resolve/${REVISION}/${name}`, {
          signal: AbortSignal.timeout(240000),
        });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} for ${name}`);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
        if (!await verified(temporary, checksum)) throw new Error(`Invalid model asset: ${name}`);
        await rename(temporary, target);
        console.log(`CLIP asset ready: ${name}`);
      } finally {
        await rm(temporary, { force: true });
      }
    }));
    available = results.every(result => result.status === "fulfilled");
    if (!available) {
      const failure = results.find(result => result.status === "rejected");
      console.warn("CDN model fetch unavailable; using pinned Hugging Face model at runtime:", failure.reason.message);
      // Never publish an incomplete local model. The worker can load the remote copy.
      await Promise.all(files.map(([name]) => rm(resolve(root, name), { force: true })));
    }
  }
  await writeFile(resolve(output, "model-assets.json"), JSON.stringify({ available, revision: REVISION }));
}
