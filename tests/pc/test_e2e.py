"""End to end: the real esp32/main.py on the pretend board <-> a relay <-> the real pc/drive.py in its own process.
Run: python tests/pc/test_e2e.py      RC_PORT picks the ports. RC_REAL_RELAY=port uses a running "wrangler dev" instead of the pretend relay."""
import asyncio, os, random, subprocess, sys, tempfile, threading, time, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("RC_PORT") or 8861)
REAL = int(os.environ.get("RC_REAL_RELAY") or 0)
KEYS = {"host": "127.0.0.1", "port": REAL or PORT + 1, "tls": False, "relay_key": "fake-relay-key", "drive_key": "22" * 32}


def pc():
    """The child process: the real engine with a wheel that does what the test types."""
    import json
    tmp = tempfile.mkdtemp()
    os.environ.update(SDL_VIDEODRIVER="dummy", RC_NO_BROWSER="1", RC_LOGS=tmp, RC_SETTINGS=os.path.join(tmp, "s.json"))
    from rig import CAL, Stick
    import pygame, drive
    json.dump({"tuned": 3, "wheel": CAL, "wheel_name": Stick().get_name()}, open(drive.SETTINGS, "w"))
    e, stick = drive.Engine(KEYS, port=PORT, dashboard=False, single=False), Stick()
    e.find_stick = lambda: None if stick.gone else stick
    ev, freeze, tick, said = pygame.event, [0], e.tick, [None]

    def do(line):
        w, *a = line.split()
        if w == "gas": stick.a[1] = 1 - 2 * float(a[0])
        elif w == "brake": stick.a[2] = 1 - 2 * float(a[0])
        elif w == "button": ev.post(ev.Event(pygame.JOYBUTTONDOWN, button=int(a[0]), instance_id=0))
        elif w == "key": ev.post(ev.Event(pygame.KEYDOWN, key=getattr(pygame, a[0])))
        elif w == "click": ev.post(ev.Event(pygame.MOUSEBUTTONDOWN, button=1, pos=(60, 150)))
        elif w == "freeze": freeze[0] = float(a[0])
        elif w == "unplug":
            stick.gone = True
            ev.post(ev.Event(pygame.JOYDEVICEREMOVED, instance_id=0))
        elif w == "plug": stick.gone = False
    threading.Thread(target=lambda: [do(x) for x in sys.stdin], daemon=True).start()

    def slow():
        if freeze[0]:
            f, freeze[0] = freeze[0], 0
            time.sleep(f)
        tick()
        k = e.link
        now = "%d %d %d %d %s | %s | %s" % (k.truck_online(), k.armed, k.want_go, bool(e.wheel), k.why, k.pc_why, e.note)
        if now != said[0]:
            said[0] = now
            print(now, flush=True)
    e.tick = slow
    e.run()


if sys.argv[1:] == ["pc"]:
    pc()
    os._exit(0)

sys.path.insert(0, os.path.join(HERE, "..", "esp32"))
import fake_esp32 as fake
from websockets.asyncio.server import serve
fake.CFG.update(KEYS)
M = fake.load_main()


def until(f, s=8):
    end = time.monotonic() + s
    while time.monotonic() < end:
        if f():
            return True
        time.sleep(.003)
    return False


class Relay:
    """Like relay.js, with a delay each way that keeps the order."""
    def __init__(self, delay=lambda: 0.0):
        self.delay, self.stall, self.ws, self.cars = delay, 0.0, {}, 0
        self.ready = threading.Event()
        self.th = threading.Thread(target=lambda: asyncio.run(self.main()), daemon=True)
        self.th.start()
        assert self.ready.wait(5)

    async def main(self):
        self.loop, self.end = asyncio.get_running_loop(), asyncio.Event()
        async with serve(self.client, "127.0.0.1", KEYS["port"], compression=None, ping_interval=None, close_timeout=.1):
            self.ready.set()
            await self.end.wait()

    async def pump(self, ws, q):
        while True:
            at, text = await q.get()
            await asyncio.sleep(max(0, max(at, self.stall) - time.monotonic()))
            try:
                await ws.send(text)
            except Exception:
                return

    def to(self, role, text):
        if role in self.ws:
            self.ws[role][1].put_nowait((time.monotonic() + self.delay(), text))

    async def client(self, ws):
        role = ws.request.path[1:]
        other = {"pc": "car", "car": "pc"}[role]
        old, me = self.ws.get(role), (ws, asyncio.Queue())
        self.ws[role] = me
        self.cars += role == "car"
        pump = asyncio.create_task(self.pump(*me))
        if old:
            asyncio.ensure_future(old[0].close(4000, "replaced"))
        self.to(other, "J," + role)
        try:
            async for m in ws:
                if self.ws.get(role) is me:
                    self.to(other, m)
        except Exception:
            pass
        pump.cancel()
        if self.ws.get(role) is me:
            del self.ws[role]
            self.to(other, "L," + role)

    def inject(self, role, text):
        self.loop.call_soon_threadsafe(self.to, role, text)

    def close(self):
        self.loop.call_soon_threadsafe(self.end.set)
        self.th.join(3)


