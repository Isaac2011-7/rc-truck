# Runs inside real MicroPython (see real_micropython.mjs).
import sys, time, gc, binascii, hashlib
sys.path.append("/")
print(sys.implementation)


class Any:
    def __getattr__(self, n):
        return None


for name in ("machine", "network", "socket", "ssl"):
    try:
        __import__(name)
    except ImportError:
        sys.modules[name] = Any()
import random


class Os:                       # this build has no os.urandom (the ESP32 has it: v1 used it)
    urandom = staticmethod(lambda n: bytes([random.getrandbits(8) for _ in range(n)]))


sys.modules["os"] = Os
import truck_main as M
import v1_truck

compile(open("/check_wifi.py").read(), "check_wifi.py", "exec")
print("main.py loads, check_wifi.py compiles")
KEY = binascii.unhexlify("22" * 32)


def cmd(t, seq, sent, go, steer, speed):
    b = "C,%s,%d,%d,%d,%d,%d" % (t.nonce, seq, sent, go, steer, speed)
    return (b + "," + v1_truck.hmac8(KEY, b.encode()).decode()).encode()


def frame(m):
    return bytes([0x81, len(m)]) + m


ms = [1000]
w = {}
now = lambda: ms[0]
new = lambda C: C(lambda v: w.__setitem__(25, v), lambda v: w.__setitem__(26, v), now)
t = new(M.Truck)
seq = 0
for go, speed, n in ((0, 1500, 30), (1, 1500, 2), (1, 1700, 2)):
    for _ in range(n):
        ms[0] += 33
        seq += 1
        assert t.message(cmd(t, seq, ms[0] + 5, go, 1600, speed)) is True
assert t.armed and w == {25: 1600, 26: 1700}, (t.armed, t.why, w)
burst = []
for i in range(15):
    ms[0] += 33
    seq += 1
    burst.append(cmd(t, seq, ms[0] + 5, 1, 1000 + i, 1800))
t.commands(burst)
assert t.armed and w == {25: 1014, 26: 1800}
assert not t.message(burst[2]) and not t.message(b"C,x,y") and not t.message(b"\xff")
ms[0] += 801
t.check()
assert not t.armed and w == {25: 1500, 26: 1500} and t.why == "lost signal"
t.message(cmd(t, seq + 1, ms[0] + 5, 0, 1500, 1500))
t.commands([cmd(t, seq + 2, ms[0] + 5, 0, 1500, 1700), cmd(t, seq + 3, ms[0] + 5, 1, 1500, 1500)])
assert not t.armed


class Sock:
    def __init__(self, data=b"", most=999):
        self.data, self.most, self.sent = data, most, b""

    def readinto(self, b):
        n = min(len(b), len(self.data), self.most)
        if not n:
            return None
        b[:n] = self.data[:n]
        self.data = self.data[n:]
        return n

    def write(self, b):
        self.sent += b[:self.most]
        return min(self.most, len(b))


ws = M.WebSocket()
ws.sock = Sock(most=7)
msg = b"S," + b"abc123" * 15
assert ws.send(msg)
assert not ws.send(b"next")
while ws.out:
    ws.flush()
f = ws.sock.sent
start = f.find(b"\x81")
assert f[0] == 0x81 and f[1] == 0x80 | len(msg)
assert bytes([b ^ f[2 + (i & 3)] for i, b in enumerate(f[6:6 + len(msg)])]) == msg
assert ws.send(b"", 9)

# the timer's check must not need memory
gc.collect()
gc.disable()
ms[0] = 50000
t.last_ok = ms[0] - 900
gc.collect()
a = gc.mem_alloc()
t.check()
b = gc.mem_alloc()
print("memory used by the safety timer when it stops the truck:", b - a, "bytes (includes the test's own integers)")
t.check()
print("and when it has nothing to do:", gc.mem_alloc() - b)
gc.enable()

# one session object, no network: messages, statuses and the info message
class Wlan:
    pass


s = M.Session(t, Wlan(), ("power-on", 3))
s.ws.sock = Sock()
s.handle([b"J,pc"])
s.tell()
assert b"\x81" in s.ws.sock.sent and not s.want_info
print("info and status messages build")
assert M.boot_info()[1] in (0, 1)


# ---- time per command, v1 against v2 ----
def many(t, n):
    t.new_session()
    return [cmd(t, i + 1, ms[0] + 5, 0, 1000 + i % 1000, 1500) for i in range(n)]


def v1_recv(t, data):               # what v1 did for each frame, without its three waits
    at = 0
    while at < len(data):
        a, b = data[at:at + 2]
        n = b & 127
        d = data[at + 2:at + 2 + n]
        at += 2 + n
        t.message(d.decode())


def v1_send(data):
    data = data.encode()
    mask = Os.urandom(4)
    return bytes([0x81, 0x80 | len(data)]) + mask + bytes(b ^ mask[i & 3] for i, b in enumerate(data))


N = 300
v1 = new(v1_truck.Truck)
v2 = new(M.Truck)
now = time.ticks_us if hasattr(time, "ticks_us") else lambda: time.ticks_ms() * 1000
best = {}


def clock(name, f, per):
    lo = None
    for _ in range(7):
        x = f(None)
        gc.collect()
        a = now()
        f(x)
        d = time.ticks_diff(now(), a) / per
        lo = d if lo is None or d < lo else lo
    best[name] = lo
    print("%-34s %7.1f us" % (name, lo))


def f1(x):
    if x is None:
        return b"".join(frame(m) for m in many(v1, N))
    v1_recv(v1, x)


def f2(x):
    if x is None:
        return [frame(m) for m in many(v2, N)]
    ws = M.WebSocket()
    got = []
    for d in x:
        ws.buf[:len(d)] = d
        ws.end = len(d)
        ws.frames(got)
        v2.commands(got)
        got.clear()


def f3(x):
    if x is None:
        return [frame(m) for m in many(v2, N)]
    ws = M.WebSocket()
    got = []
    for d in x:
        ws.buf[:len(d)] = d
        ws.end = len(d)
        ws.frames(got)
    v2.commands(got)


STATUS = "S,0123456789abcdef,12345,12,1,driving,-44,12345"
ws = M.WebSocket()
clock("v1, one command", f1, N)
clock("v2, one command", f2, N)
clock("v2, each command in a backlog", f3, N)
clock("v1, build one status", lambda x: 1 if x is None else [v1_send(STATUS) for _ in range(N)] and None, N)


def f4(x):
    if x is None:
        ws.sock = Sock()
        ws.out = None
        return 1
    for _ in range(N):
        ws.sock.sent = b""
        ws.send(STATUS.encode())


clock("v2, build one status", f4, N)
x = f1(None)
gc.collect(); gc.disable(); a = gc.mem_alloc(); v1_recv(v1, x); m1 = gc.mem_alloc() - a; gc.enable()
x = f2(None)
gc.collect(); gc.disable(); a = gc.mem_alloc(); f2(x); m2 = gc.mem_alloc() - a; gc.enable()
print("memory used per command: v1 %d, v2 %d bytes" % (m1 // N, m2 // N))
print("REAL MICROPYTHON OK")
