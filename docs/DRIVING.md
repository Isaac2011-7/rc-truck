# 3. Drive it

## Every time

1. **Charge the battery.** Nothing warns you when it's low.
2. Turn on the iPhone's hotspot, and **turn its Wi-Fi off** so it uses cellular. A weak home Wi-Fi signal makes the video lag.
3. USB cable out. Then plug in the truck's battery and switch on the speed controller. Its light should be solid red for NiMH.
4. Plug in the wheel. Open **`2 - DRIVE.bat`**. A small window and the dashboard open.
5. Point the iPhone's Camera app at the QR code on the dashboard and open the link. Tap **Start**, then **Allow** for motion, camera and location.
6. Put the phone on the truck. Keep that page open and the screen on.
7. Check the speed limit. It stays where you left it last time.
8. Press each pedal once and let go. Press **GO**.

After any stop, let go of the pedals and press GO again.

## Controls

| To do this | Use |
|---|---|
| Go | Your GO button on the wheel, Enter, or GO on the dashboard |
| **Stop** | Your STOP button on the wheel, the **space bar**, or STOP on the dashboard |
| Reverse | Stop, let go of the brake, press it again |

Click the small driving window first to use these keys:

| Key | What it does |
|---|---|
| `+` and `-` | Speed limit, 35% to 100% |
| `[` and `]` | How far you turn the wheel for full steering |
| Left and Right arrows | Straighten the steering if the truck pulls to one side |
| F | Flip the steering (only when stopped) |
| W | Set up the wheel again (only when stopped) |
| Esc | Stop the truck and close |

Any other key also stops the truck.

![The settings panel, shown with test pictures](images/settings.jpg)

The same settings are on the dashboard under **Settings**, along with wheel tension, brake strength, video quality and map view.

## How it feels

- The gas builds up over 0.7 seconds, like an engine. Letting go is instant.
- The steering is gentle near the middle and turns less at higher power.
- The brake always beats the gas.
- Below about 35% the motor may only whine.

## The camera

- **Smooth** has less delay, so use it to drive. **Sharp** has a better picture.
- The video goes through your relay, so it works on cellular.
- The dashboard shows how old the picture is, the truck's signal and the phone's battery.
- With motion allowed, the map follows the truck's turns better, and the dashboard warns you if the truck may have flipped.
- Missed the motion question? Tap **Allow motion sensors** at the bottom of the phone's page.

## A phone remote for a helper

<img src="images/phone-remote.jpg" alt="The phone remote: STOP, GO, power, forward, back and steering" width="280">

A second person can drive from their phone, for example someone standing next to the truck.

1. Open **2 - DRIVE**. On the dashboard, open **Settings** > **Add a phone remote**.
2. The helper scans the code with their phone and opens the link.
3. They press **GO**, then hold **FORWARD** or **BACK**. They steer by dragging the bar at the bottom. **Power** sets how fast.
4. To reverse, press **BACK**, let go, and press it again.

- The phone talks to your PC, and your PC drives the truck. The PC must have DRIVE open. The helper's phone needs internet.
- Whoever pressed GO drives. **STOP** works for both of you, and your brake pedal also stops the phone.
- The phone can never go faster than your speed limit.
- If the helper's phone freezes, locks or leaves the page, the truck stops.
- The remote is off until you open that card, each time you start DRIVE. Only share the code with someone you trust.

If you already had a relay online, run `6 - UPDATE RELAY.bat` once.

## Driving far away

The distance to the PC doesn't matter much. What matters is the phone's cellular signal where the truck is, and the batteries. Someone should be near the truck, able to reach it and unplug the battery.
