// The driving screen. The engine drives; this page only shows things and sends button presses.
// STOP, GO and the status come first and don't depend on the camera, the map or anything they load.
const $ = id => document.getElementById(id);
const body = document.body;
const DEMO = location.hash === '#demo';
const STALE_MS = 700;                         // the engine talks 20 times a second
const MPH = 2.23694;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = v => typeof v === 'number' && isFinite(v);
const store = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem('truck.' + k)); return v ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('truck.' + k, JSON.stringify(v)); } catch { /* private mode */ } }
};

// Touch the page only when something really changed, so the video stays smooth.
const seen = new Map();
function change(key, value, fn) { if (seen.get(key) !== value) { seen.set(key, value); fn(value); } }
const text = (id, v) => change('t:' + id, v, x => { $(id).textContent = x; });
const show = (id, on) => change('h:' + id, !!on, x => { $(id).hidden = !x; });
const data = (k, v) => change('d:' + k, v, x => { if (x == null) delete body.dataset[k]; else body.dataset[k] = x; });

// ---- link to the engine ----
let ws = null, S = null, lastAt = -1e9, lastTs = null, stopWaiting = 0, retry = 250;
function connect() {
  if (DEMO) return;
  const sock = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  sock.onopen = () => {
    retry = 250;
    if (stopWaiting && performance.now() - stopWaiting < 15000) { send({ t: 'stop' }); toast('Connected again. STOP sent.'); }
    stopWaiting = 0;
  };
  sock.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (!m || m.t !== 'state') return;
    if (m.engine && num(m.ts)) { if (m.ts === lastTs) return; lastTs = m.ts; }   // a repeat is not news
    S = m; lastAt = performance.now();
    try { pose?.feed(m); } catch (err) { broke('position', err); }
  };
  sock.onclose = () => { if (ws === sock) { ws = null; setTimeout(connect, retry); retry = Math.min(1500, retry * 1.6); } };
}
function send(m) {
  if (DEMO || !ws || ws.readyState !== 1) return false;
  ws.send(JSON.stringify(m)); return true;
}
const live = () => DEMO || !!(S && S.engine && performance.now() - lastAt < STALE_MS);

function stop() {
  if (DEMO) { demoHold = true; toast('Demo paused. Press GO to carry on.'); return; }
  const sent = send({ t: 'stop' });
  if (!sent) stopWaiting = performance.now();
  if (calm && sent) { toast('Nothing is driving the truck. The driving window isn\'t open.'); return; }
  if (!sent || !live()) toast('This page can\'t reach the driving window. Stop with the wheel button, or press Space in the driving window.', 8000);
}
function go() {
  if (DEMO) { demoHold = false; return; }
  if (S?.learn) return;
  const f = live() ? problem() : 'engine';
  if (f) { toast({ engine: 'Open the driving window first: double-click 2 - DRIVE.', wheel: 'Plug in the wheel first.', relay: 'No internet yet. Wait for the link.', truck: 'The truck isn\'t connected yet.' }[f]); return; }
  if (send({ t: 'go' })) toast('Let go of both pedals to start.', 2500);
}

// The first thing that is wrong, in the order it has to be fixed
function problem() {
  if (!live()) return 'engine';
  if (S.wheel === false) return 'wheel';
  if (!S.relay_ok) return 'relay';
  if (!S.truck_online) return 'truck';
  return null;
}

// ---- buttons and keys ----
$('stop').addEventListener('pointerdown', e => { if (e.button === 0) stop(); });     // on press, not on release
$('stop').addEventListener('click', e => { if (e.detail === 0) stop(); });           // keyboard and screen readers
$('go').onclick = go;
// A clicked button must not keep the keyboard, or Enter would press it again.
document.addEventListener('click', e => { if (e.detail > 0) e.target.closest('button')?.blur(); });
document.addEventListener('change', e => { if (e.target.matches('input[type=range]') && !keyMoved) e.target.blur(); });
let keyMoved = false;
window.addEventListener('pointerdown', () => { keyMoved = false; }, true);

window.addEventListener('keydown', e => {
  if (e.code === 'Space' || e.key === ' ') {                                          // wins over every field
    e.preventDefault(); e.stopImmediatePropagation();
    if (!e.repeat) stop();
    return;
  }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const at = document.activeElement, field = at && at !== body && at.matches('input,button,select,textarea,a,[tabindex]');
  if (at?.matches('input')) keyMoved = true;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (k === 'Enter') {
    if (field || e.repeat) return;
    e.preventDefault();
    if (S?.learn && live()) { if (S.learn.wait === 'enter') send({ t: 'enter' }); } else go();
  } else if (e.repeat) { return;
  } else if (k === 'm') swap();
  else if (k === 's') drawer();
  else if (k === 'Escape') { if (picking) endPick(); else if (body.classList.contains('drawer')) drawer(false); else stop(); }
  else if (k.length === 1) stop();                                                    // any key with no job stops the truck
}, true);
window.addEventListener('keyup', e => { if (e.code === 'Space') { e.preventDefault(); e.stopImmediatePropagation(); } }, true);

