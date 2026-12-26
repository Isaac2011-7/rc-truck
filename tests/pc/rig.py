"""Fake relay, fake truck (runs the real ESP32 logic), fake wheel and a slow-network simulator for the PC tests."""
import asyncio, ctypes, http, inspect, json, os, random, sys, threading, time, types
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "pc"))
import websockets

CFG = {"port": 8822, "tls": False, "host": "127.0.0.1", "relay_key": "ab" * 24, "drive_key": "cd" * 32}


def truck_module(path):
    """Loads esp32 code on a PC: gives it MicroPython's clock and a fake config file."""
    import io
    time.ticks_ms = lambda: int(time.perf_counter() * 1000)
    time.ticks_diff = lambda a, b: a - b
    time.ticks_add = lambda a, b: a + b
    if "machine" not in sys.modules:
        any_ = types.SimpleNamespace
        sys.modules["machine"] = sys.modules["network"] = types.ModuleType("fake")
        sys.modules["fake_esp32"] = any_(machine=any_(), network=any_())
    m = types.ModuleType("truck_under_test")
    m.__file__ = path
    m.open = lambda *a, **k: io.StringIO(json.dumps(dict(CFG, wifi_name="x", wifi_password="y")))
    exec(compile(open(path, encoding="utf-8").read(), path, "exec"), m.__dict__)
    return m


class Relay:
    """Like relay.js, with the truck inside it. All times are time.perf_counter()."""
    def __init__(self, port, version=1, truck_file=None, one_way=None):
        self.port, self.version, self.one_way = port, version, one_way or (lambda: 0.0)
        self.mod = truck_module(truck_file or os.path.join(HERE, "v1_truck.py"))
        self.truck_on, self.pc, self.wire, self.out = True, None, [], []
        self.speed_out = 1500
        self.truck = self.mod.Truck(lambda us: None, self._speed)
        self.truck.wdt = lambda: None
        self.stall_until, self.key, self.pcs, self.status_on = 0.0, CFG["relay_key"], 0, True
        self.loop, self.ready = None, threading.Event()
        self.thread = threading.Thread(target=lambda: asyncio.run(self._main()), daemon=True)
        self.thread.start()
        self.ready.wait(5)

    def _speed(self, us):
        self.speed_out = us
        self.out.append((time.perf_counter(), us))

    def _later(self, last):
        t = max(time.perf_counter() + self.one_way(), self.stall_until, last[0] + 1e-4)
        last[0] = t
        return t

    async def _main(self):
        self.loop, self.stop_ev = asyncio.get_running_loop(), asyncio.Event()
        self.loop.time = time.perf_counter            # exact timers, so messages keep their order
        self.loop._clock_resolution = 1e-5
        ctypes.WinDLL("winmm").timeBeginPeriod(1)
        up, down = [0.0], [0.0]

        def changed(why):
            f = self.truck.pc_changed
            f(why) if inspect.signature(f).parameters else f()

        def to_truck(text):
            if not self.truck_on:
                return
            if text.startswith("C,"):
                self.truck.rx += 1
                self.truck.message(text)
            elif text.startswith("L,"):
                self.truck.stop("PC left")
                changed("PC left")
            else:
                changed("PC joined")

        def check(conn, req):
            if req.headers.get("X-Relay-Key") != self.key:
                return conn.respond(http.HTTPStatus.FORBIDDEN, "Wrong key\n")

        async def pc(ws):
            old, self.pc = self.pc, ws
            self.pcs += 1
            if old:
                await old.close(4000, "replaced")
            to_truck("J,pc")
            try:
                async for text in ws:
                    if text.startswith("C,"):
                        f = text.split(",")
                        self.wire.append((time.perf_counter(), int(f[2]), int(f[4]), int(f[5]), int(f[6])))
                    self.loop.call_at(self._later(up), to_truck, text)
            except websockets.ConnectionClosed:
                pass
            if self.pc is ws:
                self.pc = None
                to_truck("L,pc")

        async def send(text):
            if self.pc:
                try:
                    await self.pc.send(text)
                except websockets.ConnectionClosed:
                    pass

        async def status():
            n = 0
            while True:
                await asyncio.sleep(0.2)
                t = self.truck
                if self.truck_on and self.status_on:
                    msgs = ["S,%s,%d,%d,%d,%s,%d,%d" % (t.nonce, t.last_seq, t.age(), t.armed, t.why, -44, t.rx)]
                    if self.version == 2 and n % 10 == 0:
                        msgs += ["I,%s,2.0,power,7,81000" % t.nonce, "Z,unknown,stuff", "I,bad", "S,too,short"]
                    n += 1
                    for m in msgs:
                        self.loop.call_at(self._later(down), lambda m=m: asyncio.ensure_future(send(m)))

        async def watchdog():
            while True:
                await asyncio.sleep(0.02)
                self.truck.check()
        self.send = send
        tasks = [asyncio.create_task(status()), asyncio.create_task(watchdog())]
        async with websockets.serve(pc, "127.0.0.1", self.port, process_request=check, ping_interval=None, compression=None):
            self.ready.set()
            await self.stop_ev.wait()
        for t in tasks:
            t.cancel()

    def tell_pc(self, text):
        asyncio.run_coroutine_threadsafe(self.send(text), self.loop).result(2)

    def drop_pc(self):
        async def f():
            if self.pc:
                self.pc.transport.abort()
        asyncio.run_coroutine_threadsafe(f(), self.loop).result(2)

    def close(self):
        self.loop.call_soon_threadsafe(self.stop_ev.set)
        self.thread.join(3)


class Stick:
    """A G920 on paper: axes 0 wheel, 1 gas, 2 brake."""
    def __init__(self, axes=None):
        self.a, self.fn, self.gone = axes or [0.0, 1.0, 1.0], None, False
    def get_axis(self, i):
        return self.fn(time.perf_counter()) if i == 0 and self.fn else self.a[i]
    def get_name(self): return "Logitech G HUB G920 Driving Force Racing Wheel USB"
    def get_numaxes(self): return len(self.a)
    def get_instance_id(self): return 0


CAL = {"steer": {"axis": 0, "rest": 0.0, "left": -1.0, "right": 1.0}, "gas": {"axis": 1, "rest": 1.0, "full": -1.0},
       "brake": {"axis": 2, "rest": 1.0, "full": -1.0}, "go": 1, "stop": 0}
