"""Talks to the truck through the relay. Used by drive.py, setup.py and check.py.

A command is always made from the newest wheel position at the moment it is sent.
It goes out at once when something changes (at most 50 a second), and 25 times a
second when nothing changes. If the internet is clogged, commands are skipped, never queued."""
import asyncio, collections, hashlib, hmac, socket, threading, time
import websockets
from fast import boost_thread

NEUTRAL = 1500
KEEP_ALIVE = 1 / 25      # seconds between commands when nothing changes
MIN_GAP = 1 / 50         # fastest repeat while the wheel is moving
URGENT_GAP = 0.004       # stop, go and brake don't wait for MIN_GAP
QUIET_KEEP, QUIET_GAP = 1 / 10, 1 / 20   # truck silent: send less, so less piles up on the way
FROZEN_S = 0.3           # the driving loop must report at least this often
TOO_SLOW_MS = 1200       # round trip longer than this = stop
SILENT_S = 1.5           # nothing heard from the truck for this long = stop
KERNEL_BUFFER = 1500     # bytes Windows may hold for us: about ten commands

now_s = time.perf_counter             # time.monotonic only moves every 15 ms on Windows with Python 3.12
_wall0 = time.time() - now_s()        # so a Windows clock correction can't make commands look late


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def sign(key, body):
    return hmac.new(key, body.encode(), hashlib.sha256).hexdigest()[:16]


CLOCK_OFFSET_MS = 0      # only changed by the tests


def backlog(ws):
    """Bytes still waiting in this program, including the part under the encryption."""
    t = ws.transport
    n = t.get_write_buffer_size()
    inner = getattr(getattr(t, "_ssl_protocol", None), "_transport", None)
    return n + (inner.get_write_buffer_size() if inner else 0)


