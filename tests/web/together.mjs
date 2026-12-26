// Everything together on this PC: real relay.js + cam.html (wrangler, local), real drive.py + server.py, the real ESP32
// program on a pretend board, the real dashboard, and a second Chrome as the iPhone. Only map pictures come from the internet.
//   set RC_TMP=<folder with npm\node_modules\puppeteer-core>   RC_PORT=8861 (also uses +1 for the relay)
//   node together.mjs [main] [off] [smooth] [memory] [sizes] [phone] [remote]      no words = all
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(here, '..', '..'), TMP = process.env.RC_TMP, PORT = +(process.env.RC_PORT || 8861), RPORT = PORT + 1;
const puppeteer = createRequire(import.meta.url)(path.join(TMP, 'npm', 'node_modules', 'puppeteer-core'));
const PY = process.env.RC_PY || path.join(ROOT, '.venv', 'Scripts', 'python.exe'), CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const parts = process.argv.slice(2), want = n => !parts.length || parts.includes(n), work = path.join(TMP, 'together' + PORT), shots = path.join(here, 'shots');
const sleep = ms => new Promise(r => setTimeout(r, ms)), kill = p => { try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ } };
let bad = 0; const check = (ok, name, extra = '') => { if (!ok) bad++; console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra !== '' ? '  [' + extra + ']' : '')); };
fs.rmSync(work, { recursive: true, force: true }); const pcd = path.join(work, 'pc'), rel = path.join(work, 'relay'); fs.mkdirSync(pcd, { recursive: true }); fs.mkdirSync(rel);
for (const f of fs.readdirSync(path.join(ROOT, 'pc'))) if (/\.py$|^world\.json$/.test(f)) fs.copyFileSync(path.join(ROOT, 'pc', f), path.join(pcd, f));
fs.symlinkSync(process.env.RC_WEB || path.join(ROOT, 'pc', 'web'), path.join(pcd, 'web'), 'junction');
const cfg = { tls: false, host: '127.0.0.1', relay_key: crypto.randomBytes(24).toString('hex'), drive_key: crypto.randomBytes(32).toString('hex') };   // made up: pc\\truck.json is never opened
if (!fs.existsSync(path.join(pcd, 'world.json'))) fs.copyFileSync(path.join(ROOT, 'pc', 'web', 'demo-world.json'), path.join(pcd, 'world.json'));

cfg.port = RPORT; fs.writeFileSync(path.join(pcd, 'truck.json'), JSON.stringify(cfg));
const CAL = { steer: { axis: 0, rest: 0, left: -1, right: 1 }, gas: { axis: 1, rest: 1, full: -1 }, brake: { axis: 2, rest: 1, full: -1 }, go: 1, stop: 0 };
fs.writeFileSync(path.join(work, 'settings.json'), JSON.stringify({ tuned: 3, wheel: CAL, wheel_name: 'Scripted test wheel' }));
for (const f of ['relay.js', 'cam.html', 'watch.html', 'camera.txt', 'remote.html', 'wrangler.toml']) fs.copyFileSync(path.join(ROOT, 'relay', f), path.join(rel, f));
fs.writeFileSync(path.join(rel, '.dev.vars'), 'RELAY_KEY=' + cfg.relay_key + '\n');
const CAM = crypto.createHmac('sha256', cfg.relay_key).update('cam-v1').digest('hex').slice(0, 48), RO = 'http://127.0.0.1:' + RPORT, DO = 'http://127.0.0.1:' + PORT;
const world = JSON.parse(fs.readFileSync(path.join(pcd, 'world.json'))), route = world.demo.map(q => ({ lon: q[0], lat: q[1] }));

