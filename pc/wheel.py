"""Reads any steering wheel or game controller. It learns yours when you move it."""

DEAD = 0.015             # wheel play around the middle
FULL_TRAVEL = 1.2        # a pedal normally moves about 2.0
GAS_START = 0.12         # less than this doesn't turn the motor, so the pedal starts here


def part(v, start, end):
    """How far v is from start (0) to end (1)."""
    if abs(end - start) < 0.05:
        return 0.0
    return max(0.0, min(1.0, (v - start) / (end - start)))


class Wheel:
    def __init__(self, stick, cal):
        self.stick, self.cal = stick, cal

    def axis(self, i):
        return self.stick.get_axis(i)

    def steering(self):
        """-1 = full left, +1 = full right"""
        c = self.cal["steer"]
        v = self.axis(c["axis"])
        s = part(v, c["rest"], c["right"]) - part(v, c["rest"], c["left"])
        if abs(s) < DEAD:
            return 0.0
        return (abs(s) - DEAD) / (1 - DEAD) * (1 if s > 0 else -1)

    def pedal(self, name):
        c = self.cal[name]
        p = part(self.axis(c["axis"]), c["rest"], c["full"])
        return 0.0 if p < 0.05 else (p - 0.05) / 0.95


def good_calibration(cal):
    """Is this a complete, usable wheel setup? (The settings file could be damaged.)"""
    try:
        for name, keys in (("steer", ("rest", "left", "right")), ("gas", ("rest", "full")), ("brake", ("rest", "full"))):
            c = cal[name]
            if not isinstance(c["axis"], int) or c["axis"] < 0 or not all(-1.01 <= float(c[k]) <= 1.01 for k in keys):
                return False
            if min(abs(c[k] - c["rest"]) for k in keys[1:]) < 0.05:
                return False
        return isinstance(cal["go"], int) and isinstance(cal["stop"], int) and cal["go"] != cal["stop"]
    except (KeyError, TypeError, ValueError):
        return False


def short_pedals(cal):
    """Pedals that were learned with only part of their travel."""
    return [n for n in ("gas", "brake") if abs(cal[n]["full"] - cal[n]["rest"]) < FULL_TRAVEL]


def biggest_change(before, after, skip=()):
    """Which axis moved the most?"""
    moves = [(abs(b - a), i) for i, (a, b) in enumerate(zip(before, after)) if i not in skip]
    size, i = max(moves, default=(0, None))
    return i if size > 0.3 else None


def power(gas, limit):
    """Gas pedal (0 to 1) to motor power (0 to limit): no dead part at the top of the pedal, and fine control at low speed."""
    if gas <= 0:
        return 0.0
    start = min(GAS_START, limit)
    return start + (limit - start) * (0.6 * gas + 0.4 * gas * gas)


def to_pulses(steer, gas, brake, cfg, pace=0.0):
    """Turns wheel and pedals into the two signals, in microseconds. pace: how fast the truck probably goes, 0 to 1."""
    side = -1 if cfg["steer_flip"] else 1
    steer = max(-1.0, min(1.0, steer * cfg.get("steer_gain", 1.0)))
    e = cfg.get("steer_expo", 0.3)                 # gentle near the middle, full strength at the ends
    steer = (1 - e) * steer + e * steer ** 3
    steer *= 1 - cfg.get("steer_soften", 0) * pace  # less steering the faster it goes (0 = off)
    s = 1500 + cfg["steer_trim"] + side * steer * cfg["steer_range"]
    if brake > 0:                                  # the brake always beats the gas
        t = 1500 - 500 * brake * cfg["brake_limit"] / 100
    else:
        t = 1500 + 500 * power(gas, cfg["speed_limit"] / 100)
    return round(max(1000, min(2000, s))), round(max(1000, min(2000, t)))


class Steady:
    """Hides tiny shakes without adding delay: small moves are ignored, bigger ones pass at once and in full."""
    def __init__(self, size):
        self.size, self.held = size, None

    def __call__(self, v, exact=False):
        if self.held is None or exact or abs(v - self.held) >= self.size:
            self.held = v
        return self.held