class Link:
    def __init__(self, cfg, ssl_context=None, log=None):
        self.cfg, self.ssl = cfg, ssl_context
        self.log = log or (lambda line: None)
        self.drive_key = bytes.fromhex(cfg["drive_key"])
        self.inputs = (NEUTRAL, NEUTRAL, 0.0)     # steer, speed, when: always replaced as one piece
        self.want_go = False
        self._go_since, self._go_seq = 0.0, 0
        self.started = False                      # the truck answered this GO. Only then may the gas count
        self.relay_ok = False
        self.relay_seen = False
        self.error = "connecting"
        self.replaced = False                     # another PC took over: wait until the driver takes it back
        self.nonce = None
        self.armed = False
        self.why = ""                             # the truck's words
        self.pc_why = ""                          # why this PC stopped it
        self.rssi = 0
        self.rx = -1
        self.info = None                          # version, reset cause, boot count, free memory
        self.boots = 0
        self.last_status = 0.0
        self.delay_ms = None
        self.delays = collections.deque(maxlen=150)      # about the last 30 seconds
        self.all_delays = collections.deque(maxlen=100000)
        self.sent_count = self.skipped = 0
        self._slow = 0
        self._seq = 0
        self._sent = collections.OrderedDict()
        self._last = None                         # what the last command said
        self._dirty = self._urgent = False
        self._loop = self._wake = self._ws = None
        self.on_remote = None                     # a helper's phone remote: called with its message, or None when it left
        self._quit = False
        self.thread = threading.Thread(target=self._main, daemon=True, name="link")

    # ---- used by the driving loop ----
    def start(self):
        self.thread.start()

    def truck_online(self):
        return self.relay_ok and self.last_status > 0 and now_s() - self.last_status < SILENT_S

    @property
    def steer(self):
        return self.inputs[0]

    @property
    def speed(self):
        return self.inputs[1]

    def update(self, steer, speed):
        self.inputs = (steer, speed, now_s())
        self._nudge()

    def go(self):
        self.pc_why = ""
        self.started = False
        self._go_since, self._go_seq = now_s(), self._seq + 1
        self.want_go = True
        self._nudge()

    def stop(self, why=""):
        if self.want_go and why:
            self.pc_why = why
        self.want_go = False
        self.inputs = (self.inputs[0], NEUTRAL, self.inputs[2])
        self._nudge()

    def take_back(self):
        self.replaced = False
        self._poke()

    def tell(self, text):
        """A message for the phone remote. Never gets in the way of a command."""
        loop, ws = self._loop, self._ws
        if loop and ws:
            try:
                loop.call_soon_threadsafe(self._tell, ws, text)
            except RuntimeError:
                pass

    def _tell(self, ws, text):
        async def send():
            try:
                await ws.send(text)
            except Exception:
                pass
        if backlog(ws) == 0:
            asyncio.ensure_future(send())

    def close(self):
        self.stop()
        if self.thread.is_alive():
            time.sleep(0.15)          # let a few "stopped" commands go out
            self._quit = True
            self._poke()
            self.thread.join(3)

    def delay_stats(self, everything=False):
        """(median, 95th percentile) in ms, or (None, None)"""
        d = sorted(list(self.all_delays if everything else self.delays))
        return (d[len(d) // 2], d[min(len(d) - 1, int(len(d) * 0.95))]) if d else (None, None)

    # ---- when to send ----
    def _content(self):
        steer, speed, _ = self.inputs
        go = self.want_go
        # Gas before the truck has started would make it refuse the GO.
        return clamp(int(steer), 1000, 2000), clamp(int(speed), 1000, 2000) if go and self.started else NEUTRAL, go

    def _nudge(self):
        new, old = self._content(), self._last
        if old is None or new == old:
            return
        urgent = new[2] != old[2] or (new[1] <= NEUTRAL and new[1] < old[1])
        if self._dirty and (self._urgent or not urgent):
            return                                # already on its way
        self._dirty, self._urgent = True, self._urgent or urgent
        self._poke()

    def _poke(self):
        loop, wake = self._loop, self._wake
        if loop and wake:
            try:
                loop.call_soon_threadsafe(wake.set)
            except RuntimeError:
                pass                              # it is closing

    # ---- network ----
    def _status(self, text):
        if text.startswith("R,") or text == "L,remote":
            if self.on_remote:
                self.on_remote(None if text[0] == "L" else text[2:202])
            return
        p = text.split(",")
        if p[0] == "L" and p[1:2] == ["car"]:
            if self.want_go:
                self.pc_why = "the truck dropped off the internet"
            self.last_status, self.armed, self.want_go = 0.0, False, False
            self.log("the truck left the relay")
            return
        if p[0] == "I" and len(p) >= 6:
            info = [x[:24] for x in p[2:6]]
            if info[:3] != (self.info or [])[:3]:
                if self.info:
                    self.boots += 1
                self.log("truck program %s, last reset: %s, boots: %s, free memory: %s" % tuple(info))
            self.info = info
            return
        if p[0] != "S" or len(p) not in (7, 8):
            return
        _, nonce, seq, age, armed, why, rssi = p[:7]
        seq, age, armed, rssi = int(seq), int(age), armed == "1", int(rssi)
        self.rx = int(p[7]) if len(p) == 8 else -1
        now = now_s()
        if nonce != self.nonce:
            if self.want_go:
                self.pc_why = "the truck reconnected"
            self.nonce, self.want_go = nonce, False
            self._sent.clear()
            self.delay_ms, self._slow, self._last = None, 0, None
            self._wake.set()
        # GO only counts until the truck answers. If it stops by itself, GO is needed again.
        # (Answers to commands from before this GO don't count: they are about an earlier stop.)
        if self.want_go and armed and seq >= self._go_seq:
            self.started = True
        elif self.want_go and self.started and not armed:
            self.want_go = False
        elif self.want_go and not armed and now - self._go_since > 2.5:
            self.want_go = False
            self.pc_why = "the truck didn't start: " + why
        # A new window must number its commands above the last one the truck heard,
        # or the truck ignores them as repeats.
        if seq >= self._seq:
            self._seq = seq + 1
        self.armed, self.why, self.rssi, self.last_status = armed, why[:60], rssi, now
        if age >= 0 and seq in self._sent:
            self.delay_ms = max(0, round((now - self._sent[seq]) * 1000) - age)
            self.delays.append(self.delay_ms)
            self.all_delays.append(self.delay_ms)
            self._slow = self._slow + 1 if self.delay_ms > TOO_SLOW_MS else 0
            if self._slow >= 3:
                self.stop("the delay was too long")

    def _command(self):
        now = now_s()
        if now - self.inputs[2] > FROZEN_S:       # the driving loop froze
            self.stop("the driving window froze")
        if self.want_go and now - max(self.last_status, self._go_since) > SILENT_S:
            self.stop("the truck went quiet")
        self._dirty = self._urgent = False
        steer, speed, go = self._last = self._content()
        self._seq += 1
        body = "C,%s,%d,%d,%d,%d,%d" % (
            self.nonce, self._seq, (int((_wall0 + now) * 1000) + CLOCK_OFFSET_MS) & 0x3FFFFFFF, go, steer, speed)
        self._sent[self._seq] = now
        while len(self._sent) > 500:
            self._sent.popitem(last=False)
        self.sent_count += 1
        return body + "," + sign(self.drive_key, body)

    def _main(self):
        boost_thread()

        def new_loop():
            loop = asyncio.new_event_loop()
            loop.time = now_s                     # the normal one is only good to 15 ms
            loop._clock_resolution = 1e-4
            return loop
        with asyncio.Runner(loop_factory=new_loop) as runner:
            runner.run(self._run())

    async def _pause(self, seconds):
        h = self._loop.call_later(max(0.0, seconds), self._wake.set)
        await self._wake.wait()
        h.cancel()
        self._wake.clear()

    async def _run(self):
        self._loop, self._wake = asyncio.get_running_loop(), asyncio.Event()
        c = self.cfg
        url = "%s://%s:%d/pc" % ("wss" if c["tls"] else "ws", c["host"], c["port"])
        extra = {"ssl": self.ssl} if self.ssl else {}
        wait = 0.2
        while not self._quit:
            try:
                async with websockets.connect(
                        url, additional_headers={"X-Relay-Key": c["relay_key"]},
                        open_timeout=6, close_timeout=0.5, ping_interval=2, ping_timeout=6,
                        compression=None, **extra) as ws:
                    sock = ws.transport.get_extra_info("socket")
                    try:
                        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, KERNEL_BUFFER)
                    except (OSError, AttributeError):
                        pass
                    self.relay_ok, self.relay_seen, self.error, wait = True, True, "", 0.2
                    self.log("connected to the relay")
                    self._ws = ws
                    reader = asyncio.create_task(self._read(ws))
                    reader.add_done_callback(lambda t: self._wake.set())
                    try:
                        await self._send(ws, reader)
                        if reader.done():
                            reader.result()
                    finally:
                        reader.cancel()
                        self._ws = None
            except Exception as e:
                text = str(e)
                self.replaced = "4000" in text
                self.error = ("another PC took over" if self.replaced else
                              "wrong relay key" if "403" in text else "no connection to the relay")
                if "403" in text:
                    wait = 5.0
            if self.want_go:
                self.pc_why = "this PC lost the relay"
            self.relay_ok, self.armed, self.want_go, self.nonce, self.last_status = False, False, False, None, 0.0
            self.delay_ms, self._last = None, None
            if self._quit:
                return
            self.log("relay: " + (self.error or "closed"))
            end = now_s() + wait
            wait = min(3.0, wait * 2)
            while not self._quit and (self.replaced or now_s() < end):
                await self._pause(0.5 if self.replaced else end - now_s())

    async def _send(self, ws, reader):
        last = last_change = 0.0              # a change right after a keep-alive doesn't wait
        while not self._quit and not reader.done():
            if not self.nonce:
                await self._pause(0.25)
                continue
            now = now_s()
            quiet = now - self.last_status > 0.6
            if self._urgent:
                due = last + URGENT_GAP
            elif self._dirty:
                due = max(last + URGENT_GAP, last_change + (QUIET_GAP if quiet else MIN_GAP))
            else:
                due = last + (QUIET_KEEP if quiet else KEEP_ALIVE)
            if now < due:
                await self._pause(due - now)
                continue
            if backlog(ws) > 0:                   # clogged: wait, then send the newest one only
                self.skipped += 1
                self._check_frozen(now)
                await asyncio.sleep(0.005)
                continue
            last_change = now if self._dirty else last_change
            last = now
            await ws.send(self._command())

    def _check_frozen(self, now):
        if now - self.inputs[2] > FROZEN_S:
            self.stop("the driving window froze")
        if self.want_go and now - max(self.last_status, self._go_since) > SILENT_S:
            self.stop("the truck went quiet")

    async def _read(self, ws):
        async for text in ws:
            try:
                if isinstance(text, str):
                    self._status(text)
            except (ValueError, IndexError):
                pass
