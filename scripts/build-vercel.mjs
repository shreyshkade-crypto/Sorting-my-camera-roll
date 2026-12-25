import { mkdir, writeFile } from "node:fs/promises";

const configured = process.env.PHOTO_SORTER_BACKEND_URL?.trim();
let backend = null;
if (configured) {
  const url = new URL(configured);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PHOTO_SORTER_BACKEND_URL must be the HTTPS origin of your hosted Photo Sorter.");
  }
  backend = url.origin.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

await mkdir("vercel-static", { recursive: true });
await writeFile("vercel-static/index.html", `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CLIP Photo Sorter</title>
${backend ? `<meta http-equiv="refresh" content="0; url=${backend}/">` : ""}
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0c1020; color: #f2f5ff; font: 16px system-ui, sans-serif; }
  main { max-width: 480px; padding: 32px; background: linear-gradient(145deg,#222b44,#151b2e); border: 1px solid #465475; border-radius: 18px; box-shadow: 0 7px 0 #090d19,0 20px 40px #0006; }
  p { color: #a6b4d0; line-height: 1.6; }
  a { color: #a0b4ff; }
</style>
</head>
<body>
<main>
  <h1>CLIP Photo Sorter</h1>
  ${backend ? `<p>Opening the private sorting dashboard.</p><a href="${backend}/">Open dashboard</a>` :
    "<p>Connect the hosted Python backend to enable photo uploads, CLIP sorting and ZIP downloads.</p><p>Set PHOTO_SORTER_BACKEND_URL in the Vercel project environment and redeploy. See the repository README for the backend setup.</p>"}
</main>
</body>
</html>
`);
