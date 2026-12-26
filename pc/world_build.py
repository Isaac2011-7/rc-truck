"""Makes the small world.json the map uses: home, ground heights, street names and real building outlines.
Reads world_osm.json (OpenStreetMap) and world_elev.tif (USGS bare-earth heights). Only needed when those change."""
import json, math, os, struct, sys
HERE = os.path.dirname(os.path.abspath(__file__))
ROADS = ["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "unclassified", "living_street"]


def tif(path):
    d = open(path, "rb").read()
    e = "<" if d[:2] == b"II" else ">"
    off = struct.unpack(e + "I", d[4:8])[0]
    size = {1: 1, 2: 1, 3: 2, 4: 4, 11: 4, 12: 8}
    code = {1: "B", 3: "H", 4: "I", 12: "d"}
    tag = {}
    for i in range(struct.unpack(e + "H", d[off:off + 2])[0]):
        p = off + 2 + i * 12
        t, ty, n = struct.unpack(e + "HHI", d[p:p + 8])
        if ty not in code:
            continue
        at = p + 8 if size[ty] * n <= 4 else struct.unpack(e + "I", d[p + 8:p + 12])[0]
        tag[t] = struct.unpack(e + code[ty] * n, d[at:at + size[ty] * n])
    w, h, tw, th = tag[256][0], tag[257][0], tag[322][0], tag[323][0]
    if tag[259][0] != 1:
        raise SystemExit("This height file is packed. Save it without compression.")
    out = [0.0] * (w * h)
    across = (w + tw - 1) // tw
    for k, at in enumerate(tag[324]):
        v = struct.unpack(e + "f" * (tw * th), d[at:at + tw * th * 4])
        for r in range(th):
            for c in range(tw):
                x, y = k % across * tw + c, k // across * th + r
                if x < w and y < h:
                    out[y * w + x] = v[r * tw + c]
    return w, h, tag[33922][3], tag[33922][4], tag[33550][0], tag[33550][1], out


def main():
    try:
        old = json.load(open(os.path.join(HERE, "world.json")))
    except FileNotFoundError:
        old = {}
    if len(sys.argv) >= 3:                      # python pc\world_build.py LAT LON [HEADING]
        old["home"] = {"lat": float(sys.argv[1]), "lon": float(sys.argv[2]), "heading": float((sys.argv + [0])[3])}
    if "home" not in old and "origin" not in old:
        raise SystemExit("Say where the truck starts: python pc\\world_build.py LAT LON [HEADING]")
    home = old.get("home") or {"lat": old["origin"][0], "lon": old["origin"][1], "heading": 0}
    w, h, lon0, lat0, dx, dy, z = tif(os.path.join(HERE, "world_elev.tif"))
    good = [v for v in z if v > -100]
    low = min(good)
    houses, roads = [], []
    for b in json.load(open(os.path.join(HERE, "world_osm.json")))["elements"]:
        t = b.get("tags", {})
        if t.get("highway") in ROADS and t.get("name") and b.get("geometry"):
            roads.append({"n": t["name"], "k": ROADS.index(t["highway"]),
                          "p": [[round((p["lon"] - lon0) * 1e7), round((p["lat"] - lat0) * 1e7)] for p in b["geometry"]]})
        if "building" not in t or not b.get("geometry"):
            continue
        ring = b["geometry"]
        if ring[0] == ring[-1]:
            ring = ring[:-1]
        if len(ring) < 3:
            continue
        o = {"p": [[round((p["lon"] - lon0) * 1e7), round((p["lat"] - lat0) * 1e7)] for p in ring]}
        if t.get("height"):
            o["h"] = float(t["height"].split()[0])
        elif t.get("building:levels"):
            o["h"] = float(t["building:levels"]) * 3
        name = " ".join(x for x in (t.get("addr:housenumber"), t.get("addr:street")) if x)
        if name:
            o["n"] = name
        houses.append(o)
    world = {"v": 2, "home": home, "demo": old.get("demo") or [],
             "elev": {"lon0": lon0, "lat0": lat0, "dx": dx, "dy": dy, "nx": w, "ny": h, "base": round(low, 2),
                      "cm": [round((v - low) * 100) if v > -100 else 0 for v in z]},
             "buildings": houses, "roads": roads}
    with open(os.path.join(HERE, "world.json.new"), "w") as f:
        json.dump(world, f, separators=(",", ":"))
    os.replace(f.name, os.path.join(HERE, "world.json"))       # the page never sees a half-written file
    print("world.json:", len(houses), "buildings,", len(roads), "streets,", w, "x", h, "heights,", round(low, 1), "to", round(max(good), 1), "m")


if __name__ == "__main__":
    main()