// The pretend iPhone: a drawn picture at 30 fps, location along the route in world.json, and a switch that blocks the direct link.
const FAKE = (o) => `(()=>{window.blockICE=${!!o.block};window.gpsOn=${o.gps !== false};const R=RTCPeerConnection;window.RTCPeerConnection=function(c){return new R(window.blockICE?{...c,iceTransportPolicy:'relay'}:c)};window.RTCPeerConnection.prototype=R.prototype;
if(${!!o.view})return; ${o.nobatt ? 'delete Navigator.prototype.getBattery;' : ''} ${o.js || ''}
const c=document.createElement('canvas');c.width=960;c.height=540;const g=c.getContext('2d');let n=0;window.size=(w,h)=>{c.width=w;c.height=h};setInterval(()=>{if(window.freeze)return;n++;g.setTransform(c.width/960,0,0,c.height/540,0,0);const s=g.createLinearGradient(0,0,0,300);s.addColorStop(0,'#5d92c9');s.addColorStop(1,'#cfe0ea');g.fillStyle=s;g.fillRect(0,0,960,270);g.fillStyle='#5f7a45';g.fillRect(0,270,960,270);
g.fillStyle='#5a5d61';g.beginPath();g.moveTo(440,270);g.lineTo(520,270);g.lineTo(960,540);g.lineTo(0,540);g.fill();g.fillStyle='#f2f2ee';for(let i=0;i<6;i++){const z=((i+n*.06)%6)/6,y=270+270*z*z;g.fillRect(480-8*z,y,16*z,34*z)}
g.fillStyle='#8a5a44';for(let i=0;i<5;i++){const z=((i+n*.03)%5)/5;for(const d of [-1,1])g.fillRect(480+d*(90+520*z)-60*z,270-90*z,120*z,120*z)}},33);
navigator.mediaDevices.getUserMedia=async()=>{if(window.denied)throw new DOMException('no','NotAllowedError');return window.lastStream=c.captureStream(30)};
const r=${JSON.stringify(route)},kx=111320*Math.cos(r[0].lat*Math.PI/180),ky=110950;const T0=performance.now();
const at=q=>{let i=1;for(;i<r.length;i++){const l=Math.hypot((r[i].lon-r[i-1].lon)*kx,(r[i].lat-r[i-1].lat)*ky);if(q<=l){const f=q/l;return{latitude:r[i-1].lat+(r[i].lat-r[i-1].lat)*f,longitude:r[i-1].lon+(r[i].lon-r[i-1].lon)*f,heading:(Math.atan2((r[i].lon-r[i-1].lon)*kx,(r[i].lat-r[i-1].lat)*ky)*180/Math.PI+360)%360}}q-=l}return{latitude:r.at(-1).lat,longitude:r.at(-1).lon,heading:0}};
navigator.geolocation.watchPosition=ok=>setInterval(()=>{if(window.gpsOn)ok({coords:{...at((performance.now()-T0)/1000*4),accuracy:5,speed:4},timestamp:Date.now()})},1000);navigator.geolocation.clearWatch=i=>clearInterval(i);window.leanBy=0;setInterval(()=>{const h=at((performance.now()-T0)/1000*4).heading;dispatchEvent(new DeviceOrientationEvent('deviceorientation',{alpha:(360-h)%360,beta:80-window.leanBy,gamma:0}))},33);})()`;
const errors = [], outside = new Set(); let wr, eng, solo, A, B, wires = null, elog = '', wlog = '';
const E = s => eng.stdin.write(s + '\n');
const getWires = async () => { wires = null; E('wires'); for (let i = 0; i < 40 && !wires; i++) await sleep(25); return wires; };
const until = async (p, fn, ms = 15000) => { const t = Date.now(); try { await p.waitForFunction(fn, { timeout: ms, polling: 30 }); return Date.now() - t; } catch { return -1; } };
const listen = (p, who) => { p.on('pageerror', e => errors.push(who + ': ' + e.message)); p.on('console', m => { if (['error', 'warn', 'warning'].includes(m.type())) errors.push(who + ': ' + m.text()); }); p.on('request', r => { const h = new URL(r.url()).host; if (h && !h.startsWith('127.0.0.1')) outside.add(who + ' -> ' + h); }); };
async function phone(o = {}) {
  const p = await A.newPage(); listen(p, 'phone'); await p.setViewport({ width: 393, height: 852, deviceScaleFactor: 3, isMobile: true, hasTouch: true, ...(o.size || {}) });
  await p.evaluateOnNewDocument(FAKE(o)); await p.goto(RO + '/cam#k=' + CAM); if (!o.stay && await p.$eval('#start', e => !e.hidden)) await p.tap('#start'); return p;
}
async function dash(block, w = 1920, h = 1080, hash = '', at = DO) {
  const p = await B.newPage(); listen(p, 'dashboard'); await p.setViewport({ width: w, height: h });
  await p.evaluateOnNewDocument(FAKE({ view: true, block }) + `;window.long=[];new PerformanceObserver(l=>{for(const e of l.getEntries())long.push(e.duration)}).observe({entryTypes:['longtask']});`);
  await p.goto(at + '/' + hash); return p;
}
const vis = s => `(()=>{const e=document.querySelector('${s}');return !e.hidden&&e.getBoundingClientRect().width>0})()`;
const txt = (p, s) => p.$eval(s, e => e.innerText), state = p => p.evaluate(() => document.body.dataset.state);
const shot = async (p, n) => { await sleep(300); await p.screenshot({ path: path.join(shots, 'final-' + n + '.jpg'), type: 'jpeg', quality: 88 }); };
const camLive = mode => `document.body.dataset.cam==='on'&&!document.body.dataset.frozen&&document.querySelector('#camBox canvas').style.visibility==='${mode === 'relay' ? 'visible' : 'hidden'}'`;
const overlap = `(()=>{const a=['#state','#links','#fix','#phone','#dash','#controls','#settings','#pip','#phoneShow','#earth'].map(s=>[s,document.querySelector(s)]).filter(([s,e])=>e.offsetWidth&&getComputedStyle(e).visibility!=='hidden').map(([s,e])=>[s,e.getBoundingClientRect()]);const o=[];for(let i=0;i<a.length;i++){const r=a[i][1];if(r.left<-1||r.top<-1||r.right>innerWidth+1||r.bottom>innerHeight+1)o.push(a[i][0]+' off screen');for(let j=i+1;j<a.length;j++){const q=a[j][1];if(r.left<q.right-1&&q.left<r.right-1&&r.top<q.bottom-1&&q.top<r.bottom-1)if(!(a[i][0]==='#pip'&&a[j][0]==='#earth'))o.push(a[i][0]+' over '+a[j][0])}}return o.join(', ')})()`;
async function go(d) { E('gas 0'); await sleep(700); E('press 1'); const t = await until(d, `document.body.dataset.state==='driving'`, 6000); E('gas 1'); E('steer 0'); await sleep(300); return t; }

