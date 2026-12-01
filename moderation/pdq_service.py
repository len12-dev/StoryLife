"""
StoryLife moderation sidecar: PDQ perceptual hashing (Meta, BSD licence).

PDQ turns an image into a 256-bit hash that survives resizing, re-encoding, light crops and
colour changes. Two images are "the same" when the Hamming distance between their hashes is
<= MATCH_DISTANCE (Meta recommends 31). It ONLY recognises content already in a hash list:
it does not judge new images by itself.

Endpoints (all require "Authorization: Bearer $MODERATION_WEBHOOK_TOKEN" when the token is set):
  POST /scan   body = media bytes, Content-Type = media type
               -> {"verdict": "ok" | "block" | "review", "hashes": [...], "match": {...} | null}
  POST /add    body = media bytes  -> hashes are added to the local list (used when an admin blocks a story)
  GET  /health -> {"ok": true, "hashes": <count>}

Hash list: HASHLIST_FILE, one hex PDQ hash per line, anything after the hash is a label
(e.g. "a3f0...  ncmec"). Lists from NCMEC, StopNCII, Tech Coalition/Lantern or ThreatExchange
can be appended there once you have access to them.
Videos: one frame every VIDEO_FRAME_INTERVAL seconds (max VIDEO_MAX_FRAMES) is hashed.
"""
import io
import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import pdqhash
from PIL import Image, ImageOps

try:
    from pillow_heif import register_heif_opener  # iPhone photos
    register_heif_opener()
except ImportError:  # pragma: no cover
    pass

HASHLIST_FILE = os.environ.get("HASHLIST_FILE", "/data/pdq-hashes.txt")
TOKEN = os.environ.get("MODERATION_WEBHOOK_TOKEN", "")
MATCH_DISTANCE = int(os.environ.get("MATCH_DISTANCE", "31"))
MIN_QUALITY = int(os.environ.get("MIN_QUALITY", "50"))
FRAME_INTERVAL = float(os.environ.get("VIDEO_FRAME_INTERVAL", "1"))
MAX_FRAMES = int(os.environ.get("VIDEO_MAX_FRAMES", "120"))
MAX_BODY = int(os.environ.get("MAX_BODY_BYTES", str(1024 ** 3)))

_lock = threading.Lock()
_list = []  # [(int hash, label)]


def load_list():
    global _list
    items = []
    if os.path.exists(HASHLIST_FILE):
        with open(HASHLIST_FILE, encoding="utf-8") as f:
            for line in f:
                parts = line.strip().split(None, 1)
                if parts and len(parts[0]) == 64:
                    try:
                        items.append((int(parts[0], 16), parts[1] if len(parts) > 1 else ""))
                    except ValueError:
                        pass
    with _lock:
        _list = items


def to_hex(bits):
    return "".join("%x" % int("".join(str(int(b)) for b in bits[i:i + 4]), 2) for i in range(0, 256, 4))


def hash_image(img):
    img = ImageOps.exif_transpose(img).convert("RGB")
    bits, quality = pdqhash.compute(np.asarray(img))
    return to_hex(bits), int(quality)


def hash_video(data):
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "in")
        with open(src, "wb") as f:
            f.write(data)
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-i", src, "-vf", f"fps=1/{FRAME_INTERVAL}",
             "-frames:v", str(MAX_FRAMES), os.path.join(tmp, "f%04d.png")],
            check=True, timeout=300)
        frames = sorted(p for p in os.listdir(tmp) if p.startswith("f"))
        return [hash_image(Image.open(os.path.join(tmp, p))) for p in frames]


def compute(data, ctype):
    if ctype.startswith("video/"):
        return hash_video(data)
    return [hash_image(Image.open(io.BytesIO(data)))]


def best_match(hex_hash):
    h = int(hex_hash, 16)
    best = None
    with _lock:
        for known, label in _list:
            d = (h ^ known).bit_count()
            if d <= MATCH_DISTANCE and (best is None or d < best["distance"]):
                best = {"distance": d, "label": label}
    return best


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        return not TOKEN or self.headers.get("Authorization") == f"Bearer {TOKEN}"

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"ok": True, "hashes": len(_list)})
        self._send(404, {"error": "not_found"})

    def do_POST(self):
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self._send(413, {"error": "bad_length"})
        data = self.rfile.read(length)
        ctype = self.headers.get("Content-Type", "")
        try:
            hashes = compute(data, ctype)
        except Exception as e:  # unreadable file: let a human look at it
            return self._send(200, {"verdict": "review", "error": str(e), "hashes": []})

        if self.path == "/add":
            label = self.headers.get("X-Label", "storylife-admin").replace("\n", " ")
            with open(HASHLIST_FILE, "a", encoding="utf-8") as f:
                for h, q in hashes:
                    if q >= MIN_QUALITY:
                        f.write(f"{h}  {label}\n")
            load_list()
            return self._send(200, {"added": sum(1 for _, q in hashes if q >= MIN_QUALITY)})

        if self.path == "/scan":
            match = None
            for h, q in hashes:
                if q < MIN_QUALITY:  # flat/blank images give unreliable hashes
                    continue
                match = best_match(h)
                if match:
                    match["hash"] = h
                    break
            return self._send(200, {"verdict": "block" if match else "ok", "match": match,
                                    "hashes": [h for h, _ in hashes]})
        self._send(404, {"error": "not_found"})

    def log_message(self, fmt, *args):  # keep logs free of request details
        pass


if __name__ == "__main__":
    os.makedirs(os.path.dirname(HASHLIST_FILE) or ".", exist_ok=True)
    load_list()
    port = int(os.environ.get("PORT", "8000"))
    print(f"PDQ moderation service on :{port}, {len(_list)} hashes loaded", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
