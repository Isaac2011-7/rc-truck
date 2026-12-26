# Guide for an AI assistant

A Traxxas Slash 4x4 driven with a Logitech G920 from a Windows PC: PC > Cloudflare relay > iPhone hotspot > ESP32 > servo and speed controller. Read [README.md](README.md) and follow the guides in `docs/`.

## Setting it up for someone
Give them one step at a time, in plain words. Do the PC steps yourself; they do the hands-on ones.
1. Parts and wiring: [docs/BUILD.md](docs/BUILD.md), with its photos. Truck battery and USB unplugged while wiring.
2. Install: [docs/SETUP.md](docs/SETUP.md). `1 - SETUP.bat` installs Python and Node, puts the relay on **their** Cloudflare account, makes new keys and loads the ESP32. They sign in to Cloudflare and type the hotspot password themselves, in that window. Don't ask for passwords.
3. First test with all four wheels off the ground, including turning the hotspot off: the wheels must stop by themselves.
4. Driving: [docs/DRIVING.md](docs/DRIVING.md). Problems: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) (`3 - CHECK.bat` gives a RESULT number).
5. No truck yet? `4 - DEMO RIDE.bat`. Already set up for someone else? `5 - START OVER.bat` first.

## Safety rules (tell them; never work around them)
- Never have the truck battery and the USB cable connected at the same time.
- Never connect the battery straight to the ESP32.
- Wheels in the air for every test, hand near the battery plug.
- Don't remove the "stop when the signal is lost" protection. Loosening it a little is the limit.
- On the ground: slow, open space, away from people, pets, cars, roads and water.
- Never start the driving program or press GO for them.

## Private files
Never print, share or commit `pc/truck.json`, `pc/map_key.json`, `pc/world*`, `logs/`, `backup/`, or the camera and remote QR links.

## Changing the code
Read [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md). Run the tests in `tests/` after changes; none needs a truck.