// Tests the camera screen for any browser (/watch) with a pretend phone.
//   set RC_TMP as for test_relay.cjs
//   node watch.cjs <port>                 local copy of the relay with a made-up key
//   node watch.cjs live <truck.json>      the real relay. The key is never printed.
const fs = require("fs"), path = require("path"), crypto = require("crypto"), { spawn, execFileSync } = require("child_process");
const [A1, A2] = process.argv.slice(2), LIVE = A1 === "live", PORT = LIVE ? 0 : +(A1 || 8971);
const TMP = process.env.RC_TMP, RELAY = path.join(__dirname, "..", "..", "relay"), puppeteer = require(path.join(TMP, "npm", "node_modules", "puppeteer-core"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const camKey = (k) => crypto.createHmac("sha256", k).update("cam-v1").digest("hex").slice(0, 48);
let bad = 0; const check = (ok, name, more = "") => { if (!ok) bad++; console.log((ok ? "PASS " : "FAIL ") + name + (more ? "  [" + more + "]" : "")); };
(async () => {
  let base, key, wr, api, relayKey;
  if (LIVE) { const c = JSON.parse(fs.readFileSync(A2, "utf8").replace(/^\uFEFF/, "")); relayKey = c.relay_key; base = "https://" + c.host; key = camKey(c.relay_key); }
  else {
    const dir = path.join(TMP, "b" + PORT), rk = crypto.randomBytes(24).toString("hex"); key = camKey(rk); base = "http://127.0.0.1:" + PORT;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); fs.mkdirSync(dir, { recursive: true });
    for (const f of ["relay.js", "cam.html", "watch.html", "camera.txt", "remote.html", "wrangler.toml"]) fs.copyFileSync(path.join(RELAY, f), path.join(dir, f));
    relayKey = rk;
    fs.writeFileSync(path.join(dir, ".dev.vars"), "RELAY_KEY=" + rk + "\nMETERED_APP=testapp\nMETERED_KEY=testkey\n");
    // The free Open Relay's password service, faked in the shape its docs show. The addresses lead nowhere.
    fs.writeFileSync(path.join(dir, "relay.js"), fs.readFileSync(path.join(dir, "relay.js"), "utf8").replace("https://APP.metered.live", "http://127.0.0.1:" + (PORT + 2) + "/APP"));
    api = require("http").createServer((q, r) => { const ok = q.url === "/testapp/api/v1/turn/credentials?apiKey=testkey"; r.writeHead(ok ? 200 : 401); const c = { username: "u", credential: "p" }, h = "turn:relay.invalid:";
      r.end(JSON.stringify(ok ? [{ urls: "stun:relay.invalid:80" }, { urls: h + "80", ...c }, { urls: h + "80?transport=tcp", ...c }, { urls: h + "443", ...c }, { urls: h + "443?transport=tcp", ...c }] : { error: "Invalid API Key" })); }).listen(PORT + 2, "127.0.0.1");
    wr = spawn(process.execPath, [path.join(path.dirname(process.execPath), "node_modules/npm/bin/npx-cli.js"), "--yes", "wrangler@4.177.0", "dev", "--local", "--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", String(PORT + 3), "--show-interactive-dev-session=false"],
      { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_REGISTRY_PATH: path.join(dir, "reg"), WRANGLER_HIDE_BANNER: "true", CI: "1", PATH: path.dirname(process.execPath) + ";" + process.env.PATH }, stdio: "ignore", windowsHide: true });
    for (let i = 0; i < 60; i++) { await sleep(300); if (await fetch(base + "/").then((r) => r.ok, () => false)) break; }
  }
  const hide = (s) => String(s).replaceAll(key, "[key]"), open = [];
  const chrome = async (name) => { const b = await puppeteer.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true, userDataDir: path.join(TMP, "w-" + name + Date.now()),
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--no-first-run", "--mute-audio"] }); open.push(b); return b; };
  try {
    const [B, A] = await Promise.all([chrome("view"), chrome("phone")]);
    await A.defaultBrowserContext().overridePermissions(base, ["camera", "geolocation"]);
    const v = await B.newPage(), errors = []; v.on("pageerror", (e) => errors.push(hide(e.message))); v.on("console", (m) => { if (m.type() === "error" && !/favicon/.test(m.location().url || "")) errors.push(hide(m.text())); });
    await v.setViewport({ width: 1280, height: 720 });
    await v.goto(base + "/watch"); check(/not complete/.test(await v.$eval("#state", (e) => e.textContent)), "a link without the key says so");
    await v.goto("about:blank"); await v.goto(base + "/watch#k=" + key);
    const wait = (js, ms) => v.waitForFunction(js, { timeout: ms, polling: 50 }).then(() => true, () => false), now = Date.now();
    check(await wait("!document.getElementById('card').hidden", 8000), "shows the code for the phone", Date.now() - now + " ms");
    if (!LIVE) await v.screenshot({ path: path.join(TMP, "watch-code.png") });
    for (const mode of ["relay only", "direct allowed"]) {
      const p = await A.newPage(); if (mode === "relay only") await p.evaluateOnNewDocument(() => { delete window.RTCPeerConnection; });
      await p.goto(base + "/cam#k=" + key); if (await p.$eval("#start", (e) => !e.hidden)) await p.click("#start");
      const t = Date.now(); check(await wait("document.getElementById('state').textContent==='Live'", 12000), mode + ": live", Date.now() - t + " ms");
      const wantPath = "relay";       // the relay leads even when a direct link works
      check(await wait(`document.getElementById('nums').textContent.includes('${wantPath}')`, 14000), mode + ": right path"); await sleep(3000);
      const nums = await v.$eval("#nums", (e) => e.textContent); check(+(nums.match(/(\d+) pictures/) || [])[1] >= 15, mode + ": smooth", nums);
      if (mode === "relay only") { await v.screenshot({ path: path.join(TMP, "watch-live.png") }); await p.close(); check(await wait("!document.getElementById('frozen').hidden", 4000), "phone gone: says PICTURE FROZEN"); }
    }
    // Motion sensors, with an iPhone's permission question played by the test.
    { const p = await A.newPage();
      await p.evaluateOnNewDocument(() => { window.asked = []; window.answer = "denied"; for (const E of [DeviceOrientationEvent, DeviceMotionEvent]) E.requestPermission = () => { asked.push(E.name + (navigator.userActivation.isActive ? " in tap" : " NO TAP")); return navigator.userActivation.isActive ? Promise.resolve(window.answer) : Promise.reject(new DOMException("no tap", "NotAllowedError")); };
        const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = (c) => { asked.push("camera"); return g(c); };
        window.turnTo = (alpha, beta, gamma) => { dispatchEvent(new DeviceOrientationEvent("deviceorientation", { alpha: (alpha % 360 + 360) % 360, beta, gamma })); return motion.yaw; };
        sessionStorage.clear(); localStorage.clear(); });
      await p.goto(base + "/cam#k=" + key); await p.waitForFunction("!document.getElementById('start').hidden", { timeout: 4000 }); await p.click("#start"); await sleep(1500);
      const asked = await p.evaluate(() => asked.join(", ")); check(asked.startsWith("DeviceOrientationEvent in tap, DeviceMotionEvent in tap, camera"), "asks for motion inside the tap, then for the camera", asked);
      check(await p.evaluate(() => !document.getElementById("move").hidden && /Motion sensors: off/.test(document.getElementById("more").textContent)) && await wait("document.getElementById('state').textContent==='Live'", 8000), "motion refused: the camera still works, and a button asks again");
      await p.evaluate(() => { answer = "granted"; }); await p.click("#move"); await sleep(200);
      const yaw = await p.evaluate(() => { const r = {};
        const spin = (name, b, g, from = 0) => { turnTo(from, b, g); const y0 = motion.yaw; for (let i = 1; i <= 45; i++) turnTo(from - 2 * i, b, g); r[name] = Math.round(motion.yaw - y0); };
        spin("upright", 90, 0); spin("leaning back", 60, 0, 40); spin("on its back", 5, 0, 350); spin("a full turn", 80, 0); for (let i = 46; i <= 180; i++) turnTo(-2 * i, 80, 0);
        const y1 = motion.yaw; for (let i = 0; i < 30; i++) turnTo(0, 80 + Math.sin(i) * 8, 0); r.bumps = Math.round(motion.yaw - y1); return r; });
      // Sideways, as on the truck: the same turn around the upright axis, worked out from the phone's own axes.
      const side = await p.evaluate(() => { const D = Math.PI / 180, mul = (A, B) => A.map((r) => B[0].map((_, j) => r.reduce((s, x, k) => s + x * B[k][j], 0)));
        const Rz = (a) => [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]], Rx = (a) => [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];
        const put = (M) => { const b = Math.asin(Math.max(-1, Math.min(1, M[2][1]))); let a = Math.atan2(-M[0][1], M[1][1]), g = Math.atan2(-M[2][0], M[2][2]), be = b; if (g > Math.PI / 2 || g < -Math.PI / 2) { a += Math.PI; g += g > 0 ? -Math.PI : Math.PI; be = Math.PI - b; } turnTo(a / D, be / D, g / D); };
        const mount = mul(Rx(80 * D), Rz(90 * D)); put(mount); const y0 = motion.yaw; for (let i = 1; i <= 90; i++) put(mul(Rz(-i * D), mount)); return Math.round(motion.yaw - y0); });
      check(yaw.upright === 90 && yaw["leaning back"] === 90 && yaw["on its back"] === 90 && Math.abs(yaw.bumps) < 3 && side === 90, "a right turn of 90 degrees reads as 90, however the phone is mounted", JSON.stringify({ ...yaw, sideways: side }));
      await p.evaluate(() => { window.feed = setInterval(() => turnTo(10, 85, 0), 50); });
      check(await wait("document.getElementById('mo').textContent==='iPhone motion sensors: on'", 4000), "the viewer gets the motion readings");
      check(await p.evaluate(() => /Motion sensors: on/.test(document.getElementById("more").textContent) && document.getElementById("move").hidden), "the phone says the sensors are on"); await p.close(); }
    await B.defaultBrowserContext().overridePermissions(base, process.env.OLD_COPY ? ["clipboard-read"] : ["clipboard-read", "clipboard-write", "clipboard-sanitized-write"]);
    await v.bringToFront(); await v.click("#copy"); await sleep(400);
    const label = await v.$eval("#copy", (e) => e.textContent), text = await v.evaluate(() => navigator.clipboard.readText());
    check(text.includes('"path"') && text.length < 40000 && !text.includes(key) && !/\d+\.\d+\.\d+\.\d+/.test(text), "camera report copies, no key or addresses", text.length + " letters, button says: " + label);
    if (!LIVE) check(await v.evaluate((k) => new Promise((r) => { const w = new WebSocket(location.origin.replace("http", "ws") + "/cam-ws?role=phone", ["rc-cam", "k." + k]); w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === "servers") { w.close(); r(m.list.map((s) => s.urls).join()); } }; setTimeout(() => r("none"), 5000); }), key) === "stun:stun.cloudflare.com:3478,turn:relay.invalid:80,turn:relay.invalid:443?transport=tcp", "free Open Relay: UDP first, TCP after");
    const netText = await v.$eval("#net", (e) => e.textContent); check(/still on this computer's Wi-Fi/.test(netText), "says when the phone is on the PC's own Wi-Fi", netText);
    await sleep(3500);
    const saved = await fetch(base + "/cam-log", { headers: { "X-Relay-Key": relayKey } }).then((r) => r.text()), noKey = await fetch(base + "/cam-log", { headers: { "X-Relay-Key": key } }).then((r) => r.status);
    check(saved.includes('"path":"websocket"') && saved.includes('"k":"phone"') && saved.includes("same internet: yes") && !saved.includes(key) && !/\d+\.\d+\.\d+\.\d+|"lat"/.test(saved), "the relay keeps the numbers, no key, address or place", saved.length + " letters");
    check(noKey === 403, "the camera key can't read them");
    check(!errors.length, "no page errors", errors.slice(0, 3).join(" | "));
  } catch (e) { bad++; console.log("FAIL", hide(e.message)); }
  for (const b of open) await b.close().catch(() => {});
  if (api) api.close();
  if (wr) { try { execFileSync("taskkill", ["/PID", String(wr.pid), "/T", "/F"], { stdio: "ignore" }); } catch {} fs.rmSync(path.join(TMP, "b" + PORT, ".dev.vars"), { force: true }); }
  console.log(bad ? bad + " FAILED" : "ALL PASSED"); process.exit(bad ? 1 : 0);
})();
