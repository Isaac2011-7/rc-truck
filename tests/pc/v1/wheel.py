"""Reads any steering wheel or game controller. It learns yours when you move it."""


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
        right, left = part(v, c["rest"], c["right"]), part(v, c["rest"], c["left"])
        s = right - left
        return 0.0 if abs(s) < 0.015 else s

    def pedal(self, name):
        c = self.cal[name]
        p = part(self.axis(c["axis"]), c["rest"], c["full"])
        return 0.0 if p < 0.05 else (p - 0.05) / 0.95


def biggest_change(before, after, skip=()):
    """Which axis moved the most?"""
    moves = [(abs(b - a), i) for i, (a, b) in enumerate(zip(before, after)) if i not in skip]
    size, i = max(moves, default=(0, None))
    return i if size > 0.3 else None


def to_pulses(steer, gas, brake, cfg):
    """Turns wheel and pedals into the two signals, in microseconds."""
    side = -1 if cfg["steer_flip"] else 1
    steer = max(-1.0, min(1.0, steer * cfg.get("steer_gain", 1.0)))
    e = cfg.get("steer_expo", 0.3)                 # gentle near the middle, full strength at the ends
    steer = (1 - e) * steer + e * steer ** 3
    s = 1500 + cfg["steer_trim"] + side * steer * cfg["steer_range"]
    if brake > 0:                                  # the brake always beats the gas
        t = 1500 - 500 * brake * cfg["brake_limit"] / 100
    else:
        t = 1500 + 500 * gas * cfg["speed_limit"] / 100
    return round(max(1000, min(2000, s))), round(max(1000, min(2000, t)))
