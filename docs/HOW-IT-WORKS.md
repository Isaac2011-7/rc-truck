# How it works inside

For anyone changing the code.

## Safety rules that must not get weaker

1. The throttle leaves neutral only after GO, with both pedals released for 0.5 seconds. Any stop needs GO again.
2. The truck goes to neutral by itself after 0.8 seconds without a good command, on commands over 1 second late, on lost Wi-Fi or relay, and when the PC leaves.
3. Commands are signed (HMAC) with a sequence number and a time. The relay can't drive the truck by itself.
4. The PC stops the truck if its driving loop freezes, the wheel is unplugged, or the delay stays over 1.2 seconds.
5. STOP works from the wheel, the keyboard, the dashboard, and by closing the program. Driving doesn't depend on the browser.
6. The brake beats the gas.
7. If the program can't tell that something is safe, it sends neutral.

## The programs

| File | Job |
|---|---|
| `pc/drive.py` | Reads the wheel 250 times a second, runs the small window, decides what to send |
| `pc/wheel.py` | Turns wheel and pedals into signals: 1000 to 2000 microseconds, 1500 is neutral. The driving feel is here |
| `pc/tension.py` | The wheel's centering spring |
| `pc/link.py` | The connection to the truck |
| `pc/server.py` | The dashboard's web server, on this PC only, as its own process |
| `pc/web/` | The dashboard. `camera.js` is video, `map3d.js` is the map, `pose.js` works out where the truck is |
| `pc/setup.py`, `pc/check.py` | What SETUP and CHECK run |
| `pc/world_build.py` | Makes a map of your own area |
| `esp32/main.py` | Puts both signals at neutral, then starts the truck program |
| `esp32/truck.py` | The truck program. D25 is steering, D26 is speed |
| `esp32/truck.mpy` | `truck.py` made ready for the ESP32. **This is the file the truck runs** |
| `relay/relay.js` | The Cloudflare Worker |
| `relay/cam.html`, `relay/watch.html` | The phone's camera page, and a page that only shows the camera |

## Changing the truck program

Edit `esp32/truck.py`, then make `truck.mpy` again:

```
.venv\Scripts\python.exe -m pip install mpy-cross==1.29.0.post2
.venv\Scripts\python.exe tests\esp32\build.py
```

Then run `3 - CHECK.bat` with the battery unplugged. Always test on the real board. Loading the long `.py` file directly leaves about 25 KB of memory instead of 85 KB, and then the secure connection fails. PC tests can't show that.

Use `duty_u16` for the signals. `duty_ns` crashes with "PWM is inactive" on MicroPython 1.29.

## Changing the relay

`relay/camera.txt` is a copy of `pc/web/camera.js`. SETUP and UPDATE RELAY copy it for you before they put the relay online.

- The truck connects to `/car` and the PC to `/pc`, with the relay key in a header.
- The phone's page is `/cam`. Its key is made from the relay key and sits after the `#`, so the relay key itself never reaches a phone or browser.
- Video goes through a separate Durable Object, so it can't block driving commands.
- Each video picture goes over one of three WebSocket connections, so one lost packet holds up less. A small direct WebRTC picture is the backup.

## The phone remote

`relay/remote.html` sends what the helper is pressing to the relay, which passes it only to the PC. `pc/drive.py` treats it like a second wheel, so the same safety rules apply. It has its own key, so the camera link can't drive.

## Messages

- PC to truck: `C,nonce,seq,sent_ms,go,steer_us,speed_us,signature`
- Truck to PC: `S,nonce,seq,age,armed,why,rssi,rx`
- Relay: `J,role` when someone joins and `L,role` when someone leaves

## Tests

These need no truck and nothing private. Run SETUP first, so that `.venv` exists.

```
.venv\Scripts\python.exe tests\esp32\test_truck.py
.venv\Scripts\python.exe tests\pc\test_pc.py
.venv\Scripts\python.exe tests\pc\test_e2e.py
node --test tests\map\pose.test.mjs
node tests\web\run.mjs
```

`tests\relay\` and `tests\web\together.mjs` run the relay, camera and dashboard together in Chrome. The first lines of each file say what they need.

## Other people's work used here

- [three.js](https://threejs.org/) (MIT) and [3DTilesRendererJS](https://github.com/NASA-AMMOS/3DTilesRendererJS) (Apache 2.0). Their licenses are in `pc/web/vendor/`.
- [Draco](https://github.com/google/draco) decoder by Google (Apache 2.0).
- Satellite pictures come from Esri World Imagery. The optional 3D map comes from Google through Cesium ion.
- The optional map data comes from OpenStreetMap contributors and the USGS.
