# Starts the truck program on the ESP32. The program itself is truck.mpy.
# Both signals go to neutral here, before anything slow is loaded.
import machine

PINS = [machine.PWM(machine.Pin(pin), freq=50, duty_u16=1500 * 65535 // 20000) for pin in (26, 25)]

import truck

truck.run(PINS)
