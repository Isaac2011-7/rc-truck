"""Talks to the truck through the relay. Used by drive.py and setup.py."""
import asyncio, collections, hashlib, hmac, threading, time
import websockets

NEUTRAL = 1500
RATE = 30                # commands a second
TOO_SLOW_MS = 1200       # round trip longer than this = stop


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def sign(key, body):
    return hmac.new(key, body.encode(), hashlib.sha256).hexdigest()[:16]


CLOCK_OFFSET_MS = 0      # only changed by the tests


class Link:
    def __init__(self, cfg):
        self.cfg = cfg
        self.drive_key = bytes.fromhex(cfg["drive_key"])
        self.steer = self.speed = NEUTRAL
        self.want_go = False
        self.touched = 0.0       # when the driving window last updated the numbers
        self._go_since = 0.0
        self.relay_ok = False
        self.error = "connecting"
        self.nonce = None
        self.armed = False
        self.why = ""
        self.rssi = 0
        self.rx = -1
        self.last_status = 0.0
        self.delay_ms = None
        self._slow = 0
        self._seq = 0
        self._sent = collections.OrderedDict()
        self._quit = False
        self.thread = threading.Thread(target=lambda: asyncio.run(self._run()), daemon=True)

    # ---- used by the driving window ----
    def start(self):
        self.thread.start()

    def truck_online(self):
        return self.relay_ok and time.monotonic() - self.last_status < 1.5

    def update(self, steer, speed):
        self.steer, self.speed, self.touched = steer, speed, time.monotonic()

    def go(self):
        self.want_go, self._go_since = True, time.monotonic()

    def stop(self):
        self.want_go = False
        self.speed = NEUTRAL

    def close(self):
        self.stop()
        time.sleep(0.15)          # let a few "stopped" commands go out
        self._quit = True
        self.thread.join(3)

    # ---- network ----
    def _status(self, text):
        p = text.split(",")
        if p[0] == "L" and p[1] == "car":
            self.last_status, self.armed, self.want_go = 0.0, False, False
            return
        if p[0] != "S" or len(p) not in (7, 8):
            return
        self.rx = int(p[7]) if len(p) == 8 else -1
        now = time.monotonic()
        _, nonce, seq, age, armed, why, rssi = p[:7]
        seq, age, armed = int(seq), int(age), armed == "1"
        if nonce != self.nonce:
            self.nonce, self.want_go = nonce, False
            self._sent.clear()
            self.delay_ms = None
        # GO only counts until the truck answers. If it stops by itself, GO is needed again.
        if self.armed and not armed:
            self.want_go = False
        elif self.want_go and not armed and now - self._go_since > 2.5:
            self.want_go = False
        # A new window must number its commands above the last one the truck heard,
        # or the truck ignores them as repeats.
        if seq >= self._seq:
            self._seq = seq + 1
        self.armed, self.why, self.rssi, self.last_status = armed, why, int(rssi), now
        if age >= 0 and seq in self._sent:
            self.delay_ms = max(0, round((now - self._sent[seq]) * 1000) - age)
            self._slow = self._slow + 1 if self.delay_ms > TOO_SLOW_MS else 0
            if self._slow >= 3:
                self.want_go = False

    def _command(self):
        if time.monotonic() - self.touched > 0.3:    # the window froze or is being dragged
            self.stop()
        self._seq += 1
        body = "C,%s,%d,%d,%d,%d,%d" % (
            self.nonce, self._seq, (int(time.time() * 1000) + CLOCK_OFFSET_MS) & 0x3FFFFFFF, self.want_go,
            clamp(self.steer, 1000, 2000), clamp(self.speed, 1000, 2000))
        self._sent[self._seq] = time.monotonic()
        while len(self._sent) > 300:
            self._sent.popitem(last=False)
        return body + "," + sign(self.drive_key, body)

    async def _run(self):
        c = self.cfg
        url = "%s://%s:%d/pc" % ("wss" if c["tls"] else "ws", c["host"], c["port"])
        while not self._quit:
            try:
                async with websockets.connect(
                        url, additional_headers={"X-Relay-Key": c["relay_key"]},
                        open_timeout=10, close_timeout=1, ping_interval=5, ping_timeout=5,
                        compression=None) as ws:
                    self.relay_ok, self.error = True, ""
                    reader = asyncio.create_task(self._read(ws))
                    try:
                        next_at = time.monotonic()
                        while not self._quit and not reader.done():
                            # If the internet is clogged, skip commands instead of queueing old ones.
                            if self.nonce and ws.transport.get_write_buffer_size() < 400:
                                await ws.send(self._command())
                            next_at = max(next_at + 1 / RATE, time.monotonic() - 0.05)
                            await asyncio.sleep(max(0, next_at - time.monotonic()))
                        if reader.done():
                            reader.result()
                    finally:
                        reader.cancel()
            except Exception as e:
                self.error = ("another PC took over" if "4000" in str(e) else
                              "wrong relay key" if "403" in str(e) else "no connection to the relay")
            self.relay_ok, self.armed, self.want_go, self.nonce = False, False, False, None
            if not self._quit:
                await asyncio.sleep(1)

    async def _read(self, ws):
        async for text in ws:
            try:
                self._status(text)
            except ValueError:
                pass
