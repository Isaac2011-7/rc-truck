# Runs on the ESP32 for a minute, only when the PC's CHECK program asks. Prints one R: line at the end.
import binascii, json, network, os, socket, time
try:
    from machine import WDT
    feed = WDT(timeout=60000).feed      # main.py may have left its watchdog running
except Exception:
    feed = lambda: None


def end(code, extra=""):
    print("R:%s:%s" % (code, extra))
    raise SystemExit


def main():
    try:
        c = json.load(open("config.json"))
    except Exception:
        end("NOCONFIG")
    name, w = c["wifi_name"], network.WLAN(network.STA_IF)
    w.active(False)
    time.sleep_ms(300)
    w.active(True)
    try:
        w.config(pm=network.WLAN.PM_NONE)
    except Exception:
        pass
    seen = []
    for n in range(4):
        feed()
        print("Looking for the hotspot \"%s\"... (%d of 4)" % (name, n + 1))
        try:
            seen = w.scan()
        except OSError as e:
            print("scan:", e)
        hit = [s for s in seen if s[0].decode("utf-8", "replace") == name] if seen else []
        if hit:
            break
        time.sleep(2)
    if hit:
        print("Found it. Signal %d, channel %d, security %d" % (hit[0][3], hit[0][2], hit[0][4]))
    else:
        low = [s[0].decode("utf-8", "replace") for s in seen]
        close = [s for s in low if "phone" in s.lower() or s.strip().lower() == name.strip().lower()]
        end("NOTSEEN", "%d|%s" % (len(seen), "|".join(close)))
    codes = []
    for n in range(2):
        print("Joining it... (%d of 2)" % (n + 1))
        w.connect(name, c["wifi_password"])
        for _ in range(75):
            feed()
            if w.isconnected():
                break
            s = w.status()
            if s not in (1000, 1001) and s not in codes:
                codes.append(s)
            time.sleep_ms(200)
        if w.isconnected():
            break
        w.disconnect()
        time.sleep(1)
    if not w.isconnected():
        end("NOJOIN", "%d|%s" % (len(c["wifi_password"]), ",".join(str(s) for s in codes)))
    print("On the hotspot.")
    try:
        a = socket.getaddrinfo(c["host"], c["port"], 0, socket.SOCK_STREAM)[0][-1]
    except OSError as e:
        end("NODNS", e)
    feed()
    print("It has internet. Trying the relay...")
    try:
        s = socket.socket()
        s.settimeout(15)
        s.connect(a)
        if c["tls"]:
            import ssl
            x = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            x.verify_mode = ssl.CERT_NONE
            s = x.wrap_socket(s, server_hostname=c["host"])
        s.write(("GET /car HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                 "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: %s\r\nX-Relay-Key: %s\r\n\r\n" % (
                     c["host"], binascii.b2a_base64(os.urandom(16)).strip().decode(), c["relay_key"])).encode())
        line = s.readline().decode().strip()
        s.close()
    except Exception as e:
        end("NORELAY", repr(e))
    end("OK" if " 101 " in line else "RELAYSAID", line)


main()
