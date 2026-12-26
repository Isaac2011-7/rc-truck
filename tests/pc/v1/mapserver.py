"""A tiny web page on this PC (http://127.0.0.1:8787) that shows where the truck probably is.
It only listens on this computer. It holds no passwords or keys."""
import json, os, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = 8787
FILES = {"/": ("map.html", "text/html; charset=utf-8"), "/map.html": ("map.html", "text/html; charset=utf-8"),
         "/deadreckon.js": ("deadreckon.js", "application/javascript; charset=utf-8"),
         "/world3d.js": ("world3d.js", "application/javascript; charset=utf-8"), "/world.json": ("world.json", "application/json")}
KINDS = {".jpg": "image/jpeg", ".png": "image/png", ".json": "application/json", ".glb": "model/gltf-binary", ".hdr": "application/octet-stream"}
try:                                       # only these picture files, nothing else from the disk
    for _n in os.listdir(os.path.join(HERE, "art")):
        if os.path.splitext(_n)[1] in KINDS:
            FILES["/art/" + _n] = (os.path.join("art", _n), KINDS[os.path.splitext(_n)[1]])
except OSError:
    pass
CAP = 100000


class Track:
    """What the PC told the truck to do, ten times a second."""
    def __init__(self, cfg):
        self.cfg, self.samples, self.base, self.last = cfg, [], 0, 0.0
        self.lock = threading.Lock()
        self.run, self.quit, self.notes = str(int(time.time())), False, 0

    def add(self, steer_us, speed_us, armed):
        now = time.time()
        if now - self.last < 0.1:
            return
        self.last = now
        with self.lock:
            self.samples.append([round(now, 2), int(steer_us), int(speed_us), 1 if armed else 0])
            if len(self.samples) > CAP:
                del self.samples[:20000]
                self.base += 20000

    def state(self, since):
        with self.lock:
            i = max(0, since - self.base)
            cfg = {k: self.cfg[k] for k in ("steer_range", "steer_trim", "steer_flip")}
            return {"run": self.run, "base": self.base, "n": self.base + len(self.samples),
                    "samples": self.samples[i:i + 5000], "cfg": cfg}


def close_older(port=PORT):
    """Asks an older driving window on this PC to stop the truck and close."""
    try:
        urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:%d/quit" % port, b"", {"X-RC-Truck": "quit"}), timeout=1)
        time.sleep(1)
    except OSError:
        pass


def start(track, port=PORT):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            # The special header keeps web pages from doing this: browsers won't send it from another site.
            if self.path == "/note" and self.headers.get("X-RC-Truck") == "note":     # the 3D page's own diary, for finding problems
                text = self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 300)).decode("utf-8", "replace")
                if track.notes < 200:
                    with open(os.path.join(HERE, "..", "view-log.txt"), "a" if track.notes else "w", encoding="utf-8") as f:
                        f.write(text.replace("\n", " ") + "\n")
                    track.notes += 1
                self.send_response(204)
                self.end_headers()
                return
            ok = self.path == "/quit" and self.headers.get("X-RC-Truck") == "quit"
            track.quit = track.quit or ok
            self.send_response(204 if ok else 403)
            self.end_headers()
            if ok:
                threading.Thread(target=self.server.shutdown, daemon=True).start()

        def do_GET(self):
            u = urlparse(self.path)
            if u.path == "/state.json":
                try:
                    since = int(parse_qs(u.query).get("since", ["0"])[0])
                except ValueError:
                    since = 0
                body, kind = json.dumps(track.state(since)).encode(), "application/json"
            elif u.path in FILES:
                name, kind = FILES[u.path]
                try:
                    body = open(os.path.join(HERE, name), "rb").read()
                except OSError:
                    self.send_error(404)
                    return
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "max-age=600" if u.path.startswith("/art/") else "no-store")
            self.end_headers()
            self.wfile.write(body)

    class Server(ThreadingHTTPServer):
        allow_reuse_address = os.name != "nt"     # on Windows "reuse" would let two windows share the page
        daemon_threads = True

    try:
        srv = Server(("127.0.0.1", port), Handler)
    except OSError:
        return False                      # another driving window already has it
    def serve():
        srv.serve_forever()
        srv.server_close()

    threading.Thread(target=serve, daemon=True).start()
    return True
