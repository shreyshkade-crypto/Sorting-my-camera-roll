import defaults from "../categories.json";
import promptEmbeddings from "./clip-prompts.json";
import { REVISION } from "./clip-model.js";
import { extension, mediaKind, makePreview, hashFile, embeddingPixels } from "./browser-media.js";
import { categoryPrompts, THEMES, dot, normalize, classify, findDuplicates, groupAlbums, exportPaths } from "./browser-algorithms.js";

const now = () => Date.now() / 1000;
const clone = value => structuredClone(value);
const EMPTY_JOB = { running: false, step: null, phase: null, phases: [], code: null, done: 0, total: 0, started: null, timings: {}, log: [] };
const DB_NAME = "clip-photo-sorter-v1";
const DEST = "Sorted files (ZIP)";

class ClipWorker {
  constructor(progress) {
    this.progress = progress;
    this.sequence = 0;
    this.pending = new Map();
    this.singleThread = false;
  }
  start() {
    const url = new URL("./clip-worker.js", import.meta.url);
    if (this.singleThread) url.searchParams.set("singleThread", "1");
    this.worker = new Worker(url, { type: "module" });
    this.worker.onmessage = ({ data }) => {
      if ("progress" in data) {
        for (const request of this.pending.values()) {
          clearTimeout(request.timer);
          request.timer = this.timeout();
        }
        return this.progress(data);
      }
      const request = this.pending.get(data.id);
      if (!request) return;
      this.pending.delete(data.id);
      clearTimeout(request.timer);
      if (data.error) request.reject(new Error(data.error));
      else request.resolve(data.result);
    };
    this.worker.onerror = event => this.reset(new Error(event.message || "The AI worker could not start."));
  }
  timeout() {
    return setTimeout(() => this.reset(new Error("CLIP took too long to respond. Check your internet connection and try again.")), 300000);
  }
  reset(error) {
    this.worker?.terminate();
    this.worker = null;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }
  request(action, payload) {
    if (!this.worker) this.start();
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = this.timeout();
      this.pending.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, action, payload });
    });
  }
  async call(action, payload) {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await this.request(action, payload); }
      catch (error) {
        last = error;
        const transient = /network|fetch|timeout|too long|load|initialize|initializ|worker/i.test(error.message);
        if (!transient || attempt === 2) break;
        this.reset(error);
        this.singleThread = true;
        this.progress({ status: "retry", progress: null, file: "" });
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
    throw last;
  }
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("library");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Another tab is using the photo library."));
  });
}
function dbGet(db, key) {
  return new Promise((resolve, reject) => {
    const request = db.transaction("library").objectStore("library").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function dbPut(db, values) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("library", "readwrite");
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error || new Error("The browser could not save the library."));
    for (const [key, value] of Object.entries(values)) tx.objectStore("library").put(value, key);
  });
}

function validCategories(categories) {
  if (!Array.isArray(categories) || !categories.every(c => c && typeof c.key === "string" && c.key &&
      typeof c.label === "string" && c.label.trim() && ["photo", "video"].includes(c.kind)) ||
      new Set(categories.map(c => c.key)).size !== categories.length ||
      !["photo", "video"].every(kind => categories.some(c => c.kind === kind))) {
    throw new Error("Keep at least one photo folder and one video folder, with unique names.");
  }
  return categories.map(({ key, label, kind, rule, emoji, review }) => ({ key, label, kind, rule, emoji, review: !!review }));
}

