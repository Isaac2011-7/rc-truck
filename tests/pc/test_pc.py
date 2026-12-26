"""PC engine tests. Run: python tests/pc/test_pc.py   (no window, no truck, nothing leaves this PC)"""
import datetime, glob, hashlib, hmac, json, os, random, socket, ssl, subprocess, sys, tempfile, threading, time, unittest
TMP = tempfile.mkdtemp()
PORT = int(os.environ.get("RC_PORT") or 8821)
os.environ.update(RC_PORT=str(PORT), SDL_VIDEODRIVER="dummy", RC_NO_BROWSER="1", RC_LOGS=TMP, RC_SETTINGS=os.path.join(TMP, "settings.json"))
from rig import CAL, CFG, ROOT, Relay, Stick
import pygame, websockets
from websockets.sync.client import connect
import drive, journal, link, server
from wheel import Steady, good_calibration, short_pedals, to_pulses

RELAY_PORT = PORT + 4
OWN = "http://127.0.0.1:%d" % PORT


def until(fn, seconds=4):
    end = time.perf_counter() + seconds
    while time.perf_counter() < end:
        if fn():
            return True
        time.sleep(0.005)
    return False


class Rig:
    """The real engine on its own thread, with a fake wheel, relay and truck."""
    def __init__(self, version=1, dashboard=False, one_way=None, settings=None, stick=None, truck_file=None):
        json.dump(settings or {"tuned": 3, "wheel": CAL, "wheel_name": Stick().get_name()}, open(drive.SETTINGS, "w"))
        self.relay = Relay(RELAY_PORT, version, truck_file, one_way)
        self.stick = stick or Stick()
        self.e = drive.Engine(dict(CFG, port=RELAY_PORT), port=PORT, dashboard=dashboard, single=False)
        self.e.find_stick = lambda: None if self.stick.gone else self.stick
        self.freeze = 0
        tick = self.e.tick

        def slow_tick():
            if self.freeze:
                f, self.freeze = self.freeze, 0
                time.sleep(f)
            tick()
        self.e.tick = slow_tick
        self.thread = threading.Thread(target=self.e.run, daemon=True)
        self.thread.start()

    def press(self, button):
        pygame.event.post(pygame.event.Event(pygame.JOYBUTTONDOWN, button=button, instance_id=0))

    def key(self, k):
        pygame.event.post(pygame.event.Event(pygame.KEYDOWN, key=k))

    def online(self):
        return until(self.e.link.truck_online, 8)

    def drive(self, gas=-1.0):
        assert self.online()
        time.sleep(0.55)
        self.press(1)
        assert until(lambda: self.e.link.armed, 4), (self.e.note, self.relay.truck.why)
        self.stick.a[1] = gas
        assert until(lambda: self.relay.speed_out > 1550, 2), self.relay.speed_out

    def stops(self, seconds=1.0):
        t = time.perf_counter()
        ok = until(lambda: self.relay.speed_out == 1500, seconds)
        self.took = (time.perf_counter() - t) * 1000
        return ok

    def close(self):
        if self.thread.is_alive():
            self.key(pygame.K_ESCAPE)
            self.thread.join(8)
        self.relay.close()


class Base(unittest.TestCase):
    def rig(self, *a, **k):
        r = Rig(*a, **k)
        self.addCleanup(r.close)
        return r


