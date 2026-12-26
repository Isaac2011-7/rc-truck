"""Tests esp32/truck.py on a PC. Run:  python tests/esp32/test_truck.py
Uses a strict pretend ESP32 and a pretend relay on 127.0.0.1 (port RC_PORT, default 8801)."""
import asyncio, hashlib, hmac, os, random, sys, threading, time, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fake_esp32 as fake
import v1_truck
import v1_link
from websockets.asyncio.server import serve

KEY = bytes.fromhex(fake.CFG["drive_key"])
PORT = int(os.environ.get("RC_PORT", "8801"))
fake.CFG["port"] = PORT
M = fake.load_main()
v1_truck.time = fake.mp_time


def cmd(nonce, seq, sent, go, steer=1500, speed=1500, key=KEY):
    body = "C,%s,%d,%d,%d,%d,%d" % (nonce, seq, sent & fake.MASK, go, steer, speed)
    return (body + "," + hmac.new(key, body.encode(), hashlib.sha256).hexdigest()[:16]).encode()


class Rig:
    """A Truck with a clock the test controls."""
    def __init__(self, t0=5000, offset=123456):
        self.ms, self.offset, self.seq, self.writes = t0, offset, 0, []
        self.t = M.Truck(lambda v: self.writes.append(("steer", v)), lambda v: self.writes.append(("speed", v)),
                         lambda: self.ms & fake.MASK)
        self.t.pc_changed("waiting for the PC")

    def speed(self):
        return [v for k, v in self.writes if k == "speed"][-1]

    def make(self, go, steer=1500, speed=1500, delay=50):
        self.seq += 1
        return cmd(self.t.nonce, self.seq, self.ms - delay + self.offset, go, steer, speed)

    def send(self, *a, **k):
        r = self.t.message(self.make(*a, **k))
        self.t.check()
        return r

    def run(self, ms, *a, **k):
        for _ in range(ms // 33):
            self.ms += 33
            self.send(*a, **k)

    def arm(self):
        self.run(700, 0)
        self.run(66, 1)
        assert self.t.armed, self.t.why
        self.run(66, 1, 1600, 1700)
        assert self.speed() == 1700
        return self


class Logic(unittest.TestCase):
    def test_go_needs_release_then_go(self):
        r = Rig()
        r.run(2000, 1, 1500, 1500)              # GO held from the start: never released
        self.assertFalse(r.t.armed)
        r.run(400, 0)
        r.run(33, 0, 1500, 1600)                # a pedal touched: the 500 ms starts again
        r.run(400, 0)
        r.send(1)
        self.assertFalse(r.t.armed)
        r.run(200, 0)
        r.send(1)
        self.assertTrue(r.t.armed)

    def test_no_gas_before_go(self):
        r = Rig()
        r.run(1000, 0, 1700, 1900)
        self.assertEqual({v for k, v in r.writes if k == "speed"}, {1500})
        self.assertIn(("steer", 1700), r.writes)

    def test_silence_stops_and_needs_go_again(self):
        r = Rig().arm()
        r.ms += 800
        r.t.check()
        self.assertTrue(r.t.armed)
        r.ms += 1
        r.t.check()
        self.assertEqual((r.t.armed, r.speed(), r.t.why), (False, 1500, "lost signal"))
        r.run(700, 1, 1500, 1500)               # still holding GO
        self.assertFalse(r.t.armed)
        r.arm()

    def test_late_stops(self):
        r = Rig().arm()
        r.ms += 33
        self.assertFalse(r.send(1, 1600, 1700, delay=1100))
        self.assertEqual((r.t.armed, r.speed(), r.t.why), (False, 1500, "ignoring PC: too late"))

    def test_stop_button(self):
        r = Rig().arm()
        r.send(0)
        self.assertEqual((r.t.armed, r.speed(), r.t.why), (False, 1500, "STOP pressed"))

    def test_refused(self):
        r = Rig().arm()
        good = r.make(1, 1600, 1700)
        self.assertTrue(r.t.message(good))
        before = list(r.writes)
        n, s = r.t.nonce, r.seq
        sent = r.ms + r.offset
        for bad in (good, cmd(n, s - 3, sent, 1, 1600, 1900), cmd("0" * 16, s + 9, sent, 1, 1500, 1900),
                    cmd(n, s + 9, sent, 1, 1500, 1900, key=b"x" * 32), cmd(n, s + 9, sent, 1, 1500, 2001),
                    cmd(n, s + 9, sent, 1, 999, 1500), good.replace(b",1700,", b",1900,"), b"C,", b"C", b"", b"\xff,\xff",
                    b"C,1,2,3", b"X" * 300):
            self.assertFalse(r.t.message(bad), bad)
            r.t.commands([bad, bad])
        self.assertEqual(r.writes, before)
        r.ms += 801                             # bad messages don't keep it alive
        r.t.check()
        self.assertFalse(r.t.armed)

    def test_text_or_bytes(self):
        r = Rig()
        self.assertTrue(r.t.message(r.make(0).decode()))

    def test_new_pc_window_other_clock(self):
        r = Rig().arm()
        old = [r.make(1, 1600, 1800) for _ in range(5)]
        r.t.pc_changed("waiting for the PC")
        self.assertEqual((r.t.armed, r.speed()), (False, 1500))
        for o in old:                           # commands from the old window can't be replayed
            self.assertFalse(r.t.message(o))
        r.offset, r.seq = -98765432, 0
        r.arm()

    def test_everything_late_recovers(self):
        r = Rig()
        r.run(500, 0)
        r.offset -= 5000                        # a new clock without a join message
        r.run(1200, 0)
        self.assertFalse(r.t.armed)
        r.run(500, 0)
        r.arm()

    def test_clock_wrap(self):
        for off in (0, 77, fake.MASK):
            r = Rig(t0=fake.MASK - 900, offset=off)
            r.arm()
            r.run(2000, 1, 1600, 1700)
            self.assertTrue(r.t.armed)
            r.ms += 801
            r.t.check()
            self.assertFalse(r.t.armed)

    def test_waiting_for_a_week(self):
        r = Rig()
        r.run(700, 0)
        for _ in range(9):                      # the 500 ms counter wraps after 6 days
            r.ms += 86400000
            r.t.last_ok = r.ms & fake.MASK
            r.offset -= 0
            r.t.best = None
            r.send(0)
        r.send(1)
        self.assertTrue(r.t.armed)

    def test_burst_uses_only_newest(self):
        r = Rig().arm()
        burst = []
        for i in range(20):                     # 700 ms of silence, then everything at once
            r.ms += 35
            burst.append(r.make(1, 1000 + i, 1600 + i))
        r.writes.clear()
        r.t.check()
        r.t.commands(burst)
        self.assertTrue(r.t.armed)
        self.assertEqual(r.writes, [("steer", 1019), ("speed", 1619)])
        self.assertFalse(r.t.message(burst[3]))

    def test_long_stall_then_burst(self):
        r = Rig().arm()
        burst = []
        for i in range(75):
            r.ms += 33
            burst.append(r.make(1, 1600, 1800))
            r.t.check()
        self.assertEqual((r.t.armed, r.speed()), (False, 1500))   # it stopped by itself
        r.writes.clear()
        r.t.commands(burst)
        r.run(1000, 1, 1600, 1800)
        self.assertEqual({v for k, v in r.writes if k == "speed"} - {1500}, set())   # and stays stopped
        r.arm()

    def test_late_burst_refused(self):
        r = Rig().arm()
        old = [r.make(1, 1600, 1800) for _ in range(30)]
        r.ms += 1200
        r.t.commands(old)
        self.assertEqual((r.t.armed, r.speed()), (False, 1500))

    def test_stop_inside_burst_counts(self):
        r = Rig().arm()
        r.t.commands([r.make(1, 1600, 1800), r.make(0), r.make(1, 1600, 1800), r.make(1, 1600, 1800)])
        self.assertEqual((r.t.armed, r.speed()), (False, 1500))

    def test_go_in_the_same_burst_as_its_release(self):
        r = Rig().arm()
        r.ms += 850
        r.t.check()                             # it stopped by itself: GO must be let go first
        self.assertFalse(r.t.go_released)
        r.t.commands([cmd(r.t.nonce, r.seq + 50, 1, 0, key=b"x" * 32), r.make(1)])    # a forged release doesn't count
        self.assertFalse(r.t.go_released)
        r.t.commands([r.make(0), r.make(0), r.make(1)])
        self.assertFalse(r.t.armed)             # the half second still counts
        r.run(700, 1)
        self.assertTrue(r.t.armed)

    def test_forged_stop_and_bad_newest(self):
        r = Rig().arm()
        n, sent = r.t.nonce, r.ms + r.offset
        good = r.make(1, 1600, 1750)
        r.t.commands([cmd(n, r.seq + 5, sent, 0, key=b"x"), good, b"C,garbage"])
        self.assertEqual((r.t.armed, r.speed()), (True, 1750))

    def test_pedal_inside_burst_restarts_wait(self):
        r = Rig()
        r.run(700, 0)
        r.t.commands([r.make(0, 1500, 1700), r.make(1), r.make(1)])
        self.assertFalse(r.t.armed)

    def test_wire_written_only_on_change(self):
        r = Rig().arm()
        r.writes.clear()
        r.run(1000, 1, 1600, 1700)
        self.assertEqual(r.writes, [])

    def test_timer_hits_in_the_middle_of_a_command(self):
        r = Rig().arm()
        t, real = r.t, r.t.set_speed

        def slow(v):                            # the safety timer fires while the wire is written
            real(v)
            if v == 1900:
                t.last_ok = (r.ms - 900) & fake.MASK
                t.check()
        t.set_speed = slow
        t.message(r.make(1, 1600, 1900))
        self.assertEqual((t.armed, r.speed()), (False, 1500))

    def test_same_decisions_as_v1(self):
        """200,000 random one-by-one messages: v1 and v2 must agree every time."""
        rnd, clock, drove = random.Random(4), [1000], 0
        for _ in range(40):
            w1, w2 = {}, {}
            a = v1_truck.Truck(lambda v: w1.__setitem__(1, v), lambda v: w1.__setitem__(2, v), lambda: clock[0] & fake.MASK)
            b = M.Truck(lambda v: w2.__setitem__(1, v), lambda v: w2.__setitem__(2, v), lambda: clock[0] & fake.MASK)
            b.nonce, b.nonce_b = a.nonce, a.nonce.encode()
            seq, go, speed = 0, 0, 1500
            for _ in range(5000):
                clock[0] += rnd.choice((5, 33, 33, 33, 33, 60)) if rnd.random() < .995 else rnd.choice((700, 850, 2500))
                a.check(), b.check()
                if rnd.random() < .02:
                    go = rnd.random() < .8
                if rnd.random() < .05:
                    speed = rnd.choice((1500, 1500, 1500, 1650, 1300))
                seq += 1
                m = cmd(a.nonce, seq if rnd.random() < .97 else rnd.randint(0, seq), clock[0] - (
                    rnd.randint(40, 120) if rnd.random() < .997 else 1500), go, rnd.randint(990, 2000), speed)
                if rnd.random() < .02:
                    m = m.replace(b"1", b"2", 1)
                self.assertEqual(a.message(m.decode()), b.message(m))
                self.assertEqual((a.armed, w1, a.why, a.last_seq, a.age() if hasattr(a, "age") else 0),
                                 (b.armed, w2, b.why, b.last_seq, 0))
                drove += a.armed
        self.assertGreater(drove, 20000)


class Frames(unittest.TestCase):
    def test_split_anywhere(self):
        msgs = [os.urandom(n).hex().encode() for n in (1, 30, 62, 63, 100, 200)] * 3
        raw = b"\x8a\x00\x89\x02hi"
        for m in msgs:
            raw += bytes([0x81]) + (bytes([len(m)]) if len(m) < 126 else b"\x7e" + len(m).to_bytes(2, "big")) + m
        for step in (1, 2, 3, 7, 64, 333, 600):
            ws, got, i = M.WebSocket(), [], 0
            while i < len(raw):
                part = raw[i:i + min(step, 1024 - ws.end)]
                i += len(part)
                ws.buf[ws.end:ws.end + len(part)] = part
                ws.end += len(part)
                ws.frames(got)
            self.assertEqual((got, ws.end, ws.pong, ws.pong_seen), (msgs, 0, b"hi", True))

    def test_bad_frames(self):
        for bad in (b"\x81\x7f", b"\x81\xfe\x01\x00", b"\x81\x7e\xff\xff", b"\x01\x05", b"\x88\x00"):
            ws = M.WebSocket()
            ws.buf[:len(bad)] = bad
            ws.end = len(bad)
            with self.assertRaises(OSError):
                ws.frames([])


class Relay:
    """Does what relay.js does, and can hold messages back like a bad phone network."""
    def __init__(self):
        self.ws, self.to_pc, self.to_car, self.held, self.hold, self.mute = {}, [], [], [], False, False
        self.joined = 0
        self.ready = threading.Event()
        threading.Thread(target=lambda: asyncio.run(self.main()), daemon=True).start()
        self.ready.wait(5)

    async def main(self):
        self.loop, self.end = asyncio.get_running_loop(), asyncio.Event()
        async with serve(self.client, "127.0.0.1", PORT, compression=None, ping_interval=None, close_timeout=.2):
            self.ready.set()
            await self.end.wait()

    async def pass_on(self, role, text):
        if role == "car" and self.mute:
            return
        if role == "car" and self.hold:
            return self.held.append(text)
        (self.to_pc if role == "pc" else self.to_car).append((time.monotonic(), text))
        if role in self.ws:
            try:
                await self.ws[role].send(text)
            except Exception:
                pass

    async def client(self, ws):
        role = ws.request.path[1:]
        assert ws.request.headers["X-Relay-Key"] == fake.CFG["relay_key"]
        other = "car" if role == "pc" else "pc"
        old, self.ws[role] = self.ws.get(role), ws
        self.joined += role == "car"
        if old:
            await old.close(4000, "replaced")
        await self.pass_on(other, "J," + role)
        try:
            async for m in ws:
                assert isinstance(m, str) and len(m) <= 300
                await self.pass_on(other, m)
        except Exception:
            pass
        if self.ws.get(role) is ws:
            del self.ws[role]
            await self.pass_on(other, "L," + role)

    def do(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(5)

    def release(self):
        async def go():
            self.hold, held, self.held = False, self.held, []
            for t in held:
                await self.pass_on("car", t)
        self.do(go())

    def close(self):
        self.loop.call_soon_threadsafe(self.end.set)


def until(f, s=8):
    end = time.monotonic() + s
    while time.monotonic() < end:
        if f():
            return True
        time.sleep(.005)
    return False


class Whole(unittest.TestCase):
    """The whole program against the pretend board and relay, driven by the v1 PC program."""
    tls = False

    def setUp(self):
        self.b = fake.board = fake.Board()
        self.b.fail_optional = getattr(self, "fail_optional", False)
        M.CFG["tls"] = self.tls
        M.WebSocket.addr = None
        self.relay = Relay()
        self.loop = asyncio.SelectorEventLoop()

        def run():
            try:
                self.loop.run_until_complete(M.main())
            except (asyncio.CancelledError, RuntimeError):
                pass
        self.th = threading.Thread(target=run, daemon=True)
        self.th.start()
        self.link = None

    def tearDown(self):
        if self.link:
            self.link.close()
        fake.Socket.stuck = False

        def end():
            for t in asyncio.all_tasks(self.loop):
                t.cancel()
        self.loop.call_soon_threadsafe(end)
        self.th.join(3)
        for t in self.b.timers:
            t.stopped = True
        self.relay.close()
        time.sleep(.1)

    def drive(self, speed=1700):
        self.link = v1_link.Link(dict(fake.CFG))
        self.link.start()
        self.gas = 1500
        self.steer = 1500
        self.feeding = True

        def feed():
            while self.link and self.feeding:
                self.link.update(self.steer, self.gas)
                time.sleep(.01)
        threading.Thread(target=feed, daemon=True).start()
        self.assertTrue(until(lambda: self.link.truck_online()))
        self.go(speed)

    def go(self, speed=1700):
        self.gas = 1500
        time.sleep(.7)
        self.link.go()
        self.assertTrue(until(lambda: self.link.armed, 2), self.link.why)
        self.gas = speed
        self.assertTrue(until(lambda: self.b.wires[26] == speed, 1))

    def stopped_within(self, s):
        t = time.monotonic()
        self.assertTrue(until(lambda: self.b.wires[26] == 1500, s + 1))
        took = time.monotonic() - t
        self.assertLess(took, s)
        return took

    def test_drive_delay_and_status(self):
        self.drive()
        self.assertEqual(self.b.log[0][1:], (26, 1500))
        self.assertEqual(self.b.log[1][1:], (25, 1500))
        self.assertEqual(self.b.wifi.pm, None if self.b.fail_optional else 0)
        self.assertEqual(self.b.nodelay, 0 if self.b.fail_optional else 1)
        time.sleep(1)
        n = len([1 for t, m in self.relay.to_pc if m[0] == "S" and t > time.monotonic() - 1])
        self.assertTrue(6 <= n <= 12, n)
        self.assertLess(self.link.delay_ms, 60)
        info = [m for _, m in self.relay.to_pc if m[0] == "I"][-1].split(",")
        self.assertEqual((len(info), info[1], info[2], info[3]), (6, self.link.nonce, "2.1", "power-on"))
        self.assertTrue(self.link.armed)
        self.link.stop()
        self.stopped_within(.3)
        self.link.close()                       # the PC leaves
        self.assertTrue(until(lambda: self.link and any(m == "L,pc" for _, m in self.relay.to_car)))

    def test_short_stall_keeps_driving(self):
        self.drive()
        self.relay.hold = True
        time.sleep(.55)
        self.steer = 1800
        time.sleep(.05)
        t = time.monotonic()
        mark = len(self.b.log)
        self.relay.release()
        self.assertTrue(until(lambda: self.b.wires[25] == 1800, 1))
        self.assertLess(time.monotonic() - t, .1)
        time.sleep(.3)
        self.assertTrue(self.link.armed)
        self.assertEqual({w for _, p, w in self.b.log[mark:] if p == 26}, set())

    def test_long_stall_stops_then_recovers(self):
        self.drive()
        self.relay.hold = True
        took = self.stopped_within(.95)
        self.assertGreater(took, .6)
        time.sleep(2.5 - took)
        mark = len(self.b.log)
        self.relay.release()
        time.sleep(.6)
        self.assertEqual({w for _, p, w in self.b.log[mark:] if p == 26} - {1500}, set())
        self.assertEqual(self.relay.joined, 1)   # it did not need to reconnect
        self.go()

    def test_pc_vanishes_and_new_window(self):
        self.drive()
        old = [m for _, m in self.relay.to_car if m[0] == "C"][-20:]
        self.feeding = False
        self.link._quit = True
        self.stopped_within(.5)
        self.link = None
        v1_link.CLOCK_OFFSET_MS = -7654321
        try:
            self.drive()                        # a new window, another clock, counting from zero
        finally:
            v1_link.CLOCK_OFFSET_MS = 0
        for m in old:                           # a replay does nothing
            self.relay.do(self.relay.pass_on("car", m.replace("1700", "1700")))
        time.sleep(.2)
        self.assertTrue(self.link.armed)

    def test_relay_lost(self):
        self.drive()
        self.relay.do(self.relay.ws["car"].close())
        self.stopped_within(.3)
        t = time.monotonic()
        self.assertTrue(until(lambda: self.relay.joined == 2, 3))
        print("  back on the relay after %d ms" % ((time.monotonic() - t) * 1000))
        self.go()

    def test_wifi_lost(self):
        self.drive()
        self.b.wifi.up = False
        self.stopped_within(.3)
        kicks = self.b.wifi.disconnects
        time.sleep(.8)
        self.b.wifi.up = True                   # the chip rejoined by itself
        self.assertTrue(until(lambda: self.relay.joined == 2, 2))
        self.assertEqual(self.b.wifi.disconnects, kicks)
        self.go()

    def test_silent_relay_reconnects(self):
        self.drive()
        self.relay.mute = True                  # half-open: nothing arrives, nothing closes
        self.relay.loop.call_soon_threadsafe(self.relay.ws["car"].transport.pause_reading)
        self.stopped_within(.95)
        t = time.monotonic()
        self.assertTrue(until(lambda: self.relay.joined == 2, 8))
        self.assertLess(time.monotonic() - t, 6)

    def test_quiet_relay_is_kept(self):
        self.assertTrue(until(lambda: self.relay.joined == 1))
        time.sleep(6.5)                         # no PC: pings keep it alive
        self.assertEqual(self.relay.joined, 1)

    def test_stuck_sending_does_not_delay_commands(self):
        self.drive()
        fake.Socket.stuck = True
        time.sleep(.3)
        self.steer = 1900
        t = time.monotonic()
        self.assertTrue(until(lambda: self.b.wires[25] == 1900, 1))
        self.assertLess(time.monotonic() - t, .15)
        fake.Socket.stuck = False
        time.sleep(.3)
        self.assertTrue(self.link.armed)

    def test_stuck_network_loop(self):
        self.drive()
        self.loop.call_soon_threadsafe(time.sleep, 2)     # the network code freezes
        took = self.stopped_within(.95)
        print("  frozen network code: neutral after %d ms" % (took * 1000))
        self.assertGreater(took, .6)

    def test_second_window_takes_over(self):
        self.drive()
        first, self.link = self.link, None
        first._quit = False
        second = v1_link.Link(dict(fake.CFG))
        second.start()
        self.stopped_within(1)
        first._quit = second._quit = True


class WholeTls(Whole):
    """Same, through the pretend TLS socket, which has no setsockopt."""
    tls = True
    for _n in [n for n in dir(Whole) if n.startswith("test_") and n not in ("test_drive_delay_and_status", "test_relay_lost")]:
        locals()[_n] = None


class WholeOld(Whole):
    """Same, when every optional chip feature is refused."""
    fail_optional = True
    for _n in [n for n in dir(Whole) if n.startswith("test_") and n != "test_drive_delay_and_status"]:
        locals()[_n] = None


class Boot(unittest.TestCase):
    def test_causes(self):
        b = fake.board = fake.Board()
        for cause, raw, word in ((1, 1, "power-on"), (1, 3, "brownout"), (1, 15, "brownout"), (3, 3, "watchdog"),
                                 (2, 3, "reset"), (5, 1, "soft-reset"), (4, 5, "deep-sleep"), (0, 1, "unknown")):
            b.cause, b.raw_cause = cause, raw
            n = b.nvs.get("boots", 0)
            self.assertEqual(M.boot_info(), (word, n + 1))
        b.fail_optional = True
        self.assertEqual(M.boot_info(), ("unknown", 0))


class Start(unittest.TestCase):
    def go(self, error):
        """run() with a program that ends in this error. What did the wires and the board do?"""
        pins, resets, old = (fake.PWM(fake.Pin(26), 50, duty_u16=6553), fake.PWM(fake.Pin(25), 50, duty_u16=6553)), [], (M.asyncio, M.main, M.machine)
        def crash(_):
            raise error
        M.asyncio, M.main = type("A", (), {"run": staticmethod(crash)}), lambda: None
        M.machine = type("B", (), {"WDT": fake.WDT, "reset": staticmethod(lambda: resets.append(1))})
        try:
            M.run(pins)
        finally:
            M.asyncio, M.main, M.machine = old
            self.assertEqual((fake.board.wires[25], fake.board.wires[26]), (1500, 1500))
            self.resets = len(resets)

    def test_crash_goes_neutral_and_starts_again(self):
        self.go(OSError(5))
        self.assertEqual(self.resets, 1)

    def test_check_takes_over(self):
        with self.assertRaises(KeyboardInterrupt):
            self.go(KeyboardInterrupt())
        self.assertEqual(self.resets, 0)

    def test_starter_is_small_and_neutral_first(self):
        s = open(os.path.join(os.path.dirname(fake.MAIN), "main.py")).read()
        self.assertTrue(len(s) < 800 and s.index("1500 * 65535") < s.index("import truck"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
