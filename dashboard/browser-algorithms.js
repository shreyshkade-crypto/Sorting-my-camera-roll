export const EXAMPLES = {
  selfies: ["a close-up self portrait taken with an outstretched arm", "a mirror selfie holding a phone"],
  people: ["a formal portrait of a person posing for a camera", "a candid photo of people or a family group"],
  pets: ["a photo of an animal, such as a dog, cat, horse, or bird", "an illustration or silhouette of an animal"],
  food: ["a close-up of a meal or snack on a plate", "a cup of coffee, tea, or another drink"],
  travel: ["a wide landscape with mountains, beaches, or forests", "scenery with grass, trees, the sky, or a landmark"],
  city: ["a city street, building, or crowd", "urban nightlife, traffic, or a concert"],
  home: ["a household object, accessory, or clock", "an everyday room, desk, or close-up of a small object"],
  docs: ["a page of printed text from a book, article, or technical document", "a scan of a receipt, bill, form, or notes"],
  memes: ["an internet meme with a caption over an image", "a screenshot of a social media post"],
  screenshots: ["a screenshot of an app window or a phone interface", "a screenshot of chat messages, maps, settings, or email"],
  science: ["a rocket or spacecraft at a launch pad", "a photo of scientific equipment, engineering, or space technology"],
};

export const THEMES = [
  "People and portraits", "Family and celebrations", "Pets and animals", "Mountains and hiking",
  "Beaches and water", "Trees and flowers", "City streets and architecture", "Night scenes and sunsets",
  "Cars and transport", "Food and drinks", "Coffee and cafes", "Sports and fitness", "Home and interiors",
  "Documents and printed text", "Screenshots and apps", "Art and illustrations", "Science and technology",
  "Everyday objects", "Abstract images",
];

export function categoryPrompts(kind, candidates) {
  return candidates.flatMap(c => [`A ${kind === "photo" ? "photo" : "video frame"} showing ${c.rule || c.label}`,
    ...(EXAMPLES[c.key] || [c.label, c.rule || c.label])]);
}

export function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export function normalize(vector) {
  const length = Math.sqrt(dot(vector, vector)) || 1;
  return Float32Array.from(vector, value => value / length);
}

export function classify(vector, candidates, prompts, fallback) {
  if (!vector || !candidates.length) return fallback;
  const ranked = candidates.map((category, i) => ({
    key: category.key,
    score: Math.max(...prompts.slice(i * 3, i * 3 + 3).map(prompt => dot(vector, prompt))),
  })).sort((a, b) => b.score - a.score);
  return ranked[0].score < .20 || (ranked.length > 1 && ranked[0].score - ranked[1].score < .015)
    ? fallback : ranked[0].key;
}

export function groupAlbums(records) {
  const groups = [], ungrouped = [];
  for (const record of records) {
    if (!record.vector) continue;
    let best = -1, score = .78;
    for (let i = 0; i < groups.length; i++) {
      const similarity = dot(record.vector, groups[i].center);
      if (similarity >= score) { best = i; score = similarity; }
    }
    if (best < 0) {
      if (groups.length >= 32) { ungrouped.push(record.id); continue; }
      best = groups.length;
      groups.push({ ids: [], sum: new Float32Array(record.vector.length), center: record.vector });
    }
    const group = groups[best];
    group.ids.push(record.id);
    record.vector.forEach((value, i) => { group.sum[i] += value; });
    group.center = normalize(group.sum);
  }
  for (const group of groups) if (group.ids.length === 1) ungrouped.push(group.ids[0]);
  return { groups: groups.filter(group => group.ids.length > 1).sort((a, b) => b.ids.length - a.ids.length), ungrouped };
}

// Perceptual hash: the lowest 8 by 8 coefficients of the 32 by 32 DCT.
const cosine = Array.from({ length: 8 }, (_, k) =>
  Array.from({ length: 32 }, (_, n) => Math.cos(Math.PI * (n + .5) * k / 32)));

