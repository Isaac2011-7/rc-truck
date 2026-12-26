// Simulated drives against pose.js:  node --test tests\map\pose.test.mjs   (made-up place, not the owner's)
import test from 'node:test'; import assert from 'node:assert/strict'; import { createPose, MODEL } from '../../pc/web/pose.js';
const D = Math.PI / 180, HOME = { lat: 10, lon: 20, heading: 0 }, kx = 111320 * Math.cos(HOME.lat * D), ky = 110950;
const rnd = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const LL = (x, y) => ({ lat: HOME.lat + y / ky, lon: HOME.lon + x / kx });
// plan: [seconds, gas -1..1, steer -1..1]. The real truck is slower than the model thinks, pulls to one side and slips.
function drive(plan, o = {}) {
  const R = rnd(o.seed || 1), g = () => Math.sqrt(-2 * Math.log(R() + 1e-12)) * Math.cos(6.283185 * R());
  let t = 1000; const pose = createPose({ home: HOME, now: () => t }), acc = o.acc || 5, late = o.late ?? 0.8, realV = 0.75, pull = 0.012;
  let x = 0, y = 0, h = (o.h0 || 0) * D, v = 0, braked = false, bx = g() * acc * 0.45, by = g() * acc * 0.45, sinceFix = 0, was = null, jump = 0;
  const wait = [], err = [], inside = [], T = [], dt = 0.05, r = { maxStep: 0 }; let last = null;
  for (const [secs, gas, steer] of plan) for (let i = 0; i < secs / dt; i++) {
    t += dt;
    const push = Math.sign(gas) * Math.max(0, Math.abs(gas) - MODEL.dead) / (1 - MODEL.dead); let want = push * MODEL.vmax * realV, tau = 0.4;
    if (gas > 0) braked = false; else if (gas < 0) { if (v > 0.5) braked = true; if (braked) { want = 0; tau = 0.25; } } else { braked = false; want = 0; tau = 0.6; }
    v += (want - v) * (1 - Math.exp(-dt / tau)); if (!want && Math.abs(v) < 0.05) v = 0;
    h += v / MODEL.wheelbase * Math.tan(steer * MODEL.maxSteerDeg * D) * dt * 0.9 + pull * v * dt; x += v * Math.sin(h) * dt; y += v * Math.cos(h) * dt;
    if (o.gyro && i % 2 === 0) pose.motion({ b: 'a', y: h / D + (t - 1000) * 0.01 + g() * 0.15 + 77 });            // slow drift, small noise, its own zero
    if (!o.noEngine) pose.feed({ engine: true, ts: t, armed: true, steer_us: 1500 + steer * 350, speed_us: 1500 + gas * 500, settings: { steer_range: 350, steer_trim: 0 } });
    bx += (-bx / 40) * dt + g() * acc * 0.45 * Math.sqrt(2 * dt / 40); by += (-by / 40) * dt + g() * acc * 0.45 * Math.sqrt(2 * dt / 40);
    sinceFix += dt; const el = t - 1000;
    if (o.gps !== false && sinceFix >= 1 && !(o.drop && el > o.drop[0] && el < o.drop[1])) {
      sinceFix = 0; const j = o.jump && el > o.jump && el < o.jump + 3 ? 60 : 0, p = LL(x + bx + g() * acc * 0.2 + j, y + by + g() * acc * 0.2), sp = Math.abs(v);
      wait.push({ due: t + late, m: { ...p, acc, speed: Math.max(0, sp + g() * 0.3), heading: sp > 0.5 ? (((h / D) + (v < 0 ? 180 : 0) + g() * 8) % 360 + 360) % 360 : null, ts: o.noClock ? null : t } });
    }
    while (wait.length && wait[0].due <= t) pose.gps(wait.shift().m);
    const c = pose.current(), ex = (c.lon - HOME.lon) * kx - x, ey = (c.lat - HOME.lat) * ky - y, e = Math.hypot(ex, ey);
    err.push(e); inside.push(e <= c.acc); T.push({ c, x, y, h: h / D, v, e, t: el });
    const P = [(c.lon - HOME.lon) * kx, (c.lat - HOME.lat) * ky]; if (last) r.maxStep = Math.max(r.maxStep, Math.hypot(P[0] - last[0], P[1] - last[1]) - Math.abs(c.speed) * dt); last = P;
  }
  const s = [...err].sort((a, b) => a - b); return { ...r, mean: err.reduce((a, b) => a + b) / err.length, p95: s[s.length * 0.95 | 0], end: err.at(-1), inside: inside.filter(Boolean).length / inside.length, T, pose };
}
const LONG = [[3, 0, 0], [12, .5, 0], [3, .35, .35], [15, .55, 0], [2, .35, -.5], [12, .5, .02], [2, 0, 0], [2, -.5, 0], [1, 0, 0], [6, -.35, 0], [4, 0, 0], [15, .5, -.03], [3, .35, .4], [20, .6, 0], [10, 0, 0]];
const avg = o => { const a = [1, 2, 3, 4, 5, 6, 7, 8].map(seed => drive(LONG, { ...o, seed })); const m = k => a.reduce((s, q) => s + q[k], 0) / a.length; return { mean: +m('mean').toFixed(1), p95: +m('p95').toFixed(1), end: +m('end').toFixed(1), inside: +m('inside').toFixed(2), maxStep: +Math.max(...a.map(q => q.maxStep)).toFixed(2) }; };
const table = {}; const run = (n, o) => table[n] = avg(o);
test('GPS keeps a long drive close; without it the estimate drifts and says so', () => {
  const no = run('no GPS', { gps: false }), yes = run('GPS 5 m, 0.8 s late', {}), late = run('GPS 5 m, 2 s late', { late: 2 }), bad = run('GPS 10 m', { acc: 10 }), drop = run('GPS lost 30 s', { drop: [40, 70] }), jump = run('60 m GPS jump for 3 s', { jump: 40 }), only = run('GPS only, no engine data', { noEngine: true }); run('no phone clock', { noClock: true }); run('start heading wrong 90', { h0: 90 });
  console.table(table);
  assert.ok(yes.mean < 5 && yes.mean < no.mean / 3); assert.ok(late.mean < 7); assert.ok(bad.mean < 10); assert.ok(drop.mean < 10); assert.ok(jump.mean < yes.mean + 1.5); assert.ok(only.mean < 9);
  for (const k of [yes, late, no]) assert.ok(k.inside > 0.8, 'acc is honest: ' + k.inside); assert.ok(yes.maxStep < 1, 'no visible jumps: ' + yes.maxStep);
});
const headErr = o => { let e = 0, n = 0; for (const seed of [1, 2, 3, 4, 5, 6]) for (const q of drive(LONG, { ...o, seed }).T) if (q.t > 20 && Math.abs(q.v) > 1) { e += Math.abs(((q.c.heading - q.h + 540) % 360 + 360) % 360 - 180); n++; } return e / n; };
test('the iPhone gyro: the map points the right way much better', () => {
  const plain = headErr({}), withGyro = headErr({ gyro: true }), lost = headErr({ gyro: true, drop: [25, 90] }), lostPlain = headErr({ drop: [25, 90] }), a = avg({}), b = avg({ gyro: true });
  console.log('heading error, degrees: ' + [plain, withGyro].map(x => x.toFixed(1)).join(' -> ') + ', without GPS for a minute: ' + [lostPlain, lost].map(x => x.toFixed(1)).join(' -> ') + ' | place, m: ' + a.mean + ' -> ' + b.mean);
  assert.ok(withGyro < plain * 0.8 && lost < lostPlain * 0.6 && b.mean <= a.mean + 0.2 && b.maxStep < 1);
});
test('gyro: a restart of the phone page, bad readings and picking the truck up', () => {
  let t = 5; const p = createPose({ home: HOME, now: () => t }), feed = () => p.feed({ engine: true, ts: t, armed: false, steer_us: 1500, speed_us: 1500 });
  for (let i = 0; i < 20; i++) { t += .05; p.motion({ b: 'a', y: i * 4.5 }); feed(); } assert.ok(Math.abs(p.current().heading - 85.5) < 6, 'turned by hand: ' + p.current().heading);
  const h = p.current().heading; p.motion({ b: 'b', y: 9999 }); p.motion(null); p.motion({ b: 'b', y: NaN }); p.motion({}); t += .05; feed(); t += 2; feed(); assert.ok(Math.abs(p.current().heading - h) < 6);
});
test('parked: does not wander or spin', () => { const q = drive([[5, .4, 0], [90, 0, 0]], {}); const a = q.T[q.T.length - 1200].c, b = q.T.at(-1).c; assert.ok(Math.hypot((a.lat - b.lat) * ky, (a.lon - b.lon) * kx) < 3); assert.ok(Math.abs(a.heading - b.heading) < 1); assert.equal(b.speed, 0); });
test('reverse: the nose keeps pointing the same way', () => { const q = drive([[8, .5, 0], [3, 0, 0], [12, -.5, 0]], {}).T.at(-1); assert.ok(q.c.speed < -1); assert.ok(Math.abs(((q.c.heading - q.h + 540) % 360 + 360) % 360 - 180) < 15); });
test('first fix far from home: start there', () => { let t = 5; const p = createPose({ home: HOME, now: () => t }); p.gps({ lat: 11, lon: 21, acc: 6, speed: 0, heading: null, ts: 5 }); assert.ok(Math.abs(p.current().lat - 11) < 1e-6 && p.current().source === 'gps'); });
test('no home, bad input, set, reset, bounded trail', () => { let t = 5; const p = createPose({ now: () => t }); assert.equal(p.current().source, 'none'); p.gps(null); p.gps({ lat: NaN, lon: 1 }); p.feed({}); p.feed({ t: 'state', engine: false }); p.set(10, 20, 90); assert.ok(Math.abs(p.current().heading - 90) < 1e-6);
  for (let i = 0; i < 120000; i++) { t += .05; p.feed({ ts: t, armed: true, steer_us: 1510, speed_us: 1800 }); } assert.ok(p.trail().length <= 3001); const c = p.current(); assert.ok(isFinite(c.lat) && isFinite(c.acc)); p.reset(); assert.equal(p.current().source, 'none'); });
