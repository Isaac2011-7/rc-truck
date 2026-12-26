"""Sets how strongly the wheel's own motor pulls it back to the middle (real tension, not steering sensitivity)."""
import ctypes, glob, os, time
import pygame

SPRING, AUTOCENTER, CARTESIAN = 1 << 7, 1 << 13, 1
FOREVER = 0xFFFFFFFF


class Direction(ctypes.Structure):
    _fields_ = [("type", ctypes.c_uint8), ("dir", ctypes.c_int32 * 3)]


class Condition(ctypes.Structure):
    _fields_ = [("type", ctypes.c_uint16), ("direction", Direction), ("length", ctypes.c_uint32),
                ("delay", ctypes.c_uint16), ("button", ctypes.c_uint16), ("interval", ctypes.c_uint16),
                ("right_sat", ctypes.c_uint16 * 3), ("left_sat", ctypes.c_uint16 * 3),
                ("right_coeff", ctypes.c_int16 * 3), ("left_coeff", ctypes.c_int16 * 3),
                ("deadband", ctypes.c_uint16 * 3), ("center", ctypes.c_int16 * 3)]


class Effect(ctypes.Union):
    _fields_ = [("type", ctypes.c_uint16), ("condition", Condition), ("room", ctypes.c_uint8 * 256)]


def load_sdl():
    here = os.path.dirname(pygame.__file__)
    names = [os.path.join(here, "SDL2.dll")] + glob.glob(os.path.join(here, "..", "pygame*.libs", "libSDL2-2*"))
    sdl = ctypes.CDLL(next(n for n in names if os.path.exists(n)))
    p, i, u = ctypes.c_void_p, ctypes.c_int, ctypes.c_uint32
    for name, res, args in (
            ("SDL_InitSubSystem", i, [u]), ("SDL_GetError", ctypes.c_char_p, []), ("SDL_JoystickFromInstanceID", p, [i]),
            ("SDL_JoystickIsHaptic", i, [p]), ("SDL_HapticOpenFromJoystick", p, [p]), ("SDL_NumHaptics", i, []),
            ("SDL_HapticName", ctypes.c_char_p, [i]), ("SDL_HapticOpen", p, [i]), ("SDL_HapticClose", None, [p]),
            ("SDL_HapticQuery", ctypes.c_uint, [p]), ("SDL_HapticSetAutocenter", i, [p, i]),
            ("SDL_HapticNewEffect", i, [p, p]), ("SDL_HapticUpdateEffect", i, [p, i, p]),
            ("SDL_HapticRunEffect", i, [p, i, u]), ("SDL_HapticStopEffect", i, [p, i])):
        f = getattr(sdl, name)
        f.restype, f.argtypes = res, args
    return sdl


def spring(percent):
    t = max(0.0, min(1.0, percent / 100))
    e = Effect()
    c = e.condition
    c.type, c.length = SPRING, FOREVER
    c.direction.type = CARTESIAN
    c.direction.dir[0] = 1
    for n in range(3):
        c.right_sat[n] = c.left_sat[n] = int(65535 * t)                        # strongest pull allowed
        c.right_coeff[n] = c.left_coeff[n] = int(32767 * min(1.0, t * 2))      # how fast it builds up
    return e


class Tension:
    """Never stops the driving program: if the wheel can't do it, .status says why."""
    def __init__(self, stick):
        self.h, self.effect, self.now, self.status, self.sent = None, -1, None, "", 0.0
        try:
            self.sdl = s = load_sdl()
            if s.SDL_InitSubSystem(0x1000):
                raise RuntimeError("start: " + self.error())
            j = s.SDL_JoystickFromInstanceID(stick.get_instance_id())
            way = "wheel"
            if j:
                self.h = s.SDL_HapticOpenFromJoystick(j)
            if not self.h:
                first = self.error()
                names = [(s.SDL_HapticName(n) or b"").decode("utf-8", "replace") for n in range(s.SDL_NumHaptics())]
                for n, name in enumerate(names):
                    if "G920" in name or "Logitech" in name or "Wheel" in name:
                        self.h, way = s.SDL_HapticOpen(n), "device %d" % n
                        break
                if not self.h:
                    raise RuntimeError("open: %s / %s / found %s" % (first, self.error(), names))
            q = s.SDL_HapticQuery(self.h)
            off = "no" if not q & AUTOCENTER else ("ok" if s.SDL_HapticSetAutocenter(self.h, 0) == 0 else self.error())
            self.works = bool(q & SPRING)
            self.status = "%s, features=%#x, own spring off=%s" % (way, q, off)
            if not self.works:
                self.status += ", no spring effect"
        except Exception as e:
            self.works = False
            self.status = "not available (%s)" % e

    def error(self):
        return (self.sdl.SDL_GetError() or b"").decode("utf-8", "replace")

    def set(self, percent):
        """Call it often. It repeats itself every 2 seconds, because G HUB can take the wheel back."""
        t = time.monotonic()
        if not self.works or (percent == self.now and t - self.sent < 2):
            return
        self.now, self.sent, s, e = percent, t, self.sdl, spring(percent)
        if self.effect < 0:
            self.effect = s.SDL_HapticNewEffect(self.h, ctypes.byref(e))
            bad = self.effect < 0 or s.SDL_HapticRunEffect(self.h, self.effect, FOREVER) < 0
        else:
            bad = (s.SDL_HapticUpdateEffect(self.h, self.effect, ctypes.byref(e)) < 0
                   or s.SDL_HapticRunEffect(self.h, self.effect, FOREVER) < 0)
        if bad:
            self.works = False
            self.status += ", spring failed: " + self.error()
        elif "spring runs" not in self.status:
            self.status += ", spring runs"

    def close(self):
        if self.h:
            self.sdl.SDL_HapticClose(self.h)
            self.h, self.works = None, False
