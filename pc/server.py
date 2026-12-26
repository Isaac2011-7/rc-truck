"""The dashboard's web server: http://127.0.0.1:8787. Runs apart from the driving program, on this PC only.

It passes the driving program's numbers to the page and the page's buttons back.
They talk with small messages that never wait, so this program can't slow the driving."""
import asyncio, hashlib, hmac, json, os, re, secrets, socket, sys, threading, time, urllib.error, urllib.request
from urllib.parse import unquote
from websockets.server import ServerProtocol
from websockets.frames import Opcode
import journal

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("RC_PORT") or 8787)
KINDS = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png",
         ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".glb": "model/gltf-binary",
         ".gltf": "model/gltf+json", ".bin": "application/octet-stream", ".hdr": "application/octet-stream",
         ".ktx2": "image/ktx2", ".wasm": "application/wasm", ".woff2": "font/woff2", ".mp3": "audio/mpeg", ".txt": "text/plain; charset=utf-8"}
SETTABLE = ("speed_limit", "steer_gain", "tension", "brake_limit", "steer_trim", "steer_flip", "steer_expo", "steer_range", "steer_soften")
WORDS = {200: "OK", 204: "No Content", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
         413: "Too Large", 503: "Busy"}
MAX_PAGES = 8


def close_older(port=PORT):
    """Asks an older driving window or demo on this PC to stop the truck and close. Waits until it's gone."""
    try:
        urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:%d/quit" % port, b"", {"X-RC-Truck": "quit"}), timeout=1).close()
    except urllib.error.HTTPError:
        return                              # some other program: leave it alone
    except OSError:
        return
    for _ in range(40):
        time.sleep(0.1)
        with socket.socket() as s:
            s.settimeout(0.2)
            if s.connect_ex(("127.0.0.1", port)):
                return


def cam_config():
    with open(os.path.join(HERE, "truck.json")) as f:
        c = json.load(f)
    key = hmac.new(c["relay_key"].encode("ascii"), b"cam-v1", hashlib.sha256).hexdigest()[:48]
    host, tls = c["host"], c.get("tls", True)
    if not tls or c.get("port", 443) != 443:
        host += ":%d" % c["port"]
    s = "s" if tls else ""
    remote = hmac.new(c["relay_key"].encode("ascii"), b"remote-v1", hashlib.sha256).hexdigest()[:48]
    return {"remote_url": "http%s://%s/remote#k=%s" % (s, host, remote), "ws": "ws%s://%s/cam-ws" % (s, host), "phone_url": "http%s://%s/cam#k=%s" % (s, host, key), "cam_key": key}


def map_config():
    """The owner's own map key, if there is one. Only this PC's page can ask for it."""
    try:
        with open(os.path.join(HERE, "map_key.json"), encoding="utf-8") as f:
            c = json.load(f)
        if c.get("provider") in ("ion", "google") and isinstance(c.get("key"), str) and c["key"]:
            return {"provider": c["provider"], "key": c["key"]}
    except (OSError, ValueError, AttributeError):
        pass
    return {"provider": None, "key": None}


def find_file(path):
    """Only a few folders and file types. No tricks with the path."""
    if path == "/":
        path = "/web/index.html"
    if path == "/world.json":
        return os.path.join(HERE, "world.json")
    m = re.fullmatch(r"/(web|art)((?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+)", path)
    if not m or ".." in path or os.path.splitext(path)[1].lower() not in KINDS:
        return None
    base = os.path.realpath(os.path.join(HERE, m[1]))
    full = os.path.realpath(base + m[2].replace("/", os.sep))
    return full if full.startswith(base + os.sep) and os.path.isfile(full) else None


def hide_keys(text):
    """An error from the map or camera could have a key in it. Keys never go into a log."""
    keys = [map_config()["key"]]
    try:
        c = cam_config()
        keys += [c["cam_key"], c["remote_url"].split("=")[-1]]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    for k in keys:
        if k:
            text = text.replace(k, "[hidden]")
    text = re.sub(r"(?i)\b(key|k|token|access_token)(=|:\s*|%3D)[^\s&\"']+", r"\1\2[hidden]", text)
    return re.sub(r"\b(eyJ|AIza)[\w.~-]+", "[hidden]", text)      # what map keys look like, also when cut short


class Page:
    """One open browser tab."""
    def __init__(self, writer, proto):
        self.w, self.p, self.full_since = writer, proto, None

    def send(self, text):
        """Never waits. A tab that stopped reading just misses updates."""
        now = time.perf_counter()
        if self.w.transport.is_closing():
            return
        if self.w.transport.get_write_buffer_size() > 20000:
            self.full_since = self.full_since or now
            if now - self.full_since > 10:
                self.w.transport.abort()
            return
        self.full_since = None
        try:
            self.p.send_text(text.encode())
            self.flush()
        except Exception:
            self.w.transport.abort()

    def flush(self):
        for d in self.p.data_to_send():
            if d:
                self.w.write(d)
            elif self.w.can_write_eof():
                self.w.write_eof()