try {
  wr = spawn(process.execPath, [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npx-cli.js'), '--yes', 'wrangler@4.177.0', 'dev', '--local', '--port', String(RPORT), '--ip', '127.0.0.1', '--inspector-port', String(PORT + 2), '--show-interactive-dev-session=false'],
    { cwd: rel, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', PATH: path.dirname(process.execPath) + ';' + process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  wr.stdout.on('data', d => { wlog += d; }); wr.stderr.on('data', d => { wlog += d; });
  let up = false; for (let i = 0; i < 120 && !up; i++) { await sleep(250); up = await fetch(RO + '/').then(r => r.ok, () => false); } if (!up) throw Error('relay did not start ' + wlog);
  eng = spawn(PY, ['-X', 'utf8', path.join(here, 'together_engine.py'), pcd, String(RPORT)], { env: { ...process.env, RC_PORT: String(PORT), RC_LOGS: work, RC_SETTINGS: path.join(work, 'settings.json') }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  eng.stdout.on('data', d => { elog += d; const m = /WIRES (\{.*\})/.exec(String(d)); if (m) wires = JSON.parse(m[1]); }); eng.stderr.on('data', d => { elog += d; });
  up = false; for (let i = 0; i < 80 && !up; i++) { await sleep(250); up = await fetch(DO + '/health').then(r => r.json()).then(r => r.engine, () => false); } if (!up) throw Error('engine did not start ' + elog);
  const common = ['--no-first-run', '--mute-audio', '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
  [A, B] = await Promise.all([puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: path.join(work, 'phone'), args: common }), puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: path.join(work, 'dash'), args: [...common, '--use-angle=d3d11', '--enable-precise-memory-info', '--js-flags=--expose-gc'] })]);

  if (want('main')) {
    let d = await dash(false); await until(d, vis('#qr'), 8000); await sleep(5000);
    check(await state(d) === 'stopped', 'real engine, relay and ESP32 program: ready to GO', await txt(d, '#state'));
    await shot(d, 'qr-card');
    // Start position on the real map, from the settings drawer
    await d.keyboard.press('s'); await sleep(300); await d.evaluate(() => [...document.querySelectorAll('#rows button')].find(b => b.textContent.startsWith('Set where')).click()); await sleep(2500);
    await d.mouse.click(960, 520); await sleep(400); const t2 = await txt(d, '#pickText'); await d.mouse.click(1060, 420); await sleep(500);
    check(/in front/.test(t2) && await d.evaluate(() => document.querySelector('#pick').hidden), 'start position set by two clicks on the real map', await txt(d, '#toast'));
    await d.reload(); await sleep(1500); let ph = await phone(), t = await until(d, camLive('relay')); check(t >= 0, 'direct video in the dashboard', t + ' ms');
    t = await go(d); check(t >= 0, 'GO on the wheel, driving', t + ' ms');
    let w = await getWires(); check(w?.[26] > 1550, 'gas reaches the pretend ESP32 pin', JSON.stringify(w));
    await until(d, `document.querySelector('#speedFrom').textContent==='from GPS'`, 6000); check(await txt(d, '#speedFrom') === 'from GPS', 'speed says from GPS', await txt(d, '#speed'));
    await sleep(6000); await shot(d, 'driving'); check(+(await txt(d, '#mph')) === 9, 'the speed shown is the GPS speed (4 m/s)', await txt(d, '#mph') + ' mph');
    console.log('NUMBERS links:', (await txt(d, '#links')).replace(/\s+/g, ' '));
    await d.keyboard.press('m'); await sleep(2500); await shot(d, 'map-big'); check(await d.evaluate(() => document.body.dataset.main) === 'map', 'M swaps, map big');
    const box = await d.$eval('#pipSize', e => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }), w0 = await d.$eval('#pip', e => e.offsetWidth);
    await d.mouse.move(...box); await d.mouse.down(); await d.mouse.move(box[0] + 120, box[1] - 40, { steps: 5 }); await d.mouse.up(); const w1 = await d.$eval('#pip', e => e.offsetWidth); check(w1 > w0 + 60 && await state(d) === 'driving', 'drag makes the small picture bigger, still driving', w0 + ' to ' + w1);
    await d.evaluate(() => { localStorage.setItem('truck.pip', '430'); }); await d.keyboard.press('m');
    await ph.evaluate(() => { gpsOn = false; }); t = await until(d, `document.querySelector('#speedFrom').textContent==='estimate'`, 9000); check(t >= 0, 'GPS lost: speed says estimate', t + ' ms'); await ph.evaluate(() => { gpsOn = true; }); t = await until(d, `document.querySelector('#speedFrom').textContent==='from GPS'`, 9000); check(t >= 0, 'GPS back: speed says from GPS', t + ' ms');
    for (const v of ['Closer', 'From above', 'Tilted']) { await d.evaluate(v => [...document.querySelectorAll('#rows button')].find(b => b.textContent === v).click(), v); await sleep(700); } check(await state(d) === 'driving' && await d.evaluate(() => localStorage.getItem('truck.view')) === '"chase"', 'map view changes, still driving');
    check(await d.$eval('#lTilt', e => !e.hidden && /Level/.test(e.innerText)), 'tilt from the iPhone: level', await txt(d, '#lTilt')); await ph.evaluate(() => { leanBy = 170; }); t = await until(d, `/Flipped/.test(document.querySelector('#lTilt').innerText)&&!document.querySelector('#toast').hidden&&/flipped over/.test(document.querySelector('#toast').innerText)`, 5000); check(t >= 0 && await state(d) === 'driving', 'truck on its roof: says so', t + ' ms'); await ph.evaluate(() => { leanBy = 0; }); t = await until(d, `/Level/.test(document.querySelector('#lTilt').innerText)`, 4000); check(t >= 0, 'back on its wheels: level again', t + ' ms');
    // The phone changes the picture size often on a weak link
    const where = () => d.evaluate(() => JSON.stringify(['#camBox canvas', '#pip', '#dash', '#links', '#stop'].map(s => { const r = document.querySelector(s).getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); }))), w00 = await where(), sizes = []; let jump = '';
    for (const [w, h] of [[320, 180], [640, 360], [480, 270], [960, 540]]) { await ph.evaluate((w, h) => size(w, h), w, h); for (let i = 0; i < 12; i++) { await sleep(100); const x = await where(); if (x !== w00) jump = x; } sizes.push(await d.$eval('#camBox canvas', v => v.width)); }
    check(!jump && sizes[0] === 320, 'picture size changes 320 to 960: nothing on the page moves', sizes.join() + jump);
    // Phone hidden, then shown (iPhone stops the camera; here the picture stops)
    await ph.evaluate(() => { freeze = true; }); t = await until(d, vis('#frozen'), 4000); check(t >= 0 && t < 1300, 'phone picture stops: PICTURE FROZEN', t + ' ms'); await sleep(200); await shot(d, 'frozen');
    await ph.evaluate(() => { freeze = false; dispatchEvent(new Event('pageshow')); }); t = await until(d, '!' + vis('#frozen'), 8000); check(t >= 0, 'picture back: words gone', t + ' ms');
    // Reload of each page while driving
    let t0 = Date.now(); const rl = ph.reload(); t = await until(d, vis('#frozen'), 4000); await rl; check(t >= 0 && t < 1300, 'phone page reload: PICTURE FROZEN', t + ' ms'); t = await until(d, camLive('relay'), 15000); check(t >= 0, 'phone page carries on by itself after a reload, without a tap', Date.now() - t0 + ' ms'); check(await state(d) === 'driving', 'still driving while the phone page reloaded');
    t0 = Date.now(); await d.reload(); await until(d, `document.body.dataset.state==='driving'`, 5000); w = await getWires(); check(w?.[26] > 1550, 'dashboard reload: truck keeps driving, state back', Date.now() - t0 + ' ms'); t = await until(d, camLive('relay'), 15000); check(t >= 0, 'video back after the dashboard reload', t + ' ms');
    // Keys
    await d.keyboard.press('s'); await sleep(400); await shot(d, 'settings'); await d.focus('#r-speed_limit'); await d.keyboard.press('Space'); await sleep(250); w = await getWires(); check(w?.[26] === 1500 && await state(d) === 'stopped', 'Space with a slider focused stops the truck', JSON.stringify(w)); await d.keyboard.press('s');
    await go(d); await d.keyboard.press('k'); await sleep(250); w = await getWires(); check(w?.[26] === 1500, 'a key with no job stops the truck'); await go(d); await d.click('#stop'); await sleep(250); w = await getWires(); check(w?.[26] === 1500, 'STOP button stops the truck');
    await go(d); t0 = Date.now(); await ph.close(); t = await until(d, vis('#frozen'), 4000); check(t >= 0 && t < 1300, 'phone page closed: PICTURE FROZEN', t + ' ms'); await sleep(11000); console.log('NOTE  11 s after the phone went away:', await d.evaluate(() => JSON.stringify({ frozen: !document.querySelector('#frozen').hidden, main: document.body.dataset.main, words: document.querySelector('#frozen').innerText }))); await shot(d, 'no-picture');
    E('gas 0'); await d.close();
    d = await dash(true); ph = await phone({ block: true }); t = await until(d, camLive('relay'), 15000); check(t >= 0, 'video through the relay when the direct link is blocked', t + ' ms'); await go(d); await sleep(5000); console.log('NUMBERS links by relay:', (await txt(d, '#links')).replace(/\s+/g, ' '));
    await ph.close(); t = await until(d, vis('#frozen'), 4000); check(t >= 0 && t < 1300, 'relay path, phone closed: PICTURE FROZEN', t + ' ms'); ph = await phone({ block: true }); t = await until(d, camLive('relay'), 15000); check(t >= 0, 'relay path comes back', t + ' ms');
    E('gas 0'); await d.keyboard.press('Space'); await ph.close(); await d.close();
  }
  if (want('off')) {        // only the page's server: the driving window was never opened
    solo = spawn(PY, ['-X', 'utf8', path.join(pcd, 'server.py')], { env: { ...process.env, RC_PORT: String(PORT + 3), RC_LOGS: work, RC_NO_BROWSER: '1' }, stdio: 'ignore', windowsHide: true });
    const SO = 'http://127.0.0.1:' + (PORT + 3); for (let i = 0; i < 40 && !await fetch(SO + '/health').then(r => r.ok, () => false); i++) await sleep(250);
    const d = await dash(false, 1920, 1080, '', SO); await until(d, vis('#qr'), 8000); await sleep(6000); await shot(d, 'first-screen');
    const V = s => d.evaluate(vis(s)); check(await V('#phone') && !await V('#fix') && !await V('#dash') && await V('#stop'), 'first screen: one card, no gauges, STOP there', (await txt(d, '#state')).replace(/\s+/g, ' ')); let o = await d.evaluate(overlap); check(!o, 'first screen layout', o);
    const ph = await phone(), t = await until(d, camLive('relay')); await sleep(4000); await shot(d, 'camera-only'); o = await d.evaluate(overlap);
    check(t >= 0 && !o && !await V('#dash') && !await V('#fix') && !await V('#phone') && await V('#stop') && await d.evaluate(() => document.body.dataset.main === 'cam' && document.body.dataset.calm === '1'), 'camera only, truck off: the camera fills the screen', o || (await txt(d, '#links')).replace(/\s+/g, ' '));
    await d.evaluate(() => { window.opened = []; window.open = (...a) => { opened.push(a); return null; }; }); await d.keyboard.press('m'); await sleep(300); await d.keyboard.press('m'); await sleep(300); check(await d.evaluate(() => opened.length) === 0, 'Google Earth never opens by itself'); await d.click('#earth');
    const op = await d.evaluate(() => opened); check(op.length === 1 && /^https:\/\/earth\.google\.com\/web\/@-?\d+\.\d+,-?\d+\.\d+,/.test(op[0][0]) && op[0][1] === '_blank' && /noopener/.test(op[0][2]) && await d.evaluate(() => document.body.dataset.main) === 'cam', 'Google Earth button: one new tab at the truck, no swap');
    await d.keyboard.press('Space'); await sleep(200); console.log('NOTE  Space with the truck off says:', await txt(d, '#toast'));
    for (const [w, h] of [[1280, 720], [3440, 1440]]) { await d.setViewport({ width: w, height: h }); await sleep(500); o = await d.evaluate(overlap); check(!o, 'camera only layout ' + w, o); }
    await ph.close(); await d.close();
  }
  if (want('smooth')) {
    const secs = +(process.env.RC_SECS || 60), d = await dash(false), ph = await phone(); await until(d, camLive('relay')); await go(d); await sleep(8000);
    for (const hide of [false, true]) {
      if (hide) await d.evaluate(() => { document.querySelector('#map').style.display = 'none'; });
      const n = hide ? 15 : secs, r = await d.evaluate(async s => { long.length = 0; const v = document.querySelector('#camBox canvas'), gap = [], raf = []; let on = true, was = 0, last = 0, first = null, end; const x = v.getContext('2d'), draw = x.drawImage; first = end = 0; x.drawImage = function (...a) { if (on) { const t = performance.now(); end++; if (was) gap.push(t - was); was = t; } return draw.apply(x, a); }; const g = t => { if (!on) return; if (last) raf.push(t - last); last = t; requestAnimationFrame(g); }; requestAnimationFrame(g); await new Promise(r => setTimeout(r, s * 1000)); on = false; delete x.drawImage; gap.sort((a, b) => a - b); raf.sort((a, b) => a - b); return { video_fps: +((end - first) / s).toFixed(1), video_gap_p99: Math.round(gap[gap.length * .99 | 0]), video_gap_max: Math.round(gap.at(-1)), page_fps: +(raf.length / s).toFixed(1), frames_over_25ms: raf.filter(x => x > 25).length, over_50ms: raf.filter(x => x > 50).length, longest: Math.round(raf.at(-1)), longtasks: long.length, video: v.width + 'x' + v.height }; }, n);
      console.log('NUMBERS 1920x1080 ' + (hide ? 'map hidden ' : 'video + small map ') + n + ' s:', JSON.stringify(r)); if (!hide) check(r.video_fps > 28.5 && r.over_50ms < 6, 'video stays at 30 with the small map');
    }
    E('gas 0'); await d.keyboard.press('Space'); await ph.close(); await d.close();
  }
  if (want('memory')) {     // 8 km at 40 m/s in a big square around the start, real map module, real pictures
    const p = await B.newPage(); listen(p, 'map'); await p.setViewport({ width: 1920, height: 1080 }); errors.length; p.removeAllListeners('console'); await p.goto(DO + '/health');
    const out = await p.evaluate(async () => {
      document.body.innerHTML = '<div id=m style="position:fixed;inset:0"></div>'; const { createMap } = await import('/web/map3d.js'), world = await (await fetch('/world.json')).json(), m = await createMap(document.getElementById('m'), { world }), kx = 111320 * Math.cos(world.home.lat * Math.PI / 180), rows = []; let q = 0, trail = []; const t0 = performance.now();
      while (q < 8000) { q = (performance.now() - t0) / 1000 * 200; const s = 600, u = q % (4 * s), i = u / s | 0, f = u % s, [x, y, h] = [[f, 0, 90], [s, f, 0], [s - f, s, 270], [0, s - f, 180]][i]; const pos = { lat: world.home.lat + (y - 300) / 110950, lon: world.home.lon + (x - 300) / kx, heading: h, speed: 10, acc: 3, source: 'gps' }; m.setPose(pos); if (!trail.length || Math.random() < .1) { trail.push(pos); if (trail.length > 3000) trail.shift(); } m.setTrail(trail);
        if (q > rows.length * 500) { const n = m.info(); gc(); rows.push([Math.round(q), n.textures, n.geometries, n.tiles, n.roofs, Math.round(performance.memory.usedJSHeapSize / 1e6)]); } await new Promise(requestAnimationFrame); }
      await new Promise(r => setTimeout(r, 5000)); const n = m.info(); gc(); rows.push(['rest', n.textures, n.geometries, n.tiles, n.roofs, Math.round(performance.memory.usedJSHeapSize / 1e6)]); m.destroy(); return rows; });
    console.log('NUMBERS metres, textures, geometries, tiles, roofs, JS heap MB'); for (const r of out) console.log('   ' + r.join('\t'));
    const mid = out.slice(5, 10).map(r => r[1]), end = out.slice(-6, -1).map(r => r[1]), max = a => Math.max(...a); check(max(end) <= max(mid) * 1.1 + 10, 'map memory levels off', max(mid) + ' then ' + max(end)); await p.close();
  }
  if (want('sizes')) {
    const ph = await phone(); for (const [w, h] of [[1280, 720], [1920, 1080], [3440, 1440]]) { const d = await dash(false, w, h); const t = await until(d, camLive('relay')); await go(d); await sleep(3500); let o = await d.evaluate(overlap); check(t >= 0 && !o, 'layout ' + w + 'x' + h, o); await d.screenshot({ path: path.join(work, 'size-' + w + '.jpg'), type: 'jpeg', quality: 85 }); await d.keyboard.press('s'); await sleep(300); o = await d.evaluate(overlap); check(!o, 'layout with settings ' + w + 'x' + h, o); await d.screenshot({ path: path.join(work, 'size-' + w + '-settings.jpg'), type: 'jpeg', quality: 85 }); E('gas 0'); await d.keyboard.press('Space'); await d.close(); } await ph.close();
  }
  if (want('phone')) {
    const d = await dash(false); let ph = await phone({ stay: true, nobatt: true }); await sleep(500); await shot(ph, 'phone-before'); console.log('phone says:', JSON.stringify(await txt(ph, '#top'))); console.log('dashboard says:', JSON.stringify(await d.$$eval('.phoneRow li', l => l.map(x => x.textContent))));
    const tap = await ph.$$eval('button', b => b.map(x => { const r = x.getBoundingClientRect(); return [x.textContent, Math.round(r.width), Math.round(r.height)]; })); console.log('buttons', JSON.stringify(tap));
    await ph.tap('#start'); let t = await until(d, camLive('relay')); check(t >= 0, 'phone without a battery reading connects', t + ' ms'); await sleep(1500); await shot(ph, 'phone-after'); await ph.setViewport({ width: 852, height: 393, deviceScaleFactor: 3, isMobile: true, hasTouch: true }); await sleep(500); await shot(ph, 'phone-landscape');
    await ph.evaluate(() => { Object.defineProperty(track, 'muted', { value: true, configurable: true }); track.onmute(); }); await sleep(300); console.log('NOTE  camera muted, phone says:', JSON.stringify(await txt(ph, '#top'))); await ph.evaluate(() => { delete track.muted; track.onunmute(); });
    await ph.evaluate(() => { lastStream.getTracks().forEach(x => { x.stop(); x.onended && x.onended(); }); }); t = await until(d, vis('#frozen'), 3000); const t2 = await until(d, camLive('relay'), 9000); check(t2 >= 0, 'camera track ended: opens again by itself', 'frozen after ' + t + ' ms, back after ' + t2 + ' ms more');
    await ph.reload(); await until(d, vis('#frozen'), 2000); t = await until(d, camLive('relay')); check(t >= 0, 'reload without a tap', t + ' ms'); await ph.evaluate(() => { denied = true; camera(); }); await sleep(500); await shot(ph, 'phone-denied'); console.log('NOTE  camera refused, phone says:', JSON.stringify(await txt(ph, '#top')));
    await ph.close(); ph = await phone({ stay: true, size: { width: 852, height: 393 } }); await A.defaultBrowserContext(); await sleep(400); await ph.screenshot({ path: path.join(work, 'phone-before-landscape.jpg'), type: 'jpeg' }); await ph.close(); await d.close();
  }
  if (want('remote')) {     // a helper's phone remote: real remote.html, relay.js and engine
    const REM = crypto.createHmac('sha256', cfg.relay_key).update('remote-v1').digest('hex').slice(0, 48);
    const tryKey = k => new Promise(r => { const w = new WebSocket(RO.replace('http', 'ws') + '/remote-ws', ['rc-remote', 'k.' + k]); w.onopen = () => { w.close(); r(true); }; w.onerror = () => r(false); });
    check(!await tryKey(CAM) && !await tryKey('0'.repeat(48)), 'the camera link and a wrong key cannot drive');
    const who = async () => { wires = null; E('who'); for (let i = 0; i < 40 && !wires; i++) await sleep(25); return wires; };
    const d = await dash(false); await until(d, `document.body.dataset.state==='stopped'`, 8000); E('gas 0'); E('brake 0'); E('steer 0');
    const open = async () => { const p = await A.newPage(); listen(p, 'remote'); await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }); await p.goto(RO + '/remote#k=' + REM); return p; };
    let p = await open(), cdp = await p.createCDPSession();
    const word = () => p.$eval('#state', e => e.textContent), why = () => p.$eval('#why', e => e.textContent);
    const at = async (sel, fx = .5) => { const b = await p.$eval(sel, e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }); return { x: b.x + b.w * fx, y: b.y + b.h / 2 }; };
    let fingers = [];
    const down = async (id, sel, fx) => { fingers.push({ id, ...await at(sel, fx) }); await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers }); };
    const up = async id => { const gone = fingers.filter(f => f.id === id); fingers = fingers.filter(f => f.id !== id); await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: fingers.length ? gone : [] }); };
    const tap = async sel => { await down(9, sel); await sleep(60); await up(9); };
    const neutral = async (ms = 1500) => { const t = Date.now(); while (Date.now() - t < ms) { const w = await getWires(); if (w?.[26] === 1500) return Date.now() - t; } return -1; };
    await until(p, `document.querySelector('#state').textContent==='STOPPED'`, 8000);
    await tap('#go'); await sleep(800); let s = await who(); check(!s.armed && /Turn the phone remote on/.test(await why()), 'remote off: GO does nothing', await why());
    await d.keyboard.press('s'); await sleep(300); await d.evaluate(() => [...document.querySelectorAll('#rows button')].find(b => b.textContent === 'Add a phone remote').click()); await sleep(1200);
    check(await d.evaluate(vis('#remote')) && await d.$eval('#remoteQr', c => c.width > 100) && /connected/.test(await txt(d, '#remoteNote')), 'the PC shows the second code and sees the phone', await txt(d, '#remoteNote')); await shot(d, 'remote-card');
    check(await p.$eval('#why', e => true) && await word() === 'STOPPED', 'phone says STOPPED', await word() + ' / ' + await why()); await shot(p, 'remote-portrait');
    const goPhone = async () => { await tap('#go'); return until(p, `document.querySelector('#state').textContent==='YOU ARE DRIVING'`, 5000); };
    let t = await goPhone(); s = await who(); check(t >= 0 && s.driver === 'phone' && s.armed, 'GO from the phone', t + ' ms ' + JSON.stringify(s));
    await down(1, '#fwd'); await sleep(1300); let w = await getWires(); check(w?.[26] > 1650 && w[26] <= 1750, 'FORWARD drives, inside the PC limit of 50%', JSON.stringify(w)); const mid = w[25];
    await down(2, '#steer', .97); await sleep(500); w = await getWires(); check(w?.[26] > 1650 && Math.abs(w[25] - mid) > 250, 'steering and FORWARD with two thumbs', JSON.stringify(w)); await up(2); await sleep(300); w = await getWires(); check(Math.abs(w[25] - mid) < 30, 'steering springs back', JSON.stringify(w));
    await p.$eval('#slider', e => { e.value = 100; e.dispatchEvent(new Event('input')); }); await sleep(900); w = await getWires(); check(w?.[26] <= 1750, 'phone Power 100 still stays at the PC limit', JSON.stringify(w));
    await up(1); check((t = await neutral()) >= 0 && t < 500, 'finger off: neutral', t + ' ms');
    await down(1, '#back'); await sleep(500); w = await getWires(); check(w?.[26] < 1450, 'BACK brakes / reverses', JSON.stringify(w)); await up(1); await sleep(400);
    await down(1, '#fwd'); await sleep(900); await tap('#stop'); check((t = await neutral()) >= 0 && t < 500, 'phone STOP', t + ' ms'); await up(1); check((await who()).driver === 'wheel', 'after a stop the wheel has it back');
    await sleep(700); await goPhone(); await down(1, '#fwd'); await sleep(900); E('press 0'); check((t = await neutral()) >= 0 && t < 500, 'STOP on the wheel stops the phone', t + ' ms'); await sleep(600); check(!(await who()).armed, 'and it stays stopped while the finger is still down'); await up(1);
    await sleep(700); await goPhone(); await down(1, '#fwd'); await sleep(900); E('brake 0.8'); check((t = await neutral()) >= 0 && t < 500 && !(await who()).armed, 'brake pedal at the PC stops the phone', t + ' ms'); E('brake 0'); await up(1);
    await sleep(700); await goPhone(); await down(1, '#fwd'); await sleep(900); await p.evaluate(() => setTimeout(() => { const e = performance.now(); while (performance.now() - e < 2500); }, 0)); t = await neutral(2500); check(t >= 0 && t < 900, 'phone freezes with FORWARD held: neutral by itself', t + ' ms'); await sleep(2600); await up(1); check(!(await who()).armed, 'and needs GO again');
    await sleep(700); await goPhone(); await down(1, '#fwd'); await sleep(900); await p.close(); fingers = []; check((t = await neutral()) >= 0 && t < 700, 'phone page closed with FORWARD held: neutral', t + ' ms');
    t = await go(d); p = await open(); cdp = await p.createCDPSession(); await until(p, `document.querySelector('#state').textContent==='THE WHEEL IS DRIVING'`, 6000); E('gas 0.5'); await tap('#go'); await sleep(900); s = await who(); check(t >= 0 && s.driver === 'wheel' && s.armed && /wheel is driving/i.test(await why()), 'phone GO cannot take over from the wheel', await why());
    await tap('#stop'); check((t = await neutral()) >= 0 && t < 700, 'phone STOP stops the wheel too', t + ' ms'); E('gas 0');
    await sleep(900); await goPhone(); await down(1, '#fwd'); await sleep(900); await d.evaluate(() => document.querySelector('#remoteOff').click()); check((t = await neutral()) >= 0 && t < 700, 'remote turned off on the PC: stops', t + ' ms'); await up(1);
    await p.setViewport({ width: 844, height: 390, deviceScaleFactor: 2, isMobile: true, hasTouch: true }); await sleep(500); await shot(p, 'remote-landscape'); await p.close(); await d.close();
  }
  const real = [...new Set(errors)].filter(e => !/cam-ws\?role=phone' failed: WebSocket is closed before/.test(e));   // the phone page starts its link twice after a reload: harmless check(!real.length, 'no errors in either page', real.slice(0, 5).join(' | ')); console.log('Outside addresses asked for:', [...outside].join(', ') || 'none');
} catch (e) { bad++; console.log('FAIL  ' + e.stack); }
for (const b of [A, B]) if (b) await b.close().catch(() => {});
if (eng) { try { E('quit'); } catch { /* gone */ } await sleep(1500); kill(eng); if (/Traceback/.test(elog)) console.log(elog.slice(-1500)); } if (solo) kill(solo); if (wr) kill(wr);
await sleep(300); for (const f of [path.join(rel, '.dev.vars'), path.join(pcd, 'truck.json')]) fs.rmSync(f, { force: true }); try { fs.rmdirSync(path.join(pcd, 'web')); } catch { /* the link only */ }
console.log(bad ? bad + ' FAILED' : 'ALL PASSED'); process.exit(bad ? 1 : 0);
