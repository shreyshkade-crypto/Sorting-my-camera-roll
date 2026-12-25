import { createSHA256 } from "hash-wasm";
import { perceptualHash } from "./browser-algorithms.js";

const PHOTO = new Set([".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp", ".gif", ".bmp", ".tif", ".tiff"]);
const VIDEO = new Set([".mov", ".mp4", ".m4v", ".3gp", ".avi", ".mkv", ".webm"]);
export const extension = file => /\.[^.]+$/.exec((file.name || "").toLowerCase())?.[0] || "";
export const mediaKind = file => PHOTO.has(extension(file)) ? "photo" : VIDEO.has(extension(file)) ? "video" : null;

function canvas(width, height) {
  const element = document.createElement("canvas");
  element.width = width;
  element.height = height;
  return element;
}

function toBlob(element, quality = .85) {
  return new Promise((resolve, reject) => element.toBlob(blob => blob ? resolve(blob) : reject(new Error("Could not make a preview.")), "image/jpeg", quality));
}

function waitFor(element, event, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      element.removeEventListener(event, ready);
      element.removeEventListener("error", fail);
    };
    const ready = () => { clean(); resolve(); };
    const fail = () => { clean(); reject(new Error("This browser cannot decode the file.")); };
    const timer = setTimeout(fail, timeout);
    element.addEventListener(event, ready, { once: true });
    element.addEventListener("error", fail, { once: true });
  });
}

async function decodeImage(file) {
  try {
    if (typeof createImageBitmap === "function") return await createImageBitmap(file, { imageOrientation: "from-image" });
    throw new Error("Image bitmap unavailable");
  } catch {
    const ext = extension(file);
    if (ext === ".heic" || ext === ".heif") {
      const { heicTo } = await import("heic-to/csp");
      const blob = await heicTo({ blob: file, type: "image/jpeg", quality: .9 });
      return await createImageBitmap(blob);
    }
    if (ext === ".tif" || ext === ".tiff") {
      const UTIF = (await import("utif")).default;
      const bytes = await file.arrayBuffer(), pages = UTIF.decode(bytes);
      if (!pages.length) throw new Error("No TIFF image");
      UTIF.decodeImage(bytes, pages[0]);
      const page = pages[0], element = canvas(page.width, page.height);
      element.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(UTIF.toRGBA8(page)), page.width, page.height), 0, 0);
      return element;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    try {
      const loaded = waitFor(image, "load");
      image.src = url;
      await loaded;
      return image;
    } finally { URL.revokeObjectURL(url); }
  }
}

async function videoFrame(file) {
  const video = document.createElement("video");
  const url = URL.createObjectURL(file);
  video.preload = "auto";
  video.muted = true;
  video.playsInline = true;
  try {
    const ready = waitFor(video, "loadeddata");
    video.src = url;
    await ready;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    if (duration > 2) {
      const seeked = waitFor(video, "seeked", 8000);
      video.currentTime = 1;
      try { await seeked; } catch { /* Keep a decoded frame if seeking is unavailable. */ }
    }
    const width = video.videoWidth, height = video.videoHeight;
    if (!width || !height) throw new Error("Video frame unavailable");
    const frame = canvas(Math.min(width, 720), Math.round(Math.min(width, 720) * height / width));
    frame.getContext("2d").drawImage(video, 0, 0, frame.width, frame.height);
    return { frame, duration, width, height };
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

export async function hashFile(file) {
  const sha = await createSHA256();
  const reader = file.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sha.update(value);
    }
    return sha.digest("hex");
  } finally { reader.releaseLock(); }
}

export async function makePreview(file, kind = mediaKind(file)) {
  let image, width, height, duration = 0;
  const output = canvas(224, 224);
  const context = output.getContext("2d", { willReadFrequently: true });
  context.fillStyle = "#7f7f7f";
  context.fillRect(0, 0, 224, 224);
  try {
    if (kind === "video") {
      const video = await videoFrame(file);
      ({ frame: image, width, height, duration } = video);
    } else {
      image = await decodeImage(file);
      width = image.naturalWidth || image.width;
      height = image.naturalHeight || image.height;
    }
    if (!width || !height) throw new Error("Image has no visible content");
    const scale = 224 / Math.max(width, height);
    const w = width * scale, h = height * scale;
    context.drawImage(image, (224 - w) / 2, (224 - h) / 2, w, h);
    const small = canvas(32, 32), smallContext = small.getContext("2d", { willReadFrequently: true });
    smallContext.drawImage(output, 0, 0, 32, 32);
    const pixels = smallContext.getImageData(0, 0, 32, 32).data;
    const display = kind === "photo" && [".heic", ".heif", ".tif", ".tiff"].includes(extension(file))
      ? await displayImage(image, width, height) : null;
    return { preview: await toBlob(output), display, pixels, phash: perceptualHash(pixels), width, height, duration };
  } catch {
    context.fillStyle = "#414c67";
    context.fillRect(0, 0, 224, 224);
    context.fillStyle = "#f2f5ff";
    context.textAlign = "center";
    context.font = "14px system-ui";
    context.fillText("Preview unavailable", 112, 105);
    context.fillText("Needs review", 112, 127);
    return { preview: await toBlob(output), unpreviewable: true, width: 0, height: 0, duration: 0 };
  } finally { image?.close?.(); }
}

async function displayImage(image, width, height) {
  const scale = Math.min(1, 1600 / Math.max(width, height));
  const element = canvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  element.getContext("2d").drawImage(image, 0, 0, element.width, element.height);
  return toBlob(element, .9);
}

export async function embeddingPixels(preview) {
  const image = await decodeImage(preview);
  const element = canvas(224, 224);
  const context = element.getContext("2d", { willReadFrequently: true });
  try {
    context.drawImage(image, 0, 0, 224, 224);
    return context.getImageData(0, 0, 224, 224).data;
  } finally { image.close?.(); }
}
