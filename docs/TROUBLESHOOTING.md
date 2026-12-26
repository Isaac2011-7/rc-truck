# Fix problems

## The truck isn't connected

Check in this order:

1. **Hotspot.** Open Settings > Personal Hotspot on the iPhone and stay on that screen. Maximize Compatibility must be on.
2. **Battery.** Is it charged, plugged in, and the speed controller switched on?
3. **Wires.** Check VIN, GND, both strips and both plugs.
4. **CHECK.** Battery out, USB in, open `3 - CHECK.bat`.

After you switch the truck on, it can take about half a minute to connect.

## The speed controller's light (XL-5)

| Light | Meaning |
|---|---|
| Solid red | On, set for NiMH. Normal |
| Solid green | On, set for LiPo |
| Fast blinking green | It doesn't hear the ESP32. Check D26 and GND |
| Slow blinking red | Low battery |
| Fast blinking red | Too hot |

Holding the speed controller's button changes its settings. Only press it to switch on or off.

## RESULT numbers in CHECK

| Result | Meaning | What to do |
|---|---|---|
| 1 | It can't see the hotspot | Turn Allow Others to Join off and on. Maximize Compatibility on |
| 2 | Wrong hotspot password | Type it again |
| 3 | The iPhone won't let it join | Type the name and password again |
| 4 | The hotspot has no internet | Check cellular data and signal |
| 5 | The relay didn't answer | Wait a few minutes and try again |
| 6 | The ESP32 isn't loaded | Run `1 - SETUP.bat` |
| 7 | The ESP32 didn't answer | Unplug the USB cable and plug it back in |
| 8 | This PC can't reach the relay | Check the PC's internet |
| 9 | The truck program isn't answering | Look at the newest file in `logs` |
| 10 | The program couldn't be copied | Unplug the USB cable, plug it back in, try again |

## Other problems

| Problem | Likely cause and fix |
|---|---|
| Windows doesn't see the ESP32 | Missing driver: open `0 - ESP32 DRIVER.bat`. Or the cable only carries power |
| GO does nothing | Press each pedal once and let go of both, then press GO |
| The motor only beeps or whines | The speed limit is too low. Raise it |
| Steering goes the wrong way | Press F while stopped |
| "Another PC has it" | Two PCs are connected to the same truck. Use one, and don't run CHECK and DRIVE together |
| The truck stops after driving away | The phone must ride on the truck |
| Video lags | Turn off the iPhone's Wi-Fi so it uses cellular, and use Smooth video |
| The wheel feels too stiff | In Logitech G HUB, turn off "Centering Spring in Non Force Feedback Games", then use the wheel tension slider |
| A pedal feels wrong | Press W while stopped and set up the wheel again |
| No motion question on the iPhone | Close the old camera page and scan the code again |
| Not full speed at a 100% limit | At full gas the XL-5's light should come back on. If it doesn't, calibrate the XL-5 using its manual, and check that it isn't in Training Mode |

## Reading a log

The newest file in `logs` ends with a summary and a likely cause. In the lines above it:

| You see | Meaning |
|---|---|
| `online=0` | The truck isn't connected: hotspot, battery or wires |
| `online=1`, `armed=0` | Connected but stopped |
| `armed=1`, no movement | Speed limit too low, or the D26 wire |
| `rssi` | The truck's Wi-Fi signal. -30 is very strong, -75 is weak |
| `delay` | Time to the truck and back, in milliseconds |

Keys and passwords are kept out of the logs. Logs can still show your truck's position and your relay's address, so look before you share one.
