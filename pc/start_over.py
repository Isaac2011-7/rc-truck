"""Makes the program forget this truck, Wi-Fi, wheel and relay, for a new owner or a fresh start.

Nothing is deleted: it all moves to backup/<date and time>/. It does not touch Cloudflare or the ESP32.
"""
import glob
import os
import shutil
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MINE = ("pc/truck.json", "pc/settings.json", "pc/map_key.json", "pc/world.json", "pc/world_osm.json", "pc/world_elev.tif", "logs")


def main():
    found = [p for pattern in MINE for p in glob.glob(os.path.join(ROOT, pattern))]
    if not found:
        print("Already fresh: nothing is set up yet.")
        return
    print("Close the driving program first. This removes your keys and settings; you run SETUP again after.")
    if input("Type YES to start over: ").strip().upper() != "YES":
        print("Nothing changed.")
        return
    to = os.path.join(ROOT, "backup", time.strftime("%Y%m%d-%H%M%S"))
    os.makedirs(to)
    for path in found:
        shutil.move(path, to)
    print(f"Moved {len(found)} items to {to}\nNow open \"1 - SETUP.bat\". The backup holds your old keys: don't share it.")


if __name__ == "__main__":
    main()