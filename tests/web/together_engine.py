"""The real driving engine and the real ESP32 program (on a pretend board), for together.mjs.
python together_engine.py <copy of pc\\> <relay port>     Reads one command per line: gas 0.4 | steer -0.2 | press 1 | wires | quit"""
import asyncio, json, os, sys, threading
PC, RELAY_PORT = sys.argv[1], int(sys.argv[2])
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "..")
sys.path[:0] = [PC, os.path.join(ROOT, "tests", "esp32")]
os.environ.update(SDL_VIDEODRIVER="dummy", RC_NO_BROWSER="1")
import pygame
import fake_esp32 as fake
import drive


class NoTension:                     # never touch the real wheel's motor
    works, status = True, "test"
    def __init__(self, j): pass
    def set(self, v): pass
    def close(self): pass


class Stick:
    a = [0.0, 1.0, 1.0]
    def get_axis(self, i): return self.a[i]
    def get_name(self): return "Scripted test wheel"
    def get_numaxes(self): return 3
    def get_instance_id(self): return 0


cfg = json.load(open(os.path.join(PC, "truck.json")))
M = fake.load_main(cfg=dict(cfg, wifi_name="test", wifi_password="testtest"))
loop = asyncio.SelectorEventLoop()
real_print = print
threading.Thread(target=lambda: loop.run_until_complete(M.main()), daemon=True).start()
drive.Tension = NoTension
stick = Stick()
e = drive.Engine(cfg, port=int(os.environ["RC_PORT"]))
e.find_stick = lambda: stick


def listen():
    for line in sys.stdin:
        w = line.split()
        if not w: continue
        if w[0] == "gas": stick.a[1] = 1 - 2 * float(w[1])
        elif w[0] == "brake": stick.a[2] = 1 - 2 * float(w[1])
        elif w[0] == "steer": stick.a[0] = float(w[1])
        elif w[0] == "press": pygame.event.post(pygame.event.Event(pygame.JOYBUTTONDOWN, button=int(w[1]), instance_id=0))
        elif w[0] == "who": real_print("WIRES " + json.dumps({"driver": e.driver, "armed": e.link.armed, "on": e.remote_on, "speed": e.speed, "steer": e.pulse}), flush=True)
        elif w[0] == "wires": real_print("WIRES " + json.dumps(fake.board.wires), flush=True)
        elif w[0] == "quit": pygame.event.post(pygame.event.Event(pygame.QUIT))
    pygame.event.post(pygame.event.Event(pygame.QUIT))


threading.Thread(target=listen, daemon=True).start()
e.run()
os._exit(0)

