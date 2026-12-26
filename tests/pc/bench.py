"""Input-to-wire delay, version 1 against version 2, measured the same way.
usage: bench.py v1|v2 steps|ramp|stall|cpu      (one fresh process per measurement)
The wheel is a script. The relay is in another process. Both use the same Windows clock (QPC)."""
import json, os, random, socket, subprocess, sys, tempfile, threading, time
HERE = os.path.dirname(os.path.abspath(__file__))
which, mode = sys.argv[1], sys.argv[2]
PORT = int(os.environ.get('BENCH_PORT') or 8823)
os.environ["SDL_VIDEODRIVER"] = "dummy"
if which == "relay":
    from rig import Relay
    r = Relay(PORT)
    sys.stdin.readline()
    r.close()
    print(json.dumps(r.wire))
    sys.exit()
tmp = tempfile.mkdtemp()
os.environ.update(RC_LOGS=tmp, RC_SETTINGS=os.path.join(tmp, "settings.json"), RC_NO_BROWSER="1")
from rig import CAL, CFG, Stick
relay = subprocess.Popen([sys.executable, os.path.abspath(__file__), "relay", "x"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
time.sleep(1.5)
cfg = dict(CFG, port=PORT)
stall = []
if mode == "stall":                       # a network that stops moving for 2.5 s, three times, with tiny buffers
    cfg["port"] = PORT + 1
    ls = socket.socket()
    ls.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 512)
    ls.bind(("127.0.0.1", PORT + 1)); ls.listen(1)
    def pump(a, b, gate):
        try:
            while True:
                while gate and any(s <= time.perf_counter() < e for s, e in stall):
                    time.sleep(0.005)
                d = a.recv(512)
                if not d: break
                b.sendall(d)
        except OSError: pass
    def accept():
        while True:
            a, _ = ls.accept()
            b = socket.create_connection(("127.0.0.1", PORT))
            b.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            threading.Thread(target=pump, args=(a, b, True), daemon=True).start()
            threading.Thread(target=pump, args=(b, a, False), daemon=True).start()
    threading.Thread(target=accept, daemon=True).start()
rnd, steps, t0 = random.Random(5), [], time.perf_counter() + 3
t = t0
while t < t0 + 12:
    steps.append(t)
    t += rnd.uniform(0.15, 0.35)
def wheel(now):
    if mode in ("ramp", "stall"):         # steady turning, one full sweep each way in 2 s
        x = (now - t0) % 4 / 2
        return -0.3 + 0.6 * (x if x < 1 else 2 - x)
    n = sum(1 for s in steps if s <= now)
    return 0.2 if n % 2 else -0.2
stick = Stick(); stick.fn = wheel
if mode == "stall":
    stall += [(t0 + 1 + i * 4, t0 + 3.5 + i * 4) for i in range(3)]
SECONDS = 15.5
cpu0 = time.process_time()
if which == "v1":
    sys.path.insert(0, os.path.join(HERE, "v1"))
    for m in ("link", "wheel", "tension"): sys.modules.pop(m, None)
    import drive
    drive.SETTINGS = os.path.join(tmp, "settings.json"); drive.HERE = os.path.join(tmp, "pc")
    app = drive.App(); app.stick = stick
    app.s.update(wheel=CAL, wheel_name=stick.get_name(), steer_gain=3.0)
    link = drive.Link(cfg); link.start()
    app.drive(link, frames=int(SECONDS * 60)); link.close()
    from wheel import Wheel, to_pulses
    s = app.s
else:
    import drive
    json.dump({"tuned": 3, "wheel": CAL, "wheel_name": stick.get_name()}, open(drive.SETTINGS, "w"))
    e = drive.Engine(cfg, port=8829, dashboard=False, single=False); e.find_stick = lambda: stick
    e.run(SECONDS)
    s = e.s
    from wheel import Wheel, to_pulses
cpu = (time.process_time() - cpu0) / SECONDS * 100
out, _ = relay.communicate("\n", timeout=10)
wire = json.loads(out)
class At:
    def __init__(self, t): self.t = t
    def get_axis(self, i): return wheel(self.t) if i == 0 else 1.0
def want(t): return to_pulses(Wheel(At(t), CAL).steering(), 0, 0, s)[0]
def show(name, d):
    d.sort()
    print("%s %-6s %-28s median %6.1f ms   95%% %6.1f ms   max %6.1f ms   (n=%d)" % (which, mode, name, d[len(d)//2], d[int(len(d)*.95)], d[-1], len(d)))
if mode == "steps":
    d = []
    for a, b in zip(steps, steps[1:]):
        hit = next((w[0] for w in wire if a <= w[0] < b and w[3] == want(a + 0.0001)), None)
        if hit: d.append((hit - a) * 1000)
    show("wheel step to relay", d)
else:
    def age(w):                            # how old is this position on arrival?
        lo, best = w[0], None
        for ms in range(0, 6000):
            if abs(want(w[0] - ms / 1000) - w[3]) <= 1: return ms
        return 6000
    good = [w for w in wire if t0 + 1 < w[0] < t0 + 12]
    # what the truck acts on, sampled every 5 ms
    ages, i, x = [], 0, t0 + 1.5
    if mode == "ramp":
        while x < t0 + 11.5:
            while i + 1 < len(good) and good[i + 1][0] <= x: i += 1
            ages.append(age(good[i]) + (x - good[i][0]) * 1000); x += 0.02
        show("position age at the relay", ages)
    else:
        for s0, e0 in stall:
            after = [w for w in wire if e0 <= w[0] < e0 + 0.4]
            old = [w for w in after if age(w) > 100 and w[0] < e0 + 0.35]
            fresh = next((w[0] for w in after if age(w) < 60), e0 + 0.4)
            print("%s stall  after a 2.5 s stall: %d old commands delivered, first fresh one after %.0f ms" % (which, len(old), (fresh - e0) * 1000))
print("%s %s cpu %.0f%% of one core, %.0f commands a second" % (which, mode, cpu, len([w for w in wire if t0 < w[0] < t0 + 12]) / 12))
sys.stdout.flush()
os._exit(0)