class Safety(Base):
    def test_go_needs_released_pedals(self):
        r = self.rig()
        self.assertTrue(r.online())
        r.stick.a[1] = -1.0
        time.sleep(0.6)
        r.press(1); time.sleep(0.5)
        self.assertFalse(r.e.link.want_go)
        self.assertIn("let go", r.e.note)
        r.stick.a[1] = 1.0
        time.sleep(0.05)
        t = time.perf_counter()
        r.press(1)
        self.assertTrue(until(lambda: r.e.link.want_go))
        self.assertGreater(time.perf_counter() - t, 0.4)          # it waited for the half second
        self.assertTrue(until(lambda: r.e.link.armed))
        self.assertTrue(all(us == 1500 for _, us in r.relay.out))

    def test_every_stop_needs_go_again(self):
        r = self.rig()
        for how in (lambda: r.press(0), lambda: r.key(pygame.K_SPACE), lambda: r.key(pygame.K_q), lambda: r.e.click((60, 150))):
            r.stick.a[1] = 1.0
            r.drive()
            how()
            self.assertTrue(r.stops(0.3))
            time.sleep(0.5)                                       # gas is still down
            self.assertEqual(r.relay.speed_out, 1500)

    def test_brake_beats_gas(self):
        r = self.rig()
        r.drive()
        r.stick.a[2] = -1.0
        self.assertTrue(until(lambda: r.relay.speed_out < 1500, 0.3))

    def test_frozen_loop(self):
        r = self.rig()
        r.drive()
        r.freeze = 1.5
        self.assertTrue(until(lambda: r.freeze == 0, 1))
        self.assertTrue(r.stops(0.6))
        print("   frozen loop: truck neutral after %.0f ms" % r.took)
        self.assertLess(r.took, 450)
        time.sleep(1.8)
        self.assertEqual((r.relay.speed_out, r.e.link.want_go), (1500, False))

    def test_unplugged(self):
        r = self.rig()
        r.drive()
        r.stick.gone = True
        pygame.event.post(pygame.event.Event(pygame.JOYDEVICEREMOVED, instance_id=0))
        self.assertTrue(r.stops(0.3))
        self.assertTrue(until(lambda: r.e.shown()[1] == "NO WHEEL"))
        r.stick.gone = False
        self.assertTrue(until(lambda: r.e.wheel))
        time.sleep(0.4)
        self.assertEqual(r.relay.speed_out, 1500)

    def test_long_delay(self):
        slow = [0.0]
        r = self.rig(one_way=lambda: slow[0])
        r.drive()
        slow[0] = 0.75                                            # 1.5 s there and back: truck itself still accepts it
        self.assertTrue(until(lambda: not r.e.link.want_go, 6))
        self.assertIn("delay", r.e.link.pc_why)
        self.assertTrue(r.stops(2.5))

    def test_silent_truck(self):
        r = self.rig()
        r.drive()
        r.relay.status_on = False
        self.assertTrue(until(lambda: not r.e.link.want_go, 2.2))
        self.assertTrue(r.stops(0.3))

    def test_relay_lost_and_back(self):
        r = self.rig()
        r.drive()
        t = time.perf_counter()
        r.relay.drop_pc()
        self.assertTrue(r.stops(0.9))
        self.assertTrue(until(lambda: r.relay.pcs == 2))
        print("   reconnected after %.0f ms" % ((time.perf_counter() - t) * 1000))
        self.assertTrue(r.online())
        time.sleep(0.5)
        self.assertEqual((r.relay.speed_out, r.e.link.want_go), (1500, False))

    def test_truck_restart(self):
        r = self.rig()
        r.drive()
        r.relay.truck.new_session()
        self.assertTrue(until(lambda: not r.e.link.want_go, 1))
        time.sleep(0.6)
        self.assertEqual(r.relay.speed_out, 1500)

    def test_close_stops(self):
        r = self.rig()
        r.drive()
        r.key(pygame.K_ESCAPE)
        self.assertTrue(r.stops(0.5))
        r.thread.join(8)

    def test_other_pc(self):
        r = self.rig()
        r.drive()
        other = connect("ws://127.0.0.1:%d/pc" % RELAY_PORT, additional_headers={"X-Relay-Key": CFG["relay_key"]})
        self.assertTrue(r.stops(1.0))
        self.assertTrue(until(lambda: r.e.link.replaced))
        time.sleep(1.2)
        self.assertEqual(r.relay.pcs, 2)                          # no tug of war
        r.press(1)
        self.assertTrue(until(lambda: r.relay.pcs == 3))
        other.close()

    def test_second_window_on_this_pc(self):
        one = drive.OneAtATime(PORT + 20000)
        quit_seen = []

        def old_window():
            if until(one.asked_to_quit, 3):
                quit_seen.append(1); one.close()
        t = threading.Thread(target=old_window); t.start()
        two = drive.OneAtATime(PORT + 20000)
        t.join(4)
        self.assertTrue(quit_seen and two.s)
        two.close()

    def test_tampered_command(self):
        r = self.rig()
        self.assertTrue(r.online())
        body = "C,%s,99999,1,1,1500,1900" % r.relay.truck.nonce
        self.assertFalse(r.relay.truck.message(body + "," + "0" * 16))


