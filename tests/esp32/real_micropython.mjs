// Runs esp32/truck.py's logic under real MicroPython 1.29.0 (WebAssembly) and times it against v1.
// node real_micropython.mjs <folder of @micropython/micropython-webassembly-pyscript 1.29.0-6>
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const pkg = process.argv[2];
const { loadMicroPython } = await import(pathToFileURL(join(pkg, "micropython.mjs")));
const mp = await loadMicroPython({ url: join(pkg, "micropython.wasm"), heapsize: 2 * 1024 * 1024, stdout: (s) => console.log(s) });
mp.FS.writeFile("/truck_main.py", readFileSync(join(here, "../../esp32/truck.py")));
mp.FS.writeFile("/check_wifi.py", readFileSync(join(here, "../../esp32/check_wifi.py")));
mp.FS.writeFile("/v1_truck.py", readFileSync(join(here, "v1_truck.py")));
mp.FS.writeFile("/config.json", JSON.stringify({ drive_key: "22".repeat(32), wifi_name: "x", wifi_password: "y", host: "h", port: 1, tls: true, relay_key: "k" }));
mp.runPython(readFileSync(join(here, "real_micropython.py"), "utf8"));
