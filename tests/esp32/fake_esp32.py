"""A strict pretend ESP32 for tests on a PC. Written from the MicroPython 1.29.0 source
(ports/esp32). Anything the real board refuses, or that isn't listed here, fails."""
import asyncio as _aio, builtins, errno, importlib.util, json, os, socket as _sock, sys, tempfile, threading, time as _time, types

HERE = os.path.dirname(os.path.abspath(__file__))
MAIN = os.path.join(HERE, "..", "..", "esp32", "truck.py")
MASK = 0x3FFFFFFF
CFG = {"wifi_name": "test", "wifi_password": "testtest", "host": "127.0.0.1", "port": 8801,
       "tls": False, "relay_key": "fake-relay-key", "drive_key": "22" * 32}


class Board:
    """What the pretend board did."""
    def __init__(self):
        self.wires, self.log, self.timers, self.wdt, self.feeds = {}, [], [], [], 0
        self.nvs, self.wifi, self.nodelay, self.cause, self.raw_cause = {}, None, 0, 1, 1
        self.fail_optional = False


board = Board()


class Pin:
    def __init__(self, n):
        assert n in (25, 26)
        self.n = n


class PWM:
    def __init__(self, pin, freq=-1, *, duty=-1, duty_u16=-1, duty_ns=-1, invert=False):
        if duty_ns != -1:
            raise RuntimeError("PWM is inactive")
        assert isinstance(pin, Pin) and freq == 50 and 0 <= duty_u16 <= 65535
        self.pin = pin.n
        self.duty_u16(duty_u16)

    def duty_u16(self, v):
        assert type(v) is int and 0 <= v <= 65535
        us = round(v * 20000 / 65535)
        board.wires[self.pin] = us
        board.log.append((_time.monotonic(), self.pin, us))

    def duty_ns(self, v=None):
        raise RuntimeError("PWM is inactive")


class Timer:
    ONE_SHOT, PERIODIC = 0, 1

    def __init__(self, id=-1):
        if id > 3:
            raise ValueError("Timer doesn't exist")
        self.stopped = False

    def init(self, *, mode=1, callback=None, period=0xFFFFFFFF, hard=False):
        if hard:
            raise ValueError("hard Timers are not implemented")
        board.timers.append(self)

        def loop():
            while not self.stopped:
                _time.sleep(period / 1000)
                callback(self)
        threading.Thread(target=loop, daemon=True).start()


class WDT:
    def __init__(self, id=0, timeout=5000):
        assert id == 0 and timeout > 0
        board.wdt.append(timeout)

    def feed(self):
        board.feeds += 1


class _Mem:
    def __getitem__(self, a):
        assert a == 0x3FF48034
        return board.raw_cause


machine = types.SimpleNamespace(
    Pin=Pin, PWM=PWM, Timer=Timer, WDT=WDT, mem32=_Mem(), reset_cause=lambda: board.cause,
    PWRON_RESET=1, HARD_RESET=2, WDT_RESET=3, DEEPSLEEP_RESET=4, SOFT_RESET=5)


class NVS:
    def __init__(self, name):
        if board.fail_optional:
            raise OSError("no NVS")

    def get_i32(self, k):
        if k not in board.nvs:
            raise OSError(-4354, "ESP_ERR_NVS_NOT_FOUND")
        return board.nvs[k]

    def set_i32(self, k, v):
        board.nvs[k] = v

    def commit(self):
        pass


class WLAN:
    PM_NONE = 0

    def __init__(self, i):
        assert i == 0
        board.wifi, self.on, self.up, self.pm, self.auto = self, False, False, None, True
        self.can_join, self.connects, self.disconnects = True, 0, 0

    def active(self, on):
        self.on = on

    def config(self, **kw):
        assert set(kw) <= {"pm"} and self.on
        if board.fail_optional:
            raise ValueError("unknown config param")
        self.pm = kw["pm"]

    def connect(self, name, key):
        assert self.on
        self.connects += 1
        self.up = self.can_join

    def disconnect(self):
        self.disconnects += 1
        self.up = False

    def isconnected(self):
        return self.up

    def status(self, what=None):
        if what is None:
            return 1010 if self.up else 201
        if what != "rssi":
            raise ValueError("unknown status param")
        if not self.up:
            raise OSError("not connected")
        return -44


network = types.SimpleNamespace(WLAN=WLAN, STA_IF=0)


# ---- MicroPython's time, socket, ssl and asyncio, with only what the ESP32 has ----
class Clock:
    offset = 0


def ticks_ms():
    return (int(_time.monotonic() * 1000) + Clock.offset) & MASK


def ticks_diff(a, b):
    return ((a - b + 0x20000000) & MASK) - 0x20000000


