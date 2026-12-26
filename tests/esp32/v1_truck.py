# The v1 truck's decisions, kept unchanged (only the imports and keys differ), to compare with v2.
import binascii, hashlib, os, time

NEUTRAL, STOP_AFTER_MS, LATE_MS, ARM_HOLD_MS, CLOCK = 1500, 800, 1000, 500, 0x3FFFFFFF
CFG = {"drive_key": "22" * 32}


def hmac8(key, msg):
    key = key + bytes(64 - len(key))
    inner = hashlib.sha256(bytes(b ^ 0x36 for b in key) + msg).digest()
    return binascii.hexlify(hashlib.sha256(bytes(b ^ 0x5C for b in key) + inner).digest()[:8])


class Truck:
    def __init__(self, set_steer, set_speed, now=None):
        self.set_steer, self.set_speed, self.now = set_steer, set_speed, now or time.ticks_ms
        self.key = binascii.unhexlify(CFG["drive_key"])
        self.new_session()

    def new_session(self):
        self.nonce = binascii.hexlify(os.urandom(8)).decode()
        self.last_seq = -1
        self.last_ok = None
        self.best = None
        self.idle_since = None
        self.go_released = False
        self.heard = 0
        self.late_run = 0
        self.rx = 0
        self.stop("waiting for the PC")

    def stop(self, why):
        self.armed = False
        self.idle_since = None
        self.go_released = False
        self.why = why
        self.set_speed(NEUTRAL)
        self.set_steer(NEUTRAL)

    def message(self, text):
        now = self.now()
        try:
            body, sig = text.rsplit(",", 1)
            if hmac8(self.key, body.encode()) != sig.encode():
                return self.refuse("bad signature")
            kind, nonce, seq, sent, go, steer, speed = body.split(",")
            seq, sent, go, steer, speed = int(seq), int(sent), int(go), int(steer), int(speed)
        except (ValueError, TypeError):
            return self.refuse("bad message")
        if kind != "C" or nonce != self.nonce or seq <= self.last_seq:
            return self.refuse("old session")
        if not (1000 <= steer <= 2000 and 1000 <= speed <= 2000):
            return self.refuse("out of range")
        self.last_seq = seq
        travel = (now - sent) & CLOCK
        late = 0 if self.best is None else (travel - self.best) & CLOCK
        if self.best is None or late > CLOCK // 2:
            self.best, late = travel, 0
        self.heard += 1
        if self.heard % 300 == 0:
            self.best = (self.best + 1) & CLOCK
        if late > LATE_MS:
            if self.armed:
                self.stop("connection too slow")
            self.late_run += 1
            if self.late_run >= 40 and not self.armed:
                self.best, self.late_run = travel, 0
            return self.refuse("too late")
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
        elif self.idle_since is None:
            self.idle_since = now
        if (go and not self.armed and self.go_released and self.idle_since is not None
                and time.ticks_diff(now, self.idle_since) >= ARM_HOLD_MS):
            self.armed = True
            self.why = "driving"
        self.set_steer(steer)
        self.set_speed(speed if self.armed else NEUTRAL)
        return True

    def refuse(self, why):
        if not self.armed:
            self.why = "ignoring PC: " + why
        return False

    def check(self):
        if self.last_ok is not None and time.ticks_diff(self.now(), self.last_ok) > STOP_AFTER_MS:
            self.last_ok = None
            self.stop("lost signal")
