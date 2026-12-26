"""Finds out why the ESP32 isn't coming online. Asks the ESP32 itself, over the USB cable."""
import json, os, subprocess, sys, tempfile, time
import serial
from serial.tools import list_ports
from journal import new_file
from setup import ESP, load, yes
from link import Link


LOG = None               # logs\\check-DATE-TIME.log, a new one each time
SECRETS = []


def note(line):
    """Saved for whoever helps you. No passwords or keys go in here."""
    for secret in SECRETS:
        line = line.replace(secret, "[hidden]")
    if LOG:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")


def port():
    p = [p.device for p in list_ports.comports() if p.vid in (0x10C4, 0x1A86, 0x0403)]
    if not p:
        sys.exit("I can't see the ESP32. Plug its USB cable in, then open CHECK again.")
    return p[0]


def remote(dev, *args, **kw):
    return subprocess.run([sys.executable, "-m", "mpremote", "connect", dev] + list(args), **kw).returncode


def copy_to(dev, file, name):
    """The truck program's watchdog may still be running. Give it time first, or it could restart the chip halfway through a copy."""
    return remote(dev, "exec", "import machine; machine.WDT(timeout=120000).feed()", "+", "fs", "cp", file, ":" + name)


def ask_esp(dev):
    p = subprocess.Popen([sys.executable, "-u", "-m", "mpremote", "connect", dev, "run",
                          os.path.join(ESP, "check_wifi.py")],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    result, other = None, []
    for line in p.stdout:
        line = line.rstrip()
        if line.startswith("R:"):
            result = line[2:].split(":", 1)
        elif line:
            print("  " + line)
            other.append(line)
    p.wait()
    return result or ["NOANSWER", ""]


def explain(code, extra):
    """Returns the words to show, and whether typing the name and password again could help."""
    if code == "NOTSEEN":
        n, *close = extra.split("|")
        t = "RESULT 1: THE ESP32 CAN'T SEE THE HOTSPOT. It saw %s other networks.\n" % n
        if any(close):
            return t + "It did see: " + ", ".join('"%s"' % c for c in close if c) + "\nType that name exactly.", True
        return t + ("On the iPhone: turn Allow Others to Join OFF, wait 5 seconds, turn it back ON.\n"
                    "Maximize Compatibility ON. Stay on that screen with the phone next to the ESP32."), False
    if code == "NOJOIN":
        n, codes = extra.split("|")
        if "202" in codes or "204" in codes or "15" in codes.split(","):
            return ("RESULT 2: IT SEES THE HOTSPOT, BUT THE PASSWORD IS WRONG.\n"
                    "The password you typed has %s characters. Count the one on the iPhone." % n), True
        return "RESULT 3: IT SEES THE HOTSPOT, BUT THE IPHONE WON'T LET IT JOIN. (code %s)" % (codes or "none"), True
    if code == "NODNS":
        return ("RESULT 4: IT JOINED THE HOTSPOT, BUT THE HOTSPOT HAS NO INTERNET.\n"
                "Check that cellular data is on and has signal."), False
    if code in ("NORELAY", "RELAYSAID"):
        return "RESULT 5: THE HOTSPOT WORKS, BUT THE RELAY DIDN'T ANSWER.\n(%s)" % extra, False
    if code == "NOCONFIG":
        return "RESULT 6: THE ESP32 ISN'T LOADED. Run 1 - SETUP again.", False
    if code == "NOANSWER":
        return "RESULT 7: THE ESP32 DIDN'T ANSWER. Unplug its USB cable, plug it back in, and open CHECK again.", False
    return "THE HOTSPOT AND THE RELAY BOTH WORK.", False


def final(cfg, dev):
    print("\nPutting a fresh copy of the truck program on it...")
    if copy_to(dev, os.path.join(ESP, "truck.mpy"), "truck.mpy") or copy_to(dev, os.path.join(ESP, "main.py"), "main.py"):
        sys.exit("RESULT 10: COULDN'T COPY THE PROGRAM. Unplug the ESP32, plug it back in, and open CHECK again.")
    note("host " + cfg["host"])
    link = Link(cfg)
    link.start()
    s = serial.Serial()
    s.port, s.baudrate, s.timeout, s.dtr, s.rts = dev, 115200, 0.2, False, False
    s.open()
    s.rts = True                 # press the ESP32's reset button
    time.sleep(0.2)
    s.rts = False
    print("Started it. This part can take a minute and a half.\n")
    start, buf, shown = time.monotonic(), b"", None
    try:
        while time.monotonic() - start < 90:
            buf += s.read(512)
            *lines, buf = buf.split(b"\n")
            for line in lines:
                line = line.decode("utf-8", "replace").rstrip()
                print("  " + line)
                note("%5.1f  %s" % (time.monotonic() - start, line))
            state = "PC link: relay_ok=%s error=%r last_status=%s" % (
                link.relay_ok, link.error, "yes" if link.last_status else "none")
            if state != shown:
                shown = state
                note("%5.1f  %s" % (time.monotonic() - start, state))
            if link.truck_online():
                note("IT WORKS")
                print("\nIT WORKS! The ESP32 is talking to this PC through the internet."
                      "\nUnplug the USB cable before you put it in the truck.")
                return
        if not link.relay_ok:
            print("\nRESULT 8: THE ESP32 IS FINE, BUT THIS PC CAN'T REACH THE RELAY. (%s)" % link.error)
        else:
            print("\nRESULT 9: THE TRUCK PROGRAM ISN'T ANSWERING. The reason is saved in the logs folder.")
    finally:
        s.close()
        link.close()


def main():
    global LOG
    LOG = new_file("check")
    note(time.strftime("%Y-%m-%d %H:%M:%S") + " check")
    cfg = load()
    SECRETS.extend(cfg[k] for k in ("relay_key", "drive_key") if cfg.get(k))
    if not cfg.get("host"):
        sys.exit("Open 1 - SETUP first.")
    dev = port()
    print("The truck's battery must be UNPLUGGED.\nThis takes about a minute. Keep the iPhone's hotspot screen open.\n")
    while True:
        code, extra = ask_esp(dev)
        note("check: %s %s" % (code, extra))
        text, retype = explain(code, extra)
        print("\n" + text)
        if code == "OK":
            return final(cfg, dev)
        if retype and yes("\nType the hotspot name and password again?"):
            name = input("Hotspot name: ").strip()
            password = input("Hotspot password: ").strip()
            if password:
                SECRETS.append(password)
            with tempfile.TemporaryDirectory() as d:
                f = os.path.join(d, "config.json")
                with open(f, "w", encoding="utf-8") as h:
                    json.dump(dict(cfg, wifi_name=name, wifi_password=password), h, ensure_ascii=False)
                if copy_to(dev, f, "config.json"):
                    sys.exit("Couldn't save it. Unplug the ESP32, plug it back in, and open CHECK again.")
        elif not yes("\nTry again?"):
            print("Look up the RESULT number in docs\\TROUBLESHOOTING.md.")
            return


if __name__ == "__main__":
    main()
