// Measures the camera on a pretend bad phone network. See badnet.cjs.
//   set RC_PORT, RC_TMP as for test_relay.cjs (plus node-turn@0.0.6 for "turn")
//   node bench.cjs <ws|udp|auto> [folder holding relay\ and camera.js to test] [phases, e.g. good:15,weak:20,very:15,good:15,move:15]
// ws: UDP blocked, all video through the WebSocket relay. udp: direct WebRTC. auto: UDP and WebSocket. RC_LANES: number of picture connections.
const fs = require("fs"), path = require("path"), http = require("http"), crypto = require("crypto"), { spawn, execFileSync } = require("child_process");
const { world, tcpProxy, udpProxy } = require("./badnet.cjs");
const [KIND = "ws", SRC = "", PHASES = "good:15,weak:22,very:15,good:15,move:12"] = process.argv.slice(2);
const PORT = +(process.env.RC_PORT || 8811), VPORT = PORT + 1, NPORT = PORT + 2, API = PORT + 3, TPORT = PORT;
const TMP = process.env.RC_TMP, ROOT = path.join(__dirname, "..", "..");
const RELAY = SRC ? path.join(SRC, "relay") : path.join(ROOT, "relay"), CAMJS = SRC ? path.join(SRC, "camera.js") : path.join(ROOT, "pc", "web", "camera.js");
const need = (m) => require(path.join(TMP, "npm", "node_modules", m)), puppeteer = need("puppeteer-core");
const RELAY_KEY = crypto.randomBytes(24).toString("hex"), CAM = crypto.createHmac("sha256", RELAY_KEY).update("cam-v1").digest("hex").slice(0, 48);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), turnOn = KIND === "turn";
const VIEW = `<!doctype html><style>body{margin:0}#c{width:960px;height:540px}</style><div id=c></div><script type=module>
import {createCamera} from "/web/camera.js";const L=window.L={state:[],stats:[],shown:[]};const cam=window.cam=createCamera(document.getElementById("c"),{});
cam.on("state",(s,m)=>L.state.push([Date.now(),s,m])).on("stats",s=>L.stats.push({at:Date.now(),...s}));cam.start();
let prev=-1;const t=document.createElement("canvas");t.width=960;t.height=8;const g=t.getContext("2d",{willReadFrequently:true});
(function f(){requestAnimationFrame(f);const v=document.querySelector("#c video"),c=document.querySelector("#c canvas"),e=c.style.visibility==="hidden"?v:c,W=e.videoWidth||e.width,H=e.videoHeight||e.height;if(!W||!H)return;
g.drawImage(e,0,H*36/540,W,H*8/540,0,0,960,8);const d=g.getImageData(0,4,960,1).data;let x=0,p=0;for(let i=0;i<17;i++){const b=d[(20+i*50)*4]>127?1:0;if(i<16){x=x*2+b;p^=b}else if(b!==p)return;}
if(x===prev)return;prev=x;const now=Date.now(),lag=((now-x)%65536+65536)%65536;if(lag<30000)L.shown.push([now,lag,W,H]);})();</script>`;
const STAMP = `(()=>{const c=document.createElement("canvas");c.width=960;c.height=540;const g=c.getContext("2d");let n=0;const R=[...Array(400)].map(()=>[Math.random()*960,Math.random()*440,Math.random()*60+8,Math.random()*40+6,Math.random()*360|0]);
setInterval(()=>{n++;g.fillStyle="#567";g.fillRect(0,0,960,540);for(const r of R){g.fillStyle="hsl("+r[4]+",50%,45%)";g.fillRect((r[0]+n*r[2]/9)%960,90+r[1],r[2],r[3])}
const x=Date.now()%65536;let p=0;for(let i=0;i<17;i++){let b;if(i<16){b=x>>(15-i)&1;p^=b}else b=p;g.fillStyle=b?"#fff":"#000";g.fillRect(i*50-5,0,50,80)}},33);
navigator.mediaDevices.getUserMedia=async()=>c.captureStream(30)})()`;
// The phone reaches the PC only through the pretend network; the PC learns the phone's address from the packets it gets.
const wire = (role) => `(()=>{const P=RTCPeerConnection.prototype,add=P.addIceCandidate,srd=P.setRemoteDescription;
const strip=(s)=>s.replace(/a=candidate:.*\\r\\n/g,"");P.setRemoteDescription=function(d){return srd.call(this,{type:d.type,sdp:strip(d.sdp)})};
P.addIceCandidate=async function(c){if(!c||!c.candidate)return;const w=c.candidate.split(" ");if(/typ relay/.test(c.candidate)){if(${turnOn})return add.call(this,c);return}
if(${JSON.stringify(role)}==="view"||${KIND === "ws" || KIND === "turn"}||w[2].toLowerCase()!=="udp"||w[4]!=="127.0.0.1")return;w[5]=await udpFor(+w[5]);return add.call(this,{...c,candidate:w.join(" ")})};})()`;

