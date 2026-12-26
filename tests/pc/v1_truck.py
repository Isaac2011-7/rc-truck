# Runs on the ESP32 in the truck (MicroPython).
# Joins the iPhone hotspot, listens to the relay, and drives two wires:
#   D25 = steering servo (white wire), D26 = speed controller (white wire)
#
# Safety: the throttle only leaves neutral after GO is pressed on the PC with the
# pedals released. It goes back to neutral, and needs GO again, if no good
# command arrives for half a second, if commands arrive late, or if anything drops.

import asyncio, binascii, hashlib, json, os, sys, time

try:
    import machine, network
except ImportError:            # running in a test on a computer
    from fake_esp32 import machine, network

STEER_PIN, SPEED_PIN = 25, 26
NEUTRAL = 1500                 # microseconds
STOP_AFTER_MS = 800            # no good command for this long = stop
LATE_MS = 1000                 # commands this much later than usual = stop
ARM_HOLD_MS = 500              # pedals must be at zero this long before GO works
CLOCK = 0x3FFFFFFF             # clock numbers wrap around here

CFG = json.load(open("config.json"))


def hmac8(key, msg):
    """First 8 bytes of HMAC-SHA256, as hex."""
    key = key + bytes(64 - len(key))
    inner = hashlib.sha256(bytes(b ^ 0x36 for b in key) + msg).digest()
    return binascii.hexlify(hashlib.sha256(bytes(b ^ 0x5C for b in key) + inner).digest()[:8])


class Truck:
    """Decides what the two wires do. No network code in here."""

    def __init__(self, set_steer, set_speed, now=time.ticks_ms):
        self.set_steer, self.set_speed, self.now = set_steer, set_speed, now
        self.key = binascii.unhexlify(CFG["drive_key"])
        self.new_session()

    def new_session(self):
        self.nonce = binascii.hexlify(os.urandom(8)).decode()
        self.last_seq = -1
        self.last_ok = None
        self.best = None            # smallest (arrival - sent) time seen
        self.idle_since = None
        self.go_released = False
        self.heard = 0
        self.late_run = 0
        self.rx = 0                 # command messages that arrived, good or not
        self.stop("waiting for the PC")

    def pc_changed(self):
        """A PC window came or went. A new window has its own clock and its own
        command counter, so forget the old ones or its commands look old and late."""
        self.last_seq = -1
        self.best = None
        self.heard = 0
        self.late_run = 0

    def stop(self, why):
        self.armed = False
        self.idle_since = None
        self.go_released = False
        self.why = why              # shown on the PC
        self.set_speed(NEUTRAL)
        self.set_steer(NEUTRAL)

    def message(self, text):
        """text = C,nonce,seq,sent_ms,go,steer_us,speed_us,signature"""
        now = self.now()
        try:
            body, sig = text.rsplit(",", 1)
            if hmac8(self.key, body.encode()) != sig.encode():
                return self.refuse("bad signature")
            kind, nonce, seq, sent, go, steer, speed = body.split(",")
            seq, sent, go, steer, speed = int(seq), int(sent), int(go), int(steer), int(speed)
        except (ValueError, TypeError):
            return self.refuse("bad message")
        if kind != "C" or nonce != self.nonce or seq <= self.last_seq:
            return self.refuse("old session")  # old session or repeated message
        if not (1000 <= steer <= 2000 and 1000 <= speed <= 2000):
            return self.refuse("out of range")
        self.last_seq = seq

        # How late is this one, compared with the fastest one so far?
        # (The two clocks don't match, so only the change matters.)
        travel = (now - sent) & CLOCK
        late = 0 if self.best is None else (travel - self.best) & CLOCK
        if self.best is None or late > CLOCK // 2:     # faster than ever before
            self.best, late = travel, 0
        self.heard += 1
        if self.heard % 300 == 0:
            self.best = (self.best + 1) & CLOCK        # follow slow clock drift
        if late > LATE_MS:
            if self.armed:
                self.stop("connection too slow")
            self.late_run += 1
            if self.late_run >= 40 and not self.armed:
                # Everything is "late": probably a new PC clock, not a slow link.
                self.best, self.late_run = travel, 0
            return self.refuse("too late")     # too old to trust
        self.late_run = 0
        if not self.armed and self.why.startswith("ignoring"):
            self.why = "stopped"
        self.last_ok = now

        if not go:
            if self.armed:
                self.stop("STOP pressed")
            self.go_released = True
        if speed != NEUTRAL:
            self.idle_since = None
        elif self.idle_since is None:
            self.idle_since = now
        if (go and not self.armed and self.go_released and self.idle_since is not None
                and time.ticks_diff(now, self.idle_since) >= ARM_HOLD_MS):
            self.armed = True
            self.why = "driving"
        self.set_steer(steer)                  # steering is safe to test while stopped
        self.set_speed(speed if self.armed else NEUTRAL)
        return True

    def refuse(self, why):
        """Until a first good command arrives, say on the PC why they are being ignored."""
        if not self.armed:
            self.why = "ignoring PC: " + why
        return False

    def age(self):
        return -1 if self.last_ok is None else time.ticks_diff(self.now(), self.last_ok)

    def check(self):
        """Called 50 times a second by a timer, even if the network code is stuck."""
        if self.last_ok is not None and time.ticks_diff(self.now(), self.last_ok) > STOP_AFTER_MS:
            self.last_ok = None
            self.stop("lost signal")


