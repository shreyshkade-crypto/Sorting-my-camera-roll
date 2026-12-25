"""Classify local photo and video previews with CLIP."""
import os

from common import CLIP_OUT, DATA, THUMBS, categories, load, save


EXAMPLES = {
    "selfies": ("a close-up self portrait taken with an outstretched arm", "a mirror selfie holding a phone"),
    "people": ("a formal portrait of a person posing for a camera", "a candid photo of people or a family group"),
    "pets": ("a photo of an animal, such as a dog, cat, horse, or bird", "an illustration or silhouette of an animal"),
    "food": ("a close-up of a meal or snack on a plate", "a cup of coffee, tea, or another drink"),
    "travel": ("a wide landscape with mountains, beaches, or forests", "scenery with grass, trees, the sky, or a landmark"),
    "city": ("a city street, building, or crowd", "urban nightlife, traffic, or a concert"),
    "home": ("a household object, accessory, or clock", "an everyday room, desk, or close-up of a small object"),
    "docs": ("a page of printed text from a book, article, or technical document", "a scan of a receipt, bill, form, or notes"),
    "memes": ("an internet meme with a caption over an image", "a screenshot of a social media post"),
    "screenshots": ("a screenshot of an app window or a phone interface", "a screenshot of chat messages, maps, settings, or email"),
    "science": ("a rocket or spacecraft at a launch pad", "a photo of scientific equipment, engineering, or space technology"),
}
MIN_SIMILARITY = 0.20
MIN_MARGIN = 0.015


def main():
    inventory = load(os.path.join(DATA, "inventory.json"), [])
    if not inventory:
        raise SystemExit("No files to label. Scan a photo folder first.")

    try:
        import torch
        from PIL import Image, ImageOps
        from pillow_heif import register_heif_opener
        from transformers import CLIPModel, CLIPProcessor
    except ImportError as exc:
        raise SystemExit(f"Install CLIP dependencies with python -m pip install -r requirements.txt ({exc}).")

    print("Loading CLIP AI. The first run may need to download model weights.", flush=True)
    model_name = "openai/clip-vit-base-patch32"
    processor = CLIPProcessor.from_pretrained(model_name)
    model = CLIPModel.from_pretrained(model_name).eval()
    register_heif_opener()
    folders = categories()
    labels = {}
    print(f"PROGRESS 0 {len(inventory)}", flush=True)
    with torch.inference_mode():
        for kind in ("photo", "video"):
            records = [record for record in inventory if record["kind"] == kind]
            if not records:
                continue
            choices = [folder for folder in folders if folder["kind"] == kind]
            review = next((folder["key"] for folder in choices if folder.get("review")), choices[-1]["key"])
            candidates = [folder for folder in choices if not folder.get("review")] or choices
            prompts = []
            for folder in candidates:
                rule = folder.get("rule") or folder["label"]
                examples = EXAMPLES.get(folder["key"], (folder["label"], rule))
                prompts.extend((f"{'A photo' if kind == 'photo' else 'A video frame'} showing {rule}", *examples))
            text = processor(text=prompts, padding=True, truncation=True, max_length=77, return_tensors="pt")
            text_features = torch.nn.functional.normalize(model.get_text_features(**text).pooler_output)
            for offset in range(0, len(records), 16):
                images, ids = [], []
                for record in records[offset:offset + 16]:
                    file_id = str(record["id"])
                    if record.get("error"):
                        labels[file_id] = review
                        continue
                    try:
                        path = record["path"] if kind == "photo" else os.path.join(THUMBS, f"{file_id}.jpg")
                        with Image.open(path) as preview:
                            preview.draft("RGB", (448, 448))
                            rgb = ImageOps.exif_transpose(preview).convert("RGB")
                            if kind == "video" and rgb.getextrema() == ((60, 60), (60, 60), (66, 66)):
                                labels[file_id] = review
                                continue
                            images.append(ImageOps.pad(rgb, (224, 224), color=(127, 127, 127)))
                            ids.append(file_id)
                    except OSError:
                        labels[file_id] = review
                if images:
                    pixels = processor(images=images, return_tensors="pt")
                    features = torch.nn.functional.normalize(model.get_image_features(**pixels).pooler_output)
                    scores = (features @ text_features.T).reshape(len(ids), len(candidates), 3).amax(dim=2)
                    values, indices = scores.topk(min(2, len(candidates)), dim=1)
                    for file_id, best, ranked in zip(ids, values.tolist(), indices.tolist()):
                        uncertain = best[0] < MIN_SIMILARITY or (len(best) > 1 and best[0] - best[1] < MIN_MARGIN)
                        labels[file_id] = review if uncertain else candidates[ranked[0]]["key"]
                save(CLIP_OUT, labels)
                print(f"PROGRESS {len(labels)} {len(inventory)}", flush=True)


if __name__ == "__main__":
    main()
