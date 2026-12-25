"""The dashboard app.  python scripts/server.py   ->  http://127.0.0.1:8765

Serves dashboard/ plus a small local API so the page can do everything itself:
pick folders, peek at a folder, run the whole sort (scan, duplicates, AI labels,
build folders) with live progress, edit folders, browse photos at full size, move a
photo to another folder, and open folders in Finder.
Listens on 127.0.0.1 only: nothing is reachable from other computers.
"""
import glob, hashlib, io, json, mimetypes, os, random, re, shutil, subprocess, sys, threading, time, urllib.parse
import csv
import base64
import hmac
import socket
import tempfile
import uuid
import zipfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
from common import CATEGORIES, DEFAULT_CATEGORIES, DATA, IMG, JEV_OUT, LABELS, PEEK, ROOT, VID, WORK, load, save

PORT = int(os.environ.get("PORT", 8765))
HOST = os.environ.get("HOST", "127.0.0.1")
HOSTED = os.environ.get("PHOTO_SORTER_HOSTED") == "1" or HOST not in ("127.0.0.1", "localhost", "::1")
PASSWORD = os.environ.get("PHOTO_SORTER_PASSWORD", "")
PUBLIC_ORIGIN = os.environ.get("PHOTO_SORTER_ORIGIN", "").rstrip("/")
DASH = os.path.join(ROOT, "dashboard")
UPLOADS = os.path.join(WORK, "uploads")
OVERRIDES = os.path.join(WORK, "overrides.json")
SCRIPTS = os.path.join(ROOT, "scripts")
PY = sys.executable
job = {"step": None, "running": False, "log": [], "code": None, "phase": None, "phases": [], "done": 0, "total": 0,
       "started": None, "phase_started": None, "timings": {}}
JOB_LOCK = threading.Lock()
SEARCH_LOCK = threading.Lock()
ALBUM_CACHE = os.path.join(WORK, "smart-albums.json")


def hosted_source(path):
    source = Path(path).resolve()
    if not source.is_relative_to(Path(UPLOADS).resolve()):
        raise ValueError("Upload photos or a folder from your device first.")
    parts = source.relative_to(Path(UPLOADS).resolve()).parts
    if len(parts) != 2 or not re.fullmatch(r"[a-f0-9]{32}", parts[0]) or parts[1] != "Uploaded files":
        raise ValueError("Choose an uploaded photo library.")
    return str(source)


