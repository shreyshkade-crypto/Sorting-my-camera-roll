"""Shared paths and helpers. Everything the tool writes lives inside this repo:
  dashboard/data/   inventory, thumbnails, labels (what the dashboard reads)
  work/             contact sheets and raw labels (scratch)
Your original photos are only ever read, never changed.
"""
import json
import os
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STORAGE = os.environ.get("PHOTO_SORTER_DATA_DIR")
DATA = os.path.join(STORAGE, "data") if STORAGE else os.path.join(ROOT, "dashboard", "data")
THUMBS = os.path.join(DATA, "thumbs")
WORK = os.path.join(STORAGE, "work") if STORAGE else os.path.join(ROOT, "work")
PEEK = os.path.join(STORAGE, "peek") if STORAGE else os.path.join(ROOT, "dashboard", "peek")
LABELS = os.path.join(WORK, "labels")      # Claude writes one JSON per batch here
CLIP_OUT = os.path.join(LABELS, "clip.json")
JEV_OUT = os.path.join(WORK, "jev.json")   # Jev labels (optional)
DEFAULT_CATEGORIES = os.path.join(ROOT, "categories.json")
CATEGORIES = os.path.join(STORAGE, "categories.json") if STORAGE else DEFAULT_CATEGORIES

IMG = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
VID = {".mov", ".mp4", ".m4v", ".3gp", ".avi", ".mkv", ".webm"}


def load(path, default=None):
    if not os.path.exists(path):
        return default
    with open(path, encoding="utf-8-sig") as f:
        return json.load(f)


def save(path, obj):
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder, delete=False) as f:
        temp_path = f.name
    try:
        with open(temp_path, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
        os.replace(temp_path, path)
    finally:
        if os.path.exists(temp_path):
            os.unlink(temp_path)


def categories():
    cats = load(CATEGORIES)
    keys = [c["key"] for c in cats]
    assert len(keys) == len(set(keys)), "categories.json has duplicate keys"
    for kind in ("photo", "video"):
        assert any(c["kind"] == kind for c in cats), f"categories.json needs at least one {kind} folder"
    return cats
