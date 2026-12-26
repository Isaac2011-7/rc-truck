"""Makes esp32/truck.mpy from esp32/truck.py. Needs mpy-cross==1.29.0.post2 (the same version as the ESP32's MicroPython).
python build.py          makes it
python build.py check    only says whether it is up to date"""
import os, subprocess, sys, tempfile
ESP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "esp32")
with tempfile.TemporaryDirectory() as d:
    out = os.path.join(d, "truck.mpy")
    subprocess.run([sys.executable, "-m", "mpy_cross", "-s", "truck.py", "-o", out, os.path.join(ESP, "truck.py")], check=True)
    new = open(out, "rb").read()
target = os.path.join(ESP, "truck.mpy")
if sys.argv[1:] == ["check"]:
    same = os.path.exists(target) and open(target, "rb").read() == new
    print("truck.mpy is up to date" if same else "truck.mpy is OLD. Run build.py"); sys.exit(not same)
open(target, "wb").write(new); print("truck.mpy", len(new), "bytes")
