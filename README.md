# CLIP photo sorter

Sort your camera roll into folders with local CLIP AI, find duplicates, and watch the results on a dashboard on your computer.

![The dashboard sorting a camera roll](docs/preview.gif)

<sub>The demo above uses drawn placeholder images, not real photos.</sub>

- **Sorts photos and videos** into folders like Selfies, Food, Travel, Screenshots, Talking heads and Screen recordings. Use the standard folders or make your own.
- **Finds duplicates**: identical copies, burst shots and re-saved screenshots go to a `_Review` folder, with a list of which copy was kept.
- **Never touches your originals.** It only reads them and makes sorted copies. On a Mac the copies take no extra space.
- **Runs on your computer** in local mode, or on your private hosted server when deployed.

## Start here (no coding needed)

CLIP runs on macOS, Windows, and Linux without an API key. The first run may download the model weights.

Follow the launch steps below, then use the dashboard.

1. **Choose folder**: pick the folder with your photos (a Google Photos or Apple Photos export, or any folder).
2. Pick where the sorted copies should go. The default is right next to your photos.
3. Press **Start sorting**.

The dashboard shows sorting progress. Processing time depends on your computer and library size.

<details>
<summary>Don't have your photos on your computer yet?</summary>

- **Google Photos:** go to [takeout.google.com](https://takeout.google.com), select only Google Photos, download, and unzip everything into one folder.
- **iPhone or Apple Photos:** in Photos on your Mac, select all, then File > Export > Export Unmodified Originals, into a new folder.
</details>

## Using it again

The dashboard lives at **http://127.0.0.1:8765** while it's running. To open it again later, either:

- double-click **Open Photo Sorter.command** in the `claude-photo-sorter` folder (it's in your home folder), or
- tell Claude "open my photo sorter".

Press **New sort** to sort a different folder, or send the copies somewhere else.

## The dashboard

| | |
|---|---|
| **Sort with CLIP AI** | Before sorting: asks for anything missing, then starts. After sorting: replays the animation (good for screen recording). Add `?d=20` to the address for a slower take. |
| **New sort** | Pick a new photos folder and a new place for the copies. |
| **Advanced** (in the setup card) | Customize the folders, select CLIP AI, Claude, or Jev, and optionally try a sample of 200 files. |
| **Click a folder** | Browse everything in it. Click a photo to see it full size, flip with the arrow keys, and **Move to** another folder if it's wrong. |
| **Edit folders** | Rename folders and describe what goes in each. |
| **Open sorted folder** | Opens the result in Finder. |
| ☀ / ☾ | Light or dark. |

Want a look without your own photos? Run `./start.sh --demo`.

## How it works

1. **Scan**: makes a small preview of every file and a fingerprint to spot copies. Your originals are only read.
2. **Duplicates**: compares fingerprints, plus a pixel check for screenshots so similar app screens aren't mistaken for copies.
3. **Labels**: CLIP AI matches photo previews and video frames to your folder descriptions on your computer. Videos without a frame go to the last video folder.
4. **Folders**: copies each file into its folder, and duplicates into `_Review/duplicates`. Writes `sorted.csv` and `duplicates.csv`.

### Optional engines

| | Claude (Advanced) | Jev (Advanced) |
|---|---|---|
| What | Claude Code reads contact sheets of 30 previews | [TypeSafe's](https://typesafe.ai) Jev 1.14 image model, one question per file |
| Cost | Included in your Claude plan | Billed per file, about 980 tokens each. Shows an estimate and asks first |
| Speed | About a minute per 1,000 files | About 75 seconds per 1,000 files |
| Setup | Nothing | Put `JEV_KEY=your-key` in a `.env` file in this folder |

## Privacy

- In local mode the dashboard listens on `127.0.0.1`. Hosted mode requires a password.
- Previews, labels and the file list stay in `dashboard/data/` and `work/`, which are never committed.
- CLIP processes previews locally. With Claude, previews are read by Claude Code. With Jev, a 280px preview of each file goes to TypeSafe's API.

## Running it by hand

```bash
./setup.sh          # once: Python packages into .venv/
./start.sh          # opens http://127.0.0.1:8765
```

On Windows, run from the project folder in PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe scripts/server.py
```

Open `http://127.0.0.1:8765` and enter your photo and output folder paths. Install ffmpeg if you want CLIP to classify video frames.

## Deploy a private hosted dashboard

Build and deploy the included Dockerfile on a server that supports Docker containers and persistent storage. This app includes a Python backend and a CLIP model. It requires a running server for uploads, sorting, AI Search, Smart Albums and ZIP downloads.

```sh
docker build -t clip-photo-sorter .
docker volume create clip-photo-sorter-data
docker run --rm -p 127.0.0.1:8080:8080 \
  -e PHOTO_SORTER_PASSWORD="replace-with-a-long-unique-password" \
  -v clip-photo-sorter-data:/data clip-photo-sorter
```

Open `http://127.0.0.1:8080` and sign in as `sorter` using your configured password. For internet hosting, use your hosting service's HTTPS endpoint and set the following configuration.

| Setting | Value |
|---|---|
| Build | Dockerfile |
| Port | `8080` by default, or the host's injected `PORT` |
| Health check | `/healthz` |
| Environment variable | `PHOTO_SORTER_PASSWORD` (a private, unique password) |
| Environment variable | `PHOTO_SORTER_ORIGIN` (your exact HTTPS origin, e.g. `https://photos.example.com`) |
| Persistent storage | Mount at `/data`, writable by UID 10001 |
| Instances | One replica, with a single private library |

CLIP weights are fetched during the image build and retained in the image so runtime inference can work offline. Allocate enough memory for PyTorch and enough storage for uploaded originals, generated copies and ZIP downloads. Hosted mode accepts browser uploads, offers the server's suggested output folder, and downloads the result as a ZIP. The password protects access to the shared library; this deployment is designed for one private user or a trusted group.

Keep personal photos, uploaded media, caches, credentials and virtual environments out of Git. The Docker build context also excludes those files.

### Vercel (browser-only)

Vercel serves the same 3D dashboard as a static application. It runs CLIP through Transformers.js and ONNX Runtime in a browser worker, so an additional Python server, hosting plan, API key, or `PHOTO_SORTER_BACKEND_URL` is unnecessary.

1. Import this GitHub repository into Vercel, or redeploy your existing project using the latest commit on `main`.
2. Leave the build settings from `vercel.json` in place. The install command is `npm ci --ignore-scripts`, the build command is `npm run build -- --bundle-model`, and the output folder is `vercel-static`.
3. Open the deployed site over HTTPS. Select photos or a folder and start sorting. The first sort with the default folders downloads the quantized [CLIP vision model](https://huggingface.co/Xenova/clip-vit-base-patch32) (approximately 89 MB), plus the WebAssembly runtime. Default folder and Smart Album descriptions use precomputed embeddings from the same pinned quantized text model. AI Search and customized folder descriptions load the text model (approximately 65 MB) when first needed. Vercel builds prepare the pinned model as static CDN assets when available, with a Hugging Face download as a fallback. The browser verifies the CDN downloads and retries interrupted chunks. Subsequent runs can reuse the browser's model cache.
4. Use AI Search, Smart Albums, category search and bulk corrections on the sorted library. Download the sorted category folders as a ZIP. Supported desktop browsers can also save copies directly to a folder.

Selected media and classifications stay on your device. The browser saves the library in IndexedDB when storage allows, and the ZIP can be downloaded even if local storage is full. Browser device memory, file codecs and storage capacity affect performance. A file that the browser cannot decode is placed in a review folder and its original bytes are retained for export. The browser uses a quantized ONNX version of the same CLIP architecture, with the existing category prompts and similarity thresholds.

To build and preview the Vercel version locally:

```sh
npm ci --ignore-scripts
npm run build
python -m http.server 8080 --directory vercel-static
```

Open `http://127.0.0.1:8080`. The original Python desktop and Docker modes are still available.

## License

MIT