mp_time = types.SimpleNamespace(ticks_ms=ticks_ms, ticks_diff=ticks_diff, sleep_ms=lambda ms: _time.sleep(ms / 1000))
BLOCK = (errno.EAGAIN, errno.EWOULDBLOCK, 10035, 10057)


class Socket:
    def __init__(self, *a):
        self.s = _sock.socket(*a[:3])
        self.s.setblocking(True)

    def setblocking(self, on):
        self.s.setblocking(on)

    def setsockopt(self, level, opt, val):
        if board.fail_optional:
            raise OSError(errno.EINVAL)
        assert (level, opt) == (6, 1)
        board.nodelay += 1

    def connect(self, a):
        try:
            self.s.connect(a)
        except BlockingIOError:
            raise OSError(errno.EINPROGRESS, "EINPROGRESS")

    def _do(self, f, *a):
        try:
            return f(*a)
        except OSError as e:
            if e.errno in BLOCK or getattr(e, "winerror", 0) in BLOCK:
                return None
            raise

    def readinto(self, b):
        return self._do(self.s.recv_into, b)

    def read(self, n):
        return self._do(self.s.recv, n)

    def write(self, b):
        if Socket.stuck:
            return None
        return self._do(self.s.send, b)

    def close(self):
        self.s.close()

    stuck = False


class TlsSocket:              # like the real one: no setsockopt
    def __init__(self, raw):
        self.raw = raw
        self.s, self.readinto, self.read, self.write, self.close, self.setblocking = (
            raw.s, raw.readinto, raw.read, raw.write, raw.close, raw.setblocking)


class SSLContext:
    def __init__(self, proto):
        self.verify_mode = 2

    def wrap_socket(self, s, *, server_side=False, do_handshake_on_connect=True, server_hostname=None):
        assert isinstance(s, Socket) and do_handshake_on_connect is False and server_hostname
        return TlsSocket(s)


mp_ssl = types.SimpleNamespace(SSLContext=SSLContext, PROTOCOL_TLS_CLIENT=0, CERT_NONE=0)
mp_socket = types.SimpleNamespace(
    socket=Socket, getaddrinfo=lambda h, p, af, t: _sock.getaddrinfo(h, p, _sock.AF_INET, t),
    AF_INET=2, SOCK_STREAM=1, IPPROTO_TCP=6, TCP_NODELAY=1)


class Stream:                 # a copy of extmod/asyncio/stream.py's behaviour
    def __init__(self, s):
        self.s, self.out_buf = s, b""

    async def _ready(self, add, remove):
        loop, f, fd = _aio.get_running_loop(), None, self.s.s
        f = loop.create_future()
        getattr(loop, add)(fd, lambda: f.done() or f.set_result(None))
        try:
            await f
        finally:
            if fd.fileno() >= 0:
                getattr(loop, remove)(fd)

    async def readinto(self, buf):
        await self._ready("add_reader", "remove_reader")
        return self.s.readinto(buf)

    async def readline(self):
        line = b""
        while not line.endswith(b"\n"):
            await self._ready("add_reader", "remove_reader")
            c = self.s.read(1)
            if c == b"":
                break
            line += c or b""
        return line

    def write(self, b):
        self.out_buf += b

    async def drain(self):
        while self.out_buf:
            await self._ready("add_writer", "remove_writer")
            n = self.s.write(self.out_buf)
            self.out_buf = self.out_buf[n or 0:]


mp_asyncio = types.SimpleNamespace(
    run=None, wait_for=_aio.wait_for, create_task=_aio.create_task, StreamWriter=Stream, StreamReader=Stream,
    sleep_ms=lambda ms: _aio.sleep(ms / 1000))
fake_gc = types.SimpleNamespace(collect=lambda: 0, mem_free=lambda: 90000)


def load_main(path=MAIN, cfg=CFG):
    """Imports esp32/truck.py as if it was on the board."""
    here = sys.modules[__name__]
    swap = {"machine": machine, "network": network, "time": mp_time, "socket": mp_socket, "ssl": mp_ssl,
            "asyncio": mp_asyncio, "gc": fake_gc, "esp32": types.SimpleNamespace(NVS=NVS), "fake_esp32": here}
    old = {k: sys.modules.get(k) for k in swap}
    sys.modules.update(swap)
    cwd = os.getcwd()
    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, "config.json"), "w") as f:
            json.dump(cfg, f)
        os.chdir(d)
        try:
            spec = importlib.util.spec_from_file_location("truck_main", path)
            m = importlib.util.module_from_spec(spec)
            real = vars(builtins)
            m.__dict__["__builtins__"] = dict(real, __import__=lambda n, *a, **k: (
                swap[n] if n in swap else __import__(n, *a, **k)))
            spec.loader.exec_module(m)
        finally:
            os.chdir(cwd)
            for k, v in old.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v
    return m
