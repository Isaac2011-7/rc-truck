# 1. Build it

## Parts

| Part | What was used |
|---|---|
| Truck | Traxxas Slash 4x4 with its XL-5 speed controller |
| Battery | 7-cell NiMH, 8.4 V |
| Wi-Fi board | ESP32, 30 pins, USB-C (AITRIP ESP-WROOM-32 with a CP2102 USB chip) |
| Wiring | Breadboard and 8 male-to-male jumper wires: 2 white, 3 red, 3 black |
| Phone | iPhone with Personal Hotspot and cellular data |
| PC | Windows 11 |
| Wheel | Logitech G920 with its pedals. The program learns the wheel when you move it, but only this one was used |
| Cable | USB cable that carries data, not only power |
| Holding it together | Zip ties, foam tape and the printed parts below |

The XL-5's limit is a 7-cell NiMH or a 2S LiPo battery. Its low-voltage protection must match your battery: solid red light means NiMH, solid green means LiPo. With NiMH **the truck does not stop itself when the battery is low**, so charge it before each drive.

## Photos of the truck

![The inside of the truck before wiring, with each part labelled](images/truck-wires.jpg)

![The 7-cell battery that was used](images/battery.jpg)

## Wiring

**Unplug the truck's battery and the USB cable first.**

1. Push the ESP32 into the breadboard.
2. On the truck, find the two 3-wire plugs in the radio receiver: **STEER** (from the steering servo) and **SPEED** (from the speed controller). Label them, then pull both out of the receiver.

   ![Which plug is STEER and which is SPEED](images/receiver-plugs.jpg)

3. Connect the wires. Go by the **pin names printed on the board**, not by counting holes.

| # | From | To | Color |
|---|---|---|---|
| 1 | ESP32 **VIN** | + strip | red |
| 2 | ESP32 **GND** | - strip | black |
| 3 | SPEED plug, white | ESP32 **D26** | white |
| 4 | STEER plug, white | ESP32 **D25** | white |
| 5 | SPEED plug, red | + strip | red |
| 6 | STEER plug, red | + strip | red |
| 7 | SPEED plug, black | - strip | black |
| 8 | STEER plug, black | - strip | black |

![The 8 wires between the plugs, the breadboard and the ESP32](images/esp32-wiring.jpg)

![Where the breadboard goes on the truck](images/breadboard-spot.jpg)

- **Nothing goes in the 3V3 pin.**
- Red and black must never touch or share a strip.
- The speed controller makes about 6 volts from the battery, and that powers the ESP32 and the servo. If you have a meter, check it before connecting the ESP32. It should be between 5 and 6.5 volts.
- Loose jumper wires were the most likely cause of the truck once moving by itself. Push them all the way in and hold them down.

Keep wires away from the tires, the motor and the middle shaft.

## Printed parts

The files are in [`print/`](../print). They were made for one truck, so **measure yours first**. Not every part has been confirmed to fit.

| File | What it is | Size of the pieces |
|---|---|---|
| `1-top-hook-flat.stl` | Hook that holds the phone. Print it lying flat | |
| `1-lock-pin.stl` | Pin that locks a hook | |
| `4-iphone-holder.stl` | Phone holder | |
| `5-breadboard-table.3mf` | Table for the breadboard | 80 x 57 x 20 mm |
| `6-plug-holder.3mf` | Snap-in plug holder | 29 x 25 x 15 mm |
| `7-servo-ring.3mf` | Servo ring, front and back halves | 38 x 31 x 4 mm |
| `8-plug-holder.3mf` | Taller snap-in plug holder | 29 x 24 x 26 mm |
| `9-breadboard-clamp.3mf` | Three straps that hold the breadboard | 64 x 26 x 6 mm |
| `10-electronics-casing.3mf` | Cover for the electronics | 119 x 94 x 70 mm |
| `11-casing-brackets.stl` | Brackets for the cover | |
| `12-phone-riser-click-test.3mf` | Small test for the riser's click fit. **Print this before the rest of 12** | 140 x 129 x 20 mm |
| `12-phone-riser.3mf` | Tall mast that lifts the phone | 220 x 193 x 42 mm |
| `12-phone-riser-side-frames.3mf` | Riser side frame | 189 x 222 x 20 mm |
| `12-phone-riser-cradle.3mf` | Phone cradle for the riser | 166 x 159 x 38 mm |
| `12-phone-riser-hooks.3mf` | 4 hooks and 6 pins for the riser | 47 x 31 x 17 mm |

These are shapes only. Open them in Bambu Studio or another slicer and slice them for your own printer.

What worked for the hook on a Bambu Lab A1 with PLA: lay it flat, use a wide brim, and print the first layer slowly. Hooks printed standing on edge failed. PLA gets soft near a hot motor or in a hot car. PETG handles heat better.

## Phone on the truck

The phone must **ride on the truck**, because it is the truck's internet. If the truck drives away from the phone, it loses the signal and stops. Zip ties work until the holder is ready. Point the back camera forward, and make sure nothing touches the wheels.

Next: [Set it up](SETUP.md)