class Truck:
    def __init__(self):
        self.b = fake.board = fake.Board()
        M.WebSocket.addr = None
        self.loop = asyncio.SelectorEventLoop()
        self.th = threading.Thread(target=self.go, daemon=True)
        self.th.start()

    def go(self):
        try:
            self.loop.run_until_complete(M.main())
        except (asyncio.CancelledError, RuntimeError):
            pass

    def speed(self):
        return self.b.wires.get(26, 1500)

    def off(self):
        """Power gone."""
        for t in self.b.timers:
            t.stopped = True
        self.loop.call_soon_threadsafe(lambda: [t.cancel() for t in asyncio.all_tasks(self.loop)])
        self.th.join(3)


class PC:
    def __init__(self):
        self.said, self.history = "0 0 0 0 | | ", []
        self.p = subprocess.Popen([sys.executable, os.path.abspath(__file__), "pc"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  text=True, bufsize=1, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.p.stdout:
            if line[:1] in "01" and line.count("|") >= 2:
                self.said = line.strip()
                self.history.append(self.said)

    def do(self, line):
        self.p.stdin.write(line + "\n")

    def flag(self, i):
        return self.said.split()[i] == "1"

    def ready(self, s=15):
        assert until(lambda: self.flag(0) and self.flag(3), s), self.said

    def kill(self):
        self.p.kill()
        self.p.wait(5)


class EndToEnd(unittest.TestCase):
    def setUp(self):
        self.relay = self.truck = self.pc = None
        self.pcs = []
        if not REAL:
            self.relay = Relay()

    def tearDown(self):
        for p in self.pcs:
            p.kill()
        if self.truck:
            self.truck.off()
        if self.relay:
            self.relay.close()

    def new_pc(self):
        self.pc = PC()
        self.pcs.append(self.pc)
        return self.pc

    def start(self):
        self.truck = Truck()
        self.new_pc().ready()
        time.sleep(.7)

    def drive(self):
        self.pc.do("gas 0")
        self.pc.do("brake 0")
        time.sleep(.6)
        self.pc.do("button 1")
        self.assertTrue(until(lambda: self.pc.flag(1), 3), self.pc.history[-5:])
        self.pc.do("gas 1")
        self.assertTrue(until(lambda: self.truck.speed() == 1750, 1.5), self.pc.history[-5:])

    def stops(self, limit):
        t = time.monotonic()
        self.assertTrue(until(lambda: self.truck.speed() == 1500, limit), self.pc.said)
        return round((time.monotonic() - t) * 1000)

    def stays(self, s=.6):
        """Gas is still down: nothing may move without a new GO."""
        n = len(self.truck.b.log)
        time.sleep(s)
        self.assertEqual({v for _, p, v in self.truck.b.log[n:] if p == 26} - {1500}, set())
        self.assertEqual(self.truck.speed(), 1500)

    def test_join_orders(self):
        self.truck = Truck()
        time.sleep(1)
        self.new_pc().ready()
        self.drive()
        self.pc.kill()
        self.stops(1)
        self.truck.off()
        self.truck = None
        self.new_pc()
        time.sleep(2)
        self.truck = Truck()
        self.pc.ready()
        self.drive()

    def test_every_stop(self):
        self.start()
        for how in ("button 0", "key K_SPACE", "key K_q", "click", "freeze 1", "unplug"):
            self.drive()
            self.pc.do(how)
            print("   %-12s neutral after %d ms" % (how, self.stops(1)))
            self.stays(1.2 if how == "freeze 1" else .6)
        self.pc.do("plug")
        self.assertTrue(until(lambda: self.pc.flag(3), 3))
        self.stays()
        self.drive()
        self.pc.do("brake 0.5")
        self.assertTrue(until(lambda: self.truck.speed() < 1500, .5))
        self.pc.do("key K_ESCAPE")
        print("   closing      neutral after %d ms" % self.stops(1))

    def test_kill_pc_and_restart(self):
        self.start()
        self.drive()
        self.pc.kill()
        print("   PC killed: neutral after %d ms" % self.stops(1))
        self.new_pc()
        self.pc.do("gas 1")
        self.pc.ready()
        self.stays()
        self.drive()

    def test_second_pc(self):
        self.start()
        self.drive()
        first = self.pc
        self.new_pc().ready()
        self.stops(.1)
        first.do("gas 1")
        self.stays()
        self.drive()
        self.assertFalse(first.flag(2))

    def test_truck_restart(self):
        self.start()
        self.drive()
        self.truck.off()
        time.sleep(.3)
        self.truck = Truck()
        self.assertTrue(until(lambda: not self.pc.flag(2), 3))
        time.sleep(1)
        self.pc.ready()
        self.stays()
        self.drive()

    @unittest.skipIf(REAL, "needs the pretend relay")
    def test_relay_killed(self):
        self.start()
        self.drive()
        self.relay.close()
        print("   relay killed: neutral after %d ms" % self.stops(1))
        time.sleep(1.5)
        self.relay = Relay()
        self.pc.ready()
        self.stays()
        self.drive()

    @unittest.skipIf(REAL, "needs the pretend relay")
    def test_stall(self):
        self.start()
        self.drive()
        self.relay.stall = time.monotonic() + 2.5
        took = self.stops(1.1)
        self.stays(2.6)
        self.assertEqual(self.relay.cars, 1)
        print("   2.5 s stall: neutral after %d ms, stayed there" % took)
        self.drive()

    @unittest.skipIf(REAL, "needs the pretend relay")
    def test_relay_lies(self):
        self.start()
        self.drive()
        for who, text in (("car", "J,pc"), ("car", "L,pc"), ("pc", "L,car")):
            self.relay.inject(who, text)
            self.stops(1)
            self.stays()
            self.drive()
        for who, text in (("pc", "J,car"), ("car", "x"), ("car", "C,1,2,3"), ("pc", "S,a,b"), ("pc", "S," + "0" * 16 + ",1,1,x,,")):
            self.relay.inject(who, text)
        time.sleep(.5)
        self.assertEqual(self.truck.speed(), 1750)

    def test_100_go_stop(self):
        rnd = random.Random(7)
        if self.relay:
            self.relay.delay = lambda: rnd.uniform(.02, .15)
        self.start()
        lost, waits, gas = [], [], []
        for i in range(100):
            if i % 4:                            # let go of the pedals, then GO. Every fourth time GO comes right after STOP
                self.pc.do("gas 0")
                time.sleep(rnd.uniform(.05, .7))
                self.pc.do("gas 0")
            t = time.monotonic()
            self.pc.do("button 1")
            time.sleep(.02)
            if not until(lambda: self.pc.flag(1) and self.pc.flag(2), 3):
                lost.append((i, self.pc.history[-4:]))
                continue
            waits.append((time.monotonic() - t) * 1000)
            if i % 4 != 3:
                self.pc.do("gas 1")
                if not until(lambda: self.truck.speed() == 1750, 1):
                    gas.append(i)
            self.pc.do("button 0")
            if i % 4 != 3:
                self.stops(.6)
        print("   100 GO presses: %d lost %s, gas missing %s, GO to driving: middle %d ms, longest %d ms" % (
            len(lost), lost[:3], gas, sorted(waits)[len(waits) // 2], max(waits)))
        self.assertEqual((lost, gas), ([], []))

    def test_gas_right_after_go(self):
        """v1's worst case: the pedal goes down before the truck has answered the GO."""
        if self.relay:
            self.relay.delay = lambda: .12
        self.start()
        for _ in range(8):
            self.pc.do("gas 0")
            time.sleep(.7)
            self.pc.do("button 1")
            time.sleep(.01)
            self.pc.do("gas 1")
            self.assertTrue(until(lambda: self.truck.speed() == 1750, 1.5), self.pc.history[-5:])
            self.pc.do("button 0")
            self.stops(.6)


if __name__ == "__main__":
    unittest.main(verbosity=2, warnings="ignore")
