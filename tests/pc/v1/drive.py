"""The driving window. Start it with "2 - DRIVE.bat"."""
import json, os, sys, time

# Keep reading the wheel while another window (the video) is in front.
os.environ["SDL_JOYSTICK_ALLOW_BACKGROUND_EVENTS"] = "1"
os.environ.setdefault("PYGAME_HIDE_SUPPORT_PROMPT", "1")
import pygame
from link import Link, NEUTRAL
from wheel import Wheel, biggest_change, to_pulses
import mapserver
from tension import Tension

HERE = os.path.dirname(os.path.abspath(__file__))
KEYS, SETTINGS = os.path.join(HERE, "truck.json"), os.path.join(HERE, "settings.json")
DEFAULTS = {"speed_limit": 50, "steer_gain": 2.0, "steer_expo": 0.3, "tension": 10, "brake_limit": 35, "steer_range": 350, "steer_trim": 0,
            "steer_flip": False, "wheel": None, "wheel_name": ""}
MAX_SPEED = 100
W, H = 760, 640
BG, INK, DIM = (18, 22, 28), (240, 243, 247), (150, 160, 172)
RED, GREEN, AMBER, BLUE = (214, 48, 49), (30, 158, 90), (230, 150, 30), (60, 130, 220)


def load_settings():
    s = dict(DEFAULTS)
    try:
        s.update(json.load(open(SETTINGS)))
    except (OSError, ValueError):
        pass
    # Below ~35% the motor only whines (the speed controller needs more push to turn it).
    if s.get("tuned", 0) < 2:        # a full wheel lock is +-450 degrees: far too much turning
        s["steer_gain"], s["tuned"] = 4.0, 2
    s["speed_limit"] = max(35, min(s["speed_limit"], MAX_SPEED))
    return s


def save(s):
    with open(SETTINGS, "w") as f:
        json.dump(s, f, indent=1)