let toastTimer;
function toast(msg, ms = 4000) {
  $('toast').textContent = msg; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, ms);
}
const told = new Set();
function broke(what, err) { if (!told.has(what)) { told.add(what); console.warn('The ' + what + ' part had a problem: ' + (err?.message || err)); } }

// ---- camera and map: which one is big ----
let camState = 'off', camMsg = '', V = null, vAt = 0, battery = null, battAt = 0, wantPhone = null;   // null: the page decides when to show the code
let gpsSpeed = null, gpsAt = -1e9, hadCam = false;
let camera = null, map = null, pose = null, wantCam = store.get('camBig', true), pipW = store.get('pip', 360);
const camOn = () => camState === 'live' || camState === 'stalled';
const mainView = () => picking ? 'map' : camOn() && wantCam ? 'cam' : 'map';
function layout() {
  const m = mainView();
  data('cam', camOn() ? 'on' : 'off');
  change('main', m, () => { data('main', m); text('pipName', m === 'cam' ? 'Map' : 'Camera'); $('pip').hidden = picking; resized(); });
}
let resizeQueued = false;
function resized() {
  if (resizeQueued) return; resizeQueued = true;
  requestAnimationFrame(() => { resizeQueued = false; try { map?.resize(); } catch (e) { broke('map', e); } });
}
function swap() {
  if (picking) return;
  if (!camOn()) { toast('The map is big until the camera is connected.'); return; }
  wantCam = !wantCam; store.set('camBig', wantCam); layout();
}
function setPip(w) { pipW = clamp(Math.round(w), 260, 900); document.documentElement.style.setProperty('--pip-w', 'min(calc(' + pipW + ' * var(--u)), 28vw)'); resized(); }
setPip(pipW);
$('pipSwap').onclick = swap;
$('pipSize').addEventListener('pointerdown', e => {
  e.preventDefault(); const el = $('pipSize'), x0 = e.clientX, y0 = e.clientY, w0 = $('pip').offsetWidth, px = w0 / pipW;
  el.setPointerCapture(e.pointerId);
  el.onpointermove = m => setPip((w0 + Math.max(m.clientX - x0, (y0 - m.clientY) * 1.6)) / px);
  el.onpointerup = el.onpointercancel = () => { el.onpointermove = null; store.set('pip', pipW); };
});
$('pipSize').addEventListener('keydown', e => {
  const d = { ArrowRight: 30, ArrowUp: 30, ArrowLeft: -30, ArrowDown: -30 }[e.key];
  if (d) { e.preventDefault(); setPip(pipW + d); store.set('pip', pipW); }
});
window.addEventListener('resize', resized);