class Network(Base):
    def test_v2_messages(self):
        r = self.rig(version=2)
        r.drive()
        self.assertEqual(r.e.link.info, ["2.0", "power", "7", "81000"])
        self.assertTrue(r.e.link.armed)

    def test_current_truck_program(self):
        path = os.path.join(ROOT, "esp32", "truck.py")
        r = self.rig(truck_file=path)
        r.drive()
        r.press(0)
        self.assertTrue(r.stops(0.3))

    def test_rough_link(self):
        rnd = random.Random(3)
        r = self.rig(one_way=lambda: rnd.uniform(0.02, 0.1))
        r.drive()
        time.sleep(4)
        self.assertTrue(r.e.link.armed)
        m, p = r.e.link.delay_stats()
        print("   60+-40 ms each way: median %d, 95%% %d ms" % (m, p))
        self.assertTrue(60 < m < 260)
        r.relay.stall_until = t = time.perf_counter() + 2.5       # nothing moves for 2.5 s
        n = len(r.relay.wire)
        t = time.perf_counter()
        time.sleep(1.2)
        self.assertEqual(r.relay.speed_out, 1500)                 # the truck stopped itself
        time.sleep(1.4)
        sent = len(r.relay.wire) - n
        print("   2.5 s stall: %d commands piled up (v1 sends 75)" % sent)
        self.assertLess(sent, 45)
        time.sleep(1.5)
        self.assertEqual((r.relay.speed_out, r.e.link.want_go), (1500, False))    # and needs GO again
        r.stick.a[1] = 1.0
        r.drive()

    def test_clogged_encrypted_link(self):
        """Over TLS, with a network that stops taking data: old commands must not pile up."""
        import asyncio
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        k = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "localhost")])
        day = datetime.datetime(2026, 1, 1)
        cert = x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(k.public_key()).serial_number(5) \
            .not_valid_before(day).not_valid_after(day.replace(year=2036)).sign(k, hashes.SHA256())
        pem = os.path.join(TMP, "t.pem")
        with open(pem, "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM) + k.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        srv_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); srv_ctx.load_cert_chain(pem)
        cli_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT); cli_ctx.check_hostname = False; cli_ctx.verify_mode = ssl.CERT_NONE
        got, box, up = [], {}, threading.Event()

        async def serve():
            box["loop"], box["end"] = asyncio.get_running_loop(), asyncio.Event()

            async def pc(ws):
                box["raw"] = ws.transport._ssl_protocol._transport
                asyncio.ensure_future(talk(ws))
                async for m in ws:
                    got.append(time.perf_counter())

            async def talk(ws):
                while True:
                    await ws.send("S,aa,-1,-1,0,hi,-40,0"); await asyncio.sleep(0.2)
            s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 512); s.bind(("127.0.0.1", RELAY_PORT))
            async with websockets.serve(pc, sock=s, ssl=srv_ctx, ping_interval=None, compression=None):
                up.set(); await box["end"].wait()
        t = threading.Thread(target=lambda: asyncio.run(serve()), daemon=True); t.start(); up.wait(5)
        l = link.Link(dict(CFG, port=RELAY_PORT, tls=True), cli_ctx)
        l.start()
        self.assertTrue(until(lambda: len(got) > 20))
        box["loop"].call_soon_threadsafe(box["raw"].pause_reading)
        n, end = 0, time.perf_counter() + 2.5
        while time.perf_counter() < end:
            n += 1; l.update(1500 + n % 50 * 5, 1500); time.sleep(0.004)
        before = len(got)
        box["loop"].call_soon_threadsafe(box["raw"].resume_reading)
        time.sleep(0.1)
        print("   encrypted link clogged for 2.5 s: about %d old commands came out, sending was held back %d times" % (len(got) - before, l.skipped))
        self.assertGreater(l.skipped, 50)
        self.assertLess(len(got) - before, 40)
        l.close()
        box["loop"].call_soon_threadsafe(box["end"].set)
        t.join(3)

    def test_wrong_key(self):
        r = self.rig()
        self.assertTrue(r.online())
        r.relay.key = "other"
        r.relay.drop_pc()
        self.assertTrue(until(lambda: r.e.link.error == "wrong relay key"))