class App:
    def __init__(self):
        pygame.init()
        self.screen = pygame.display.set_mode((W, H))
        pygame.display.set_caption("RC truck")
        self.fonts = {n: pygame.font.SysFont("segoeui,arial,dejavusans", n) for n in (20, 26, 38, 60)}
        self.clock = pygame.time.Clock()
        self.s = load_settings()
        self.stick = None
        self.track = mapserver.Track(self.s)

    def text(self, msg, x, y, size=26, color=INK, center=False):
        img = self.fonts[size].render(msg, True, color)
        self.screen.blit(img, (x - img.get_width() // 2 if center else x, y))

    def lines(self, title, body, foot=""):
        self.screen.fill(BG)
        self.text(title, W // 2, 90, 38, center=True)
        for i, l in enumerate(body):
            self.text(l, W // 2, 190 + i * 40, 26, DIM, center=True)
        self.text(foot, W // 2, H - 80, 26, AMBER, center=True)
        pygame.display.flip()

    def find_stick(self):
        self.stick = None
        for i in range(pygame.joystick.get_count()):
            j = pygame.joystick.Joystick(i)
            if j.get_numaxes() >= 2:
                self.stick = j
                if "wheel" in j.get_name().lower() or "logitech" in j.get_name().lower():
                    break
        return self.stick

    def wait_wheel(self):
        while not self.find_stick():
            for e in pygame.event.get():
                if e.type == pygame.QUIT:
                    return False
            self.lines("Plug in your steering wheel", ["Plug its USB into this PC,", "and its power plug into the wall."])
            self.clock.tick(5)
        return True

    # ---- learning the wheel ----
    def ask(self, title, body, button=False):
        """Waits for Enter (or a wheel button). Returns the axes, or the button number."""
        pygame.event.clear()
        while True:
            for e in pygame.event.get():
                if e.type == pygame.QUIT or (e.type == pygame.KEYDOWN and e.key == pygame.K_ESCAPE):
                    raise SystemExit
                if e.type == pygame.JOYDEVICEREMOVED:
                    raise SystemExit("The wheel was unplugged.")
                if button and e.type == pygame.JOYBUTTONDOWN:
                    return e.button
                if not button and e.type == pygame.KEYDOWN and e.key in (pygame.K_RETURN, pygame.K_KP_ENTER):
                    return [self.stick.get_axis(i) for i in range(self.stick.get_numaxes())]
            self.lines(title, body, "" if button else "Then press Enter on the keyboard")
            self.clock.tick(30)

    def learn(self):
        self.ask("Let's learn your wheel", [self.stick.get_name(), "", "Press each pedal all the way down once,", "then let go of everything."])
        rest = self.ask("Hands and feet off", ["Wheel straight ahead, pedals up."])
        while True:
            left = self.ask("Turn LEFT and hold", ["Turn as far as you want for full steering.", "About a quarter to half a turn feels good."])
            right = self.ask("Turn RIGHT and hold", ["The same amount the other way."])
            ax = biggest_change(left, right)
            if ax is not None and (left[ax] - rest[ax]) * (right[ax] - rest[ax]) < 0:
                break
            self.ask("I didn't see that", ["Turn the wheel further each way."])
        cal = {"steer": {"axis": ax, "rest": rest[ax], "left": left[ax], "right": right[ax]}}
        for name, word in (("gas", "GAS"), ("brake", "BRAKE")):
            while True:
                full = self.ask("Hold the %s pedal down" % word, ["All the way down. Keep the wheel straight."])
                a = biggest_change(rest, full, skip=(ax,))
                same = name == "brake" and a == cal["gas"]["axis"] and \
                    (full[a] - rest[a]) * (cal["gas"]["full"] - rest[a]) > 0 if a is not None else False
                if a is not None and not same:
                    cal[name] = {"axis": a, "rest": rest[a], "full": full[a]}
                    break
                self.ask("I didn't see that", ["Press only the %s pedal, all the way." % word])
        self.ask("Let go of the pedals", [""])
        cal["go"] = self.ask("Press the button you want for GO", ["Any button on the wheel."], True)
        while True:
            cal["stop"] = self.ask("Press the button you want for STOP", ["Pick one that's easy to reach fast."], True)
            if cal["stop"] != cal["go"]:
                break
        self.s["wheel"], self.s["wheel_name"] = cal, self.stick.get_name()
        save(self.s)

    def diary(self, line):
        try:
            if not hasattr(self, "_logf"):
                self._logf = open(os.path.join(HERE, "..", "drive-log.txt"), "w")
            self._logf.write(line + "\n")
            self._logf.flush()
        except OSError:
            pass

    def log(self, link, pulse, speed):
        """A plain diary of what happened, for finding problems. No passwords or keys in it."""
        now = time.monotonic()
        if now - getattr(self, "_logged", 0) < 0.25:
            return
        self._logged = now
        try:
            if not hasattr(self, "_logf"):
                self._logf = open(os.path.join(HERE, "..", "drive-log.txt"), "w")
            self._logf.write("%7.2f online=%d relay=%d armed=%d go=%d why=%r delay=%s rssi=%s rx=%s sent=%s steer=%d speed=%d limit=%d err=%r\n" % (
                now % 10000, link.truck_online(), link.relay_ok, link.armed, link.want_go, link.why,
                link.delay_ms, link.rssi, link.rx, link._seq, pulse, speed, self.s["speed_limit"], link.error))
            self._logf.flush()
        except OSError:
            pass

    # ---- driving ----
    def drive(self, link, frames=None):
        s, note, ready = self.s, "", False
        wheel = Wheel(self.stick, s["wheel"])
        if self.tension:
            self.tension.close()
        self.tension = Tension(self.stick)
        self.tension.set(s["tension"])
        self.diary("wheel tension: " + self.tension.status)
        while frames is None or frames > 0:
            if self.track.quit:                    # a newer driving window took over
                link.stop()
                return "quit"
            frames = None if frames is None else frames - 1
            go = False
            for e in pygame.event.get():
                if e.type == pygame.QUIT:
                    return "quit"
                if e.type == pygame.JOYDEVICEREMOVED:
                    link.stop()
                    return "unplugged"
                if e.type == pygame.JOYBUTTONDOWN:
                    if e.button == s["wheel"]["stop"]:
                        link.stop(); note = "Stopped"
                    elif e.button == s["wheel"]["go"]:
                        go = True
                if e.type == pygame.MOUSEBUTTONDOWN and e.button == 1:
                    for name, r in self.sliders().items():
                        if pygame.Rect(30, r.y - 18, 710, 50).collidepoint(e.pos):
                            self.drag = name
                if e.type == pygame.MOUSEBUTTONUP:
                    self.drag = None
                if e.type in (pygame.MOUSEBUTTONDOWN, pygame.MOUSEMOTION) and self.drag:
                    if e.type == pygame.MOUSEMOTION and not e.buttons[0]:
                        self.drag = None
                    else:
                        r = self.sliders()[self.drag]
                        f = max(0.0, min(1.0, (e.pos[0] - r.x) / r.w))
                        if self.drag == "speed":
                            s["speed_limit"] = int(round((35 + f * (MAX_SPEED - 35)) / 5) * 5)
                        elif self.drag == "tension":
                            s["tension"] = int(round(f * 20)) * 5
                            self.tension.set(s["tension"])
                        else:
                            s["steer_gain"] = round(round((1.0 + f * 7.0) / 0.1) * 0.1, 1)
                if e.type == pygame.KEYDOWN:
                    k = e.key
                    if k == pygame.K_ESCAPE:
                        return "quit"
                    if k in (pygame.K_RETURN, pygame.K_KP_ENTER):
                        go = True
                    elif k in (pygame.K_EQUALS, pygame.K_PLUS, pygame.K_KP_PLUS):
                        s["speed_limit"] = min(MAX_SPEED, s["speed_limit"] + 5)
                    elif k in (pygame.K_MINUS, pygame.K_KP_MINUS):
                        s["speed_limit"] = max(35, s["speed_limit"] - 5)
                    elif k == pygame.K_RIGHTBRACKET:
                        s["steer_gain"] = min(8.0, round(s["steer_gain"] + 0.25, 2))
                    elif k == pygame.K_LEFTBRACKET:
                        s["steer_gain"] = max(1.0, round(s["steer_gain"] - 0.25, 2))
                    elif k == pygame.K_LEFT:
                        s["steer_trim"] = max(-150, s["steer_trim"] - 5)
                    elif k == pygame.K_RIGHT:
                        s["steer_trim"] = min(150, s["steer_trim"] + 5)
                    elif k == pygame.K_f and not link.armed:
                        s["steer_flip"] = not s["steer_flip"]
                    elif k == pygame.K_w and not link.armed and not link.want_go:
                        return "learn"
                    else:
                        link.stop(); note = "Stopped"      # space or any other key
            steer, gas, brake = wheel.steering(), wheel.pedal("gas"), wheel.pedal("brake")
            ready = gas == 0 and brake == 0
            if go:
                if not link.truck_online():
                    note = "The truck isn't connected yet"
                elif not ready:
                    note = "Press each pedal once, then let go of both"
                else:
                    link.go(); note = ""
            pulse, speed = to_pulses(steer, gas, brake, s)
            link.update(pulse, speed if link.want_go else NEUTRAL)
            if self.tension:
                self.tension.set(s["tension"])
            self.track.add(pulse, speed if link.want_go else NEUTRAL, link.armed)
            self.log(link, pulse, speed)
            self.draw(link, steer, gas, brake, note, pulse)
            self.clock.tick(60)
        return "done"

    drag = None
    tension = None

    def sliders(self):
        return {"speed": pygame.Rect(375, 352, 345, 20), "steer": pygame.Rect(375, 404, 345, 20),
                "tension": pygame.Rect(375, 456, 345, 20)}

    def slider(self, r, frac, color):
        pygame.draw.rect(self.screen, (44, 52, 62), (r.x, r.y + 6, r.w, 8), border_radius=4)
        pygame.draw.rect(self.screen, color, (r.x, r.y + 6, int(r.w * frac), 8), border_radius=4)
        pygame.draw.circle(self.screen, (235, 240, 245), (r.x + int(r.w * frac), r.y + 10), 12)

    def bar(self, x, y, w, frac, color, label, mid=False):
        self.text(label, x, y - 30, 20, DIM)
        pygame.draw.rect(self.screen, (44, 52, 62), (x, y, w, 26), border_radius=6)
        if mid:
            px = int(x + w / 2 + frac * (w / 2 - 8))
            pygame.draw.rect(self.screen, color, (px - 8, y - 3, 16, 32), border_radius=5)
        elif frac > 0:
            pygame.draw.rect(self.screen, color, (x, y, int(w * frac), 26), border_radius=6)

    def draw(self, link, steer, gas, brake, note, link_pulse=1500):
        self.screen.fill(BG)
        online = link.truck_online()
        if link.armed:
            color, big = GREEN, "DRIVING"
        elif link.want_go:
            color, big = AMBER, "STARTING..."
        elif online:
            color, big = BLUE, "STOPPED - press GO"
        else:
            color, big = RED, "TRUCK NOT CONNECTED" if link.relay_ok else "NO CONNECTION"
        pygame.draw.rect(self.screen, color, (0, 0, W, 110))
        self.text(big, W // 2, 24, 38 if len(big) > 12 else 60, (255, 255, 255), True)
        if online:
            d = "Delay: %d ms" % link.delay_ms if link.delay_ms is not None else "Delay: ..."
            slow = link.delay_ms is not None and link.delay_ms > 300
            self.text(d + ("  (slow, be careful)" if slow else ""), 40, 128, 26, AMBER if slow else INK)
            self.text("Truck Wi-Fi: %d dBm" % link.rssi, 500, 128, 20, DIM)
        else:
            self.text(link.error or "Is the truck on? Is the iPhone's hotspot on?", 40, 128, 26, AMBER)
        side = -1 if self.s["steer_flip"] else 1
        out = max(-1.0, min(1.0, side * (link_pulse - 1500 - self.s["steer_trim"]) / self.s["steer_range"]))
        self.bar(40, 212, 680, out, BLUE, "Steering (what the truck gets)", True)
        pygame.draw.circle(self.screen, DIM, (int(40 + 340 + steer * 332), 225), 5)   # your wheel
        self.bar(40, 292, 320, gas, GREEN, "Gas")
        self.bar(400, 292, 320, brake, RED, "Brake")
        sl = self.sliders()
        self.text("Speed limit: %d%%" % self.s["speed_limit"], 40, 346, 26)
        self.slider(sl["speed"], (self.s["speed_limit"] - 35) / (MAX_SPEED - 35), GREEN)
        self.text("Wheel turn needed: %d%%" % round(100 / self.s["steer_gain"]), 40, 398, 26)
        self.slider(sl["steer"], (self.s["steer_gain"] - 1.0) / 7.0, BLUE)
        if self.tension and self.tension.works:
            self.text("Wheel tension: %d%%" % self.s["tension"], 40, 450, 26)
            self.slider(sl["tension"], self.s["tension"] / 100, AMBER)
        else:
            self.text("Wheel tension: can't be set from here", 40, 450, 20, DIM)
        self.text(note or ("" if link.armed or not link.why else "Last stop: " + link.why), 40, 500, 26, AMBER)
        self.text("Click or drag the sliders, or: + / - = speed limit, [ / ] = steering", 40, 548, 20, DIM)
        self.text("SPACE = stop   ENTER = go   LEFT/RIGHT = straighten (%+d)   F = flip" % self.s["steer_trim"], 40, 572, 20, DIM)
        self.text("W = set up the wheel again    Reverse: stop, let go of the brake, press it again", 40, 596, 20, DIM)
        pygame.display.flip()

    def run(self):
        cfg = json.load(open(KEYS))
        mapserver.close_older()                    # two driving windows fight over the truck
        link = Link(cfg)
        link.start()
        if mapserver.start(self.track):           # the map page: http://127.0.0.1:8787
            try:
                import webbrowser
                webbrowser.open("http://127.0.0.1:%d" % mapserver.PORT)
            except Exception:
                pass
        try:
            while True:
                if not self.wait_wheel():
                    return
                if not self.s["wheel"] or self.s["wheel_name"] != self.stick.get_name():
                    self.learn()
                what = self.drive(link)
                if what == "learn":
                    self.learn()
                elif what == "quit":
                    return
        finally:
            link.close()
            if self.tension:
                self.tension.close()
            save(self.s)
            pygame.quit()


if __name__ == "__main__":
    if not os.path.exists(KEYS):
        sys.exit("Run \"1 - SETUP.bat\" first.")
    App().run()