def search_library(query, albums=False):
    if not albums and (not isinstance(query, str) or not query.strip() or len(query) > 300):
        raise ValueError("Enter a description up to 300 characters.")
    with JOB_LOCK:
        if job["running"]:
            raise RuntimeError("Wait for the current sort or AI search to finish.")
        inventory = Path(DATA) / "inventory.json"
        if not inventory.exists():
            raise ValueError("Sort or scan photos before searching.")
        fingerprint = None
        if albums:
            fingerprint = hashlib.sha256(inventory.read_bytes() + b"smart-albums-v1").hexdigest()
            try:
                cached = load(ALBUM_CACHE, {})
            except (OSError, ValueError):
                cached = {}
            if isinstance(cached, dict) and cached.get("fingerprint") == fingerprint and isinstance(cached.get("result"), dict):
                return cached["result"]
        if not SEARCH_LOCK.acquire(blocking=False):
            raise RuntimeError("Wait for the current sort or AI search to finish.")
    try:
        if not load(os.path.join(DATA, "inventory.json"), []):
            raise ValueError("Sort or scan photos before searching.")
        result = subprocess.run(
            [PY, os.path.join(SCRIPTS, "search_clip.py")] + (["--albums"] if albums else []),
            input="" if albums else query, capture_output=True, encoding="utf-8", errors="replace",
            cwd=ROOT, env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
        if result.returncode:
            raise RuntimeError("CLIP search could not finish. Check that the model and dependencies are installed.")
        response = json.loads(result.stdout)
        if albums:
            save(ALBUM_CACHE, {"fingerprint": fingerprint, "result": response})
        return response
    finally:
        SEARCH_LOCK.release()


def has_jev_key():
    if os.environ.get("JEV_KEY") or os.environ.get("TYPESAFE_API_KEY"):
        return True
    env = os.path.join(ROOT, ".env")
    return os.path.exists(env) and bool(re.search(r"^(JEV_KEY|TYPESAFE_API_KEY)=\S", open(env).read(), re.M))


def state():
    inv = load(os.path.join(DATA, "inventory.json"), [])
    src = load(os.path.join(DATA, "source.json"), {})
    claude_files = glob.glob(os.path.join(LABELS, "*.json"))
    return {
        "categories": load(CATEGORIES, []),
        "source": src.get("source"), "limit": src.get("limit"), "sorted": src.get("sorted"),
        "files": len(inv), "bytes": sum(r["bytes"] for r in inv),
        "steps": {
            "scan": bool(inv),
            "dupes": os.path.exists(os.path.join(DATA, "dupes.json")),
            "label": bool(claude_files) or os.path.exists(JEV_OUT),
            "jev_labels": os.path.exists(JEV_OUT),
            "apply": bool(src.get("sorted")) and os.path.exists(os.path.join(DATA, "labels.json")),
        },
        "jev_key": has_jev_key(),
        "claude_cli": bool(shutil.which("claude")),
        "overrides": len(load(OVERRIDES, {})),
        "job": {k: job[k] for k in ("step", "running", "code", "phase", "phases", "done", "total", "started", "phase_started", "timings")}
               | {"labeler": job.get("labeler")}
               | {"log": job["log"][-40:], "now": time.time()},
        "platform": sys.platform,
        "hosted": HOSTED,
    }


def live_labels():
    """Labels written so far (Claude batches + confident Jev answers), for the live animation."""
    out = {}
    for f in sorted(glob.glob(os.path.join(LABELS, "*.json"))):
        out.update({str(k): v for k, v in load(f, {}).items()})
    for k, v in load(JEV_OUT, {}).items():
        if "key" in v and (v.get("confidence", 0) >= 0.7 or k not in out):
            out[k] = v["key"]
    return out


def clear_library():
    """A new folder (or sample size) means the old labels no longer match."""
    for f in (os.path.join(DATA, "labels.json"), os.path.join(DATA, "dupes.json"), JEV_OUT, OVERRIDES):
        if os.path.exists(f):
            os.remove(f)
    for d in (LABELS, os.path.join(WORK, "sheets")):
        shutil.rmtree(d, ignore_errors=True)


def categories_fingerprint():
    return hashlib.sha1(open(CATEGORIES, "rb").read()).hexdigest()[:12]


def stream(cmd):
    """Run one script, keep its output for the log, and read PROGRESS lines."""
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8",
                         errors="replace", cwd=ROOT, env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    for line in p.stdout:
        line = line.rstrip()
        m = re.match(r"PROGRESS (\d+) (\d+)", line)
        if m:
            job["done"], job["total"] = int(m.group(1)), int(m.group(2))
        else:
            job["log"].append(line)
    return p.wait()


def start_job(step, phases, body, labeler=None):
    with JOB_LOCK:
        if job["running"] or SEARCH_LOCK.locked():
            raise RuntimeError("Something is already running. Wait for it to finish.")
        now = time.time()
        job.update(step=step, running=True, log=[f"$ {step}"], code=None, phase=None, phases=phases, done=0, total=0,
                   started=now, phase_started=now, timings={}, labeler=labeler)
        def guarded():
            try:
                body()
            except Exception as exc:
                job["log"].append(str(exc))
                job.update(running=False, code=1)
        threading.Thread(target=guarded, daemon=True).start()


def run_phase(name, cmd):
    job.update(phase=name, done=0, total=0, phase_started=time.time())
    code = stream([PY, "-u"] + cmd)
    job["timings"][name] = round(time.time() - job["phase_started"], 1)
    return code


def move_sorted_files(args):
    source = load(os.path.join(DATA, "source.json"), {})
    records = load(os.path.join(DATA, "inventory.json"), [])
    ids = args.get("ids", [args.get("id")])
    key = args.get("key")
    folder = next((item for item in load(CATEGORIES, []) if item["key"] == key), None)
    if not source.get("sorted") or not folder or not isinstance(ids, list) or not ids:
        raise ValueError("Select sorted files and a destination folder.")
    duplicates = {file_id for group in load(os.path.join(DATA, "dupes.json"), []) for file_id in group["dupes"]}
    allowed = {r["id"] for r in records if r["kind"] == folder["kind"] and r["id"] not in duplicates}
    if any(type(file_id) is not int or file_id not in allowed for file_id in ids):
        raise ValueError("Choose files of the same type outside the Duplicates folder.")

    def body():
        previous = load(OVERRIDES, {})
        code = 1
        try:
            save(OVERRIDES, {**previous, **{str(file_id): key for file_id in ids}})
            # Publish a new set of copies only after the rebuild succeeds.
            dest = tempfile.mkdtemp(prefix="Sorted corrections ", dir=Path(source["sorted"]).parent)
            code = run_phase("apply", [os.path.join(SCRIPTS, "apply.py"), dest])
        except Exception as exc:
            job["log"].append(str(exc))
        finally:
            if code:
                try:
                    save(OVERRIDES, previous)
                except OSError as exc:
                    job["log"].append(str(exc))
            job.update(running=False, code=code, phase="done" if not code else "apply")

    start_job("move", ["apply"], body)


def sort_all(args):
    source = (args.get("source") or "").strip().rstrip("/")
    dest = (args.get("dest") or "").strip()
    limit = int(args.get("limit") or 0)
    labeler = args.get("labeler") or "clip"
    if HOSTED:
        if labeler != "clip":
            raise ValueError("Hosted sorting uses local CLIP AI.")
        source = hosted_source(source)
        expected = source + " (sorted)"
        if dest and Path(dest).resolve() != Path(expected).resolve():
            raise ValueError("Use the suggested output folder, then download the ZIP.")
        dest = expected
        if os.path.exists(dest):
            dest = tempfile.mkdtemp(prefix="Sorted copies ", dir=Path(source).parent)
    scripts = {"clip": "label_clip.py", "claude": "label_claude.py", "jev": "label_jev.py"}
    if labeler not in scripts:
        raise ValueError("Choose CLIP AI, Claude, or Jev.")
    if not source or not os.path.isdir(os.path.expanduser(source)):
        raise ValueError("Choose the folder with your photos first.")
    if labeler == "claude" and not shutil.which("claude"):
        raise ValueError("Claude Code is not installed. Choose CLIP AI or Jev under Advanced.")
    if labeler == "jev" and not has_jev_key():
        raise ValueError("Add JEV_KEY=your-key to a .env file in this folder to use Jev.")
    src = load(os.path.join(DATA, "source.json"), {})
    have = os.path.exists(os.path.join(DATA, "inventory.json"))
    need_scan = not have or src.get("source") != os.path.expanduser(source) or int(src.get("limit") or 0) != limit
    phases = (["scan"] if need_scan else []) + ["dupes", "label", "apply"]

    def body():
        def fail(code):
            job.update(running=False, code=code)
        if need_scan:
            clear_library()
            if run_phase("scan", [os.path.join(SCRIPTS, "scan.py"), source] + (["--limit", str(limit)] if limit else [])):
                return fail(1)
        if run_phase("dupes", [os.path.join(SCRIPTS, "dupes.py")]):
            return fail(1)
        marker = os.path.join(LABELS, ".categories")
        fingerprint = [categories_fingerprint(), labeler]
        if load(marker) != fingerprint:
            shutil.rmtree(LABELS, ignore_errors=True)
            if os.path.exists(JEV_OUT):
                os.remove(JEV_OUT)
        os.makedirs(LABELS, exist_ok=True)
        save(marker, fingerprint)
        if run_phase("label", [os.path.join(SCRIPTS, scripts[labeler])]):
            if labeler == "clip":
                return fail(1)
            total = len(load(os.path.join(DATA, "inventory.json"), []))
            if not total or len(live_labels()) < 0.95 * total:
                return fail(1)
            job["log"].append(f"A few files could not be labelled; they go to the catch-all folders.")
        if run_phase("apply", [os.path.join(SCRIPTS, "apply.py"), dest]):
            return fail(1)
        job.update(running=False, code=0, phase="done")
    start_job("sort", phases, body, labeler=labeler)


def run_single(step, args):
    cmds = {
        "scan": ["scan.py", args.get("source", "")] + (["--limit", str(args["limit"])] if args.get("limit") else []),
        "dupes": ["dupes.py"], "estimate": ["label_jev.py", "--estimate"], "jev": ["label_jev.py"],
        "claude": ["label_claude.py"], "apply": ["apply.py", args.get("dest", "")],
    }
    if step not in cmds:
        raise ValueError("unknown step")

    def body():
        if step == "scan":
            clear_library()
        code = run_phase(step, [os.path.join(SCRIPTS, cmds[step][0])] + cmds[step][1:])
        job.update(running=False, code=code, phase="done" if code == 0 else step)
    start_job(step, [step], body)


def peek(source):
    """Count what is in a folder and make a few tiny previews, right after it is picked."""
    source = os.path.expanduser(source.strip().rstrip("/"))
    if HOSTED:
        source = hosted_source(source)
    if not os.path.isdir(source):
        raise ValueError("That folder does not exist.")
    photos, videos, size, pics = 0, 0, 0, []
    for dp, dirs, fs in os.walk(source):
        dirs[:] = [d for d in dirs if not d.startswith(".") and not d.endswith(" (sorted)")]
        for f in fs:
            ext = os.path.splitext(f)[1].lower()
            if f.startswith("._"):
                continue
            if ext in IMG:
                photos += 1
                if ext in (".jpg", ".jpeg", ".png", ".heic", ".webp"):
                    pics.append(os.path.join(dp, f))
            elif ext in VID:
                videos += 1
            else:
                continue
            try:
                size += os.path.getsize(os.path.join(dp, f))
            except OSError:
                pass
    shutil.rmtree(PEEK, ignore_errors=True)
    os.makedirs(PEEK)
    from PIL import Image, ImageOps
    try:
        from pillow_heif import register_heif_opener
        register_heif_opener()
    except ImportError:
        pass
    out, stamp = [], int(time.time())
    for i, p in enumerate(random.Random(3).sample(pics, min(60, len(pics)))):
        try:
            with Image.open(p) as im:
                im.draft("RGB", (160, 160))
                im = ImageOps.exif_transpose(im).convert("RGB")
                s = min(im.size)
                im = im.crop(((im.width - s) // 2, (im.height - s) // 2, (im.width + s) // 2, (im.height + s) // 2)).resize((64, 64))
                im.save(os.path.join(PEEK, f"{i}.jpg"), quality=70)
                out.append(f"peek/{i}.jpg?{stamp}")
        except Exception:
            pass
    return {"source": source, "photos": photos, "videos": videos, "bytes": size, "previews": out,
            "suggested_dest": source + " (sorted)"}


def open_path(path, reveal=False):
    if sys.platform == "darwin":
        subprocess.run(["open", "-R", path] if reveal else ["open", path])
    elif sys.platform.startswith("win"):
        if reveal:
            subprocess.run(["explorer", "/select," + path])
        else:
            os.startfile(path)
    else:
        subprocess.run(["xdg-open", os.path.dirname(path) if reveal else path])


def pick_folder(prompt):
    """Native macOS folder picker, shown in front of the browser."""
    if sys.platform != "darwin":
        return None
    prompt = prompt.replace('"', "'")[:120]
    script = ('tell application (path to frontmost application as text)\n'
              f'  POSIX path of (choose folder with prompt "{prompt}")\n'
              'end tell')
    r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
    return r.stdout.strip().rstrip("/") or None


class H(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=DASH, **k)

    def log_message(self, *a):
        pass

    def authorized(self):
        if not HOSTED:
            return True
        expected = "Basic " + base64.b64encode(("sorter:" + PASSWORD).encode()).decode()
        if PASSWORD and hmac.compare_digest(self.headers.get("Authorization", "").encode(), expected.encode()):
            return True
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="Photo Sorter"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()
        return False

    def translate_path(self, path):
        original = Path(super().translate_path(path))
        relative = original.relative_to(Path(DASH))
        if relative.parts and relative.parts[0] in ("data", "peek"):
            base = DATA if relative.parts[0] == "data" else PEEK
            return str(Path(base).joinpath(*relative.parts[1:]))
        return str(original)

    def list_directory(self, path):
        if HOSTED:
            return self.send_error(404)
        return super().list_directory(path)

    def send_json(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)

    def end_headers(self):
        if self.path.startswith(("/data/", "/peek/")) or self.path.endswith((".js", ".css", ".html")) or self.path == "/":
            self.send_header("Cache-Control", "no-store")
        if HOSTED:
            self.send_header("Cache-Control", "private, no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == "/healthz":
            return self.send_json({"status": "ok"})
        if not self.authorized():
            return
        if u.path == "/api/state":
            return self.send_json(state())
        if u.path == "/api/labels":
            return self.send_json(live_labels())
        if u.path == "/api/download":
            return self.send_sorted_zip()
        m = re.match(r"^/api/file/(\d+)$", u.path)
        if m:
            return self.send_original(int(m.group(1)))
        return super().do_GET()

    def do_HEAD(self):
        if self.authorized():
            return super().do_HEAD()

    def send_sorted_zip(self):
        source = load(os.path.join(DATA, "source.json"), {}).get("sorted")
        if job["running"]:
            return self.send_error(409, "Wait for sorting to finish before downloading.")
        if not source:
            return self.send_error(404, "Sort your files first.")
        folder = Path(source).resolve()
        try:
            with tempfile.TemporaryFile() as archive:
                manifest = (folder / "sorted.csv").read_bytes()
                try:
                    rows = manifest.decode("utf-8-sig")
                except UnicodeDecodeError:
                    if sys.platform != "win32":
                        raise
                    rows = manifest.decode("mbcs")
                with zipfile.ZipFile(archive, "w") as zipped:
                    for row in csv.DictReader(io.StringIO(rows, newline="")):
                        path = (folder / row["file"]).resolve()
                        if path.is_relative_to(folder) and path.suffix.lower() in IMG | VID and path.is_file():
                            zipped.write(path, path.relative_to(folder).as_posix())
                    if not zipped.namelist():
                        return self.send_error(404, "No sorted media files found.")
                size = archive.tell()
                archive.seek(0)
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Disposition", 'attachment; filename="sorted-photos.zip"')
                self.send_header("Content-Length", str(size))
                self.end_headers()
                shutil.copyfileobj(archive, self.wfile)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, ValueError, KeyError):
            return self.send_error(500, "Could not read the sorted folder. Check that the folder still exists.")

    def send_original(self, i):
        inv = load(os.path.join(DATA, "inventory.json"), [])
        rec = next((r for r in inv if r["id"] == i), None)
        if not rec or not os.path.exists(rec["path"]):
            return self.send_error(404)
        path = rec["path"]
        if rec["ext"] in (".heic", ".heif", ".tif", ".tiff", ".bmp"):  # browsers can't show these: convert
            from PIL import Image, ImageOps
            try:
                from pillow_heif import register_heif_opener
                register_heif_opener()
            except ImportError:
                pass
            im = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
            im.thumbnail((2400, 2400))
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=88)
            b = buf.getvalue()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            return self.wfile.write(b)
        size = os.path.getsize(path)
        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if rec["ext"] == ".mov":
            ctype = "video/mp4"  # most iPhone .mov files play fine as mp4
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                start = int(m.group(1) or 0)
                end = min(int(m.group(2)) if m.group(2) else size - 1, size - 1)
        self.send_response(206 if rng else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if rng:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with open(path, "rb") as f:
            f.seek(start)
            left = end - start + 1
            try:
                while left > 0:
                    chunk = f.read(min(1 << 20, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def do_POST(self):
        if not self.authorized():
            return
        origin = self.headers.get("Origin")
        allowed = origin in (None, f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}")
        if HOSTED and origin is not None:
            parsed = urllib.parse.urlsplit(origin)
            allowed = origin == PUBLIC_ORIGIN if PUBLIC_ORIGIN else (
                parsed.scheme in ("http", "https") and parsed.netloc.lower() == self.headers.get("Host", "").lower())
        if not allowed:
            return self.send_json({"error": "forbidden"}, 403)  # only this page may call the API
        url = urllib.parse.urlsplit(self.path)
        p = url.path
        try:
            n = int(self.headers.get("Content-Length", 0) or 0)
            if p == "/api/upload":
                self.close_connection = True
                return self.receive_upload(urllib.parse.parse_qs(url.query), n)
            if not 0 <= n <= 1024**2:
                raise ValueError("Request is too large.")
            body = json.loads(self.rfile.read(n) or b"{}")
            if HOSTED and p in ("/api/run", "/api/open", "/api/pick"):
                raise ValueError("Use the upload and ZIP download features on the hosted dashboard.")
            if p == "/api/search":
                return self.send_json(search_library(body.get("query")))
            if p == "/api/albums":
                return self.send_json(search_library("", albums=True))
            if p == "/api/sort":
                sort_all(body)
            elif p == "/api/run":
                run_single(body.get("step"), body)
            elif p == "/api/peek":
                return self.send_json(peek(body.get("source", "")))
            elif p == "/api/categories":
                cats = body["categories"]
                keys = [c["key"] for c in cats]
                if len(keys) != len(set(keys)) or not all(c.get("label") and c.get("kind") in ("photo", "video") for c in cats):
                    raise ValueError("Every folder needs a name.")
                if not any(c["kind"] == "photo" for c in cats) or not any(c["kind"] == "video" for c in cats):
                    raise ValueError("Keep at least one photo folder and one video folder.")
                if HOSTED and any(
                    c["label"].strip() in ("", ".", "..", "_Review") or
                    re.search(r'[<>:"/\\|?*\x00-\x1f]', c["label"])
                    for c in cats
                ):
                    raise ValueError("Use folder names without slashes or special path characters.")
                save(CATEGORIES, cats)
                save(os.path.join(DATA, "categories.json"), cats)
            elif p == "/api/move":
                move_sorted_files(body)
            elif p == "/api/open":
                src = load(os.path.join(DATA, "source.json"), {})
                if body.get("id") is not None:
                    rec = next(r for r in load(os.path.join(DATA, "inventory.json")) if r["id"] == int(body["id"]))
                    open_path(rec["path"], reveal=True)
                elif src.get("sorted"):
                    folder = body.get("folder")
                    path = os.path.join(src["sorted"], folder) if folder else src["sorted"]
                    open_path(path if os.path.isdir(path) else src["sorted"])
                else:
                    raise ValueError("Sort first, then the folders can be opened.")
            elif p == "/api/pick":
                return self.send_json({"path": pick_folder(body.get("prompt") or "Choose the folder with your photos")})
            else:
                return self.send_json({"error": "not found"}, 404)
        except Exception as e:
            return self.send_json({"error": str(e)}, 400)
        return self.send_json(state())

    def receive_upload(self, query, size):
        if self.headers.get("Content-Type") != "application/octet-stream":
            raise ValueError("Choose a photo or video to upload.")
        name = query.get("name", [""])[0]
        if (re.search(r'[<>:"/\\|?*\x00-\x1f]', name) or name.startswith(".")
                or os.path.splitext(name)[1].lower() not in IMG | VID):
            raise ValueError("Choose a supported photo or video with a valid filename.")
        if not 0 < size <= 2 * 1024**3:
            raise ValueError("Each upload must be between 1 byte and 2 GB.")

        batch = query.get("batch", [""])[0]
        if batch and not re.fullmatch(r"[a-f0-9]{32}", batch):
            raise ValueError("Invalid upload batch.")
        batch = batch or uuid.uuid4().hex
        source = os.path.join(UPLOADS, batch, "Uploaded files")
        os.makedirs(source, exist_ok=True)
        # Separate folders keep identical filenames from overwriting one another.
        folder = tempfile.mkdtemp(prefix="file-", dir=source)
        partial = os.path.join(folder, ".upload")
        try:
            with open(partial, "xb") as out:
                while size:
                    chunk = self.rfile.read(min(size, 1024**2))
                    if not chunk:
                        raise ValueError("The upload was interrupted.")
                    out.write(chunk)
                    size -= len(chunk)
            os.rename(partial, os.path.join(folder, name))
        finally:
            if os.path.exists(partial):
                os.unlink(partial)
        return self.send_json({"batch": batch, "source": source})


class LocalHTTPServer(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR allows another process to bind this same port.
    allow_reuse_address = sys.platform != "win32"
    allow_reuse_port = False

    def server_bind(self):
        if sys.platform == "win32":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


if __name__ == "__main__":
    if HOSTED and not PASSWORD:
        sys.exit("Set PHOTO_SORTER_PASSWORD before starting the hosted dashboard.")
    os.makedirs(DATA, exist_ok=True)
    if not os.path.exists(CATEGORIES):
        save(CATEGORIES, load(DEFAULT_CATEGORIES))
    print(f"Photo sorter running at http://{HOST}:{PORT}  (Ctrl+C to stop)", flush=True)
    LocalHTTPServer((HOST, PORT), H).serve_forever()
