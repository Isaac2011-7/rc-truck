// Tests the relay, the phone page and camera.js on this PC. Nothing here touches the real relay.
//   set RC_PORT=8811 and RC_TMP=<empty temp folder that has puppeteer-core@24.10.0, jsqr@1.4.0, ws@8.18.2 in npm\node_modules>
//   node test_relay.cjs
// It runs a copy of relay\ from RC_TMP with a made-up key, so no key is ever written into relay\.
const fs = require("fs"), path = require("path"), http = require("http"), crypto = require("crypto"), { spawn, execFileSync } = require("child_process");
const PORT = +(process.env.RC_PORT || 8811), VPORT = PORT + 1, TMP = process.env.RC_TMP, ROOT = path.join(__dirname, "..", "..");
const need = (m) => require(path.join(TMP, "npm", "node_modules", m));
const puppeteer = need("puppeteer-core"), jsQR = need("jsqr"), WS = need("ws");
const RELAY_KEY = crypto.randomBytes(24).toString("hex");
const CAM = crypto.createHmac("sha256", RELAY_KEY).update("cam-v1").digest("hex").slice(0, 48);
const ORIGIN = "http://127.0.0.1:" + PORT;
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (ok, name, extra = "") => { if (!ok) bad++; console.log((ok ? "PASS " : "FAIL ") + name + (extra !== "" ? "  [" + extra + "]" : "")); };
const kill = (p) => { try { execFileSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" }); } catch {} };

const VIEW = `<!doctype html><style>body{margin:0}#c{width:960px;height:540px}</style><div id=c></div><canvas id=q width=300></canvas><script type=module>
import {createCamera} from "/web/camera.js";
const L=window.L={state:[],stats:[],gps:[],phone:[]};
const cam=window.cam=createCamera(document.getElementById("c"),{prefer:window.prefer});
cam.on("state",(s,m)=>L.state.push([Date.now(),s,m])).on("stats",s=>L.stats.push(s)).on("gps",g=>L.gps.push(g)).on("phone",p=>L.phone.push(p));
cam.start(); window.lag=[]; window.shown=0; let prev=-1; const t=document.createElement("canvas"); t.width=960;t.height=540; const g=t.getContext("2d",{willReadFrequently:true});
(function f(){requestAnimationFrame(f);const v=document.querySelector("#c video"),c=document.querySelector("#c canvas");const e=c.style.visibility==="hidden"?v:c;if(!(e.videoWidth||e.width))return;
g.drawImage(e,0,0,960,540);const d=g.getImageData(0,40,960,1).data;let x=0,p=0;for(let i=0;i<17;i++){const b=d[(20+i*50)*4]>127?1:0;if(i<16){x=x*2+b;p^=b}else if(b!==p)return;}
if(x===prev)return;prev=x;shown++;const now=Date.now();lag.push(((now-x)%65536+65536)%65536);})();
</script>`;

const STAMP = `(()=>{const c=document.createElement("canvas");c.width=960;c.height=540;const g=c.getContext("2d");let n=0;
setInterval(()=>{n++;g.fillStyle="hsl("+n%360+",60%,45%)";g.fillRect(0,0,960,540);for(let i=0;i<60;i++){g.fillStyle="hsl("+i*37+",70%,50%)";g.fillRect((i*83+n*7)%960,120+(i*47)%400,50,30)}
const x=Date.now()%65536;let p=0;for(let i=0;i<17;i++){let b;if(i<16){b=x>>(15-i)&1;p^=b}else b=p;g.fillStyle=b?"#fff":"#000";g.fillRect(i*50-5,0,50,80)}},33);
navigator.mediaDevices.getUserMedia=async()=>c.captureStream(30)})()`;
// Test only: a flag that leaves WebRTC with no way to connect.
const BLOCK = `(()=>{const R=RTCPeerConnection;window.RTCPeerConnection=function(o){return new R(window.blockICE?{...o,iceTransportPolicy:"relay"}:o)};window.RTCPeerConnection.prototype=R.prototype})()`;

async function browser(name) {
  return puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: path.join(TMP, name + Date.now()),
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--no-first-run"] });
}
async function phonePage(b, { stamp = true, block = false, js = "" } = {}) {
  const ctx = b.defaultBrowserContext();
  await ctx.overridePermissions(ORIGIN, ["geolocation", "camera"]);
  const p = await b.newPage();
  p.on("pageerror", (e) => console.log("phone page error:", e.message));
  p.on("console", (m) => { if (m.type() === "error") console.log("phone console:", m.text()); });
  await p.setGeolocation({ latitude: 10.5, longitude: 20.25, accuracy: 5 });
  await p.evaluateOnNewDocument(`window.blockICE=${block};` + BLOCK + ";" + (stamp ? STAMP : "") + ";" + js);
  await p.goto(ORIGIN + "/cam#k=" + CAM);
  if (await p.$eval("#start", (e) => !e.hidden)) await p.click("#start");
  return p;
}
async function viewPage(b, block = false, prefer = "direct") {
  const p = await b.newPage();
  p.on("pageerror", (e) => console.log("view page error:", e.message));
  await p.setViewport({ width: 1000, height: 900 });
  await p.evaluateOnNewDocument(`window.blockICE=${block};window.prefer="${prefer}";` + BLOCK);
  await p.goto("http://127.0.0.1:" + VPORT + "/");
  return p;
}
const until = async (p, fn, ms = 15000) => { const t = Date.now(); try { await p.waitForFunction(fn, { timeout: ms, polling: 50 }); return Date.now() - t; } catch { return -1; } };
const LIVE = (mode) => `(()=>{const s=L.state.at(-1),x=L.stats.at(-1);return s&&s[1]==="live"&&s[2]===${JSON.stringify(mode === "direct" ? "Straight from the phone" : "Through the relay")}})()`;
async function measure(p, name, ms = 6000) {
  await sleep(2500);
  await p.evaluate(() => { lag.length = 0; shown = 0; L.stats.length = 0; });
  await sleep(ms);
  const r = await p.evaluate(() => ({ lag: [...lag].sort((a, b) => a - b), shown, st: L.stats }));
  const q = (f) => r.lag[Math.floor(r.lag.length * f)], mid = (k) => { const a = r.st.map((s) => s[k]).filter((x) => x != null).sort((a, b) => a - b); return a[a.length >> 1]; };
  console.log(`NUMBERS ${name}: camera-to-screen median ${q(0.5)} ms, 95% ${q(0.95)} ms, shown ${(r.shown / ms * 1000).toFixed(1)} fps | camera.js says ${mid("delay_ms")} ms, ${mid("fps")} fps, ${mid("kbps")} kbps, ${mid("w")}x${mid("h")}, ping ${mid("rtt_ms")} ms`);
  return { med: q(0.5), p95: q(0.95), fps: r.shown / ms * 1000, says: mid("delay_ms") };
}

const sock = (role, key = RELAY_KEY) => new Promise((ok, no) => {
  const w = new WS("ws://127.0.0.1:" + PORT + "/" + role, { headers: { "X-Relay-Key": key } });
  w.got = []; w.on("message", (m, bin) => w.got.push([Date.now(), bin ? m : m.toString()])); w.on("close", (c) => { w.code = c; });
  w.on("open", () => ok(w)); w.on("error", no); w.on("unexpected-response", (_, r) => no(new Error(r.statusCode)));
});
async function oldFlow() {
  const say = (w) => w.got.map((x) => x[1]);
  const car = await sock("car"); const pc = await sock("pc"); await sleep(200);
  check(say(car).join() === "J,pc", "car hears J,pc", say(car));
  pc.send("C,ab,1,2,0,1500,1500,sig"); car.send("S,ab,1,5,0,why,-44,9"); await sleep(200);
  check(say(car)[1] === "C,ab,1,2,0,1500,1500,sig" && say(pc)[0] === "S,ab,1,5,0,why,-44,9", "C and S pass unchanged");
  const pc2 = await sock("pc"); await sleep(300);
  check(pc.code === 4000, "newest PC wins, old one closed with 4000", pc.code);
  check(say(car).at(-1) === "J,pc" && !say(car).includes("L,pc"), "no false L,pc on takeover", say(car).slice(2).join(" "));
  pc2.close(); await sleep(300); check(say(car).at(-1) === "L,pc", "car hears L,pc");
  const pc3 = await sock("pc"); pc3.send("x".repeat(301)); await sleep(300); check(pc3.code === 4001, "message over 300 refused", pc3.code);
  const pc4 = await sock("pc"); pc4.send(Buffer.from("hi")); await sleep(300); check(pc4.code === 4001, "binary refused", pc4.code);
  const pc5 = await sock("pc"); pc5.send("y".repeat(300)); await sleep(200); check(say(car).at(-1).length === 300, "message of 300 passes");
  car.close(); await sleep(300); check(say(pc5).at(-1) === "L,car", "PC hears L,car");
  pc5.close();
}
async function driveLoad(ms) {     // 30 commands a second both ways, as in real driving
  const car = await sock("car"), pc = await sock("pc"), lat = [], sent = {}; let n = 0;
  car.on("message", (m) => { const s = m.toString(); if (s[0] === "C") car.send("S," + s.split(",")[2]); });
  pc.on("message", (m) => { const s = m.toString().split(","); if (s[0] === "S") lat.push(performance.now() - sent[s[1]]); });
  const t = setInterval(() => { sent[++n] = performance.now(); pc.send("C,ab," + n + ",2,0,1500,1500,0123456789abcdef"); }, 33);
  await sleep(ms); clearInterval(t); await sleep(200); car.close(); pc.close(); lat.sort((a, b) => a - b);
  return { n, got: lat.length, med: +lat[lat.length >> 1].toFixed(1), p95: +lat[Math.floor(lat.length * 0.95)].toFixed(1), clean: !car.got.some((x) => typeof x[1] !== "string" || !/^[CJL],/.test(x[1])) };
}

async function main() {
  const dir = path.join(TMP, "relay"); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  for (const f of ["relay.js", "cam.html", "watch.html", "camera.txt", "remote.html", "wrangler.toml"]) fs.copyFileSync(path.join(ROOT, "relay", f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, ".dev.vars"), "RELAY_KEY=" + RELAY_KEY + "\nTURN_KEY_ID=testid\nTURN_KEY_API_TOKEN=testtoken\n");
  // Cloudflare's TURN password service, faked. The addresses it gives lead nowhere.
  fs.writeFileSync(path.join(dir, "relay.js"), fs.readFileSync(path.join(dir, "relay.js"), "utf8").replace("https://rtc.live.cloudflare.com", "http://127.0.0.1:" + (PORT + 2)));
  let asked = 0; const logs = [], notes = [];
  const api = http.createServer((q, r) => { asked++; r.writeHead(q.headers.authorization === "Bearer testtoken" && q.url.includes("/testid/credentials/generate-ice-servers") ? 201 : 403);
    r.end(JSON.stringify({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }, { urls: ["turn:turn.invalid:53?transport=udp", "turn:turn.invalid:3478?transport=udp", "turn:turn.invalid:3478?transport=tcp", "turn:turn.invalid:80?transport=tcp", "turns:turn.invalid:5349?transport=tcp", "turns:turn.invalid:443?transport=tcp"], username: "u", credential: "p" }] })); }).listen(PORT + 2, "127.0.0.1");
  const wr = spawn(process.execPath, [path.join(path.dirname(process.execPath), "node_modules/npm/bin/npx-cli.js"), "--yes", "wrangler@4.177.0", "dev", "--local", "--inspector-port", String(PORT + 3), "--port", String(PORT), "--ip", "127.0.0.1", "--show-interactive-dev-session=false"],
    { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_REGISTRY_PATH: path.join(dir, "reg"), CI: "1", PATH: path.dirname(process.execPath) + ";" + process.env.PATH }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let log = ""; wr.stdout.on("data", (d) => (log += d)); wr.stderr.on("data", (d) => (log += d));
  const srv = http.createServer((q, r) => {
    if (q.url === "/") return r.setHeader("Content-Type", "text/html"), r.end(VIEW);
    if (q.url === "/web/camera.js") return r.setHeader("Content-Type", "text/javascript"), r.end(fs.readFileSync(path.join(ROOT, "pc", "web", "camera.js")));
    if (q.url === "/cam-config") return r.end(JSON.stringify({ ws: "ws://127.0.0.1:" + PORT + "/cam-ws", phone_url: ORIGIN + "/cam#k=" + CAM, cam_key: CAM }));
    if (q.method === "POST") { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { (q.url === "/cam-log" ? logs : notes).push(b); r.statusCode = 204; r.end(); }); return; }
    r.statusCode = 404; r.end();
  }).listen(VPORT, "127.0.0.1");
  let A, B;
  try {
    let up = false; for (let i = 0; i < 100 && !up; i++) { await sleep(250); up = await fetch(ORIGIN + "/").then((r) => r.ok, () => false); }
    if (!up) { console.log(log); throw new Error("relay didn't start"); }
    const code = (u, h = {}) => fetch(ORIGIN + u, { headers: h }).then((r) => r.status);
    const page = await fetch(ORIGIN + "/cam");
    check(page.status === 200 && /script-src 'nonce-/.test(page.headers.get("content-security-policy")), "GET /cam with strict CSP");
    check((await code("/cam-ws?role=view", { "Sec-WebSocket-Protocol": "rc-cam, k." + "0".repeat(48) })) === 403, "wrong camera key refused");
    check((await code("/cam-ws?role=view", { "Sec-WebSocket-Protocol": "rc-cam, k." + RELAY_KEY })) === 403, "relay key itself refused on the camera link");
    check((await code("/cam-ws?role=view")) === 403, "no camera key refused");
    check((await code("/cam-ws?role=pc", { "Sec-WebSocket-Protocol": "rc-cam, k." + CAM })) === 404, "other roles refused");
    check((await code("/pc", { "X-Relay-Key": CAM })) === 403 && (await code("/pc", { "X-Relay-Key": RELAY_KEY })) === 200, "/pc: camera key refused, relay key OK");
    const cam = (q) => new Promise((ok, no) => { const w = new WS("ws://127.0.0.1:" + PORT + "/cam-ws?" + q, ["rc-cam", "k." + CAM]); w.got = []; w.on("message", (m, bin) => w.got.push(bin ? m : m.toString())); w.on("close", (c) => { w.code = c; }); w.on("open", () => ok(w)); w.on("error", no); });
    const sv = await cam("role=view"), sp = await cam("role=phone"), l1 = await cam("role=phone&lane=1"), l2 = await cam("role=phone&lane=2"); await sleep(600);
    const list = sv.got.map((x) => JSON.parse(x)).find((m) => m.t === "servers")?.list;
    check(JSON.stringify(list?.[1]?.urls) === '["turn:turn.invalid:3478?transport=udp","turns:turn.invalid:443?transport=tcp","turn:turn.invalid:3478?transport=tcp"]', "optional TURN: UDP first, TLS and TCP after");
    check(asked === 1 && sp.got.some((x) => x.includes('"servers"')), "TURN password asked for once and shared", asked);
    sv.got.length = sp.got.length = 0; l1.send(Buffer.from("aa")); l2.send(Buffer.from("bb")); await sleep(200);
    check(sv.got.map(String).sort().join() === "aa,bb" && !sp.got.length, "pictures from two extra connections reach only the PC");
    l2.close(); await sleep(200); check(!sv.got.slice(2).length, "a closing picture connection doesn't look like the phone leaving");
    l1.send("text"); await sleep(200); check(l1.code === 4001, "text on a picture connection refused");
    check((await code("/cam-ws?role=phone&lane=9", { "Sec-WebSocket-Protocol": "rc-cam, k." + CAM })) === 404 && (await code("/cam-ws?role=phone&lane=1")) === 403, "picture connections need a real number and the key");
    sv.close(); sp.close(); await sleep(200);
    await oldFlow();
    const quiet = await driveLoad(3000);
    console.log("NUMBERS driving messages, no video:", JSON.stringify(quiet));

    [A, B] = await Promise.all([browser("phone"), browser("view")]);
    let v = await viewPage(B), ph = await phonePage(A, { stamp: false });
    let t = await until(v, LIVE("relay"), 5000); check(t >= 0, "starts on the relay at once", t + " ms");
    t = await until(v, LIVE("direct"));
    check(t >= 0, "direct: Chrome's fake camera is live", t + " ms after both open");
    if (t < 0) console.log(await v.evaluate(() => JSON.stringify([L.state, L.stats.at(-1)])), await ph.evaluate(() => document.body.innerText + pc?.connectionState));
    await until(v, "L.gps.length>0", 4000);
    check((await v.evaluate(() => L.gps.at(-1)?.lat)) === 10.5, "GPS arrives", await v.evaluate(() => JSON.stringify(L.gps.at(-1))));
    await ph.close(); await sleep(1500); ph = await phonePage(A);
    t = await until(v, LIVE("direct")); check(t >= 0, "phone page opened again: direct comes back", t + " ms");
    await measure(v, "direct");
    const codec = await v.evaluate(() => L.phone.at(-1) && JSON.stringify(L.phone.at(-1))); console.log("phone message:", codec);
    await v.evaluate(() => cam.setQuality("sharp")); 
    t = await until(ph, "sender.getParameters().encodings[0].maxBitrate===3000000", 25000); check(t >= 0, "sharp climbs to 1280x720 and 3 Mbps when the link carries it", t + " ms");
    await v.evaluate(() => cam.setQuality("smooth"));

    // Frozen picture
    const closedAt = Date.now(); await ph.close();
    await until(v, 'L.state.at(-1)[1]==="stalled"', 4000);
    const st = await v.evaluate(() => L.state.at(-1)); check(st[1] === "stalled" && /PICTURE FROZEN/.test(st[2]) && st[0] - closedAt < 1100, "PICTURE FROZEN within about a second", (st[0] - closedAt) + " ms from closing the phone page");
    ph = await phonePage(A); t = await until(v, LIVE("direct")); check(t >= 0, "live again after the phone comes back", t + " ms");
    await v.close(); v = await viewPage(B); t = await until(v, LIVE("direct")); check(t >= 0, "live again after the PC page is reopened", t + " ms");
    const v2 = await viewPage(B); await until(v2, LIVE("direct")); await sleep(500);
    check((await v.evaluate(() => L.state.at(-1)[1])) === "error", "newest PC page wins, old one says so"); await v2.close(); await v.close();

    // QR
    v = await viewPage(B); await sleep(300);
    const qr = await v.evaluate(async () => { const c = document.getElementById("q"); await cam.qr(c); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height);
      const { makeQR } = await import("/web/camera.js"); const more = [20, 60, 98, 110, 130, 180, 250, 330].map((n) => { const s = ("https://rc-truck-relay.example.workers.dev/cam#k=" + "0a9f".repeat(90)).slice(0, n); return [s, makeQR(s)]; });
      return { w: c.width, d: Array.from(d.data), url: cam.phoneUrl(), more }; });
    check(jsQR(Uint8ClampedArray.from(qr.d), qr.w, qr.w)?.data === ORIGIN + "/cam#k=" + CAM, "QR on the page reads back as the phone address");
    const okq = qr.more.filter(([s, m]) => { const n = m.length + 8, k = 4, d = new Uint8ClampedArray(n * k * n * k * 4).fill(255); m.forEach((r, y) => r.forEach((on, x) => { if (on) for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) d.fill(0, (((y + 4) * k + a) * n * k + (x + 4) * k + b) * 4, (((y + 4) * k + a) * n * k + (x + 4) * k + b) * 4 + 3); })); return jsQR(d, n * k, n * k)?.data === s; });
    check(okq.length === qr.more.length, "QR of 8 lengths from 20 to 330 read back", okq.length + "/8");
    await v.close(); await ph.close();

    // Relay path
    ph = await phonePage(A, { block: true }); v = await viewPage(B, true);
    t = await until(v, LIVE("relay"), 15000); check(t >= 0, "relay: live when a direct link is blocked", t + " ms");
    if (t < 0) console.log(await v.evaluate(() => JSON.stringify([L.state, L.stats.at(-1)])), await ph.evaluate(() => document.body.innerText + JSON.stringify([relay.codec, relay.n, relay.acks])));
    const [, busy] = await Promise.all([measure(v, "relay H.264"), driveLoad(8000)]);
    console.log("NUMBERS driving messages while video goes through the relay:", JSON.stringify(busy), "codec", await ph.evaluate(() => relay.codec));
    check(busy.got === busy.n && busy.clean && busy.p95 < quiet.p95 + 15, "/car and /pc unaffected by video");

    // A slow phone link: the phone's own frames must be skipped, not queued.
    await v.evaluate(() => { lag.length = 0; });
    await ph.evaluate(() => { window.realAck = relay.ack; relay.ack = function (n) { setTimeout(() => window.realAck.call(relay, n), 700); }; return 1; });
    await sleep(3000); const slow = await ph.evaluate(() => ({ rate: relay.rate, waiting: relay.sent.size })); await ph.evaluate(() => { relay.ack = window.realAck; });
    check(slow.waiting < 25 && slow.rate < 1000000, "late receipts: phone skips pictures and lowers the bitrate", JSON.stringify(slow));
    await sleep(2000);

    await ph.close(); await sleep(1500); check((await v.evaluate(() => L.state.at(-1)[1])) === "stalled", "relay: frozen picture reported");
    ph = await phonePage(A, { block: true }); t = await until(v, LIVE("relay")); check(t >= 0, "relay: back after the phone drops", t + " ms");
    await v.close(); v = await viewPage(B, true); t = await until(v, LIVE("relay")); check(t >= 0 && t < 3000, "relay: back after the PC page drops, without the 6 s wait", t + " ms");
    await Promise.all([v, ph].map((p) => p.evaluate(() => { blockICE = false; })));
    t = await until(v, LIVE("direct"), 40000); check(t >= 0, "relay to direct by itself when a direct link works", t + " ms");
    await sleep(1000); check(await ph.evaluate(() => !relay.on), "relay pictures stop once direct is live");
    // Direct dies while in use: the relay takes over.
    const cut = Date.now(); await ph.evaluate(() => { blockICE = true; pc.close(); }); await v.evaluate(() => { blockICE = true; });
    t = await until(v, LIVE("relay"), 15000); check(t >= 0, "direct link dies: relay takes over", Date.now() - cut + " ms");
    await ph.close(); await v.close();
    // The usual order: the relay leads, direct keeps a tiny picture ready.
    ph = await phonePage(A); v = await viewPage(B, false, "relay"); t = await until(v, LIVE("relay")); check(t >= 0, "relay leads: live", t + " ms");
    await until(ph, "pc&&pc.connectionState==='connected'&&num.w>0", 9000); await sleep(4000);
    let bk = await ph.evaluate(() => ({ w: num.w, fps: num.fps, on: relay.on, lead: num.lead, relayW: relay.w }));
    check(bk.on && bk.lead === "relay" && bk.w <= 320 && bk.fps <= 8 && bk.relayW >= 640, "backup beside it stays tiny, main picture grows", JSON.stringify(bk));
    check((await v.evaluate(LIVE("relay"))) === true, "stays on the relay");
    await ph.evaluate(() => { window.realPost = relay.post; relay.post = () => {}; });       // the relay's pictures stop getting through
    t = await until(v, 'L.stats.at(-1).mode==="direct"', 3000); check(t >= 0, "relay stuck: backup picture shown", t + " ms");
    t = await until(ph, "num.lead==='direct'&&num.w>=480&&num.fps>20", 15000); check(t >= 0, "relay stays stuck: direct takes the lead and grows", t + " ms");
    await ph.evaluate(() => { relay.post = window.realPost; }); await ph.close(); await v.close();
    ph = await phonePage(A, { block: true, js: "delete window.VideoEncoder" }); v = await viewPage(B, true);
    t = await until(v, LIVE("relay"), 15000); check(t >= 0, "no WebCodecs: small JPEGs work", t + " ms"); await measure(v, "relay JPEG", 3000);
    await v.screenshot({ path: path.join(TMP, "view.png") }); await ph.screenshot({ path: path.join(TMP, "phone.png") });
    await oldFlow(); await sleep(3500);
    const all = logs.join("\n"), rows = logs.flatMap((x) => JSON.parse(x).rows);
    check(rows.some((x) => x.k === "phone") && rows.some((x) => x.path === "direct") && rows.some((x) => x.path === "websocket"), "log has both sides and both paths", rows.length + " rows");
    check(!all.includes(CAM) && !all.includes(RELAY_KEY) && !/\d+\.\d+\.\d+\.\d+|[0-9a-f]{1,4}(:[0-9a-f]{0,4}){3,}|\.local|"lat"|20\.25/i.test(all.replace(/"ts":\d+/g, "")), "log has no keys, addresses or places", Math.max(...logs.map((x) => x.length)) + " bytes at most");
  } catch (e) { bad++; console.log("FAIL", e.stack); }
  for (const b of [A, B]) if (b) await b.close().catch(() => {});
  api.close(); srv.close(); srv.closeAllConnections(); kill(wr); fs.rmSync(path.join(dir, ".dev.vars"), { force: true });
  if (/error/i.test(log)) console.log("wrangler log:", log.split("\n").filter((l) => /error/i.test(l)).slice(0, 6).join("\n"));
  console.log(bad ? bad + " FAILED" : "ALL PASSED"); process.exit(bad ? 1 : 0);
}
main();
