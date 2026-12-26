"""The driving program. Start it with "2 - DRIVE.bat".

It only reads the wheel and talks to the truck. The dashboard runs as its own program (server.py),
so a slow or crashed page can't touch the driving."""
import collections, gc, hmac, json, os, secrets, socket, subprocess, sys, threading, time

# Keep reading the wheel while another window (the dashboard) is in front.
os.environ["SDL_JOYSTICK_ALLOW_BACKGROUND_EVENTS"] = "1"
os.environ.setdefault("PYGAME_HIDE_SUPPORT_PROMPT", "1")
import pygame
import fast, server
from journal import Journal, likely_cause
from link import FROZEN_S, Link, NEUTRAL, TOO_SLOW_MS
from tension import Tension
from wheel import GAS_START, Steady, Wheel, biggest_change, good_calibration, short_pedals, to_pulses

HERE = os.path.dirname(os.path.abspath(__file__))
KEYS, SETTINGS = os.path.join(HERE, "truck.json"), os.environ.get("RC_SETTINGS") or os.path.join(HERE, "settings.json")
HZ = 250                       # wheel readings a second
GAS_UP = 500 / 0.7              # like a car's engine: 0.7 s from standing to full power. Letting go is instant
RELEASED_S = 0.5               # pedals must be up this long before GO counts
REMOTE_SILENT_S = 0.5          # the phone remote sends 20 times a second. Quiet this long while it drives = stop
MIN_SPEED, MAX_SPEED, START_SPEED = 35, 100, 50      # below 35% the motor only whines
TUNED = 5                      # goes up when the steering feel changes, so saved settings follow once
DEFAULTS = {"speed_limit": 50, "steer_gain": 1.75, "steer_expo": 0.5, "steer_soften": 0.45, "tension": 10, "brake_limit": 50,
            "steer_range": 350, "steer_trim": 0, "steer_flip": False}
LIMITS = {"speed_limit": (MIN_SPEED, MAX_SPEED), "steer_gain": (1.0, 8.0), "steer_expo": (0, 0.7), "steer_soften": (0, 0.6),
          "tension": (0, 100), "brake_limit": (15, 60), "steer_range": (100, 400), "steer_trim": (-150, 150)}
WHOLE = ("speed_limit", "tension", "brake_limit", "steer_range", "steer_trim")
W, H = 460, 372
BG, INK, DIM = (18, 22, 28), (240, 243, 247), (150, 160, 172)
RED, GREEN, AMBER, BLUE = (200, 40, 42), (24, 140, 78), (196, 120, 16), (48, 112, 200)


def tidy(k, v):
    """A setting inside its limits, or None if it makes no sense."""
    if k == "steer_flip":
        return v if isinstance(v, bool) else None
    if k not in LIMITS or isinstance(v, bool) or not isinstance(v, (int, float)) or v != v:
        return None
    lo, hi = LIMITS[k]
    v = max(lo, min(hi, v))          # also fine for endless or absurdly long numbers
    return int(round(v)) if k in WHOLE else round(float(v), 2)


def load_settings(path=None):
    s = dict(DEFAULTS, wheel=None, wheel_name="", tuned=TUNED)
    try:
        with open(path or SETTINGS) as f:
            old = json.load(f)
        if not isinstance(old, dict):
            old = {}
    except (OSError, ValueError):
        old = {}
    for k in DEFAULTS:
        v = tidy(k, old.get(k))
        if v is not None:
            s[k] = v
    tuned = old.get("tuned", 0)
    if old and not (isinstance(tuned, (int, float)) and tuned >= TUNED):
        # On a real drive with 2.25 and 0.3, nearly half of the time was spent at full lock: far too twitchy.
        s["steer_gain"] = min(s["steer_gain"], DEFAULTS["steer_gain"])
        for k in ("steer_expo", "steer_soften", "brake_limit"):
            s[k] = max(s[k], DEFAULTS[k])
        if not isinstance(tuned, (int, float)) or tuned < 3:
            s["speed_limit"] = min(s["speed_limit"], START_SPEED)           # settings from version 1
    # Otherwise the speed limit is kept as the driver left it. (Going back to 50% at every start felt like a weak motor.)
    if good_calibration(old.get("wheel")):
        s["wheel"], s["wheel_name"] = old["wheel"], str(old.get("wheel_name", ""))
        b = s["wheel"]["brake"]
        if "G920" in s["wheel_name"] and short_pedals(s["wheel"]) == ["brake"] and b["rest"] > 0.9:
            b["full"] = -0.6            # learned half pressed, so it grabbed. This wheel's brake is stiff: 80% of its way counts as full
    return s