class Page(Base):
    def page(self, origin=OWN, path="/ws"):
        return connect("ws://127.0.0.1:%d%s" % (PORT, path), origin=origin)

    def state(self, ws, ok, seconds=5):
        end = time.time() + seconds
        while time.time() < end:
            m = json.loads(ws.recv(timeout=3))
            if ok(m):
                return m
        self.fail("never saw it: %s" % m)

    def raw(self, head, body=b""):
        s = socket.create_connection(("127.0.0.1", PORT), 2)
        s.sendall(head.replace("\n", "\r\n").encode() + b"\r\n\r\n" + body)
        s.settimeout(3)
        out = b""
        try:
            while True:
                d = s.recv(65536)
                if not d:
                    break
                out += d
        except OSError:
            pass
        s.close()
        return int(out.split(b" ")[1]) if out else 0, out

    def test_page(self):
        r = self.rig(dashboard=True)
        self.assertTrue(until(r.e.dash.alive, 8))
        self.assertTrue(r.online())
        host = "Host: 127.0.0.1:%d" % PORT
        # refused
        for origin in ("http://evil.example", "null", "http://127.0.0.1:1", "http://localhost:%d" % PORT):
            with self.assertRaises(websockets.InvalidStatus):
                self.page(origin)
        with self.assertRaises(websockets.InvalidStatus):
            self.page(None)
        for h in ("Host: evil.example", "Host: 127.0.0.1", "X: y", host + "\n" + host):
            self.assertIn(self.raw("GET / HTTP/1.1\n" + h)[0], (400, 403))
        for p in ("/web/../truck.json", "/web/%2e%2e/truck.json", "/web/..%5ctruck.json", "/truck.json", "/pc/truck.json", "/web/", "/web/a.py",
                  "/art/../settings.json", "/web//../../pc/truck.json", "/web/.env", "/web/C:/x.js", "/settings.json", "/web/%252e%252e/truck.json", "/web/index.html%00.js"):
            self.assertIn(self.raw("GET %s HTTP/1.1\n%s" % (p, host))[0], (400, 404), p)
        self.assertEqual(self.raw("POST /quit HTTP/1.1\n%s\nContent-Length: 0" % host)[0], 403)
        self.assertEqual(self.raw("POST /quit HTTP/1.1\n%s\nX-RC-Truck: quit\nOrigin: %s\nContent-Length: 0" % (host, OWN))[0], 403)
        self.assertEqual(self.raw("POST /note HTTP/1.1\n%s\nOrigin: http://evil.example\nContent-Length: 2" % host, b"hi")[0], 403)
        self.assertEqual(self.raw("GET /cam-config HTTP/1.1\n%s\nSec-Fetch-Site: cross-site" % host)[0], 403)
        # allowed
        self.assertEqual(self.raw("GET / HTTP/1.1\n" + host)[0], 200)
        self.assertEqual(self.raw("GET /world.json HTTP/1.1\n" + host)[0], 200 if os.path.exists(os.path.join(ROOT, "pc", "world.json")) else 404)
        self.assertEqual(self.raw("POST /note HTTP/1.1\n%s\nOrigin: %s\nContent-Length: 5" % (host, OWN), b"hello")[0], 204)
        keys = os.path.join(ROOT, "pc", "truck.json")
        if not os.path.exists(keys):                    # a fresh copy has no keys yet: use made-up ones for a moment
            with open(keys, "w") as f:
                json.dump(CFG, f)
            self.addCleanup(os.remove, keys)
        code, out = self.raw("GET /cam-config HTTP/1.1\n" + host)
        cfg = json.load(open(os.path.join(ROOT, "pc", "truck.json")))
        key = hmac.new(cfg["relay_key"].encode(), b"cam-v1", hashlib.sha256).hexdigest()[:48]
        # the camera's black box
        def cam_log(body, origin=OWN):
            return self.raw("POST /cam-log HTTP/1.1\n%s\nOrigin: %s\nContent-Length: %d" % (host, origin, len(body)), body)[0]
        rows = [{"ts": 1798188525103, "k": "pc", "path": "direct", "fps": 29, "bad": {"a": 1}}, {"ts": 1798188525200, "k": "event", "what": "key " + key + "\nnext"}]
        self.assertEqual(cam_log(json.dumps({"v": 1, "run": "abc123", "rows": rows}).encode()), 204)
        self.assertEqual(cam_log(json.dumps({"v": 1, "run": "abc123", "rows": rows * 20 + [{"pad": "x" * 200}] * 20}).encode()), 204)
        self.assertEqual(cam_log(b"{}", "http://evil.example"), 403)
        for junk in (b"{}", b"nope", b"[1]", b'{"run":"a","rows":[3]}', b'{"run":"a","rows":[{"ts":"x"}]}', b'{"run":"a","rows":[{"ts":1e300}]}'):
            self.assertEqual(cam_log(junk), 400, junk)
        logs = glob.glob(os.path.join(TMP, "camera-*.log"))
        self.assertEqual(len(logs), 1)
        with open(logs[0], encoding="utf-8") as f:
            text = f.read()
        self.assertIn('"path":"direct","fps":29', text)
        self.assertNotIn(key, text)
        self.assertNotIn("bad", text)
        self.assertEqual(len(text.splitlines()), 62)
        self.assertEqual(json.loads(out.split(b"\r\n\r\n")[1])["cam_key"], key)
        self.assertNotIn(cfg["relay_key"].encode(), out)
        # driving from the page
        ws = self.page()
        t, n = time.time(), 0
        while time.time() - t < 1:
            json.loads(ws.recv(timeout=2)); n += 1
        print("   state messages: %d a second" % n)
        self.assertTrue(17 <= n <= 22)
        r.stick.a[1] = 0.0
        time.sleep(0.1)
        ws.send('{"t":"go"}'); time.sleep(0.3)
        self.assertFalse(r.e.link.want_go)                        # gas is pressed: refused
        r.stick.a[1] = 1.0
        time.sleep(0.6)
        ws.send('{"t":"go"}')
        self.state(ws, lambda m: m["armed"])
        r.stick.a[1] = -1.0
        self.assertTrue(until(lambda: r.relay.speed_out > 1550))
        for bad in ('{"t":"set","k":"speed_limit","v":1e9}', '{"t":"set","k":"steer_gain","v":-5}', '{"t":"set","k":"steer_gain","v":-1%s}' % ("0" * 400), '{"t":"set","k":"wheel","v":1}', '{"t":"set","k":"speed_limit","v":NaN}',
                    '{"t":"set","k":"steer_flip","v":true}', "[]", "{", '{"t":"set","k":"tension","v":"x"}'):
            ws.send(bad)
        m = self.state(ws, lambda m: m["settings"]["speed_limit"] == 100)["settings"]
        self.assertEqual((m["steer_gain"], m["steer_flip"], m["tension"]), (1.0, False, 10))
        ws.send('{"t":"stop"}')
        self.assertTrue(r.stops(0.3))
        print("   STOP on the page to truck neutral: %.0f ms" % r.took)
        # a page that stops reading, then a dead server
        r.stick.a[1] = 1.0
        r.drive()
        lazy = socket.create_connection(("127.0.0.1", PORT))
        lazy.sendall(("GET /ws HTTP/1.1\r\n%s\r\nOrigin: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
                      "Sec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\n\r\n" % (host, OWN)).encode())
        gaps = []

        def measure(seconds):
            r.relay.wire.clear()
            time.sleep(seconds)
            w = [x[0] for x in list(r.relay.wire)]
            gaps.append(max(b - a for a, b in zip(w, w[1:])) * 1000)
        measure(1.5)
        r.e.dash.proc.kill()                                      # our own server process
        measure(2.5)
        print("   longest command gap: %.0f ms with a stuck page, %.0f ms with the server killed" % tuple(gaps))
        self.assertTrue(r.e.link.armed)
        self.assertLess(max(gaps), 120)
        r.press(0)
        self.assertTrue(r.stops(0.3))                             # STOP needs no browser
        self.assertTrue(until(lambda: r.e.dash.alive() and r.e.dash.proc.poll() is None, 8))      # and it came back
        lazy.close()
        # a newer window closes this one
        t = time.time()
        self.assertTrue(until(lambda: self.raw("GET /health HTTP/1.1\n" + host)[0] == 200))
        server.close_older(PORT)
        r.thread.join(8)
        self.assertFalse(r.thread.is_alive())

    def test_map_key(self):
        """A made-up key in a temporary folder. The real pc/map_key.json is never opened."""
        import asyncio
        key, old, logs, box = "eyJfake-map-key.123_abc", server.HERE, os.environ["RC_LOGS"], {}
        host = "127.0.0.1:%d" % PORT
        none = {"provider": None, "key": None}
        with tempfile.TemporaryDirectory() as d:
            def get(path="/map-config", more="", host=host):
                return self.raw("GET %s HTTP/1.1\nHost: %s%s" % (path, host, more))

            def body():
                return json.loads(get()[1].split(b"\r\n\r\n")[1])

            def put(text):
                with open(os.path.join(d, "map_key.json"), "w") as f:
                    f.write(text)

            async def go():
                box["s"], box["loop"] = server.Server(PORT), asyncio.get_running_loop()
                await box["s"].run()
            server.HERE = os.environ["RC_LOGS"] = d
            th = threading.Thread(target=lambda: asyncio.run(go()), daemon=True)
            try:
                lib = os.path.join(d, "web", "vendor", "lib")
                os.makedirs(lib)
                for f in ("a.js", "b.mjs", "c.wasm"):
                    open(os.path.join(lib, f), "w").close()
                th.start()
                time.sleep(0.5)
                self.assertEqual(body(), none)
                for bad in ("{", "[]", "null", '{"provider":"evil","key":"x"}', '{"provider":"ion","key":5}', '{"provider":["ion"],"key":"x"}', '{"provider":"ion","key":""}'):
                    put(bad)
                    self.assertEqual(body(), none, bad)
                put(json.dumps({"provider": "ion", "key": key}))
                self.assertEqual(body(), {"provider": "ion", "key": key})
                self.assertIn(b"Cache-Control: no-store", get()[1])
                self.assertEqual(get(host="evil.example")[0], 403)
                for site in ("cross-site", "same-site"):
                    self.assertEqual(get(more="\nSec-Fetch-Site: " + site)[0], 403)
                for p in ("/map_key.json", "/web/../map_key.json", "/web/%2e%2e/map_key.json", "/art/..%5cmap_key.json"):
                    self.assertIn(get(p)[0], (400, 404), p)
                for f, kind in (("a.js", b"text/javascript"), ("b.mjs", b"text/javascript"), ("c.wasm", b"application/wasm\r\n")):
                    code, out = get("/web/vendor/lib/" + f)
                    self.assertEqual(code, 200)
                    self.assertIn(b"Content-Type: " + kind, out)
                for text in ("map broke: https://x.example/a?access_token=%s&v=1" % key, "map " + key, "cut " + key[:12], "y" * 290 + " " + key, "plain words stay"):
                    self.assertEqual(self.raw("POST /note HTTP/1.1\nHost: %s\nOrigin: %s\nContent-Length: %d" % (host, OWN, len(text)), text.encode())[0], 204)
                with open(os.path.join(d, "view-log.txt")) as f:
                    log = f.read()
                self.assertNotIn("fake", log)
                self.assertIn("plain words stay", log)
            finally:
                if "loop" in box:
                    box["loop"].call_soon_threadsafe(box["s"].done.set)
                    th.join(5)
                server.HERE, os.environ["RC_LOGS"] = old, logs

    def test_learning_from_the_page(self):
        r = self.rig(dashboard=True, settings={"tuned": 3})
        self.assertTrue(until(r.e.dash.alive, 8))
        ws = self.page()
        a = r.stick.a

        def step(title, *axes):
            self.state(ws, lambda m: m.get("learn") and title in m["learn"]["title"])
            a[:] = axes
            time.sleep(0.05)
            ws.send('{"t":"enter"}')
        step("learn your wheel", 0, 1, 1)
        step("Hands", 0, 1, 1)
        step("LEFT", -.5, 1, 1)
        step("RIGHT", .5, 1, 1)
        step("GAS", 0, -1, 1)
        step("BRAKE", 0, 1, 0.05)
        step("part of the way", 0, 1, 1)
        step("BRAKE", 0, 1, -1)
        step("Let go", 0, 1, 1)
        for title, b in (("GO", 3), ("STOP", 3), ("STOP", 4)):
            self.state(ws, lambda m: m.get("learn") and title in m["learn"]["title"])
            r.press(b); time.sleep(0.1)
        self.state(ws, lambda m: m["learn"] is None)
        c = r.e.s["wheel"]
        self.assertEqual((c["go"], c["stop"], c["brake"]["full"], c["steer"]["left"]), (3, 4, -1, -.5))
        self.assertTrue(good_calibration(c))


