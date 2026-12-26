# RC truck, driven from a steering wheel over the internet

A Traxxas Slash 4x4 driven with a Logitech G920 wheel and pedals on a PC. An iPhone on the truck gives it internet, live video, GPS and motion sensors. The PC and the truck can be in different places. A helper can also drive from a second phone.

![The dashboard while driving, shown with test pictures](docs/images/driving.jpg)

*The dashboard, shown with test pictures instead of a real camera and map.*

![The inside of the truck, with each part labelled](docs/images/truck-wires.jpg)

## How it works

```
Steering wheel -> PC -> Cloudflare relay -> iPhone hotspot -> ESP32 -> steering servo + speed controller
                   ^                             |
                   +------ video, GPS, tilt -----+
```

- The **PC** reads the wheel and sends signed commands, about 30 a second.
- The **relay** is a small free program on your own Cloudflare account. It passes messages between the PC and the truck.
- The **ESP32** is a small Wi-Fi board on the truck. It takes the place of the normal radio receiver.
- The **iPhone** rides on the truck. It is the hotspot and the camera.

On real drives the delay from the PC to the truck and back was usually about 110 to 125 ms.

## Start here

| Step | Guide |
|---|---|
| 1. Get the parts, print, and wire the truck | [Build it](docs/BUILD.md) |
| 2. Install the program and load the ESP32 | [Set it up](docs/SETUP.md) |
| 3. Drive | [Drive it](docs/DRIVING.md) |
| Something is wrong | [Fix problems](docs/TROUBLESHOOTING.md) |
| Change the code | [How it works inside](docs/HOW-IT-WORKS.md) |

Just want to see it? After the first part of SETUP, open `4 - DEMO RIDE.bat`. It shows the dashboard with a pretend ride and can't move a truck.

**Using an AI assistant?** Give it this folder and say: **"Read AGENTS.md and set this up."**

## Get the files

**Easiest:** press the green **Code** button on this page, then **Download ZIP**. Right-click the ZIP and choose **Extract All**. Keep the whole folder together.

**With Git:** press **Code**, copy the address, and run `git clone <address>`.

## Safety rules

1. **Never connect the USB cable and the truck's battery at the same time.**
2. Never connect the battery straight to the ESP32.
3. Do every first test with **all four wheels off the ground** and a hand near the battery plug.
4. Test that the truck stops by itself when the hotspot is turned off. If it doesn't, don't drive it.
5. Start slow, in an open space, away from people, pets, cars, roads and water.
6. Steer by the camera. The map can't see people, cars or objects.
7. Don't remove the "stop when the signal is lost" protection.

## What's in this folder

| Folder or file | What it is |
|---|---|
| `0` to `6` `.bat` files | What you double-click on the PC (`5 - START OVER` clears your setup) |
| `READ ME FIRST.txt` | A one-page version of the instructions |
| `pc/` | The driving program and the dashboard |
| `esp32/` | The program on the truck |
| `relay/` | The Cloudflare relay and the phone's camera page |
| `print/` | 3D print files |
| `tests/` | Tests that run without a truck |
| `docs/` | The guides |

## Keep these private

SETUP makes these files on your PC. They are **not** in this repo, and `.gitignore` keeps them out:

- `pc/truck.json`: the keys to your truck
- `pc/map_key.json`: your map key
- `pc/world.json`: a map around your own home
- `logs/`: can contain your truck's position and your relay's address

Also don't share the camera's QR code or link. It opens your camera page.