class OneAtATime:
    """Two driving windows would fight over the truck. A new one asks the old one to stop and close."""
    def __init__(self, port):
        self.addr = ("127.0.0.1", port)
        self.s = None
        for n in range(25):
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            if os.name == "nt":
                s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                s.bind(self.addr)
                s.setblocking(False)
                self.s = s
                return
            except OSError:
                try:
                    s.sendto(b"rc-truck quit", self.addr)
                except OSError:
                    pass
                s.close()
                time.sleep(0.2)

    def asked_to_quit(self):
        if not self.s:
            return False
        try:
            return self.s.recv(100) == b"rc-truck quit"
        except OSError:
            return False

    def close(self):
        if self.s:
            self.s.close()


class Dashboard:
    """The driving program's side of the dashboard. Sending and receiving never wait."""
    def __init__(self, port, log, start=True):
        self.port, self.log = port, log
        self.token = secrets.token_hex(16).encode()
        self.s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.s.bind(("127.0.0.1", 0))
        self.s.setblocking(False)
        self.peer, self.heard, self.last_id, self.server_pid = None, 0.0, 0, None
        self.proc, self.closing, self.opened = None, False, bool(os.environ.get("RC_NO_BROWSER"))
        self.thread = threading.Thread(target=self._keep_running, daemon=True, name="dashboard")
        if start:
            self.thread.start()

    def alive(self):
        return self.peer is not None and time.perf_counter() - self.heard < 2

    def send(self, state):
        if self.peer:
            try:
                self.s.sendto(self.token + json.dumps(state).encode(), self.peer)
            except OSError:
                pass

    def commands(self):
        out = []
        for _ in range(20):
            try:
                data, addr = self.s.recvfrom(4096)
            except BlockingIOError:
                break
            except OSError:              # Windows says "the other side is gone" this way
                continue
            if addr[0] != "127.0.0.1" or not hmac.compare_digest(data[:32], self.token):
                continue
            try:
                m = json.loads(data[32:])
            except ValueError:
                continue
            if addr != self.peer:
                self.peer, self.last_id = addr, 0
            self.heard = time.perf_counter()
            if m.get("t") == "hello":
                continue
            if m.get("t") not in ("stop", "quit"):
                if m.get("id", 0) <= self.last_id or abs(time.time() - m.get("ts", 0)) > 1:
                    continue             # a repeat, or too old to trust
            elif m.get("t") == "stop" and m.get("id", 0) <= self.last_id:
                continue
            self.last_id = max(self.last_id, m.get("id", 0))
            out.append(m)
        return out

    def _keep_running(self):
        tries = 0
        server.close_older(self.port)
        while not self.closing:
            if self.proc is None or self.proc.poll() is not None:
                if self.proc is not None:
                    self.log("dashboard program ended (code %s)" % self.proc.returncode)
                    if tries >= 8:
                        return
                    time.sleep(min(5, tries))
                    if self.closing:
                        return
                tries += 1
                try:
                    self.proc = subprocess.Popen(
                        [sys.executable, os.path.join(HERE, "server.py"), str(self.s.getsockname()[1])],
                        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        env=dict(os.environ, RC_TOKEN=self.token.decode(), RC_PORT=str(self.port)),
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                except OSError as e:
                    self.log("dashboard program didn't start: %r" % e)
                    return
            if not self.opened and self.alive():
                self.opened = True
                try:
                    import webbrowser
                    webbrowser.open("http://127.0.0.1:%d/" % self.port)
                except Exception:
                    pass
            time.sleep(0.2)

    def close(self):
        self.closing = True
        if self.thread.is_alive():
            self.thread.join(2)
        if self.proc:
            try:
                self.proc.stdin.close()      # this tells it to end
                self.proc.wait(3)
            except (OSError, subprocess.TimeoutExpired):
                self.proc.kill()
        self.s.close()


class Quit(Exception):
    pass


def remote_message(text):
    """What the phone remote said, or None if it makes no sense."""
    try:
        m = json.loads(text)
        s, g, k, t = str(m["s"])[:16], int(m["g"]), int(m["k"]), m["t"]
        x, p = float(m["x"]), float(m["p"])
    except (ValueError, KeyError, TypeError, OverflowError):
        return None
    if t not in (-1, 0, 1) or not (-1 <= x <= 1) or not (MIN_SPEED <= p <= MAX_SPEED):
        return None
    return {"s": s, "g": g, "k": k, "t": t, "x": x, "p": p}


class Engine:
    def __init__(self, cfg, port=server.PORT, dashboard=True, single=True, ssl_context=None):
        fast.boost_process()
        self.log = Journal("drive", (cfg.get("relay_key"), cfg.get("drive_key")))
        self.run_id = "%x" % int(time.time() * 1000)
        self.one = OneAtATime(port + 20000) if single else None
        pygame.display.init()
        pygame.joystick.init()
        pygame.font.init()
        # No title bar: dragging a title bar makes Windows freeze the whole program.
        self.screen = pygame.display.set_mode((W, H), pygame.NOFRAME)
        pygame.display.set_caption("RC truck")
        self.fonts, self.words = {}, {}
        for size, name in ((14, "segoeui"), (18, "segoeui"), (30, "segoeuib")):
            path = "C:/Windows/Fonts/%s.ttf" % name
            self.fonts[size] = pygame.font.Font(path if os.path.exists(path) else None, size)
        self.s = load_settings()
        self.saved, self.changed_at = json.dumps(self.s), None
        self.stick = self.wheel = self.tension = None
        self.lesson = self.prompt = None
        self.seen_lo, self.seen_hi = [], []
        self.note, self.pending_go, self.up_since, self.wheel_was = "", None, None, False
        self.steer = self.gas = self.brake = 0.0
        self.rise = float(NEUTRAL)  # the gas signal on its way up
        self.pace = 0.0             # a guess at how fast the truck goes, 0 to 1
        self.pulse, self.speed = NEUTRAL, NEUTRAL
        self.hold_steer, self.hold_speed = Steady(3), Steady(3)
        self.grab = None
        self.drawn = None
        self.next_look = self.next_state = self.next_draw = self.next_log = 0.0
        self.worst_gap, self.ticks = 0.0, 0
        self.t0 = self.last_tick = time.perf_counter()
        self.relay_time, self.truck_time, self.online_was, self.drops, self.said = 0.0, 0.0, False, 0, None
        self.link = Link(cfg, ssl_context, self.log)
        self.driver = "wheel"       # who gave the GO: "wheel" or "phone". Every stop gives it back to the wheel
        self.remote_on = False      # the owner switches the phone remote on, each time
        self.rem, self.rem_up, self.rem_note, self.next_tell = None, None, "", 0.0
        self.rem_inbox = collections.deque(maxlen=200)
        self.link.on_remote = self.rem_inbox.append
        self.dash = Dashboard(port, self.log, dashboard)
        self.log("start: speed limit %d%%, steering gain %.2f, %d wheel readings a second" % (
            self.s["speed_limit"], self.s["steer_gain"], HZ))

    # ---- the wheel ----
    def find_stick(self):
        best = None
        for i in range(pygame.joystick.get_count()):
            j = pygame.joystick.Joystick(i)
            if j.get_numaxes() >= 2:
                best = j
                if "wheel" in j.get_name().lower() or "logitech" in j.get_name().lower():
                    break
        return best

    def look_for_wheel(self):
        j = self.find_stick()
        if not j:
            return
        self.stick, self.wheel_was = j, True
        self.log("wheel: " + j.get_name())
        self.tension = Tension(j)
        self.tension.set(self.s["tension"])
        self.log("wheel tension: " + self.tension.status)
        self.use_calibration()

    def use_calibration(self):
        c = self.s["wheel"]
        if not c or self.s["wheel_name"] != self.stick.get_name() or \
                max(c[n]["axis"] for n in ("steer", "gas", "brake")) >= self.stick.get_numaxes():
            return self.start_lesson()
        self.wheel = Wheel(self.stick, c)
        self.up_since = None
        short = short_pedals(c)
        if short:
            self.note = "The %s learned only part of its travel. Press W to fix it." % " and ".join(short)
            self.log("suspicious pedal setup: " + ", ".join(short))

    def lose_wheel(self):
        self.stop("the wheel was unplugged")
        self.stick = self.wheel = self.lesson = self.prompt = None
        if self.tension:
            self.tension.close()
            self.tension = None

    # ---- learning the wheel: each "yield" waits for Enter or a wheel button ----
    def start_lesson(self):
        if self.stick and not self.link.armed and not self.link.want_go and not self.pending_go:
            self.wheel = None
            self.lesson = self.learn()
            self.next_prompt(None)

    def next_prompt(self, answer):
        try:
            self.prompt = self.lesson.send(answer)
            now = self.axes()
            self.seen_lo, self.seen_hi = list(now), list(now)
        except StopIteration:
            self.lesson = self.prompt = None
            self.save_now()
            self.note = "The wheel is set up"
            self.use_calibration()

    def axes(self):
        return [self.stick.get_axis(i) for i in range(self.stick.get_numaxes())]

    def learn(self):
        def ask(title, *body):
            return {"title": title, "body": list(body), "wait": "enter"}

        def button(title, *body):
            return {"title": title, "body": list(body), "wait": "button"}
        yield ask("Let's learn your wheel", "Press each pedal all the way down once.", "Then let go of everything.")
        rest = yield ask("Hands and feet off", "Wheel straight ahead, pedals up.")
        while True:
            left = yield ask("Turn LEFT and hold", "Turn as far as you want for full steering.")
            right = yield ask("Turn RIGHT and hold", "The same amount the other way.")
            ax = biggest_change(left, right)
            if ax is not None and (left[ax] - rest[ax]) * (right[ax] - rest[ax]) < 0 and \
                    min(abs(left[ax] - rest[ax]), abs(right[ax] - rest[ax])) > 0.1:
                break
            yield ask("I didn't see that", "Turn the wheel further each way.")
        cal = {"steer": {"axis": ax, "rest": rest[ax], "left": left[ax], "right": right[ax]}}
        for name, word in (("gas", "GAS"), ("brake", "BRAKE")):
            short = 0
            while True:
                full = yield ask("Hold the %s pedal down" % word, "Push hard, all the way to the end.", "Keep the wheel straight.")
                a = biggest_change(rest, full, skip=(ax,))
                if a is not None:
                    down = full[a] > rest[a]
                    end = self.seen_hi[a] if down else self.seen_lo[a]        # the furthest point counts
                    same = name == "brake" and a == cal["gas"]["axis"] and (end - rest[a]) * (cal["gas"]["full"] - rest[a]) > 0
                    if not same:
                        cal[name] = {"axis": a, "rest": rest[a], "full": end}
                        if not short_pedals({"gas": cal[name], "brake": cal[name]}) or short >= 2:
                            break
                        short += 1
                        yield ask("The %s pedal only moved part of the way" % word, "Some brake pedals are very stiff. That's normal.", "Let go, then we try again. Push harder.")
                        continue
                yield ask("I didn't see that", "Press only the %s pedal, all the way." % word)
        yield ask("Let go of the pedals")
        cal["go"] = yield button("Press the button you want for GO", "Any button on the wheel.")
        cal["stop"] = cal["go"]
        while cal["stop"] == cal["go"]:
            cal["stop"] = yield button("Press the button you want for STOP", "Pick a different one that's easy to reach fast.")
        self.s["wheel"], self.s["wheel_name"] = cal, self.stick.get_name()

    # ---- go, stop and settings ----
    def stop(self, why="", note=""):
        if self.link.want_go or self.link.armed or self.pending_go:
            self.log("STOP: " + (why or note or "asked"))
        self.pending_go = None
        self.link.stop(why)
        if self.driver == "phone":
            self.driver, self.up_since = "wheel", None
        if note:
            self.note = note

    def ask_go(self, who="wheel"):
        """The same rules for the wheel button, the keyboard, the dashboard and the phone remote."""
        k, phone = self.link, who == "phone"
        if k.replaced and not phone:
            k.take_back()
            self.note = "Taking the truck back. Then press GO again."
            return
        no = ""
        if phone and not self.remote_on:
            no = "Turn the phone remote on at the PC"
        elif self.lesson or (not phone and not self.wheel):
            no = "Set up the wheel first"
        elif k.want_go or self.pending_go:
            if phone and self.driver != "phone":
                self.rem_note = "The wheel is driving. Press STOP first"
            return
        elif not k.truck_online():
            no = "The truck isn't connected yet"
        elif phone and (not self.rem or self.rem["t"] or self.rem_up is None):
            no = "Let go of Forward and Back, then press GO"
        elif not phone and (self.gas or self.brake or self.up_since is None):
            no = "Press each pedal once, then let go of both"
        elif k.delay_ms is not None and k.delay_ms > TOO_SLOW_MS:
            no = "The delay is too long right now"
        if phone:
            self.rem_note = no
        else:
            self.note = no
        if not no:
            self.driver, self.pending_go = who, time.perf_counter()
            if phone:
                self.up_since, self.note = self.rem_up, ""

    # ---- the phone remote ----
    def set_remote(self, on):
        self.remote_on, self.rem_note = bool(on), ""
        self.log("phone remote " + ("on" if self.remote_on else "off"))
        if not self.remote_on and self.driver == "phone":
            self.stop("the phone remote was turned off")

    def from_remote(self, now):
        while self.rem_inbox:
            text = self.rem_inbox.popleft()
            if text is None:
                if self.driver == "phone":
                    self.stop("the phone left")
                self.rem = self.rem_up = None
                continue
            m = remote_message(text)
            if not m:
                continue
            old = self.rem
            same = bool(old) and old["s"] == m["s"]
            if old and not same and self.driver == "phone":
                self.stop("another phone took over")
            if m["t"]:
                self.rem_up = None
            elif self.rem_up is None or not same or now - old["at"] > REMOTE_SILENT_S:
                self.rem_up = now
            m["at"], self.rem = now, m
            if same and m["k"] != old["k"]:
                self.rem_note = ""
                self.stop("the phone pressed STOP", "Stopped from the phone")
            elif same and m["g"] != old["g"]:
                self.ask_go("phone")
        if self.driver == "phone" and (not self.rem or now - self.rem["at"] > REMOTE_SILENT_S):
            self.stop("the phone went quiet")
        if self.rem and now - self.rem["at"] < 3 and now >= self.next_tell:
            self.next_tell = now + 0.25
            k = self.link
            st = "driving" if k.armed and k.want_go else "starting" if k.want_go or self.pending_go else "stopped"
            why = self.rem_note or ("Turn the phone remote on at the PC" if not self.remote_on else
                                    "" if st != "stopped" else k.pc_why or ("" if k.why in ("driving", "waiting for the PC") else k.why))
            k.tell("M," + json.dumps({"st": st, "by": self.driver, "truck": k.truck_online(), "on": self.remote_on,
                                      "max": self.s["speed_limit"], "why": why[:70]}, separators=(",", ":")))

    def check_go(self, now):
        """GO starts once both pedals have been up for half a second."""
        if self.pending_go is None:
            return
        if self.up_since is None:
            self.pending_go = None
            self.note = "Let go of both pedals, then press GO again"
        elif not self.link.truck_online() or now - self.pending_go > 3:
            self.pending_go = None
            self.note = "The truck didn't answer. Press GO again"
        elif now - self.up_since >= RELEASED_S and not self.link.armed:       # right after a STOP: wait until the truck has stopped
            self.pending_go = None
            self.log("GO")
            self.link.go()

    def set(self, k, v):
        v = tidy(k, v)
        if v is None or (k == "steer_flip" and (self.link.armed or self.link.want_go)):
            return
        if self.s[k] != v:
            self.s[k] = v
            self.changed_at = time.perf_counter()

    def save_now(self):
        self.changed_at = None
        text = json.dumps(self.s)
        if text != self.saved:
            self.saved = text
            self.log.save(SETTINGS, json.loads(text))

    def key(self, k):
        s = self.s
        if k == pygame.K_ESCAPE:
            raise Quit
        if k in (pygame.K_RETURN, pygame.K_KP_ENTER):
            self.enter()
        elif self.lesson:
            pass
        elif k in (pygame.K_EQUALS, pygame.K_PLUS, pygame.K_KP_PLUS):
            self.set("speed_limit", s["speed_limit"] + 5)
        elif k in (pygame.K_MINUS, pygame.K_KP_MINUS):
            self.set("speed_limit", s["speed_limit"] - 5)
        elif k == pygame.K_RIGHTBRACKET:
            self.set("steer_gain", s["steer_gain"] + 0.25)
        elif k == pygame.K_LEFTBRACKET:
            self.set("steer_gain", s["steer_gain"] - 0.25)
        elif k == pygame.K_LEFT:
            self.set("steer_trim", s["steer_trim"] - 5)
        elif k == pygame.K_RIGHT:
            self.set("steer_trim", s["steer_trim"] + 5)
        elif k == pygame.K_f and not self.link.armed:
            self.set("steer_flip", not s["steer_flip"])
        elif k == pygame.K_w and not self.link.armed and not self.link.want_go:
            self.start_lesson()
        else:
            self.stop("you stopped it", "Stopped")            # space or any other key

    def enter(self):
        if self.lesson:
            if self.prompt["wait"] == "enter":
                self.next_prompt(self.axes())
        else:
            self.ask_go()

    def click(self, pos):
        for name, r in self.buttons().items():
            if r.collidepoint(pos):
                if name == "stop":
                    self.stop("you stopped it", "Stopped")
                elif name == "go":
                    self.enter()
                elif name == "close":
                    raise Quit
                elif not self.lesson:
                    k, step = name
                    self.set(k, self.s[k] + step)
                return
        if pos[1] < 84:
            self.grab = pos                                    # move the window by its coloured bar

    def events(self):
        for e in pygame.event.get():
            if e.type == pygame.QUIT:
                raise Quit
            if e.type == pygame.JOYDEVICEREMOVED and self.stick and e.instance_id == self.stick.get_instance_id():
                self.lose_wheel()
            elif e.type == pygame.JOYBUTTONDOWN and self.stick and getattr(e, "instance_id", None) in (None, self.stick.get_instance_id()):
                if self.lesson:
                    if self.prompt["wait"] == "button":
                        self.next_prompt(e.button)
                elif self.wheel and e.button == self.s["wheel"]["stop"]:
                    self.stop("you stopped it", "Stopped")
                elif self.wheel and e.button == self.s["wheel"]["go"]:
                    self.ask_go()
            elif e.type == pygame.KEYDOWN:
                self.key(e.key)
            elif e.type == pygame.MOUSEBUTTONDOWN and e.button == 1:
                self.click(e.pos)
            elif e.type == pygame.MOUSEBUTTONUP:
                self.grab = None
            elif e.type == pygame.MOUSEMOTION and self.grab and e.buttons[0]:
                try:
                    x, y = pygame.display.get_window_position()
                    pygame.display.set_window_position((x + e.pos[0] - self.grab[0], y + e.pos[1] - self.grab[1]))
                except (AttributeError, pygame.error):
                    self.grab = None

    def from_page(self):
        for m in self.dash.commands():
            t = m["t"]
            if t == "quit":
                raise Quit
            if t == "stop":
                self.stop("you stopped it", "Stopped")
            elif t == "go" and not self.lesson:
                self.ask_go()
            elif t == "enter" and self.lesson:
                self.enter()
            elif t == "learn":
                self.start_lesson()
            elif t == "remote":
                self.set_remote(m.get("on"))
            elif t == "set":
                self.set(m.get("k"), m.get("v"))

    # ---- the loop ----
    def tick(self):
        now = time.perf_counter()
        gap, self.last_tick = now - self.last_tick, now
        self.ticks += 1
        self.worst_gap = max(self.worst_gap, gap)
        if gap > FROZEN_S:
            self.stop("the driving window froze")
            self.up_since = None
            self.log("the loop froze for %d ms" % (gap * 1000))
        self.events()
        self.from_page()
        if self.one and self.one.asked_to_quit():
            raise Quit
        if not self.stick and now >= self.next_look:
            self.next_look = now + 0.5
            self.look_for_wheel()
        k, s = self.link, self.s
        self.from_remote(now)
        if self.driver == "phone" and self.wheel and self.wheel.pedal("brake") > 0.15:
            self.stop("the brake pedal was pressed")          # the driver at the PC can always take it away
        phone = self.driver == "phone"
        if phone or self.wheel:
            cfg = s
            if phone:
                t = self.rem["t"]
                self.steer, self.gas, self.brake = self.rem["x"], float(t > 0), float(t < 0)
                # A thumb on a screen needs no extra sharpness. The PC's speed limit is the most the phone can ask for.
                cfg = dict(s, steer_gain=1.0, steer_expo=0.0, speed_limit=min(self.rem["p"], s["speed_limit"]))
            else:
                self.steer, self.gas, self.brake = self.wheel.steering(), self.wheel.pedal("gas"), self.wheel.pedal("brake")
            if self.gas or self.brake:
                self.up_since = None
            elif self.up_since is None:
                self.up_since = now
            self.check_go(now)
            # The truck gains and loses speed slower than the pedal moves, so lifting off in a turn doesn't jerk the steering.
            aim = self.gas * cfg["speed_limit"] / 100 if k.armed and not self.brake else 0.0
            self.pace += (aim - self.pace) * min(1.0, gap / (0.5 if aim > self.pace else 0.3 if self.brake else 0.8))
            pulse, speed = to_pulses(self.steer, self.gas, self.brake, cfg, self.pace)
            if not k.armed or speed <= NEUTRAL:
                self.rise = float(NEUTRAL)
            else:
                self.rise = min(float(speed), max(self.rise, NEUTRAL + 500 * GAS_START) + GAS_UP * min(gap, 0.05))
                speed = round(self.rise)
            side = s["steer_range"]
            self.pulse = self.hold_steer(pulse, self.steer == 0 or abs(pulse - 1500 - s["steer_trim"]) >= side)
            full = 500 * cfg["speed_limit"] / 100
            self.speed = self.hold_speed(speed, speed <= NEUTRAL or speed - NEUTRAL >= full - 1)
        else:
            self.steer = self.gas = self.brake = 0.0
            self.up_since, self.pulse, self.speed = None, NEUTRAL, NEUTRAL
            if self.lesson:
                a = self.axes()
                self.seen_lo = [min(x, y) for x, y in zip(self.seen_lo, a)]
                self.seen_hi = [max(x, y) for x, y in zip(self.seen_hi, a)]
        k.update(self.pulse, self.speed if k.want_go else NEUTRAL)
        self.count(now, min(gap, 1))
        if now >= self.next_state:
            self.next_state = now + 0.05
            self.dash.send(self.state())
        if now >= self.next_log:
            self.next_log = now + 0.25
            self.sample()
        if now >= self.next_draw:
            self.next_draw = now + 1 / 15
            self.draw()
            if self.tension:
                t = time.perf_counter()
                self.tension.set(s["tension"])
                t = time.perf_counter() - t
                if t > 0.02:
                    self.log("wheel tension took %d ms" % (t * 1000))
            if self.changed_at and now - self.changed_at > 1:
                self.save_now()

    def count(self, now, gap):
        k = self.link
        online = k.truck_online()
        self.relay_time += gap if k.relay_ok else 0
        self.truck_time += gap if online else 0
        self.drops += self.online_was and not online
        self.online_was = online
        what = (k.relay_ok, online, k.armed, k.want_go, k.why, k.pc_why, k.error)
        if what != self.said:
            self.said = what
            self.log("STATE relay=%d online=%d armed=%d go=%d truck says=%r pc says=%r err=%r" % what)

    def shown(self):
        """The state in words: colour, big text, small text."""
        k = self.link
        online = k.truck_online()
        if self.lesson:
            return BLUE, "WHEEL SETUP", self.prompt["title"]
        if not self.stick and self.driver != "phone":
            return RED, "NO WHEEL", "Plug in the wheel's USB and its power."
        why = k.pc_why or ("" if k.why in ("driving", "waiting for the PC") else k.why)
        small = self.note or (("Last stop: " + why) if why and not k.armed else "")
        if k.armed and k.want_go:
            return GREEN, "DRIVING", small
        if k.want_go or self.pending_go:
            return AMBER, "STARTING...", small
        if online:
            return BLUE, "STOPPED - press GO", small
        if k.replaced:
            return RED, "ANOTHER PC HAS IT", "Press GO to take the truck back."
        if k.relay_ok:
            return RED, "TRUCK NOT CONNECTED", self.note or "Is the truck on? Is the iPhone's hotspot on?"
        return RED, "NO CONNECTION", self.note or k.error

    def state(self):
        k, s = self.link, self.s
        median, p95 = k.delay_stats()
        out = (1 if not s["steer_flip"] else -1) * (self.pulse - NEUTRAL - s["steer_trim"]) / s["steer_range"]
        return {"t": "state", "ts": round(time.time(), 3), "run": self.run_id, "engine": True, "wheel": bool(self.stick),
                "wheel_name": self.stick.get_name() if self.stick else "", "relay_ok": k.relay_ok, "truck_online": k.truck_online(),
                "armed": k.armed, "want_go": bool(k.want_go or self.pending_go), "why": k.pc_why or k.why, "note": self.note, "error": k.error,
                "delay_ms": k.delay_ms, "delay_median": median, "delay_p95": p95, "rssi": k.rssi,
                "steer": round(self.steer, 4), "steer_out": round(max(-1.0, min(1.0, out)), 4),
                "gas": round(self.gas, 3), "brake": round(self.brake, 3), "steer_us": self.pulse,
                "speed_us": self.speed if k.want_go else NEUTRAL,
                "settings": {x: s[x] for x in DEFAULTS}, "learn": self.prompt, "driver": self.driver, "remote_on": self.remote_on,
                "remote_here": bool(self.rem) and time.perf_counter() - self.rem["at"] < 2,
                "short_pedals": short_pedals(s["wheel"]) if s["wheel"] else []}

    def sample(self):
        k = self.link
        median, p95 = k.delay_stats()
        self.log("online=%d relay=%d armed=%d go=%d delay=%s median=%s p95=%s rssi=%s rx=%s sent=%d skipped=%d steer=%d speed=%d limit=%d loop_gap=%dms" % (
            k.truck_online(), k.relay_ok, k.armed, k.want_go, k.delay_ms, median, p95, k.rssi, k.rx, k.sent_count, k.skipped,
            self.pulse, self.speed if k.want_go else NEUTRAL, self.s["speed_limit"], self.worst_gap * 1000))
        self.worst_gap = 0.0

    # ---- the small window ----
    def buttons(self):
        r = {"close": pygame.Rect(W - 38, 6, 32, 28), "stop": pygame.Rect(16, 132, 270, 62), "go": pygame.Rect(298, 132, 146, 62)}
        for i, (k, step) in enumerate((("speed_limit", 5), ("steer_gain", 0.25), ("tension", 5))):
            r[(k, -step)] = pygame.Rect(W - 100, 210 + i * 34, 38, 28)
            r[(k, step)] = pygame.Rect(W - 54, 210 + i * 34, 38, 28)
        return r

    def text(self, msg, x, y, size=18, color=INK, center=False):
        img = self.words.get((msg, size, color))
        if img is None:
            if len(self.words) > 300:
                self.words.clear()
            img = self.words[(msg, size, color)] = self.fonts[size].render(msg, True, color)
        self.screen.blit(img, (x - img.get_width() // 2 if center else x, y))

    def draw(self):
        k, s = self.link, self.s
        color, big, small = self.shown()
        online = k.truck_online()
        d = k.delay_ms if online else None
        want = (color, big, small, d, k.rssi, s["speed_limit"], s["steer_gain"], s["tension"], s["steer_trim"], s["steer_flip"], bool(self.lesson), self.dash.alive())
        if want == self.drawn:
            return
        self.drawn = want
        self.screen.fill(BG)
        pygame.draw.rect(self.screen, color, (0, 0, W, 84))
        self.text(big, W // 2, 8, 30, (255, 255, 255), True)
        self.text("Delay: %d ms" % d if d is not None else "Delay: -", W // 2, 50, 18, (255, 255, 255), True)
        self.text(small[:62], W // 2, 94, 18 if len(small) < 48 else 14, AMBER if not self.lesson else INK, True)
        b = self.buttons()
        for name, r in b.items():
            pygame.draw.rect(self.screen, RED if name == "stop" else GREEN if name == "go" else (44, 52, 62), r, border_radius=8)
        pygame.draw.rect(self.screen, (255, 255, 255), b["stop"], 2, border_radius=8)
        self.text("STOP", b["stop"].centerx, b["stop"].y + 10, 30, (255, 255, 255), True)
        self.text("ENTER" if self.lesson else "GO", b["go"].centerx, b["go"].y + 10, 30, (255, 255, 255), True)
        self.text("X", b["close"].centerx, 8, 18, INK, True)
        for i, line in enumerate(("Speed limit: %d%%" % s["speed_limit"], "Wheel turn needed: %d%%" % round(100 / s["steer_gain"]),
                                  "Wheel tension: %d%%" % s["tension"] if not self.tension or self.tension.works else "Wheel tension: can't be set from here")):
            self.text(line, 16, 211 + i * 34)
        for name, r in b.items():
            if isinstance(name, tuple):
                self.text("+" if name[1] > 0 else "-", r.centerx, r.y + 1, 18, INK, True)
        self.text("SPACE = stop   ENTER = go   + / - = speed   [ / ] = steering", 16, 316, 14, DIM)
        self.text("LEFT / RIGHT = straighten (%+d)   F = flip   W = wheel setup   ESC = close" % s["steer_trim"], 16, 338, 14, DIM)
        pygame.display.flip()

    def run(self, seconds=None):
        fast.boost_thread()
        self.draw()
        gc.collect()
        gc.freeze()
        self.link.start()
        step, next_at = 1 / HZ, time.perf_counter()
        end = next_at + seconds if seconds else None
        try:
            while end is None or next_at < end:
                self.tick()
                next_at += step
                spare = next_at - time.perf_counter()
                if spare > 0:
                    time.sleep(spare)
                elif spare < -0.05:
                    next_at = time.perf_counter()
        except Quit:
            pass
        except Exception as e:
            self.log("PROGRAM ERROR: %r" % e)
            raise
        finally:
            self.close()

    def close(self):
        """Stop the truck first. Everything else can wait."""
        self.stop("the driving window closed")
        self.link.close()
        self.save_now()
        k, total = self.link, time.perf_counter() - self.t0
        median, p95 = k.delay_stats(True)
        log = self.log
        log("---- SUMMARY ----")
        log("Time open: %d s. Relay connected: %d s. Truck online: %d s. Drop-outs: %d. Truck restarts: %d." % (
            total, self.relay_time, self.truck_time, self.drops, k.boots))
        log("Delay: median %s ms, 95%% under %s ms. Commands sent: %d, skipped: %d. Wheel readings: %.0f a second." % (
            median, p95, k.sent_count, k.skipped, self.ticks / max(total, 0.1)))
        log("Likely cause: " + likely_cause(total, self.relay_time, k.relay_seen, len(k.all_delays) > 0 or self.truck_time > 0,
                                            self.drops, k.boots, median, k.error))
        self.dash.close()
        if self.one:
            self.one.close()
        if self.tension:
            self.tension.close()
        log.close()
        pygame.quit()


if __name__ == "__main__":
    try:
        with open(KEYS) as f:
            config = json.load(f)
    except (OSError, ValueError):
        sys.exit("Open \"1 - SETUP.bat\" first.")
    Engine(config).run()