class Server(asyncio.DatagramProtocol):
    def __init__(self, port=PORT, engine_port=0, token=""):
        self.port, self.token = port, token.encode()
        self.engine = ("127.0.0.1", engine_port) if engine_port else None
        self.hosts = ("127.0.0.1:%d" % port, "localhost:%d" % port)
        self.pages, self.udp, self.ids, self.notes = set(), None, 0, 0
        self.state, self.heard = "", -9.0
        self.cam_run, self.cam_file, self.cam_lock = None, "", threading.Lock()
        self.done = asyncio.Event()

    # ---- the driving program ----
    def connection_made(self, transport):
        self.udp = transport

    def datagram_received(self, data, addr):
        n = len(self.token)
        if not self.engine or addr != self.engine or not hmac.compare_digest(data[:n], self.token):
            return
        self.state, self.heard = data[n:].decode("utf-8", "replace"), time.perf_counter()
        for p in list(self.pages):
            p.send(self.state)

    def error_received(self, e):
        pass

    def tell(self, msg):
        if self.engine and self.udp:
            self.udp.sendto(self.token + json.dumps(msg).encode(), self.engine)

    def command(self, text):
        """A button on the page. The driving program checks everything again."""
        try:
            m = json.loads(text)
        except ValueError:
            return
        if not isinstance(m, dict) or m.get("t") not in ("stop", "go", "set", "learn", "enter", "remote"):
            return
        self.ids += 1
        out = {"t": m["t"], "id": self.ids, "ts": time.time()}
        if m["t"] == "remote":
            out["on"] = m.get("on") is True
        if m["t"] == "set":
            if m.get("k") not in SETTABLE or not isinstance(m.get("v"), (int, float)):
                return
            out.update(k=m["k"], v=m["v"])
        self.tell(out)
        if m["t"] == "stop":                    # say it three times, to be sure
            for wait in (0.02, 0.06):
                asyncio.get_running_loop().call_later(wait, self.tell, out)

    async def ticker(self):
        n = 0
        while True:
            await asyncio.sleep(0.05)
            n += 1
            if n % 10 == 1:
                self.tell({"t": "hello"})
            if time.perf_counter() - self.heard > 0.6:
                s = json.dumps({"t": "state", "ts": round(time.time(), 3), "run": "", "engine": False})
                for p in list(self.pages):
                    p.send(s)

    # ---- the browser ----
    async def handle(self, r, w):
        try:
            head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 10)
            lines = head.decode("latin-1").split("\r\n")
            method, target, _ = lines[0].split(" ")
            h = {}
            for line in lines[1:]:
                k, sep, v = line.partition(":")
                if sep:
                    k = k.strip().lower()
                    if k in h and k in ("host", "origin", "content-length"):
                        raise ValueError("twice")
                    h[k] = v.strip()
            path = unquote(target.split("?")[0])
            if h.get("host") not in self.hosts:
                return await self.answer(w, 403)
            own = h.get("origin") == "http://" + h["host"]
            if path == "/ws":
                if method != "GET" or not own:
                    return await self.answer(w, 403)
                if len(self.pages) >= MAX_PAGES:
                    return await self.answer(w, 503)
                return await self.websocket(r, w, head)
            if method == "POST":
                return await self.post(r, w, path, h, own)
            if method not in ("GET", "HEAD"):
                return await self.answer(w, 405)
            if h.get("sec-fetch-site", "none") not in ("same-origin", "none") and path != "/":
                return await self.answer(w, 403)
            if path == "/cam-config":
                try:
                    return await self.answer(w, 200, json.dumps(cam_config()).encode(), KINDS[".json"])
                except (OSError, ValueError, KeyError):
                    return await self.answer(w, 404)
            if path == "/map-config":
                return await self.answer(w, 200, json.dumps(map_config()).encode(), KINDS[".json"])
            if path == "/health":
                return await self.answer(w, 200, json.dumps({"app": "rc-truck", "version": 2, "engine": bool(self.engine)}).encode(), KINDS[".json"])
            full = find_file(path)
            if not full:
                return await self.answer(w, 404)
            try:
                body = await asyncio.to_thread(lambda: open(full, "rb").read())
            except OSError:
                return await self.answer(w, 404)
            await self.answer(w, 200, body, KINDS[os.path.splitext(full)[1].lower()],
                              "max-age=600" if path.startswith("/art/") else "no-store", method == "HEAD")
        except ValueError:
            await self.answer(w, 400)
        except (OSError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError):
            pass
        finally:
            w.close()

    async def answer(self, w, code, body=b"", kind="text/plain", cache="no-store", head=False):
        w.write(("HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nCache-Control: %s\r\nConnection: close\r\n"
                 "X-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nContent-Security-Policy: frame-ancestors 'none'\r\n"
                 "Cross-Origin-Resource-Policy: same-origin\r\nReferrer-Policy: no-referrer\r\n\r\n"
                 % (code, WORDS[code], kind, len(body), cache)).encode() + (b"" if head else body))
        try:
            await asyncio.wait_for(w.drain(), 60)
        except (OSError, asyncio.TimeoutError):
            w.transport.abort()

    async def post(self, r, w, path, h, own):
        if path == "/quit":                     # a newer driving window. Web pages can't send this header.
            if h.get("x-rc-truck") != "quit" or "origin" in h:
                return await self.answer(w, 403)
            self.tell({"t": "quit", "id": -1, "ts": time.time()})
            await self.answer(w, 204)
            self.done.set()
            return
        if path == "/cam-log":                  # the camera's black box: numbers about the link, once every few seconds
            if not own:
                return await self.answer(w, 403)
            size = int(h.get("content-length") or 0)
            if not 0 < size <= 60000:
                return await self.answer(w, 413)
            body = await asyncio.wait_for(r.readexactly(size), 5)
            ok = await asyncio.to_thread(self.write_camera, body)
            return await self.answer(w, 204 if ok else 400)
        if path != "/note":
            return await self.answer(w, 404)
        if not own:
            return await self.answer(w, 403)
        size = int(h.get("content-length") or 0)
        if not 0 <= size <= 4000:
            return await self.answer(w, 413)
        text = (await asyncio.wait_for(r.readexactly(size), 5)).decode("utf-8", "replace")
        if self.notes < 200:
            self.notes += 1
            await asyncio.to_thread(self.write_note, hide_keys(" ".join(text.split()))[:300])
        await self.answer(w, 204)

    def write_camera(self, body):
        """One line for each row, in logs\\camera-*.log. A new file for each time the page is opened."""
        try:
            m = json.loads(body)
            run, rows = str(m["run"])[:12], m["rows"][:60]
            lines = []
            for row in rows:
                keep = {str(k)[:12]: (v[:80] if isinstance(v, str) else v) for k, v in list(row.items())[:50]
                        if v is None or isinstance(v, (str, int, float))}
                ts = float(keep.pop("ts", 0)) / 1000
                lines.append(time.strftime("%H:%M:%S", time.localtime(ts)) + "  " + json.dumps(keep, separators=(",", ":")))
        except (ValueError, KeyError, TypeError, AttributeError, OSError, OverflowError):
            return False
        try:
            with self.cam_lock:
                if run != self.cam_run:
                    self.cam_file, self.cam_run = journal.new_file("camera"), run
                if os.path.getsize(self.cam_file) < 20000000:
                    with open(self.cam_file, "a", encoding="utf-8") as f:
                        f.write(hide_keys("\n".join(lines)) + "\n")
        except OSError:
            pass
        return True

    def write_note(self, line):
        path = os.path.join(os.environ.get("RC_LOGS") or os.path.join(HERE, ".."), "view-log.txt")
        try:
            if os.path.exists(path) and os.path.getsize(path) > 200000:
                os.replace(path, path + ".old")
            with open(path, "a", encoding="utf-8") as f:
                f.write(time.strftime("%Y-%m-%d %H:%M:%S  ") + line + "\n")
        except OSError:
            pass

    async def websocket(self, r, w, head):
        p = ServerProtocol(max_size=2000)
        page = Page(w, p)
        p.receive_data(head)
        events = p.events_received()
        if not events:
            return await self.answer(w, 400)
        response = p.accept(events[0])
        p.send_response(response)
        page.flush()
        if response.status_code != 101:
            return
        w.transport.get_extra_info("socket").setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.pages.add(page)
        if self.state and time.perf_counter() - self.heard < 0.6:
            page.send(self.state)
        try:
            while True:
                data = await r.read(4096)
                if not data:
                    break
                p.receive_data(data)
                for f in p.events_received():
                    if f.opcode is Opcode.TEXT and f.fin:
                        self.command(bytes(f.data).decode("utf-8", "replace"))
                page.flush()
                if p.close_expected():
                    break
        finally:
            self.pages.discard(page)

    async def run(self):
        """Returns False if the port is taken."""
        loop = asyncio.get_running_loop()
        s = socket.socket()
        if os.name == "nt":
            s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", self.port))
        except OSError:
            return False
        await loop.create_datagram_endpoint(lambda: self, local_addr=("127.0.0.1", 0))
        web = await asyncio.start_server(self.handle, sock=s, limit=16384)
        tick = asyncio.create_task(self.ticker())
        await self.done.wait()
        web.close()
        tick.cancel()
        await asyncio.sleep(0.2)
        return True


async def serve(port=PORT, engine_port=0, token="", ready=None):
    s = Server(port, engine_port, token)
    if engine_port:                             # the driving program holds our input open. When it ends, so do we.
        loop = asyncio.get_running_loop()

        def watch():
            try:
                sys.stdin.buffer.read(1)
            except Exception:
                pass
            loop.call_soon_threadsafe(loop.call_later, 0.8, s.done.set)     # time to show "engine off"
        threading.Thread(target=watch, daemon=True).start()
    if ready:
        asyncio.get_running_loop().call_later(0.3, ready)
    return await s.run()


if __name__ == "__main__":
    ok = asyncio.run(serve(PORT, int(sys.argv[1]) if len(sys.argv) > 1 else 0,
                           os.environ.get("RC_TOKEN") or secrets.token_hex(16)))
    os._exit(0 if ok else 3)
