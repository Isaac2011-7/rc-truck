# Runs on the ESP32 in the truck (MicroPython 1.29). main.py starts it.
# The ESP32 gets truck.mpy, which is made from this file: python tests\esp32\build.py
# Loading this file itself eats the memory a secure connection needs (25 KB left instead of 85 KB), and it never connects.
# Joins the iPhone hotspot, listens to the relay, and drives two wires:
#   D25 = steering servo (white wire), D26 = speed controller (white wire)
#
# Safety: the throttle only leaves neutral after GO is pressed on the PC with the
# pedals released. It goes back to neutral, and needs GO again, if no good
# command arrives for 0.8 seconds, if commands arrive late, or if anything drops.

try:
    import machine
except ImportError:            # running in a test on a computer
    from fake_esp32 import machine

VERSION = "2.1"
STEER_PIN, SPEED_PIN = 25, 26
NEUTRAL = 1500                 # microseconds


def servo(pin):
    # Only duty_u16: duty_ns fails on the real board with "PWM is inactive".
    return machine.PWM(machine.Pin(pin), freq=50, duty_u16=NEUTRAL * 65535 // 20000)


PINS = None                    # main.py has already put both signals at neutral

import asyncio, binascii, errno, gc, hashlib, json, os, socket, time

try:
    import network
except ImportError:
    from fake_esp32 import network

STOP_AFTER_MS = 800            # no good command for this long = stop
LATE_MS = 1000                 # commands this much later than usual = stop
ARM_HOLD_MS = 500              # pedals must be at zero this long before GO works
CLOCK = 0x3FFFFFFF             # clock numbers wrap around here
PING_MS = 1500                 # ask the relay for a sign of life after this much silence
DEAD_MS = 5000                 # still silent after this long = connect again
WDT_IDLE_MS = 40000            # looking up the relay's address can block for 20 seconds or more
WDT_LIVE_MS = 10000            # nothing blocks for long while the PC can drive

CFG = json.load(open("config.json"))


class Truck:
    """Decides what the two wires do. No network code in here."""

    def __init__(self, set_steer, set_speed, now=time.ticks_ms):
        self.set_steer, self.set_speed, self.now = set_steer, set_speed, now
        key = binascii.unhexlify(CFG["drive_key"])
        key = key + bytes(64 - len(key))
        self.ikey = bytes([b ^ 0x36 for b in key])     # worked out once, used by every command
        self.okey = bytes([b ^ 0x5C for b in key])
        self.steer_out = self.speed_out = None
        self.wdt = lambda: None
        self.wdt_time = lambda ms: None
        self.new_session()

    def new_session(self):
        self.pc_here = False
        self.rx = 0                 # command messages that arrived, good or not
        self.pc_changed("waiting for the PC")

    def pc_changed(self, why):
        """A PC window came or went. A new window has its own clock and its own
        command counter, so forget the old ones or its commands look old and late.
        The new session number makes every older command worthless, so none can be repeated."""
        self.stop(why)
        self.nonce = binascii.hexlify(os.urandom(8)).decode()
        self.nonce_b = self.nonce.encode()
        self.last_seq = -1
        self.last_ok = None
        self.best = None            # smallest (arrival - sent) time seen
        self.heard = 0
        self.late_run = 0

    def stop(self, why):
        self.armed = False
        self.idle_since = None
        self.idle_ok = False
        self.go_released = False
        self.set_speed(NEUTRAL)     # always written, even if it should already be there
        self.speed_out = NEUTRAL
        self.set_steer(NEUTRAL)
        self.steer_out = NEUTRAL
        self.why = why              # shown on the PC

    def signed(self, body, sig):
        """First 8 bytes of HMAC-SHA256, as hex, must match."""
        h = hashlib.sha256(self.ikey)
        h.update(body)
        o = hashlib.sha256(self.okey)
        o.update(h.digest())
        return binascii.hexlify(o.digest()[:8]) == sig

    def commands(self, waiting):
        """Everything that arrived together, oldest first. After a bad moment on the
        phone network many arrive at once: act only on the newest good one."""
        last = len(waiting) - 1
        for i in range(last):
            self.skip(waiting[i])
        while last >= 0 and not self.message(waiting[last]):
            if self.refused == "too late":
                break               # the ones before it are even later
            last -= 1

    def skip(self, raw):
        """An outdated command. It never moves anything, but a STOP or a pressed
        pedal in it still counts."""
        p = raw.split(b",")
        if len(p) != 8:
            return
        if p[6] != b"1500":
            self.idle_since = None
            self.idle_ok = False
        if p[4] != b"1" and p[1] == self.nonce_b and (self.armed or not self.go_released):
            try:
                if int(p[2]) > self.last_seq and self.signed(raw[:raw.rfind(b",")], p[7]):
                    if self.armed:
                        self.stop("STOP pressed")
                    self.go_released = True    # or a GO that arrives in the same burst would be lost
            except ValueError:
                pass

    def message(self, raw):
        """raw = C,nonce,seq,sent_ms,go,steer_us,speed_us,signature"""
        now = self.now()
        if isinstance(raw, str):
            raw = raw.encode()
        try:
            cut = raw.rfind(b",")
            if cut < 0:
                return self.refuse("bad message")
            body = raw[:cut]
            if not self.signed(body, raw[cut + 1:]):
                return self.refuse("bad signature")
            kind, nonce, seq, sent, go, steer, speed = body.split(b",")
            seq, sent, go, steer, speed = int(seq), int(sent), int(go), int(steer), int(speed)
        except (ValueError, TypeError):
            return self.refuse("bad message")
        if kind != b"C" or nonce != self.nonce_b or seq <= self.last_seq:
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
        if self.heard >= 300:
            self.heard = 0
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
            self.idle_ok = False
        elif self.idle_since is None:
            self.idle_since = now
        elif not self.idle_ok and time.ticks_diff(now, self.idle_since) >= ARM_HOLD_MS:
            self.idle_ok = True                # remembered, so days of waiting can't undo it
        if go and not self.armed and self.go_released and self.idle_ok:
            self.armed = True
            self.why = "driving"

        # Steering is safe to test while stopped. Only touch a wire when its number changes.
        if steer != self.steer_out:
            self.set_steer(steer)
            self.steer_out = steer
        if not self.armed:
            speed = NEUTRAL
        if speed != self.speed_out:
            self.set_speed(speed)
            self.speed_out = speed
            if speed != NEUTRAL and not self.armed:    # the safety timer stopped us just now
                self.set_speed(NEUTRAL)
                self.speed_out = NEUTRAL
        return True

    def refuse(self, why):
        """Until a first good command arrives, say on the PC why they are being ignored."""
        self.refused = why
        if not self.armed:
            self.why = "ignoring PC: " + why
        return False

    def age(self):
        return -1 if self.last_ok is None else time.ticks_diff(self.now(), self.last_ok)

    def check(self):
        """Called 50 times a second by a timer, even if the network code is stuck.
        Nothing here needs new memory."""
        if self.last_ok is not None and time.ticks_diff(self.now(), self.last_ok) > STOP_AFTER_MS:
            self.last_ok = None
            self.stop("lost signal")
        elif not self.armed and self.speed_out != NEUTRAL:
            self.set_speed(NEUTRAL)
            self.speed_out = NEUTRAL


class WebSocket:
    """Just enough of a WebSocket client for short text messages.
    Sending never waits: if the phone network is stuck, a message is left out instead."""

    addr = None                     # the relay's address, remembered to reconnect faster
    ssl = None

    def __init__(self):
        self.sock = None
        self.buf = bytearray(1024)
        self.view = memoryview(self.buf)
        self.end = 0                # bytes waiting in buf
        self.out = None             # the message being sent, if it didn't fit at once
        self.pong = None
        self.pong_seen = False
        self.out_since = self.last_rx = time.ticks_ms()

    async def open(self, host, port, tls, path, headers):
        if WebSocket.addr is None:
            WebSocket.addr = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)[0]
        a = WebSocket.addr
        self.sock = s = socket.socket(a[0], a[1], a[2])
        s.setblocking(False)
        try:                        # don't hold small messages back
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
        try:
            s.connect(a[-1])
        except OSError as e:
            if e.errno != errno.EINPROGRESS:
                raise
        if tls:
            if WebSocket.ssl is None:
                import ssl
                # Commands are signed, so a fake relay still can't drive the truck.
                WebSocket.ssl = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                WebSocket.ssl.verify_mode = ssl.CERT_NONE
            self.sock = s = WebSocket.ssl.wrap_socket(s, server_hostname=host, do_handshake_on_connect=False)
            s.setblocking(False)
        self.io = asyncio.StreamWriter(s)
        key = binascii.b2a_base64(os.urandom(16)).strip().decode()
        lines = ["GET %s HTTP/1.1" % path, "Host: " + host, "Upgrade: websocket",
                 "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: " + key]
        self.io.write(("\r\n".join(lines + headers) + "\r\n\r\n").encode())
        await self.io.drain()
        status = await self.io.readline()
        while True:
            line = await self.io.readline()
            if line in (b"\r\n", b""):
                break
        if b" 101 " not in status:
            raise OSError("relay said: " + status.decode().strip())
        self.last_rx = time.ticks_ms()

    def send(self, data, op=1):
        """True if it was accepted. False means an older message is still stuck."""
        self.flush()
        if self.out is not None:
            return False
        n = len(data)
        if n > 125:
            raise ValueError("too long")
        mask = os.urandom(4)
        if n:                       # one big number is much faster than byte by byte
            m = int.from_bytes((mask * (n // 4 + 1))[:n], "big")
            data = (int.from_bytes(data, "big") ^ m).to_bytes(n, "big")
        self.out = bytes((0x80 | op, 0x80 | n)) + mask + data
        self.out_since = time.ticks_ms()
        self.flush()
        return True

    def flush(self):
        if self.out is not None:
            n = self.sock.write(self.out)
            if n:
                self.out = self.out[n:] if n < len(self.out) else None
        if self.out is None and self.pong is not None:
            data, self.pong = self.pong, None
            self.send(data, 10)

    def frames(self, got):
        """Moves the complete messages from buf to the list got."""
        buf, end, at = self.buf, self.end, 0
        while end - at >= 2:
            a, n, start = buf[at], buf[at + 1], at + 2
            if n == 126:
                if end - at < 4:
                    break
                n = buf[at + 2] << 8 | buf[at + 3]
                start += 2
            elif n > 126:
                raise OSError("bad frame")
            if n > 400 or a < 128:
                raise OSError("bad frame")
            if end - start < n:
                break
            at = start + n
            op = a & 15
            if op == 1:
                got.append(bytes(self.view[start:at]))
            elif op == 8:
                raise OSError("relay closed")
            elif op == 9:
                self.pong = bytes(self.view[start:start + min(n, 125)])
            elif op == 10:
                self.pong_seen = True
        if at:
            self.end = end - at
            if self.end:
                buf[:self.end] = buf[at:end]

    async def recv(self, got):
        """Waits for something, then takes everything that is already here."""
        n = await self.io.readinto(self.view[self.end:])
        began = time.ticks_ms()
        while n is not None:
            if not n:
                raise OSError("relay closed")
            self.end += n
            self.frames(got)
            self.last_rx = time.ticks_ms()
            if len(got) >= 100 or time.ticks_diff(self.last_rx, began) > 40:
                break               # don't read for ever: act on what we have
            n = self.sock.readinto(self.view[self.end:])

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


class Session:
    """One connection to the relay."""

    def __init__(self, truck, wlan, info):
        self.truck, self.wlan, self.info = truck, wlan, info
        self.ws = WebSocket()
        self.rssi = 0
        self.told = None            # what the PC was last told
        self.told_at = time.ticks_ms()
        self.want_info = True
        self.since_gc = 0
        self.lost = None

    def status(self):
        # Session, last command heard, how long ago, driving or not, why, Wi-Fi, commands so far
        t = self.truck
        why, armed = t.why, t.armed
        if self.ws.send(("S,%s,%d,%d,%d,%s,%d,%d" % (
                t.nonce, t.last_seq, t.age(), armed, why, self.rssi, t.rx)).encode()):
            self.told = why
            self.told_at = time.ticks_ms()

    def tell(self):
        """Tells the PC at once when something changed, otherwise a few times a second."""
        t = self.truck
        wait = 500 if not t.pc_here else 200 if t.last_ok is None else 90
        if t.why != self.told or time.ticks_diff(time.ticks_ms(), self.told_at) >= wait:
            self.status()
        if self.want_info and self.ws.out is None:
            # A new kind of message. An older PC program ignores it.
            self.want_info = not self.ws.send(("I,%s,%s,%s,%d,%d" % (
                t.nonce, VERSION, self.info[0], self.info[1], gc.mem_free())).encode())

    def handle(self, got):
        t = self.truck
        waiting = []
        for m in got:
            if m[:2] == b"C,":
                t.rx += 1
                t.pc_here = True
                waiting.append(m)
            elif m[:2] == b"L,":
                waiting = []
                t.pc_changed("PC left")
                t.pc_here = False
            elif m[:2] == b"J,":
                waiting = []
                t.pc_changed("waiting for the PC")
                t.pc_here = self.want_info = True
                self.told = None
        if waiting:
            t.commands(waiting)

    async def read(self):
        got = []
        try:
            while True:
                await self.ws.recv(got)
                if got:
                    self.handle(got)
                    got.clear()
                    self.tell()
                    # Tidy the memory now, while no command is due, so it never happens mid-command.
                    self.since_gc += 1
                    if self.since_gc >= 25:
                        self.since_gc = 0
                        gc.collect()
        except Exception as e:
            self.lost = e

    async def run(self):
        t, ws = self.truck, self.ws
        reader = None
        t.new_session()
        t.wdt()                         # nothing feeds it while the address is looked up
        try:
            try:
                await asyncio.wait_for(ws.open(CFG["host"], CFG["port"], CFG["tls"], "/car",
                                               ["X-Relay-Key: " + CFG["relay_key"]]), 12)
            except Exception:
                WebSocket.addr = None       # look the address up again next time
                raise
            print("Connected to the relay")
            t.wdt_time(WDT_LIVE_MS)
            gc.collect()
            reader = asyncio.create_task(self.read())
            pinged = rssi_at = time.ticks_ms()
            first = True
            while self.lost is None:
                t.wdt()
                t.check()
                if not self.wlan.isconnected():
                    raise OSError("lost the hotspot")
                now = time.ticks_ms()
                if first or time.ticks_diff(now, rssi_at) > 1000:
                    first, rssi_at = False, now
                    try:
                        self.rssi = self.wlan.status("rssi")
                    except Exception:
                        self.rssi = 0
                ws.flush()
                self.tell()
                quiet = time.ticks_diff(now, ws.last_rx)
                if quiet > PING_MS and time.ticks_diff(now, pinged) > PING_MS:
                    if ws.send(b"", 9):
                        pinged = now
                if quiet > DEAD_MS and (t.pc_here or ws.pong_seen):
                    raise OSError("the relay went silent")
                if ws.out is not None and time.ticks_diff(now, ws.out_since) > DEAD_MS:
                    raise OSError("sending is stuck")
                await asyncio.sleep_ms(30)
            raise self.lost
        finally:
            t.stop("not connected")
            t.wdt_time(WDT_IDLE_MS)
            if reader:
                reader.cancel()
                await asyncio.sleep_ms(5)   # let it let go of the socket first
            ws.close()


def no_naps(wlan):
    try:
        wlan.config(pm=network.WLAN.PM_NONE)   # no Wi-Fi naps: quicker reactions
    except Exception:
        pass


async def join_wifi(wlan, truck, again):
    async def wait(ms):
        for _ in range(ms // 50):
            if wlan.isconnected():
                return
            truck.wdt()
            await asyncio.sleep_ms(50)

    if again:
        await wait(3000)           # the chip rejoins by itself; asking again would start it over
    tries = 0
    while not wlan.isconnected():
        tries += 1
        if tries % 5 == 0:         # still nothing after a minute: restart the radio
            try:
                wlan.active(False)
                await asyncio.sleep_ms(300)
                wlan.active(True)
                no_naps(wlan)
            except Exception as e:
                print("Wi-Fi restart:", e)
        print("Joining hotspot:", CFG["wifi_name"])
        try:
            wlan.disconnect()
        except OSError:
            pass
        try:
            wlan.connect(CFG["wifi_name"], CFG["wifi_password"])
        except OSError as e:
            print("Wi-Fi:", e)
        await wait(12000)
        if wlan.isconnected():
            print("On the hotspot")
        else:
            try:
                print("Not joined yet, status", wlan.status())
            except Exception:
                pass


def boot_info():
    """Why the ESP32 started, and how many times it ever has."""
    cause, count = "unknown", 0
    try:
        r = machine.reset_cause()
        for name, word in (("PWRON_RESET", "power-on"), ("WDT_RESET", "watchdog"), ("HARD_RESET", "reset"),
                           ("SOFT_RESET", "soft-reset"), ("DEEPSLEEP_RESET", "deep-sleep")):
            if r == getattr(machine, name, None):
                cause = word
        # MicroPython calls low voltage "power-on" too. The chip's own register
        # (RTC_CNTL_RESET_STATE) says 1 only for a real power-on.
        if cause == "power-on" and machine.mem32[0x3FF48034] & 0x3F != 1:
            cause = "brownout"
    except Exception:
        pass
    try:
        import esp32
        nvs = esp32.NVS("truck")
        try:
            count = nvs.get_i32("boots")
        except OSError:
            pass
        count = (count + 1) & CLOCK
        nvs.set_i32("boots", count)
        nvs.commit()
    except Exception:
        pass
    return cause, count


async def main():
    speed_pwm, steer_pwm = PINS or (servo(SPEED_PIN), servo(STEER_PIN))
    truck = Truck(lambda us: steer_pwm.duty_u16(us * 65535 // 20000),
                  lambda us: speed_pwm.duty_u16(us * 65535 // 20000))
    timer = machine.Timer(0)
    timer.init(period=20, mode=machine.Timer.PERIODIC, callback=lambda t: truck.check())
    # If the program ever freezes, the chip restarts itself and the truck stops.
    dog = machine.WDT(timeout=WDT_IDLE_MS)
    truck.wdt = dog.feed

    def wdt_time(ms):
        try:
            machine.WDT(timeout=ms).feed()
        except Exception:
            dog.feed()
    truck.wdt_time = wdt_time
    print("Both signals at neutral")
    info = boot_info()
    print("Truck program %s. Started by: %s. Start number %d" % (VERSION, info[0], info[1]))

    wlan = network.WLAN(network.STA_IF)
    wlan.active(True)
    no_naps(wlan)
    joined, fails = False, 0
    while True:
        began = time.ticks_ms()
        try:
            await join_wifi(wlan, truck, joined)
            joined = True
            began = time.ticks_ms()
            await Session(truck, wlan, info).run()
        except Exception as e:
            print("Connection:", repr(e))
        # Try again quickly at first, then less often.
        fails = 0 if time.ticks_diff(time.ticks_ms(), began) > 15000 else fails + 1
        truck.wdt()
        gc.collect()               # give back the old connection's memory
        await asyncio.sleep_ms(min(200 << min(fails, 5), 5000))


def run(pins):
    global PINS
    PINS = pins                    # speed controller, steering
    try:
        asyncio.run(main())
    except BaseException as e:
        for p in PINS:
            p.duty_u16(NEUTRAL * 65535 // 20000)
        if isinstance(e, KeyboardInterrupt):   # the PC's CHECK or SETUP is taking over the USB cable
            machine.WDT(timeout=60000).feed()
            raise
        print("Program stopped:", repr(e), "- starting again")
        time.sleep_ms(1000)
        machine.reset()