class WebSocket:
    """Just enough of a WebSocket client for short text messages."""

    async def open(self, host, port, tls, path, headers):
        ssl = None
        if tls:
            import ssl as ssl_mod
            # Commands are signed, so a fake relay still can't drive the truck.
            ssl = ssl_mod.SSLContext(ssl_mod.PROTOCOL_TLS_CLIENT)
            ssl.verify_mode = ssl_mod.CERT_NONE
            self.r, self.w = await asyncio.open_connection(host, port, ssl=ssl, server_hostname=host)
        else:
            self.r, self.w = await asyncio.open_connection(host, port)
        key = binascii.b2a_base64(os.urandom(16)).strip().decode()
        lines = ["GET %s HTTP/1.1" % path, "Host: " + host, "Upgrade: websocket",
                 "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: " + key]
        self.w.write(("\r\n".join(lines + headers) + "\r\n\r\n").encode())
        await self.w.drain()
        status = await self.r.readline()
        while True:
            line = await self.r.readline()
            if line in (b"\r\n", b""):
                break
        if b" 101 " not in status:
            raise OSError("relay said: " + status.decode().strip())

    async def send(self, data, op=1):
        if isinstance(data, str):
            data = data.encode()
        if len(data) > 125:
            raise ValueError("too long")
        mask = os.urandom(4)
        self.w.write(bytes([0x80 | op, 0x80 | len(data)]) + mask
                     + bytes(b ^ mask[i & 3] for i, b in enumerate(data)))
        await self.w.drain()

    async def recv(self):
        while True:
            a, b = await self.r.readexactly(2)
            n = b & 127
            if n == 126:
                n = int.from_bytes(await self.r.readexactly(2), "big")
            if n > 400 or b & 128:
                raise OSError("bad frame")
            data = await self.r.readexactly(n) if n else b""
            op = a & 15
            if op == 8:
                raise OSError("relay closed")
            if op == 9:
                await self.send(data, 10)
            elif op == 1:
                return data.decode()

    async def close(self):
        try:
            self.w.close()
            await self.w.wait_closed()
        except Exception:
            pass


async def join_wifi(wlan, truck):
    while not wlan.isconnected():
        truck.wdt()
        print("Joining hotspot:", CFG["wifi_name"])
        try:
            wlan.disconnect()
        except OSError:
            pass
        try:
            wlan.connect(CFG["wifi_name"], CFG["wifi_password"])
        except OSError as e:
            print("Wi-Fi:", e)
        for _ in range(60):
            if wlan.isconnected():
                print("On the hotspot")
                return
            truck.wdt()
            await asyncio.sleep_ms(200)
        try:
            print("Not joined yet, status", wlan.status())
        except Exception:
            pass


async def session(truck, wlan):
    ws = WebSocket()
    reader = None
    truck.new_session()
    try:
        await asyncio.wait_for(ws.open(CFG["host"], CFG["port"], CFG["tls"], "/car",
                                       ["X-Relay-Key: " + CFG["relay_key"]]), 15)
        print("Connected to the relay")
        lost = []

        async def read():
            try:
                while True:
                    text = await ws.recv()
                    if text.startswith("C,"):
                        truck.rx += 1
                        truck.message(text)
                    elif text.startswith("L,"):
                        truck.stop("PC left")
                        truck.pc_changed()
                    elif text.startswith("J,"):
                        truck.pc_changed()
            except Exception as e:
                lost.append(e)

        reader = asyncio.create_task(read())
        while not lost and wlan.isconnected():
            truck.wdt()
            # Status: session, last command heard, how long ago, driving or not, why, Wi-Fi
            try:
                rssi = wlan.status("rssi")
            except Exception:
                rssi = 0
            await asyncio.wait_for(ws.send("S,%s,%d,%d,%d,%s,%d,%d" % (
                truck.nonce, truck.last_seq, truck.age(), truck.armed, truck.why, rssi, truck.rx)), 3)
            await asyncio.sleep_ms(200)
        if lost:
            raise lost[0]
    finally:
        truck.stop("not connected")
        if reader:
            reader.cancel()
        await ws.close()


async def main():
    def servo(pin):
        pwm = machine.PWM(machine.Pin(pin), freq=50, duty_u16=NEUTRAL * 65535 // 20000)
        return lambda us: pwm.duty_u16(us * 65535 // 20000)

    truck = Truck(servo(STEER_PIN), servo(SPEED_PIN))
    # If the program ever freezes, the chip restarts itself and the truck stops.
    dog = machine.WDT(timeout=25000)
    truck.wdt = dog.feed
    timer = machine.Timer(0)
    timer.init(period=20, mode=machine.Timer.PERIODIC, callback=lambda t: truck.check())
    print("Both signals at neutral")

    wlan = network.WLAN(network.STA_IF)
    wlan.active(True)
    try:
        wlan.config(pm=network.WLAN.PM_NONE)   # no Wi-Fi naps: quicker reactions
    except Exception:
        pass
    while True:
        try:
            await join_wifi(wlan, truck)
            await session(truck, wlan)
        except Exception as e:
            print("Connection:", repr(e))
            sys.print_exception(e)
        truck.wdt()
        await asyncio.sleep_ms(1000)


if __name__ == "__main__":
    asyncio.run(main())