class Parts(Base):
    def test_settings(self):
        p = os.path.join(TMP, "s.json")
        json.dump({"speed_limit": 100, "steer_gain": 8.0, "tuned": 2, "wheel": CAL, "wheel_name": "x"}, open(p, "w"))
        s = drive.load_settings(p)
        self.assertEqual((s["speed_limit"], s["steer_gain"], s["tuned"], s["wheel"]), (50, 1.75, 5, CAL))
        json.dump({"speed_limit": 100, "steer_gain": 8.0, "tuned": 5}, open(p, "w"))
        s = drive.load_settings(p)
        self.assertEqual((s["speed_limit"], s["steer_gain"]), (100, 8.0))      # kept as the driver left it
        json.dump({"steer_gain": 2.25, "steer_expo": 0.3, "steer_soften": 0.0, "tuned": 3}, open(p, "w"))      # settings saved by an older version
        s = drive.load_settings(p)
        self.assertEqual((s["steer_gain"], s["steer_expo"], s["steer_soften"], s["tuned"]), (1.75, 0.5, 0.45, 5))
        g = {"steer": CAL["steer"], "gas": {"axis": 1, "rest": 1.0, "full": -1.0}, "brake": {"axis": 2, "rest": 1.0, "full": 0.047}, "go": 1, "stop": 0}
        json.dump({"speed_limit": 100, "brake_limit": 35, "tuned": 4, "wheel": g, "wheel_name": "Logitech G920"}, open(p, "w"))
        s = drive.load_settings(p)
        self.assertEqual((s["speed_limit"], s["brake_limit"], s["wheel"]["brake"]["full"], short_pedals(s["wheel"])), (100, 50, -0.6, []))
        for junk in ("", "[]", '{"speed_limit":"a","steer_gain":null,"wheel":{"steer":1},"tuned":"x"}'):
            open(p, "w").write(junk)
            self.assertEqual(drive.load_settings(p)["speed_limit"], 50)
        self.assertEqual(short_pedals({"gas": {"rest": 1.0, "full": -1.0}, "brake": {"rest": 1.0, "full": 0.05}}), ["brake"])   # as once learned on a real G920

    def test_steering_feel(self):
        s = dict(drive.DEFAULTS)
        self.assertEqual(to_pulses(0, 1, 1, s)[1], 1500 - 250)
        self.assertEqual(to_pulses(1, 1, 0, s), (1850, 1750))                  # full lock when slow
        fast = to_pulses(1, 1, 0, s, 1.0)[0] - 1500
        self.assertTrue(185 <= fast <= 200, fast)                              # still turns well at top speed
        old = dict(s, steer_gain=2.25, steer_expo=0.3, steer_soften=0)
        small, was = to_pulses(0.1, 0, 0, s)[0] - 1500, to_pulses(0.1, 0, 0, old)[0] - 1500
        self.assertTrue(0 < small < was * 0.65, (small, was))                  # calmer near the middle
        line = [to_pulses(i / 100, 0, 0, s, 0.5)[0] for i in range(-100, 101)]
        self.assertEqual(line, sorted(line))                                   # more wheel is never less steering
        self.assertEqual([3000 - v for v in reversed(line)], line)             # the same left and right

    def test_lifting_off_does_not_jerk_the_steering(self):
        r = self.rig()
        r.drive()
        r.stick.a[0], r.stick.a[1] = 1.0, -1.0
        time.sleep(2.5)
        fast = r.e.pulse
        self.assertTrue(1700 < fast < 1850, fast)
        r.stick.a[1] = 1.0
        last, jump = r.e.pulse, 0
        t = time.perf_counter()
        while time.perf_counter() - t < 3:
            jump, last = max(jump, abs(r.e.pulse - last)), r.e.pulse
            time.sleep(0.01)
        self.assertTrue(last > fast + 15, (fast, last))
        self.assertLess(jump, 12)

    def test_gas_feel(self):
        for limit in (35, 50, 100):
            s = dict(drive.DEFAULTS, speed_limit=limit)
            line = [to_pulses(0, i / 100, 0, s)[1] for i in range(101)]
            self.assertEqual((line[0], line[100]), (1500, 1500 + 5 * limit))     # nothing without the pedal, everything at the floor
            self.assertEqual(line, sorted(line))
            self.assertTrue(line[1] >= 1560)                                     # no dead part
        r = self.rig()
        r.drive()
        r.stick.a[1] = 1.0
        time.sleep(0.6)
        r.e.set("speed_limit", 100)
        t = time.perf_counter()
        r.stick.a[1] = -1.0
        seen = []
        while time.perf_counter() - t < 1.2:
            seen.append((time.perf_counter() - t, r.e.speed))
            time.sleep(0.005)
        full = next(a for a, v in seen if v >= 1999)
        self.assertTrue(0.4 < full < 0.9, full)                                  # builds up like an engine
        self.assertLess(max(b[1] - a[1] for a, b in zip(seen, seen[1:]) if a[1] >= 1560), 60)
        r.stick.a[1] = 1.0
        time.sleep(0.03)
        self.assertEqual(r.e.speed, 1500)                                        # letting go is instant
        r.stick.a[1] = -1.0
        time.sleep(0.3)
        r.stick.a[2] = -1.0
        time.sleep(0.03)
        self.assertLess(r.e.speed, 1500)                                         # so is the brake

    def test_steady(self):
        h = Steady(3)
        self.assertEqual([h(v) for v in (1500, 1501, 1499, 1502, 1540, 1541, 1537)], [1500, 1500, 1500, 1500, 1540, 1540, 1537])
        self.assertEqual(h(1536, True), 1536)

    def test_logs(self):
        d = tempfile.mkdtemp()
        for i in range(34):
            journal.new_file("drive", d)
        self.assertEqual(len(glob.glob(d + "/drive-*.log")), 30)
        j = journal.Journal("drive", ("sEcReT",), d)
        t = time.perf_counter()
        for i in range(2000):
            j("line sEcReT")
        print("   one log line costs the loop %.1f us" % ((time.perf_counter() - t) / 2000 * 1e6))
        j.close()
        text = open(j.path).read()
        self.assertNotIn("sEcReT", text)
        self.assertEqual(text.count("[hidden]"), 2000)

    def test_summary_when_truck_never_came(self):
        r = self.rig()
        r.relay.truck_on = False
        time.sleep(0.2)
        r.e.t0 -= 60
        r.e.relay_time += 60
        r.e.link.last_status, r.e.truck_time = 0, 0
        r.e.link.all_delays.clear()
        r.key(pygame.K_ESCAPE)
        r.thread.join(8)
        text = open(r.e.log.path).read()
        self.assertIn("SUMMARY", text)
        self.assertIn("hotspot", text)
        self.assertNotIn(CFG["relay_key"], text)
        self.assertNotIn(CFG["drive_key"], text)


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