async function loadCamera() {
  if (DEMO) return;
  try {
    const { createCamera } = await import('/web/camera.js');
    camera = createCamera($('camBox'), { quality: store.get('quality', 'smooth') });
    camera.on('state', (s, msg) => { if (s && typeof s === 'object') { msg = s.message ?? s.msg; s = s.state; } camState = s; camMsg = msg || ''; if (!camOn()) V = null; layout(); });
    camera.on('stats', s => { V = s; vAt = performance.now(); });
    camera.on('gps', g => { gpsSpeed = num(g?.speed) && g.speed >= 0 ? g.speed : null; gpsAt = performance.now(); try { pose?.gps(g); } catch (e) { broke('position', e); } });
    camera.on('motion', m => { try { pose?.motion(m); } catch (e) { broke('position', e); } lean(m); });
    camera.on('phone', p => { if (num(p?.battery)) { battery = p.battery <= 1 ? p.battery * 100 : p.battery; battAt = performance.now(); } });
    await camera.start();
    camera.setQuality(store.get('quality', 'smooth'));
  } catch (e) { broke('camera', e); camState = 'error'; camMsg = 'The camera part didn\'t load. You can still drive.'; }
  drawQr();
}
// How far the truck leans, compared with how it stood when GO was pressed.
let level = null, tilt = null, tiltAt = -1e9, tiltOf = null, levelNext = true, flippedAt = 0;
function lean(m) {
  const u = m?.u; if (!Array.isArray(u) || u.length !== 3 || !u.every(num)) return;
  const now = performance.now(), going = !!(live() && S?.armed);
  if (!going) levelNext = true;
  if (!level || m.b !== tiltOf || (going && levelNext)) { level = u; levelNext = !going; tiltOf = m.b; }
  const a = Math.acos(clamp((u[0] * level[0] + u[1] * level[1] + u[2] * level[2]) / (Math.hypot(...u) * Math.hypot(...level) || 1), -1, 1)) * 180 / Math.PI;
  tilt = tilt === null || now - tiltAt > 1000 ? a : tilt + (a - tilt) * .3; tiltAt = now;
  if (!going || tilt < 60) flippedAt = 0; else if (!flippedAt) flippedAt = now;
  else if (flippedAt > 0 && now - flippedAt > 1000) { flippedAt = Infinity; toast('The truck may have flipped over.', 8000); }
}
// The code holds the key, so it is only ever drawn as a picture, never written out.
async function drawQr() {
  if (!camera) return;
  for (let i = 0; i < 40; i++) {
    try { if (await camera.phoneUrl()) { await camera.qr($('qr')); $('phoneRow').hidden = false; return; } } catch (e) { broke('QR code', e); }
    await new Promise(r => setTimeout(r, 1500));
  }
}
let worldP = null;
const world = () => worldP ||= fetch('/world.json').then(r => r.ok ? r : DEMO ? fetch('/web/demo-world.json') : null).then(r => r?.ok ? r.json() : null)   // no map of your own: the demo uses a made-up route
  .catch(() => null);
async function loadMap() {
  try {
    const { createPose } = await import('/web/pose.js');
    pose = createPose({ home: (await world())?.home });
  } catch (e) { broke('position', e); }
  try {
    const { createMap } = await import('/web/map3d.js');
    map = await createMap($('mapBox'), { view: store.get('view', 'chase'), world: await world() || undefined });
    map.setView(store.get('view', 'chase'));
    map.setVisible(true); resized();
  } catch (e) { broke('map', e); $('mapFail').hidden = false; }
}
$('phoneHide').onclick = () => { wantPhone = false; };
$('phoneShow').onclick = () => { wantPhone = true; };

// Google gets the truck's position only when this is clicked. Nothing else on the page contacts Google.
function openEarth() {
  let p = demoPose; if (!DEMO) try { p = pose?.current(); } catch (e) { broke('position', e); }
  if (!p || !num(p.lat) || !num(p.lon) || p.placed === false) { toast('The truck\'s position isn\'t known yet.'); return; }
  window.open(`https://earth.google.com/web/@${p.lat.toFixed(6)},${p.lon.toFixed(6)},0a,350d,35y,${Math.round(p.heading || 0)}h,45t,0r`, '_blank', 'noopener,noreferrer');
}
$('earth').onclick = openEarth;

// ---- the phone remote: the engine only listens to it after it is switched on here ----
let remoteUrl = '';
async function openRemote() {
  drawer(false);
  if (!send({ t: 'remote', on: true })) return toast('Open the driving window first.');
  try {
    remoteUrl = (await (await fetch('/cam-config')).json()).remote_url;
    const { makeQR } = await import('/web/camera.js'), m = makeQR(remoteUrl), c = $('remoteQr'), g = c.getContext('2d');
    const s = Math.max(3, Math.floor(232 / (m.length + 8))); c.width = c.height = (m.length + 8) * s;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#000';
    m.forEach((row, y) => row.forEach((on, x) => { if (on) g.fillRect((x + 4) * s, (y + 4) * s, s, s); }));
    $('remote').hidden = false;
  } catch (e) { broke('phone remote', e); toast('Couldn\'t make the code. Run SETUP first.'); }
}
$('remoteClose').onclick = () => { $('remote').hidden = true; };
$('remoteOff').onclick = () => { send({ t: 'remote', on: false }); $('remote').hidden = true; toast('Phone remote is off.'); };
$('remoteCopy').onclick = () => navigator.clipboard.writeText(remoteUrl).then(() => toast('Link copied. Keep it private.'), () => toast('Couldn\'t copy it.'));

