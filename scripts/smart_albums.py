"""Build virtual albums from existing CLIP image embeddings."""
import numpy as np


SIMILARITY = 0.78
MAX_ALBUMS = 32
THEMES = [
    "People and portraits", "Family and celebrations", "Pets and animals",
    "Mountains and hiking", "Beaches and water", "Trees and flowers",
    "City streets and architecture", "Night scenes and sunsets", "Cars and transport",
    "Food and drinks", "Coffee and cafes", "Sports and fitness", "Home and interiors",
    "Documents and printed text", "Screenshots and apps", "Art and illustrations",
    "Science and technology", "Everyday objects", "Abstract images",
]


def group_similar(ids, features):
    """Greedily group compatible images using a bounded number of centroids."""
    sums = np.zeros((MAX_ALBUMS, features.shape[1]), dtype=np.float32)
    centers = np.zeros_like(sums)
    groups = []
    ungrouped = []
    for file_id, feature in zip(ids, features):
        scores = centers[:len(groups)] @ feature
        best = int(scores.argmax()) if len(scores) else -1
        if best < 0 or scores[best] < SIMILARITY:
            if len(groups) == MAX_ALBUMS:
                ungrouped.append(int(file_id))
                continue
            best = len(groups)
            groups.append([])
        groups[best].append(int(file_id))
        sums[best] += feature
        centers[best] = sums[best] / max(float(np.linalg.norm(sums[best])), 1e-8)
    albums = []
    for index, group in enumerate(groups):
        if len(group) > 1:
            albums.append((group, centers[index]))
        else:
            ungrouped.extend(group)
    albums.sort(key=lambda album: (-len(album[0]), album[0][0]))
    return albums, ungrouped


def build_albums(ids, features, model, processor, torch):
    if not len(ids):
        return {"albums": [], "ungrouped": [], "indexed": 0}
    groups, ungrouped = group_similar(ids, features)
    albums = []
    if groups:
        text = processor(text=[f"A photo showing {theme}" for theme in THEMES],
                         padding=True, truncation=True, max_length=77, return_tensors="pt")
        vectors = torch.nn.functional.normalize(model.get_text_features(**text).pooler_output).cpu().numpy()
        used = {}
        for members, center in groups:
            scores = vectors @ center
            best = int(scores.argmax())
            title = THEMES[best] if scores[best] >= 0.20 else "Similar images"
            used[title] = used.get(title, 0) + 1
            name = title if used[title] == 1 else f"{title} ({used[title]})"
            albums.append({"name": name, "ids": members})
    return {"albums": albums, "ungrouped": ungrouped, "indexed": len(ids)}
