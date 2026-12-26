# 2. Set it up

You do this once. You need a Windows PC, the ESP32, a USB data cable, the iPhone and a free [Cloudflare](https://dash.cloudflare.com/sign-up) account.

**The truck's battery must be unplugged the whole time.**

## Steps

1. Download this repo (green **Code** button, **Download ZIP**) and extract it.
2. Plug the ESP32 into the PC with the USB cable.
3. If Windows doesn't see it, open **`0 - ESP32 DRIVER.bat`**.
4. On the iPhone, open Settings > Personal Hotspot. Turn on **Allow Others to Join** and **Maximize Compatibility**. Stay on that screen.
5. Open **`1 - SETUP.bat`**. It may install Python and Node.js first. If it does, close it and open it again.
6. Your browser opens. Sign in to Cloudflare and press **Allow**. SETUP then puts the relay online on your account and makes your own private keys.
7. Type the hotspot's name and password exactly as the iPhone shows them. Capitals and spaces matter. The name is under Settings > General > About > Name.
8. SETUP loads the ESP32. Wait for **IT WORKS!**
9. **Unplug the USB cable** before you put the ESP32 on the truck.

If it doesn't say IT WORKS, open **`3 - CHECK.bat`** and look up its RESULT number in [Fix problems](TROUBLESHOOTING.md).

## First test, with all four wheels off the ground

1. USB cable out. Hotspot on. Plug in the battery and switch on the speed controller.
2. Plug in the wheel and its power. Open **`2 - DRIVE.bat`**. The first time, it asks you to turn the wheel and press the pedals so it can learn them.
3. Turn the wheel. The front wheels should follow. Press **F** if they go the wrong way.
4. Press GO and a little gas. Press STOP. The wheels must stop.
5. Press GO, hold a little gas, and **turn off the hotspot**. The wheels must stop by themselves within about a second. If they don't, unplug the battery and don't drive it.

Next: [Drive it](DRIVING.md)

## Starting over

Open **`5 - START OVER.bat`** to forget your keys, settings and wheel (they move to `backup\`). Then run SETUP again. Use it before giving your folder to someone else, and delete `backup\` first.

## Updating

- **Newer truck program:** battery out, USB in, open `3 - CHECK.bat`. It copies the newest program to the ESP32.
- **Newer relay or camera page:** open `6 - UPDATE RELAY.bat`. Your address and keys stay the same.
- **Newer PC files:** copy them over the old ones. Keep your own `pc\truck.json`, `pc\map_key.json`, `pc\world.json` and `pc\settings.json`.

## Optional: a better map

The map works without any of this. It shows satellite pictures and starts when the phone sends its first GPS position.

**Google's 3D map.** Make a free [Cesium ion](https://ion.cesium.com/) account, copy an access token, and save this as `pc\map_key.json`:

```json
{"provider": "ion", "key": "YOUR TOKEN"}
```

**Your own area: start point, hills and street names (advanced).** Put two files in `pc\`:

- `world_osm.json`: buildings and roads from OpenStreetMap. Use an Overpass query for `building` and `highway` with JSON output and `out geom`.
- `world_elev.tif`: ground heights, for example from the USGS. It must be an uncompressed, tiled, 32-bit GeoTIFF in latitude and longitude.

Then run this with your own start point:

```
.venv\Scripts\python.exe pc\world_build.py LATITUDE LONGITUDE HEADING
```

That makes `pc\world.json`. **It contains your start point, so don't share it.**