// ---- click the map: first the spot, then the way it points ----
let picking = null, cancelPick = null;
function startPick() {
  if (!map || !pose) { toast('The map didn\'t load, so there is nowhere to click.'); return; }
  if (pose.current()?.placed === false) { toast('The map needs one GPS position from the phone first.'); return; }
  drawer(false); picking = {}; $('pick').hidden = false; $('pickText').textContent = 'Click where the truck is.';
  try { map.setView('high'); } catch (e) { broke('map', e); }
  layout(); arm();
}
function arm() {
  try { cancelPick = map.pick((a, b) => { if (!picking) return; const p = a && typeof a === 'object' ? a : { lat: a, lon: b }; if (num(p?.lat) && num(p?.lon)) picked(p); }); } catch (e) { broke('map', e); endPick(); }
}
function picked(p) {
  if (!picking.from) {
    picking.from = p; pose.set(p.lat, p.lon, pose.current()?.heading || 0);
    $('pickText').textContent = 'Now click a spot in front of it, the way it points.';
    setTimeout(() => picking && arm(), 0); return;
  }
  const a = picking.from, east = (p.lon - a.lon) * Math.cos(a.lat * Math.PI / 180), north = p.lat - a.lat;
  pose.set(a.lat, a.lon, (Math.atan2(east, north) * 180 / Math.PI + 360) % 360);
  endPick(); toast('Start position set.');
}
function endPick() {
  picking = null; $('pick').hidden = true;
  try { cancelPick?.(); } catch (e) { broke('map', e); }
  cancelPick = null;
  try { map.setView(store.get('view', 'chase')); } catch (e) { broke('map', e); }
  $('pip').hidden = false; seen.delete('main'); layout();
}
$('pickCancel').onclick = endPick;

