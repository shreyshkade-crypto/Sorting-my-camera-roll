"""Rank the current library by a natural-language query using local CLIP."""
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

from common import DATA, THUMBS, WORK

MODEL = "openai/clip-vit-base-patch32"
CACHE = Path(WORK) / "clip-search.npz"


def main():
    import numpy as np
    import torch
    from PIL import Image, ImageOps
    from pillow_heif import register_heif_opener
    from transformers import CLIPModel, CLIPProcessor

    query = sys.stdin.read().strip()
    raw = (Path(DATA) / "inventory.json").read_bytes()
    records = json.loads(raw)
    fingerprint = hashlib.sha256(raw + MODEL.encode() + b"search-v1").hexdigest()
    try:
        processor = CLIPProcessor.from_pretrained(MODEL, local_files_only=True)
        model = CLIPModel.from_pretrained(MODEL, local_files_only=True).eval()
    except OSError:
        processor = CLIPProcessor.from_pretrained(MODEL)
        model = CLIPModel.from_pretrained(MODEL).eval()
    register_heif_opener()

    def preview(record):
        thumb = Path(THUMBS) / f"{record['id']}.jpg"
        paths = [record["path"], thumb] if record["kind"] == "photo" else [thumb]
        for path in paths:
            try:
                with Image.open(path) as image:
                    image.draft("RGB", (448, 448))
                    rgb = ImageOps.exif_transpose(image).convert("RGB")
                    if record["kind"] == "video" and rgb.getextrema() == ((60, 60), (60, 60), (66, 66)):
                        return None
                    return ImageOps.pad(rgb, (224, 224), color=(127, 127, 127))
            except OSError:
                continue
        return None

    def embeddings():
        if CACHE.exists():
            try:
                with np.load(CACHE, allow_pickle=False) as cached:
                    if cached["fingerprint"].item() == fingerprint:
                        return cached["ids"], cached["features"]
            except (OSError, ValueError, KeyError):
                pass
        ids, batches = [], []
        for offset in range(0, len(records), 16):
            images = []
            for record in records[offset:offset + 16]:
                if record.get("error"):
                    continue
                image = preview(record)
                if image is not None:
                    images.append(image)
                    ids.append(record["id"])
            if images:
                pixels = processor(images=images, return_tensors="pt")
                features = torch.nn.functional.normalize(model.get_image_features(**pixels).pooler_output)
                batches.append(features.cpu().numpy())
        if not batches:
            return np.array([], dtype=np.int64), np.empty((0, 0), dtype=np.float32)
        ids, features = np.array(ids, dtype=np.int64), np.concatenate(batches)
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=CACHE.parent, suffix=".npz", delete=False) as temp:
            path = temp.name
        try:
            np.savez(path, fingerprint=fingerprint, ids=ids, features=features)
            os.replace(path, CACHE)
        finally:
            if os.path.exists(path):
                os.unlink(path)
        return ids, features

    with torch.inference_mode():
        ids, features = embeddings()
        if "--albums" in sys.argv:
            from smart_albums import build_albums
            print(json.dumps(build_albums(ids, features, model, processor, torch)))
            return
        if not len(ids):
            print(json.dumps({"ids": [], "indexed": 0}))
            return
        text = processor(text=[query, f"A photo of {query}"], padding=True, truncation=True,
                         max_length=77, return_tensors="pt")
        vectors = torch.nn.functional.normalize(model.get_text_features(**text).pooler_output)
        vector = torch.nn.functional.normalize(vectors.mean(dim=0), dim=0).cpu().numpy()
        scores = features @ vector
        # Rank the full library; the dashboard paginates the ranked matches.
        ranked = np.argsort(-scores, kind="stable")
        ids = ids[ranked[scores[ranked] >= 0.20]]
        print(json.dumps({"ids": ids.tolist(), "indexed": len(features)}))


if __name__ == "__main__":
    main()