async function main() {
  // A short name: with a long one the relay's own files pass Windows' 260 letters and every link gets error 500.
  const dir = path.join(TMP, "b" + PORT); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); fs.mkdirSync(dir, { recursive: true });
  for (const f of ["relay.js", "cam.html", "watch.html", "camera.txt", "remote.html", "wrangler.toml"]) if (fs.existsSync(path.join(RELAY, f))) fs.copyFileSync(path.join(RELAY, f), path.join(dir, f));
  let vars = "RELAY_KEY=" + RELAY_KEY + "\n", turn = null, asked = 0, api = null;
  if (turnOn) {
    vars += "TURN_KEY_ID=testid\nTURN_KEY_API_TOKEN=testtoken\n";
    fs.writeFileSync(path.join(dir, "relay.js"), fs.readFileSync(path.join(dir, "relay.js"), "utf8").replace("https://rtc.live.cloudflare.com", "http://127.0.0.1:" + API));
    turn = new (need("node-turn"))({ listeningPort: TPORT, listeningIps: ["127.0.0.1"], relayIps: ["127.0.0.1"], authMech: "long-term", credentials: { u: "p" }, realm: "t", debugLevel: "OFF" }); turn.start();
    api = http.createServer((q, r) => { asked++; const ok = q.method === "POST" && q.url === "/v1/turn/keys/testid/credentials/generate-ice-servers" && q.headers.authorization === "Bearer testtoken";
      r.writeHead(ok ? 201 : 403, { "Content-Type": "application/json" }); r.end(JSON.stringify({ iceServers: [{ urls: ["turn:127.0.0.1:" + TPORT + "?transport=udp"], username: "u", credential: "p" }] })); }).listen(API, "127.0.0.1");
  }
  fs.writeFileSync(path.join(dir, ".dev.vars"), vars);
  const wr = spawn(process.execPath, [path.join(path.dirname(process.execPath), "node_modules/npm/bin/npx-cli.js"), "--yes", "wrangler@4.177.0", "dev", "--local", "--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", String(PORT + 3), "--show-interactive-dev-session=false"],
    { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_REGISTRY_PATH: path.join(dir, "reg"), WRANGLER_HIDE_BANNER: "true", CI: "1", PATH: path.dirname(process.execPath) + ";" + process.env.PATH }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let log = ""; wr.stdout.on("data", (d) => (log += d)); wr.stderr.on("data", (d) => (log += d));
  const camlog = [];
  const srv = http.createServer((q, r) => {
    if (q.url === "/") return r.setHeader("Content-Type", "text/html"), r.end(VIEW);
    if (q.url === "/web/camera.js") return r.setHeader("Content-Type", "text/javascript"), r.end(fs.readFileSync(CAMJS));
    if (q.url === "/cam-config") return r.end(JSON.stringify({ ws: "ws://127.0.0.1:" + PORT + "/cam-ws", phone_url: "x", cam_key: CAM }));
    if (q.url === "/cam-log" && q.method === "POST") { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { camlog.push(b); r.statusCode = 204; r.end(); }); return; }
    r.statusCode = 404; r.end();
  }).listen(VPORT, "127.0.0.1");
  const proxy = tcpProxy(NPORT, PORT), browsers = [];
  const open = async (name, origin, url, js) => {
    const b = await puppeteer.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true, userDataDir: path.join(dir, name),
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--allow-loopback-in-peer-connection", "--disable-features=WebRtcHideLocalIpsWithMdns", "--no-first-run"] });
    browsers.push(b); await b.defaultBrowserContext().overridePermissions(origin, ["camera", "microphone", "geolocation"]);
    const p = await b.newPage(); await p.setViewport({ width: 960, height: 560 }); await p.exposeFunction("udpFor", udpProxy);
    p.on("pageerror", (e) => console.log(name, "error:", e.message));
    await p.evaluateOnNewDocument(js); await p.goto(url); return p;
  };
  let bad = 0;
  try {
    let up = false; for (let i = 0; i < 25 && !up; i++) { await sleep(250); up = await fetch("http://127.0.0.1:" + PORT + "/", { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false); }
    if (process.env.RC_DEBUG) console.log("relay up", up, log.slice(-600));
    if (!up) throw new Error("relay didn't start " + log);
    const v = await open("view", "http://127.0.0.1:" + VPORT, "http://127.0.0.1:" + VPORT + "/", wire("view"));
    // The phone's TURN traffic crosses the pretend network too.
    const tp = turnOn ? await udpProxy(TPORT) : 0;
    const ph = await open("phone", "http://127.0.0.1:" + NPORT, "http://127.0.0.1:" + NPORT + "/cam#k=" + CAM, "window.testLanes=" + (process.env.RC_LANES || 0) + ";window.testCodec=" + JSON.stringify(process.env.RC_CODEC || "") + ";" + STAMP + ";" + wire("phone") +
      (turnOn ? `;(()=>{const R=RTCPeerConnection;const fix=(o)=>JSON.parse(JSON.stringify(o||{}).replaceAll("127.0.0.1:${TPORT}","127.0.0.1:${tp}"));const s=R.prototype.setConfiguration;R.prototype.setConfiguration=function(o){return s.call(this,fix(o))};window.RTCPeerConnection=function(o){return new R(fix(o))};window.RTCPeerConnection.prototype=R.prototype})()` : ""));
    const first = PHASES.split(",")[0].split(":")[0]; world.set(first);
    const t0 = Date.now(); await ph.click("#start");
    await v.waitForFunction("L.shown.length>0", { timeout: 25000, polling: 50 }).catch(() => {});
    console.log(`${KIND}: first picture after ${Date.now() - t0} ms on "${first}"`);
    await sleep(KIND === "ws" ? 1000 : 3000);
    for (const ph_ of PHASES.split(",")) {
      const [name, sec] = ph_.split(":");
      if (name === "move") { world.set("good"); world.moveAddress(); } else world.set(name);
      const a = Date.now(); await sleep(sec * 1000); const b = Date.now();
      const r = await v.evaluate((a, b) => ({ s: L.shown.filter((x) => x[0] >= a && x[0] < b), st: L.stats.filter((x) => x.at >= a && x.at < b), ev: L.state.filter((x) => x[0] >= a && x[0] < b).map((x) => x[1]) }), a, b);
      const lag = r.s.map((x) => x[1]).sort((x, y) => x - y), at = [a, ...r.s.map((x) => x[0]), b]; let fz = 0, long = 0;
      for (let i = 1; i < at.length; i++) { const d = at[i] - at[i - 1]; if (d > 500) { fz++; long = Math.max(long, d); } }
      const size = {}; for (const x of r.s) size[x[2] + "x" + x[3]] = (size[x[2] + "x" + x[3]] || 0) + 1;
      const mid = (k) => { const z = r.st.map((s) => s[k]).filter((x) => x != null && x !== "").sort((x, y) => x - y); return z[z.length >> 1]; }, count = (k) => { const o = {}; for (const s of r.st) if (s[k]) o[s[k]] = (o[s[k]] || 0) + 1; return Object.entries(o).map((e) => e.join("*")).join(" "); };
      console.log(`${KIND} ${name.padEnd(4)} delay ${lag[lag.length >> 1]}/${lag[Math.floor(lag.length * 0.95)]} ms | ${(r.s.length / sec).toFixed(1)} fps | freezes ${fz}, longest ${long} ms | ${Object.entries(size).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, n]) => k + " " + Math.round(n / r.s.length * 100) + "%").join(", ")} | ${mid("kbps")} kbps | ${count("path") || count("mode")} | ${count("quality")} | says ${mid("delay_ms")} ms`);
    }
    if (camlog.length) console.log("LOG " + camlog.length + " posts, last:\n" + camlog.at(-1).slice(0, 900));
    if (turnOn) console.log("credential calls:", asked);
    if (process.env.RC_DEBUG) console.log(JSON.stringify(await v.evaluate(() => [L.state, L.stats.at(-1)])), await ph.evaluate(() => JSON.stringify([document.body.innerText, relay.on, relay.codec, relay.n, relay.acks, relay.rate, "unconfirmed pictures", [...relay.sent.keys()], "last confirmed", relay.acked, "ms ago", Math.round(now() - relay.ackAt), typeof num === "undefined" ? 0 : num])));
  } catch (e) { bad = 1; console.log("FAIL", e.stack); }
  for (const b of browsers) await b.close().catch(() => {});
  srv.closeAllConnections(); try { execFileSync("taskkill", ["/PID", String(wr.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  fs.rmSync(path.join(dir, ".dev.vars"), { force: true });
  process.exit(bad);
}
main();