export class BrowserSorter {
  constructor() {
    this.categories = clone(defaults);
    this.pendingFiles = [];
    this.pendingSource = null;
    this.pendingToken = null;
    this.source = null;
    this.sourceToken = null;
    this.limit = 0;
    this.records = [];
    this.labels = {};
    this.dupes = [];
    this.overrides = {};
    this.sorted = false;
    this.job = clone(EMPTY_JOB);
    this.urls = new Map();
    this.previewUrls = [];
    this.busy = false;
    this.storageWarning = "";
    this.clip = new ClipWorker(info => {
      if (this.job.running && info.progress !== null) {
        this.job.message = `Downloading CLIP model · ${info.progress}% (${info.file.split("/").pop()})`;
      }
      if (this.job.running && info.status === "initializing") this.job.message = `Initializing CLIP ${info.file} on your device?`;
      if (this.job.running && info.status === "retry") this.job.message = "Retrying the CLIP model connection…";
    });
    this.promptVectors = new Map();
    this.ready = this.restore();
  }
  async restore() {
    try {
      const saved = localStorage.getItem("clip-sorter-categories");
      if (saved) this.categories = validCategories(JSON.parse(saved));
    } catch { /* Use the default folders if saved settings are unavailable. */ }
    try {
      this.db = await openDatabase();
      const snapshot = await dbGet(this.db, "snapshot");
      if (!snapshot) return;
      const correction = await dbGet(this.db, "corrections");
      this.pendingFiles = snapshot.files;
      this.pendingSource = this.source = snapshot.source;
      this.pendingToken = this.sourceToken = snapshot.token;
      this.limit = snapshot.limit;
      this.records = snapshot.records.map(r => ({ ...r, file: snapshot.files[r.sourceIndex] }));
      this.labels = correction?.token === snapshot.token ? correction.labels : snapshot.labels;
      this.overrides = correction?.token === snapshot.token ? correction.overrides : {};
      this.dupes = snapshot.dupes;
      this.sorted = true;
    } catch {
      this.storageWarning = "Browser storage is unavailable. Download your ZIP before closing this page.";
    }
  }
  state() {
    return {
      categories: clone(this.categories), source: this.source, sorted: this.sorted ? DEST : null, limit: this.limit,
      files: this.records.length, bytes: this.records.reduce((sum, r) => sum + r.bytes, 0),
      steps: { scan: !!this.records.length, dupes: !!this.records.length, label: !!Object.keys(this.labels).length, apply: this.sorted },
      job: { ...clone(this.job), now: now() }, platform: "browser", hosted: true, browser: true,
      storageWarning: this.storageWarning, claude_cli: false, jev_key: false,
    };
  }
  clearUrls() {
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
  }
  url(record, kind = "preview") {
    const key = record.id + ":" + kind;
    if (!this.urls.has(key)) {
      const blob = kind === "preview" ? record.preview : (record.display || (record.unpreviewable ? record.preview : record.file));
      this.urls.set(key, URL.createObjectURL(blob));
    }
    return this.urls.get(key);
  }
  fullUrl(id) {
    const record = this.records.find(r => r.id === id);
    return record ? this.url(record, "full") : "";
  }
  inventory() {
    return this.records.map(r => ({ id: r.id, name: r.name, kind: r.kind, bytes: r.bytes, ext: r.ext,
      w: r.width, h: r.height, duration: r.duration, taken: r.taken, unpreviewable: r.unpreviewable,
      src: this.url(r), mini: this.url(r) }));
  }
  async readJSON(file) {
    await this.ready;
    switch (file) {
      case "inventory.json": return this.inventory();
      case "labels.json": return { ...this.labels };
      case "dupes.json": return clone(this.dupes);
      case "categories.json": return clone(this.categories);
      case "source.json": return { source: this.source, sorted: this.sorted ? DEST : null, limit: this.limit };
      default: return null;
    }
  }
  async addFiles(files) {
    await this.ready;
    if (this.job.running || this.busy) throw new Error("Wait for the current operation to finish.");
    const accepted = files.filter(file => file.size > 0 && !file.name.startsWith(".") && mediaKind(file));
    if (!accepted.length) throw new Error("No supported photos or videos selected.");
    this.pendingFiles = accepted;
    this.pendingToken = crypto.randomUUID();
    this.pendingSource = accepted[0].webkitRelativePath?.split("/")[0] || "Selected photos & videos";
    return { source: this.pendingSource, skipped: files.length - accepted.length };
  }
  peek(source) {
    if (source !== this.pendingSource || !this.pendingFiles.length) throw new Error("Select your photos again.");
    this.previewUrls.forEach(url => URL.revokeObjectURL(url));
    this.previewUrls = this.pendingFiles.filter(file => mediaKind(file) === "photo" &&
      ![".heic", ".heif", ".tif", ".tiff"].includes(extension(file))).slice(0, 60).map(file => URL.createObjectURL(file));
    const photos = this.pendingFiles.filter(file => mediaKind(file) === "photo").length;
    return { source, photos, videos: this.pendingFiles.length - photos,
      bytes: this.pendingFiles.reduce((sum, file) => sum + file.size, 0), previews: this.previewUrls, suggested_dest: DEST };
  }
  phase(name, total) {
    if (this.job.phase) this.job.timings[this.job.phase] = now() - this.job.phase_started;
    Object.assign(this.job, { phase: name, phase_started: now(), done: 0, total, message: "" });
  }
  startSort({ source, limit = 0 }) {
    if (this.job.running || this.busy) throw new Error("Wait for the current operation to finish.");
    if (source !== this.pendingSource || !this.pendingFiles.length) throw new Error("Choose your photos first.");
    this.job = { ...clone(EMPTY_JOB), step: "sort", running: true, labeler: "clip", started: now(),
      phases: ["scan", "dupes", "label", "apply"], log: ["Sorting on your device"] };
    this.sort(Number(limit) || 0).catch(error => {
      this.job.log.push(error.message || String(error));
      Object.assign(this.job, { running: false, code: 1, message: "" });
      this.sorted = false;
      this.clip.reset(new Error("Restarting CLIP after an error."));
    });
  }
  async textVectors(prompts) {
    const key = JSON.stringify(prompts);
    if (!this.promptVectors.has(key)) {
      const cached = promptEmbeddings.revision === REVISION && promptEmbeddings.groups.find(group => JSON.stringify(group.prompts) === key);
      const vectors = cached ? cached.vectors.map(encoded => {
        const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
        return new Float32Array(bytes.buffer);
      }) : await this.clip.call("text", prompts);
      this.promptVectors.set(key, vectors);
    }
    return this.promptVectors.get(key);
  }
  async sort(limit) {
    const same = this.sourceToken === this.pendingToken;
    if (!same) this.overrides = {};
    this.limit = limit;
    this.source = this.pendingSource;
    this.sourceToken = this.pendingToken;
    this.sorted = false;
    this.albumsCache = null;
    this.clearUrls();
    const previousVectors = new Map(this.records.filter(r => r.vector && r.hash).map(r => [`${r.kind}:${r.hash}`, r.vector]));
    this.records = [];
    this.labels = {};
    this.dupes = [];
    const selection = this.pendingFiles.map((file, sourceIndex) => ({ file, sourceIndex }));
    // Keep sample selection stable when retrying the same library.
    if (limit > 0 && selection.length > limit) {
      let seed = Number.parseInt(this.pendingToken.slice(0, 8), 16) || 1;
      for (let i = selection.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = seed % (i + 1);
        [selection[i], selection[j]] = [selection[j], selection[i]];
      }
    }
    const selected = limit > 0 ? selection.slice(0, limit).sort((a, b) => a.sourceIndex - b.sourceIndex) : selection;
    this.phase("scan", selected.length);
    for (const [id, { file, sourceIndex }] of selected.entries()) {
      const kind = mediaKind(file);
      const [media, hash] = await Promise.all([makePreview(file, kind), hashFile(file)]);
      this.records.push({ id, sourceIndex, file, kind, name: file.name, bytes: file.size, ext: extension(file),
        taken: file.lastModified / 1000, hash, ...media });
      this.job.done = id + 1;
    }
    this.phase("dupes", this.records.length);
    this.dupes = await findDuplicates(this.records, (done, total) => Object.assign(this.job, { done, total }));
    this.records.forEach(record => { delete record.pixels; delete record.phash; });
    this.phase("label", this.records.length);
    if (this.records.some(r => !r.unpreviewable && !previousVectors.has(`${r.kind}:${r.hash}`))) {
      this.job.message = "Loading CLIP AI. The first run downloads the model.";
      await this.clip.call("init");
      this.job.message = "";
    }
    for (const kind of ["photo", "video"]) {
      const choices = this.categories.filter(c => c.kind === kind);
      const fallback = (choices.find(c => c.review) || choices.at(-1)).key;
      const candidates = choices.filter(c => !c.review);
      const records = this.records.filter(r => r.kind === kind);
      const prompts = categoryPrompts(kind, candidates);
      const vectors = records.some(r => !r.unpreviewable) && prompts.length ? await this.textVectors(prompts) : [];
      for (const record of records) {
        if (!record.unpreviewable) {
          const key = `${record.kind}:${record.hash}`;
          record.vector = previousVectors.get(key) || await this.clip.call("image", await embeddingPixels(record.preview));
          previousVectors.set(key, record.vector);
        }
        const override = this.overrides[record.sourceIndex];
        this.labels[record.id] = choices.some(c => c.key === override) ? override : classify(record.vector, candidates, vectors, fallback);
        this.job.done++;
      }
    }
    this.phase("apply", this.records.length);
    this.sorted = true;
    await this.persistSnapshot();
    Object.assign(this.job, { done: this.records.length, running: false, phase: "done", code: 0 });
  }
  async persistSnapshot() {
    try {
      if (!this.db) throw new Error("Storage unavailable");
      const records = this.records.map(({ file, ...record }) => record);
      await dbPut(this.db, {
        snapshot: { token: this.sourceToken, source: this.source, limit: this.limit, files: this.pendingFiles,
          records, labels: this.labels, dupes: this.dupes },
        corrections: { token: this.sourceToken, labels: this.labels, overrides: this.overrides },
      });
      this.storageWarning = "";
    } catch {
      this.storageWarning = "Browser storage is full or unavailable. Download your ZIP before leaving this page.";
    }
  }
  async move({ ids, key }) {
    if (this.job.running || this.busy || !this.sorted) throw new Error("Wait for sorting to finish.");
    const category = this.categories.find(c => c.key === key);
    const duplicates = new Set(this.dupes.flatMap(group => group.dupes));
    const records = ids?.map(id => this.records.find(r => r.id === id));
    if (!category || !records?.length || records.some(r => !r || r.kind !== category.kind || duplicates.has(r.id))) {
      throw new Error("Choose a matching destination for the selected files.");
    }
    records.forEach(record => { this.labels[record.id] = key; this.overrides[record.sourceIndex] = key; });
    this.job = { ...clone(EMPTY_JOB), step: "move", phase: "done", code: 0, done: records.length, total: records.length };
    try {
      if (!this.db) throw new Error("Storage unavailable");
      await dbPut(this.db, { corrections: { token: this.sourceToken, labels: this.labels, overrides: this.overrides } });
    } catch { this.storageWarning = "Corrections are available in this tab. Download your ZIP before leaving."; }
  }
  async analyze(action, query) {
    if (this.job.running || this.busy || !this.sorted) throw new Error("Wait for the current operation to finish.");
    this.busy = true;
    try {
      if (action === "albums" && this.albumsCache) return clone(this.albumsCache);
      const indexed = this.records.filter(r => r.vector);
      if (action === "search") {
        const text = String(query || "").trim();
        if (!text || text.length > 300) throw new Error("Enter a description up to 300 characters.");
        if (!indexed.length) return { ids: [], indexed: 0 };
        const vectors = await this.clip.call("text", [text, `A photo of ${text}`]);
        const vector = normalize(Float32Array.from(vectors[0], (value, i) => (value + vectors[1][i]) / 2));
        return { ids: indexed.map(r => ({ id: r.id, score: dot(r.vector, vector) }))
          .filter(r => r.score >= .20).sort((a, b) => b.score - a.score).map(r => r.id), indexed: indexed.length };
      }
      const { groups, ungrouped } = groupAlbums(indexed);
      const titles = groups.length ? await this.textVectors(THEMES.map(theme => `A photo showing ${theme}`)) : [];
      const names = new Map();
      const albums = groups.map(group => {
        const best = titles.map((title, i) => ({ i, score: dot(group.center, title) })).sort((a, b) => b.score - a.score)[0];
        const title = best?.score >= .20 ? THEMES[best.i] : "Similar images";
        const count = (names.get(title) || 0) + 1;
        names.set(title, count);
        return { name: count === 1 ? title : `${title} (${count})`, ids: group.ids };
      });
      this.albumsCache = { albums, ungrouped, indexed: indexed.length };
      return clone(this.albumsCache);
    } catch (error) {
      this.clip.reset(new Error("Restarting CLIP after an error."));
      throw error;
    } finally { this.busy = false; }
  }
  async api(path, body = {}) {
    await this.ready;
    switch (path) {
      case "/api/state": return this.state();
      case "/api/peek": return this.peek(body.source);
      case "/api/sort": this.startSort(body); return this.state();
      case "/api/labels": return { ...this.labels };
      case "/api/categories":
        if (this.job.running || this.busy) throw new Error("Wait for the current operation to finish.");
        this.categories = validCategories(body.categories);
        try { localStorage.setItem("clip-sorter-categories", JSON.stringify(this.categories)); } catch { /* In-memory settings still work. */ }
        return this.state();
      case "/api/move": await this.move(body); return this.state();
      case "/api/search": return this.analyze("search", body.query);
      case "/api/albums": return this.analyze("albums");
      default: throw new Error("This action is not available in the browser version.");
    }
  }
  async download(progress) {
    if (!this.sorted || this.job.running || this.busy) throw new Error("Wait for sorting to finish.");
    this.busy = true;
    try {
      const entries = exportPaths(this.records, this.labels, this.categories, this.dupes);
      const totalBytes = entries.reduce((sum, entry) => sum + entry.record.bytes, 0);
      let stream;
      if (totalBytes > 512 * 1024 ** 2 && typeof window.showSaveFilePicker === "function") {
        const handle = await window.showSaveFilePicker({ suggestedName: "sorted-photos.zip",
          types: [{ description: "ZIP archive", accept: { "application/zip": [".zip"] } }] });
        stream = await handle.createWritable();
      }
      const { ZipWriter, BlobWriter, BlobReader, configure } = await import("@zip.js/zip.js");
      configure({ useWebWorkers: false });
      const writer = new ZipWriter(stream || new BlobWriter("application/zip"), { level: 0 });
      try {
        for (const [i, entry] of entries.entries()) {
          progress(i, entries.length);
          await writer.add(entry.path, new BlobReader(entry.record.file), { level: 0 });
        }
        const blob = await writer.close();
        if (!stream) {
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = "sorted-photos.zip";
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        }
      } catch (error) {
        if (stream) await stream.abort().catch(() => {});
        throw error;
      }
      progress(entries.length, entries.length);
    } finally { this.busy = false; }
  }
  async saveFolder(progress) {
    if (!this.sorted || this.job.running || this.busy) throw new Error("Wait for sorting to finish.");
    this.busy = true;
    try {
      const choice = await window.showDirectoryPicker({ mode: "readwrite" });
      const root = await choice.getDirectoryHandle("Sorted photos " + crypto.randomUUID().slice(0, 8), { create: true });
      const entries = exportPaths(this.records, this.labels, this.categories, this.dupes);
      for (const [i, entry] of entries.entries()) {
        progress(i, entries.length);
        const parts = entry.path.split("/");
        let folder = root;
        for (const part of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(part, { create: true });
        const handle = await folder.getFileHandle(parts.at(-1), { create: true });
        const writer = await handle.createWritable();
        await writer.write(entry.record.file);
        await writer.close();
      }
      progress(entries.length, entries.length);
    } finally { this.busy = false; }
  }
}