export function perceptualHash(pixels) {
  const rowTransform = Array.from({ length: 32 }, () => new Float32Array(8));
  for (let y = 0; y < 32; y++) for (let k = 0; k < 8; k++) {
    for (let x = 0; x < 32; x++) {
      const i = (y * 32 + x) * 4;
      rowTransform[y][k] += (.299 * pixels[i] + .587 * pixels[i + 1] + .114 * pixels[i + 2]) * cosine[k][x];
    }
  }
  const coefficients = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    let value = 0;
    for (let n = 0; n < 32; n++) value += rowTransform[n][x] * cosine[y][n];
    coefficients.push(value);
  }
  const sorted = coefficients.slice().sort((a, b) => a - b);
  return coefficients.map(value => value > (sorted[31] + sorted[32]) / 2 ? "1" : "0").join("");
}

export async function findDuplicates(records, progress = () => {}) {
  const parent = records.map((_, i) => i), exact = new Map(), buckets = new Map();
  function root(i) { while (i !== parent[i]) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; }
  function union(a, b) { parent[root(a)] = root(b); }
  function similar(a, b) {
    let distance = 0;
    for (let n = 0; n < 64; n++) if (a.phash[n] !== b.phash[n] && ++distance > 4) return false;
    // Pixel comparison avoids grouping different screenshots, solid colors, or similar layouts.
    let delta = 0;
    for (let n = 0; n < a.pixels.length; n += 4) {
      delta += Math.abs(a.pixels[n] - b.pixels[n]) + Math.abs(a.pixels[n + 1] - b.pixels[n + 1]) + Math.abs(a.pixels[n + 2] - b.pixels[n + 2]);
    }
    return delta / (a.pixels.length / 4 * 3) <= 12;
  }
  for (let i = 0; i < records.length; i++) {
    const a = records[i];
    const hashKey = a.hash && a.kind + ":" + a.hash;
    if (hashKey && exact.has(hashKey)) union(i, exact.get(hashKey));
    else if (hashKey) exact.set(hashKey, i);
    if (a.phash) {
      const candidates = new Set();
      // Five disjoint blocks guarantee a candidate for any hash within four flipped bits.
      for (let start = 0; start < 64; start += 13) {
        const key = a.kind + ":" + start + ":" + a.phash.slice(start, start + 13);
        const bucket = buckets.get(key) || [];
        bucket.forEach(index => candidates.add(index));
        bucket.push(i);
        buckets.set(key, bucket);
      }
      for (const index of candidates) if (root(i) !== root(index) && similar(a, records[index])) union(i, index);
    }
    if (i % 25 === 0) {
      progress(i, records.length);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  const groups = new Map();
  records.forEach((record, index) => {
    const key = root(index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  });
  progress(records.length, records.length);
  return [...groups.values()].filter(group => group.length > 1).map(group => {
    group.sort((a, b) => b.bytes - a.bytes || a.name.length - b.name.length || a.id - b.id);
    return { keep: group[0].id, dupes: group.slice(1).map(r => r.id),
      type: group.every(r => r.hash && r.hash === group[0].hash) ? "exact" : "near",
      freed: group.slice(1).reduce((sum, r) => sum + r.bytes, 0) };
  });
}

function safeName(value) {
  let name = value.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/[. ]+$/g, "").trim();
  if (!name || name === "." || name === "..") name = "Untitled";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = "_" + name;
  return name;
}

export function exportPaths(records, labels, categories, dupes) {
  const duplicateIds = new Set(dupes.flatMap(group => group.dupes));
  const byKey = new Map(categories.map(cat => [cat.key, cat]));
  const used = new Set();
  return records.map(record => {
    const category = byKey.get(labels[record.id]) || categories.find(cat => cat.kind === record.kind && cat.review);
    const folder = duplicateIds.has(record.id) ? "_Review/duplicates" :
      safeName((category?.label || "Needs review").replaceAll("&", "and"));
    const name = safeName(record.name);
    const split = name.lastIndexOf(".");
    const stem = split > 0 ? name.slice(0, split) : name;
    const ext = split > 0 ? name.slice(split) : "";
    let candidate = folder + "/" + name, suffix = 0;
    while (used.has(candidate.toLowerCase())) candidate = folder + "/" + stem + "__" + record.id + (suffix++ ? "_" + suffix : "") + ext;
    used.add(candidate.toLowerCase());
    return { record, path: candidate };
  });
}
