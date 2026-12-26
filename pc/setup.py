"""One-time setup: puts up the online relay and loads the ESP32."""
import json, os, re, secrets, shutil, subprocess, sys, tempfile, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
KEYS = os.path.join(HERE, "truck.json")
RELAY, ESP = os.path.join(HERE, "..", "relay"), os.path.join(HERE, "..", "esp32")
WRANGLER = "wrangler@4.177.0"
FIRMWARE = "https://micropython.org/resources/firmware/ESP32_GENERIC-20260824-v1.29.0.bin"


def title(t):
    print("\n" + "=" * 60 + "\n  " + t + "\n" + "=" * 60)


def yes(q):
    return input(q + " (y/n) ").strip().lower().startswith("y")


def load():
    try:
        with open(KEYS, encoding="utf-8-sig") as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        if isinstance(e, ValueError):                # damaged: keep a copy, the old keys may still be readable
            shutil.copy(KEYS, KEYS + ".damaged")
        elif not isinstance(e, FileNotFoundError):   # it exists but can't be read now: never replace the keys
            sys.exit("I can't open pc\\truck.json. Close other programs that use it, then try again.")
        return {"port": 443, "tls": True, "host": "",
                "relay_key": secrets.token_hex(24), "drive_key": secrets.token_hex(32)}


def store(cfg):
    with open(KEYS + ".new", "w") as f:
        json.dump(cfg, f, indent=1)
    os.replace(KEYS + ".new", KEYS)                  # a half-written key file can't happen


def relay_answer(cfg):
    req = urllib.request.Request("https://%s/car" % cfg["host"],
                                 headers={"X-Relay-Key": cfg["relay_key"], "User-Agent": "rc-truck"})
    try:
        return urllib.request.urlopen(req, timeout=10).status
    except urllib.error.HTTPError as e:
        return e.code
    except OSError:
        return 0


def camera_ready(cfg):
    """Is the version with the phone camera page online? The first relay didn't have it."""
    try:
        req = urllib.request.Request("https://%s/cam" % cfg["host"], headers={"User-Agent": "rc-truck"})
        return urllib.request.urlopen(req, timeout=10).status == 200
    except OSError:
        return False


def find_npx():
    """A window that was open before Node.js was installed doesn't know where it is."""
    folders = [os.path.join(os.environ.get(v) or d, "nodejs") for v, d in (("ProgramFiles", r"C:\Program Files"), ("ProgramW6432", r"C:\Program Files"))]
    return shutil.which("npx") or next((os.path.join(d, "npx.cmd") for d in folders if os.path.exists(os.path.join(d, "npx.cmd"))), None)


def wrangler(args, **kw):
    npx = find_npx()
    if not npx:
        sys.exit("Node.js isn't installed yet. Close this window and run SETUP again.")
    env = dict(os.environ, WRANGLER_SEND_METRICS="false", **kw.pop("env", {}))
    env["PATH"] = os.path.dirname(npx) + os.pathsep + env.get("PATH", "")
    if args == ["deploy"]:              # the camera page for any browser uses the same code as the dashboard
        with open(os.path.join(HERE, "web", "camera.js"), "rb") as a, open(os.path.join(RELAY, "camera.txt"), "wb") as b:
            b.write(a.read())
    return subprocess.run([npx, "--yes", WRANGLER] + args, cwd=RELAY, env=env, **kw)


