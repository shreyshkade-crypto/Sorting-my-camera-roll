import { mkdir, readFile, writeFile, copyFile, readdir } from "node:fs/promises";
import { build } from "esbuild";
import { resolve } from "node:path";
import { buildModelAssets } from "./model-assets.mjs";

const output = resolve("vercel-static");
await mkdir(resolve(output, "ort"), { recursive: true });

// Explicit allowlist: no saved photos, private data, models, or Python environment is deployed.
for (const name of ["tokens.css", "components.css", "app.css", "depth.css"]) {
  await copyFile(`dashboard/${name}`, resolve(output, name));
}
const html = await readFile("dashboard/index.html", "utf8");
await writeFile(resolve(output, "index.html"), html.replace(
  '<script src="app.js"></script>', '<script type="module" src="browser-entry.js"></script>',
));

await build({
  entryPoints: ["dashboard/browser-entry.js", "dashboard/clip-worker.js"],
  outdir: output,
  platform: "browser",
  format: "esm",
  bundle: true,
  splitting: true,
  chunkNames: "chunk-[hash]",
  target: ["es2022"],
  minify: true,
  legalComments: "linked",
});

// Match the ONNX Runtime binaries with the pinned Transformers.js version.
const ort = "node_modules/onnxruntime-web/dist";
for (const name of await readdir(ort)) {
  if (/^ort-wasm.*\.(wasm|mjs)$/.test(name)) await copyFile(`${ort}/${name}`, resolve(output, "ort", name));
}
await buildModelAssets(output);
console.log("Vercel browser dashboard built successfully.");