// ---- settings ----
const pct = v => Math.round(v) + '%';
const ROWS = [
  { k: 'speed_limit', name: 'Speed limit', min: 35, max: 100, step: 5, say: pct, lo: 'The most gas the pedal can give.' },
  { k: 'steer_gain', name: 'Steering', min: 1, max: 8, step: .25, say: v => v < 2 ? 'Calm' : v < 4 ? 'Normal' : v < 6 ? 'Quick' : 'Very quick', lo: v => v <= 1 ? 'Turn the wheel all the way for full steering.' : 'Turn the wheel ' + Math.round(100 / v) + '% of the way for full steering.' },
  { k: 'tension', name: 'Wheel tension', min: 0, max: 100, step: 5, say: v => v === 0 ? 'Off' : v < 25 ? 'Light' : v < 60 ? 'Medium' : 'Strong', lo: 'How hard the wheel pulls back to the middle.' },
  { k: 'brake_limit', name: 'Brake strength', min: 10, max: 100, step: 5, say: pct, lo: 'The most brake the pedal can give.' },
  { k: 'steer_trim', name: 'Straighten', min: -150, max: 150, step: 5, say: v => v === 0 ? 'Middle' : Math.abs(v) + (v < 0 ? ' left' : ' right'), lo: 'If the truck drifts left, move this right.' }
];
const rows = $('rows'), sliders = {};
for (const r of ROWS) {
  const d = document.createElement('div'); d.className = 'row';
  d.innerHTML = `<label for="r-${r.k}"><span>${r.name}</span><output>--</output></label><input type="range" id="r-${r.k}" min="${r.min}" max="${r.max}" step="${r.step}"><small></small>`;
  rows.append(d);
  const el = d.querySelector('input'), out = d.querySelector('output'), small = d.querySelector('small');
  const s = sliders[r.k] = { r, el, d, held: false, until: 0, sentAt: 0, timer: 0, show(v) { out.textContent = r.say(v); small.textContent = typeof r.lo === 'function' ? r.lo(v) : r.lo; } };
  el.oninput = () => { const v = +el.value; s.until = performance.now() + 700; s.show(v); queue(s, v); };
  el.addEventListener('pointerdown', () => { s.held = true; });
  for (const n of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(n, () => { s.held = false; s.until = performance.now() + 700; });
}
function queue(s, v) {                       // at most 10 a second, and the last one always goes
  s.next = v; if (s.timer) return;
  s.timer = setTimeout(() => { s.timer = 0; s.sentAt = performance.now(); send({ t: 'set', k: s.r.k, v: s.next }); }, Math.max(0, 100 - (performance.now() - s.sentAt)));
}
function choice(name, options, onpick, note) {
  const d = document.createElement('div'); d.className = 'row';
  d.innerHTML = `<span class="name">${name}</span><div class="seg" role="group" aria-label="${name}"></div>` + (note ? `<small>${note}</small>` : '');
  const b = options.map(([v, label]) => { const x = document.createElement('button'); x.textContent = label; x.onclick = () => onpick(v); d.lastElementChild.closest('.row').querySelector('.seg').append(x); return [v, x]; });
  rows.append(d);
  const set = v => b.forEach(([w, x]) => x.setAttribute('aria-pressed', String(w === v)));
  return { d, set };
}
function action(label, note, fn) {
  const d = document.createElement('div'); d.className = 'row';
  d.innerHTML = `<button class="plain">${label}</button><small>${note}</small>`;
  d.firstElementChild.onclick = fn; rows.append(d); return d;
}
const moving = () => live() && (S?.armed || S?.want_go);
const flip = choice('Steering direction', [[false, 'Normal'], [true, 'Flipped']], v => {
  if (moving()) return toast('Stop the truck before you flip the steering.');
  send({ t: 'set', k: 'steer_flip', v });
}, 'Flip it if the truck turns the wrong way.');
const quality = choice('Video', [['smooth', 'Smooth'], ['sharp', 'Sharp']], v => { store.set('quality', v); quality.set(v); try { camera?.setQuality(v); } catch (e) { broke('camera', e); } }, 'Smooth has less delay. Use it to drive. Video delay is how old the picture is: 1000 ms is one second.');
quality.set(store.get('quality', 'smooth'));
const view = choice('Map view', [['chase', 'Tilted'], ['eye', 'Closer'],['high', 'From above']], v => { store.set('view', v); view.set(v); try { map?.setView(v); } catch (e) { broke('map', e); } });
view.set(store.get('view', 'chase'));
action('Add a phone remote', 'A second phone can drive, for someone next to the truck.', openRemote);
action('Set where the truck is', 'Click its spot on the map.', startPick);
action('Open in Google Earth', 'Opens a new tab. This sends the truck\'s position to Google.', openEarth);
const learnRow = action('Set up the wheel again', 'Teaches the PC your wheel and pedals.', () => {
  if (moving()) return toast('Stop the truck before you set up the wheel.');
  if (send({ t: 'learn' })) drawer(false); else toast('Open the driving window first.');
});
function drawer(on = !body.classList.contains('drawer')) {
  body.classList.toggle('drawer', on); $('settings').hidden = !on; $('openSettings').setAttribute('aria-expanded', String(on)); if (on) moreBelow();
}
const moreBelow = () => { const e = $('settings'); e.classList.toggle('more', e.scrollHeight - e.scrollTop - e.clientHeight > 12); };
$('settings').addEventListener('scroll', moreBelow, { passive: true }); window.addEventListener('resize', moreBelow);
$('openSettings').onclick = () => drawer(); $('closeSettings').onclick = () => drawer(false);
$('learnNext').onclick = () => send({ t: 'enter' });

function drawSettings(ok) {
  if (!body.classList.contains('drawer')) return;
  const cfg = S?.settings, now = performance.now();
  for (const k in sliders) {
    const s = sliders[k], v = cfg?.[k], usable = ok && num(v) && !DEMO;
    change('dead:' + k, !usable, x => { s.d.classList.toggle('dead', x); s.el.disabled = x; });
    if (num(v) && !s.held && !s.timer && now > s.until) change('v:' + k, v + '|' + s.el.value, () => { s.el.value = v; s.show(v); seen.set('v:' + k, v + '|' + s.el.value); });
  }
  change('flip', cfg?.steer_flip, v => flip.set(v));
  change('dead:flip', !ok || DEMO, x => { flip.d.classList.toggle('dead', x); learnRow.classList.toggle('dead', x); });
}

// ---- demo: a pretend ride from pose.js along the route in world.json. Nothing goes to the engine. ----
let demoHold = false, ride = null, demoPose = null, demoFail = false;
async function loadDemo() {
  $('demoBar').hidden = false;
  try {
    const { createDemo } = await import('/web/pose.js');
    ride = createDemo(await world());
    if (ride) demoPose = { ...ride.at(0), speed: 0, acc: 1, source: 'demo' };
  } catch (e) { broke('demo', e); }
  demoFail = !ride;
}
const DEMO_STATE = { engine: true, wheel: true, relay_ok: true, truck_online: true, why: '', note: '', steer: 0, steer_out: 0, gas: 0, brake: 0, settings: { speed_limit: 50, steer_gain: 3, tension: 10, brake_limit: 35, steer_trim: 0, steer_flip: false } };
function demoStep(dt) {
  const run = !!ride && !demoHold;
  S = { ...DEMO_STATE, ...S, armed: run, want_go: run };
  if (!run || dt <= 0) { S.steer = S.steer_out = S.gas = S.brake = 0; if (demoPose) demoPose.speed = 0; return; }
  const was = demoPose, p = ride.step(dt); demoPose = p;
  if (p.done) { ride.restart(); return; }
  // work back from the ride to what the wheel and pedals would be doing
  const turn = ((p.heading - was.heading + 540) % 360) - 180, a = (p.speed - was.speed) / dt, f = Math.min(1, dt * 5);
  const ease = (from, to) => from + (to - from) * f;
  S.steer = S.steer_out = ease(S.steer_out, clamp(turn / dt / Math.max(1, p.speed) / 14, -1, 1));
  S.gas = ease(S.gas, clamp(.12 + p.speed / 14 + a / 6, 0, 1)); S.brake = ease(S.brake, a < -.7 ? clamp(-a / 5, 0, 1) : 0);
}
// ---- drawing ----
const why = s => { const w = String(s || '').trim(); return w === 'waiting for the PC' || w === 'driving' ? '' : w; };   // those two aren't reasons
// "Truck off" is calm: nobody opened the driving window. Losing the window while the truck was going stays red.
let calm = !DEMO, wasGoing = false, engineAt = 0;
const NAMES = { off: 'Not connected', stopped: 'Stopped', starting: 'Starting', driving: 'Driving' };

function drawState(ok) {
  const p = problem(), linked = ok && S.relay_ok && S.truck_online;
  let st = 'off', msg = '';
  if (ok) { wasGoing = !!(S.armed || S.want_go); engineAt = performance.now(); }
  calm = !ok && S?.engine !== true && (!wasGoing || performance.now() - engineAt > 20000);
  if (calm) msg = S || performance.now() > 3000 ? 'To drive, double-click 2 - DRIVE' : '';
  else if (!ok) msg = S && !ws ? 'The driving screen lost its link' : 'The driving window isn\'t open';
  else if (S.learn) { st = 'stopped'; msg = 'Setting up the wheel'; }
  else if (!S.relay_ok) msg = 'No internet link';
  else if (!S.truck_online) msg = 'The truck is not answering';
  else if (S.want_go && S.armed) { st = 'driving'; msg = S.driver === 'phone' ? 'The phone remote is driving' : why(S.note); }
  else if (S.want_go) { st = 'starting'; msg = why(S.note) || 'Let go of both pedals'; }
  else { st = 'stopped'; msg = why(S.note) || (p === 'wheel' ? 'Plug in the wheel' : why(S.why) ? 'Last stop: ' + why(S.why) : 'Ready. Press GO'); }
  if (DEMO) msg = st === 'driving' ? 'Pretend ride' : demoFail ? 'The demo route didn\'t load' : ride ? 'Demo paused' : 'Loading the ride';
  const name = !calm ? NAMES[st] : msg ? 'Truck off' : 'Connecting';
  data('state', st); data('calm', calm ? '1' : null); text('stateWord', name); text('stateWhy', msg);
  change('title', name, t => { document.title = (DEMO ? 'Demo: ' : '') + t + ' - RC truck'; });
  data('stale', ok ? null : '1');
  change('goOff', !!p || !!(ok && S.learn) || st === 'driving' || st === 'starting', x => $('go').setAttribute('aria-disabled', String(x)));
  drawFix(DEMO || calm || phoneCard(p, st) ? null : p, linked);
  return st;
}

// One card at a time: the truck's next step first, then the iPhone's code.
const quietNow = st => st === 'driving' || st === 'starting';
const phoneCard = (p, st) => !DEMO && !camOn() && !picking && !quietNow(st) && !(live() && S?.learn) && (wantPhone ?? (!p || calm));
const STEPS = [
  ['engine', 'Driving window is open', 'Open the driving window', () => '<p>Double-click 2 - DRIVE in the RC truck folder.</p>'],
  ['wheel', 'Wheel is plugged in', 'Plug in the wheel', () => '<p>Check its USB cable and its power plug. It can take a few seconds.</p>'],
  ['relay', 'Internet link works', 'Check this PC\'s internet', () => '<p>The PC can\'t reach the relay. It keeps trying by itself.</p>'],
  ['truck', 'Truck is answering', 'Wake up the truck', () => '<ul><li>Is the battery plugged in and the truck switched on?</li><li>On the iPhone, open Settings, Personal Hotspot. Leave that screen open. Turn on Maximize Compatibility.</li><li>Is the red light on the ESP32 on? If not, it has no power.</li></ul>']
];
function drawFix(p, linked) {
  show('fix', p && !(S?.learn && live()));
  change('fix', p, () => {
    if (!p) return;
    const at = STEPS.findIndex(s => s[0] === p);
    $('fixTitle').textContent = p === 'wheel' ? 'Connect the wheel' : 'Connect the truck';
    $('fixList').innerHTML = STEPS.map((s, i) => i < at ? `<li class="ok">${s[1]}</li>` : i === at ? `<li class="now">${s[2]}${s[3]()}</li>` : `<li>${s[1]}</li>`).join('');
  });
}

const WORD = { good: 'Good', slow: 'Slow', bad: 'Too slow' };
function drawLink(id, value, unit, q, word) {
  change('l:' + id, value + '|' + q + '|' + word, () => {
    const el = $(id), b = el.querySelector('b'); if (value !== undefined) b.textContent = value === null ? '--' : value + unit;
    if (q) el.dataset.q = q; else delete el.dataset.q;
    el.querySelector('em').textContent = word || '';
  });
}
let slowAt = 0, badAt = -1e9;
// The camera's own word when it has one, or the delay. The worse of the two counts.
const RANK = ['good', 'slow', 'bad'], QUALITY = { good: 0, weak: 1, bad: 2 };
function videoQuality(delay) {
  const q = QUALITY[String(V?.quality ?? '').toLowerCase()], d = delay === null ? undefined : delay < 250 ? 0 : delay < 500 ? 1 : 2;
  return q === undefined && d === undefined ? null : RANK[Math.max(q ?? 0, d ?? 0)];
}
function drawLinks(ok, now) {
  if (now - slowAt < 250) return; slowAt = now;                                       // numbers that flicker can't be read
  const linked = ok && S.relay_ok && S.truck_online && !DEMO;
  const d = linked && num(S.delay_ms) ? Math.round(S.delay_ms) : null, q = d === null ? null : d < 250 ? 'good' : d < 500 ? 'slow' : 'bad';
  drawLink('lTruck', d, ' ms', q, q ? WORD[q] : 'No link');
  const fresh = camState === 'live' && V && now - vAt < 3500, v = fresh && num(V.delay_ms) ? Math.round(V.delay_ms) : null, vq = camState === 'stalled' ? 'bad' : fresh ? videoQuality(v) : null;
  if (camState === 'live' && vq === 'bad') badAt = now; else if (camState !== 'live') badAt = -1e9;
  drawLink('lVideo', v, ' ms', vq, camState === 'stalled' ? 'Frozen' : vq ? { good: 'Good', slow: 'Weak', bad: 'Bad' }[vq] : camState === 'live' ? 'Measuring' : 'No camera');
  show('lVideo', !calm || camOn());
  const r = linked && num(S.rssi) && S.rssi < 0 ? S.rssi : null, n = r === null ? 0 : r > -55 ? 4 : r > -65 ? 3 : r > -75 ? 2 : 1;
  change('bars', n, () => $('lSignal').querySelectorAll('i').forEach((x, i) => x.classList.toggle('on', i < n)));
  drawLink('lSignal', undefined, '', r === null ? null : n > 2 ? 'good' : n === 2 ? 'slow' : 'bad', r === null ? 'No link' : ['', 'Weak', 'Fair', 'Good', 'Strong'][n]);
  const lying = tilt !== null && now - tiltAt < 2000 && camOn() ? Math.round(tilt) : null;
  show('lTilt', lying !== null); if (lying !== null) drawLink('lTilt', lying, '°', lying < 25 ? 'good' : lying < 60 ? 'slow' : 'bad', lying < 25 ? 'Level' : lying < 60 ? 'Leaning' : 'Flipped?');
  const b = battery !== null && now - battAt < 120000 && camOn() ? Math.round(battery) : null;
  show('lBatt', b !== null); if (b !== null) drawLink('lBatt', b, '%', b > 30 ? 'good' : b > 15 ? 'slow' : 'bad', b > 30 ? 'Good' : b > 15 ? 'Low' : 'Charge it');
}

const bars = { gas: document.querySelector('#gas i'), brake: document.querySelector('#brake i') };
const smooth = { steer: 0, out: 0, gas: 0, brake: 0 };
function drawDash(ok, p, dt) {
  const f = 1 - Math.exp(-dt / .035), to = (k, v) => { smooth[k] += ((num(v) && ok ? v : 0) - smooth[k]) * f; return smooth[k]; };
  const out = clamp(to('out', S?.steer_out ?? S?.steer), -1, 1), hand = clamp(to('steer', S?.steer), -1, 1);
  const deg = Math.round(out * 780) / 10 * 1;                                         // 78 degrees each way on the rim
  change('needle', deg, () => {
    $('needle').setAttribute('transform', `rotate(${deg} 200 186)`);
    const a = deg * Math.PI / 180;
    $('arc').setAttribute('d', Math.abs(deg) < .5 ? '' : `M200 18A168 168 0 0 ${deg > 0 ? 1 : 0} ${(200 + 168 * Math.sin(a)).toFixed(1)} ${(186 - 168 * Math.cos(a)).toFixed(1)}`);
  });
  change('ghost', Math.round(hand * 780) / 10, d => $('ghost').setAttribute('transform', `rotate(${d} 200 186)`));
  for (const k of ['gas', 'brake']) change('p:' + k, Math.round(clamp(to(k, S?.[k]), 0, 1) * 100) / 100, v => { bars[k].style.transform = `scaleY(${v})`; });
  // "from GPS" must mean the number really is the phone's own GPS speed, not the gas pedal's guess
  const gps = gpsSpeed !== null && performance.now() - gpsAt < 3000, linked = ok && S.relay_ok && S.truck_online;
  const known = p && num(p.speed) && p.source !== 'none' && (linked || gps);
  text('mph', known ? String(Math.round(Math.abs(gps ? gpsSpeed : p.speed) * MPH)) : '--');
  text('speedFrom', DEMO ? 'pretend speed' : !known ? 'speed unknown' : gps ? 'from GPS' : 'estimate');
  const lim = ok && num(S.settings?.speed_limit) ? S.settings.speed_limit : null;
  change('lim', lim, () => { $('limit').firstElementChild.textContent = lim === null ? '--' : lim + '%'; });
}

function drawLearn(ok) {
  const l = ok && S.learn || null;
  show('learn', l);
  change('learn', l ? JSON.stringify(l) : '', () => {
    if (!l) return;
    $('learnTitle').textContent = l.title || 'Set up the wheel';
    $('learnBody').replaceChildren(...[].concat(l.body || []).map(t => { const p = document.createElement('p'); p.textContent = t; return p; }));
    $('learnNext').hidden = l.wait !== 'enter';
    $('learnWait').textContent = l.wait === 'enter' ? '' : 'Waiting for the wheel. Do this on the wheel, not the keyboard.';
  });
}

function drawCamera(now, st) {
  const frozen = camState === 'stalled', main = mainView();
  // The camera was there on this drive and is now gone for good: keep warning until it's back or the truck is stopped.
  if (camOn()) { hadCam = true; wantPhone = null; } else if (st !== 'driving') hadCam = false;
  const lost = hadCam && !camOn();
  show('frozen', (frozen || lost) && !picking); data('frozen', frozen ? (main === 'cam' ? 'big' : 'pip') : null);
  text('frozenWord', lost ? 'NO PICTURE' : 'PICTURE FROZEN');
  text('frozenText', lost ? 'The iPhone is not connected. Press Space to stop.' : st === 'driving' ? 'This is an old picture. Press Space to stop.' : 'This is an old picture. Waiting for a new one.');
  if (!$('remote').hidden) text('remoteNote', !live() ? 'Open the driving window.' : !S.remote_on ? 'The remote is off.' : S.remote_here ? 'A phone is connected.' : 'Waiting for a phone.');
  show('slow', now - badAt < 2000 && !frozen && !picking && !DEMO);                     // stays 2 s, so it doesn't blink
  text('slowText', quietNow(st) ? 'Slow down' : calm ? '' : 'Don\'t drive yet');
  const card = phoneCard(problem(), st);
  show('phone', card); show('phoneShow', !card && !DEMO && !camOn() && !picking && !(live() && S?.learn)); show('earth', !picking);
  text('phoneNote', camState === 'error' ? (camMsg || 'The camera isn\'t working. You can still drive.') : camState === 'connecting' ? (camMsg === 'Linking to the phone' ? 'iPhone found. Starting the picture.' : 'Getting the camera link ready.') : '');
}

let prev = performance.now(), mapAt = 0, trailAt = 0, mapWas = null;
function frame(now) {
  requestAnimationFrame(frame);
  const dt = clamp((now - prev) / 1000, 0, .1); prev = now;
  try {
    if (DEMO) demoStep(dt);
    const ok = live(), st = drawState(ok);
    let p = DEMO ? demoPose : null;
    if (!DEMO && pose) try { p = pose.current(); } catch (e) { broke('position', e); }
    drawLinks(ok, now); drawDash(ok, p, dt); drawSettings(ok); drawLearn(ok); drawCamera(now, st);
    if (map && p && num(p.lat) && p.placed !== false && now - mapAt > 30) {      // no home map and no GPS yet: the map waits
      mapAt = now;
      try {
        map.setPose(p);
        if (now - trailAt > 500) { trailAt = now; map.setTrail(DEMO ? ride?.trail() || [] : pose.trail()); }
      } catch (e) { broke('map', e); }
    }
  } catch (e) { broke('screen', e); }
}

connect();
layout();
requestAnimationFrame(frame);
if (DEMO) loadDemo();
loadMap();
loadCamera();
window.addEventListener('hashchange', () => location.reload());
