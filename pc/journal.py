"""Log files that are never overwritten. A background thread writes them, so the disk can't slow the driving."""
import glob, json, os, queue, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
LOGS = os.environ.get("RC_LOGS") or os.path.join(HERE, "..", "logs")
KEEP = 30


def new_file(kind, folder=None):
    """A new, empty log file. Only the newest 30 of each kind stay."""
    folder = folder or LOGS
    os.makedirs(folder, exist_ok=True)
    base = os.path.join(folder, "%s-%s" % (kind, time.strftime("%Y%m%d-%H%M%S")))
    for n in range(100):
        path = base + ("-%d" % n if n else "") + ".log"
        try:
            open(path, "x").close()
            break
        except FileExistsError:
            continue
    for old in sorted(glob.glob(os.path.join(folder, kind + "-*.log")), key=os.path.getmtime)[:-KEEP]:
        try:
            os.remove(old)
        except OSError:
            pass
    return path


class Journal:
    def __init__(self, kind, secrets=(), folder=None):
        self.secrets = [s for s in secrets if s]
        self.path = None
        self.q = queue.SimpleQueue()
        self.thread = threading.Thread(target=self._work, args=(kind, folder), daemon=True, name="journal")
        self.thread.start()

    def __call__(self, line):
        """Never waits."""
        self.q.put(("log", time.time(), line))

    def save(self, path, data):
        """Writes a settings file in the background. A half-written file can't happen."""
        self.q.put(("save", path, json.dumps(data, indent=1)))

    def close(self):
        self.q.put(None)
        self.thread.join(3)

    def _work(self, kind, folder):
        f = None
        try:
            self.path = new_file(kind, folder)
            f = open(self.path, "a", encoding="utf-8")
        except OSError:
            pass                               # driving matters more than the log
        while True:
            item = self.q.get()
            if item is None:
                break
            try:
                if item[0] == "save":
                    with open(item[1] + ".new", "w") as g:
                        g.write(item[2])
                    os.replace(item[1] + ".new", item[1])
                elif f:
                    line = str(item[2]).replace("\n", " ")
                    for s in self.secrets:
                        line = line.replace(s, "[hidden]")
                    t = item[1]
                    f.write("%s.%03d  %s\n" % (time.strftime("%H:%M:%S", time.localtime(t)), t % 1 * 1000, line))
                    if self.q.empty():
                        f.flush()
            except (OSError, ValueError):
                pass
        if f:
            f.close()


def likely_cause(seconds, relay_seconds, relay_seen, truck_seen, drops, restarts, median, error=""):
    """One or two plain sentences for the end of the log."""
    if not relay_seen:
        if "key" in error:
            return "The relay refused this PC's key. Run 1 - SETUP again."
        return "This PC never reached the relay. Check this PC's internet."
    if not truck_seen:
        if relay_seconds < 5:
            return "The session was too short to tell. The truck needs up to a minute after power-on."
        return ("The relay worked, but the truck never answered. Likely: the truck has no power, "
                "the iPhone's hotspot is off or hidden, or a wire is loose. "
                "Keep the hotspot screen open, look for the light on the ESP32, then try 3 - CHECK.")
    if restarts:
        return ("The truck's computer restarted %d time(s). Likely: a low battery, a loose power wire, "
                "or the motor pulling the voltage down." % restarts)
    if drops:
        return "The truck came online but dropped off %d time(s). Likely: weak hotspot signal or a loose wire." % drops
    if median is not None and median > 300:
        return "Everything connected, but the delay was long. Likely: weak cell signal at the truck."
    return "The connection worked."