def deployed_host(path):
    """Finds the relay's address in the file wrangler writes."""
    for line in open(path, encoding="utf-8"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("type") == "deploy":
            for t in d.get("targets") or []:
                m = re.search(r"([\w.-]+\.workers\.dev)", t)
                if m:
                    return m[1]
    return None


def setup_relay(cfg):
    title("Part 1 of 2: the online relay (Cloudflare)")
    if cfg["host"] and relay_answer(cfg) == 200:
        print("Your relay is already working: " + cfg["host"])
        if not camera_ready(cfg):
            print("But it's an older version, without the phone camera. The update keeps your address and keys.")
            if yes("Update it now?"):
                return update_relay()
            print("OK. You can do it later with 6 - UPDATE RELAY.")
            return
        if not yes("Set it up again?"):
            return
    who = wrangler(["whoami"], capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = who.stdout or ""
    if who.returncode == 0 and "not authenticated" not in out.lower():
        print(out[-1200:])
        if not yes("Is this the Cloudflare account you want to use?"):
            wrangler(["logout"])
            out = ""
    else:
        out = ""
    if not out:
        print("Your browser will open. Sign in to the Cloudflare account you want, then press Allow.")
        if wrangler(["login"]).returncode:
            sys.exit("Sign-in didn't finish. Run SETUP again.")
    print("\nPutting the relay online. If it asks to pick a workers.dev name, choose anything you like.")
    log = os.path.join(tempfile.mkdtemp(), "out.json")
    if wrangler(["deploy"], env={"WRANGLER_OUTPUT_FILE_PATH": log}).returncode:
        sys.exit("The relay didn't go up. See docs\\TROUBLESHOOTING.md, or show your AI assistant the message above.")
    host = deployed_host(log) if os.path.exists(log) else None
    if not host:
        host = re.sub(r"^https?://|/.*$", "", input("Paste the address that ends in workers.dev: ").strip())
    cfg["host"] = host
    store(cfg)
    if wrangler(["secret", "put", "RELAY_KEY"], input=cfg["relay_key"], text=True).returncode:
        sys.exit("Couldn't lock the relay. Run SETUP again.")
    print("Checking it (a new address can take a few minutes)...")
    for _ in range(60):
        if relay_answer(cfg) == 200:
            print("The relay works: " + host)
            return
        time.sleep(5)
    sys.exit("The relay isn't answering yet. Wait 10 minutes and run SETUP again.")


def update_relay():
    """Puts the new relay program online. The address and all keys stay the same."""
    title("Update the online relay (Cloudflare)")
    try:
        with open(KEYS) as f:
            cfg = json.load(f)                       # only read, never changed here
    except (OSError, ValueError):
        cfg = {}
    if not cfg.get("host"):
        sys.exit("There is no relay yet. Open 1 - SETUP first.")
    who = wrangler(["whoami"], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if who.returncode or "not authenticated" in ((who.stdout or "") + (who.stderr or "")).lower():
        print("Your browser will open. Sign in to the same Cloudflare account as before, then press Allow.")
        if wrangler(["login"]).returncode:
            sys.exit("Sign-in didn't finish. Open UPDATE RELAY again.")
    with tempfile.TemporaryDirectory() as d:
        log = os.path.join(d, "out.json")
        if wrangler(["deploy"], env={"WRANGLER_OUTPUT_FILE_PATH": log}).returncode:
            sys.exit("The update didn't go up. The old relay still works. See docs\\TROUBLESHOOTING.md, or show your AI assistant the message above.")
        host = deployed_host(log) if os.path.exists(log) else None
    if host and host != cfg["host"]:
        sys.exit("This went to a different Cloudflare account. Your truck still uses the old relay.\nSee docs\\TROUBLESHOOTING.md.")
    print("Checking it...")
    for _ in range(24):
        if relay_answer(cfg) == 200 and camera_ready(cfg):
            print("\nDONE. The relay is updated and still knows your key.")
            return
        time.sleep(5)
    sys.exit("The update went up, but the relay isn't answering. Wait 5 minutes, then try 3 - CHECK.")


def find_port():
    from serial.tools import list_ports
    while True:
        ports = [p for p in list_ports.comports() if p.vid in (0x10C4, 0x1A86, 0x0403, 0x303A)]
        if len(ports) == 1:
            print("Found the ESP32 on " + ports[0].device)
            return ports[0].device
        if ports:
            for i, p in enumerate(ports, 1):
                print(" %d: %s  %s" % (i, p.device, p.description))
            n = input("Which one is the ESP32? Type its number: ").strip()
            if n.isdigit() and 1 <= int(n) <= len(ports):
                return ports[int(n) - 1].device
            continue
        print("\nI can't see the ESP32. Check that:\n"
              " - it's plugged into this PC, and a light on it is on\n"
              " - the cable carries data (try another one)\n"
              " - Windows has the CP210x driver: silabs.com, search \"CP210x VCP drivers\"")
        input("Then press Enter to look again.")


def run(args, what):
    if subprocess.run([sys.executable, "-m"] + args).returncode:
        sys.exit("\n%s didn't work. Unplug the ESP32, plug it back in, and run SETUP again.\n"
                 "If it says \"Connecting....\" and fails, hold the BOOT button while it tries." % what)


def setup_esp(cfg):
    title("Part 2 of 2: the ESP32")
    print("STOP: the truck's battery must be UNPLUGGED.\n"
          "Never have the USB cable and the truck's battery connected at the same time.")
    while not yes("Is the truck's battery unplugged?"):
        pass
    print("\nOn the iPhone: Settings > Personal Hotspot. Turn on Maximize Compatibility.\n"
          "The name is under Settings > General > About > Name. A simple name like RCcar works best.\n"
          "Type both exactly as shown. Capital letters matter.")
    name = input("Hotspot name: ").strip()
    password = input("Hotspot password: ").strip()
    if not name or len(password) < 8:
        sys.exit("The name can't be empty, and the password has at least 8 letters. Run SETUP again.")
    port = find_port()
    work = tempfile.mkdtemp()
    try:
        fw = os.path.join(work, "firmware.bin")
        print("Downloading MicroPython...")
        with urllib.request.urlopen(FIRMWARE, timeout=60) as r, open(fw, "wb") as f:
            shutil.copyfileobj(r, f)
        run(["esptool", "--chip", "esp32", "--port", port, "erase-flash"], "Erasing")
        run(["esptool", "--chip", "esp32", "--port", port, "--baud", "460800",
             "write-flash", "0x1000", fw], "Loading MicroPython")
        time.sleep(3)
        conf = os.path.join(work, "config.json")
        with open(conf, "w", encoding="utf-8") as f:
            json.dump(dict(cfg, wifi_name=name, wifi_password=password), f, ensure_ascii=False)
        run(["mpremote", "connect", port, "fs", "cp", conf, ":config.json", "+", "fs", "cp",
             os.path.join(ESP, "truck.mpy"), ":truck.mpy", "+", "fs", "cp", os.path.join(ESP, "main.py"), ":main.py", "+", "reset"], "Copying the program")
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print("\nThe ESP32 is loaded. Now turn on the iPhone's hotspot and keep that screen open.")
    from link import Link
    link = Link(cfg)
    link.start()
    try:
        for i in range(90):
            if link.truck_online():
                print("\nIT WORKS! The ESP32 is talking to this PC through the internet."
                      "\nUnplug the USB cable before you put it in the truck.")
                return
            if i % 10 == 0:
                print("Waiting for the ESP32 to come online...")
            time.sleep(1)
    finally:
        link.close()
    print("\nThe ESP32 didn't come online. Usually it's the hotspot's name or password.\n"
          "Check both, keep the iPhone's hotspot screen open, and run SETUP again.")


if __name__ == "__main__":
    if sys.argv[1:] == ["update-relay"]:
        update_relay()
        sys.exit()
    c = load()
    if not os.path.exists(KEYS) or os.path.exists(KEYS + ".damaged"):
        store(c)
    setup_relay(c)
    if yes("\nIs the ESP32 plugged into this PC, ready to load?"):
        setup_esp(c)
    else:
        print("No problem. Run SETUP again when it is.")
