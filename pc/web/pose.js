// Where the truck is. Mixes two sources:
//   1. what the PC told the truck to do (gas and steering, 20 times a second): smooth, but it drifts
//   2. GPS from the iPhone on the truck (about once a second): never drifts, but it is 3-10 m off and late
//   3. the iPhone's gyro (10 times a second): how far the truck really turned, also when the tyres slide
// It is an extended Kalman filter on [x east, y north, heading, speed, speed scale]. Metres, radians, m/s.
// Nothing here talks to the network and nothing is stored.
const D = Math.PI / 180, N = 5;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = v => typeof v === 'number' && isFinite(v);

export const MODEL = { vmax: 10, dead: 0.18, wheelbase: 0.324, maxSteerDeg: 28, latency: 0.6 };

export function createPose(opts = {}) {
  const m = { ...MODEL, ...(opts.model || {}) };
  const now = opts.now || (() => Date.now() / 1000);
  const home = opts.home && num(opts.home.lat) && num(opts.home.lon) ? opts.home : null;
  let gyro = null, turned = 0;                    // last gyro reading, and the turn (radians) not used yet
  let org, s, P, lastFeed, clock, braked, still, hist, rejects, lastGps, gpsUsed, lastSet, off, trail, odo, placed, moved;

  function start(lat, lon, headingDeg, sigma, sigmaH) {
    org = { lat, lon, kx: 111320 * Math.cos(lat * D), ky: 110950 };
    s = [0, 0, (headingDeg || 0) * D, 0, clamp(opts.scale || 1, 0.2, 3)];
    P = Array.from({ length: N }, () => new Float64Array(N));
    P[0][0] = P[1][1] = sigma * sigma; P[2][2] = sigmaH * sigmaH; P[3][3] = 0.01; P[4][4] = 0.35 * 0.35;
    hist = []; rejects = []; off = { x: 0, y: 0, h: 0, t: now() };
  }
  function reset() {
    lastFeed = null; clock = null; braked = false; still = true; lastGps = null; gpsUsed = 0; lastSet = false; trail = []; odo = 0; moved = false;
    placed = !!home;
    start(home ? home.lat : 0, home ? home.lon : 0, home ? home.heading : 0, 8, 25 * D);
  }
  const toXY = (lat, lon) => [(lon - org.lon) * org.kx, (lat - org.lat) * org.ky];
  const toLL = (x, y) => ({ lat: org.lat + y / org.ky, lon: org.lon + x / org.kx });

  // One step forward in time. want = the speed the gas asks for (before scaling), steer = wheel angle in radians.
  function predict(dt, want, tau, steer) {
    if (!(dt > 0)) return;
    const a = 1 - Math.exp(-dt / tau);
    let [x, y, th, v, k] = s;
    const v1 = v + (k * want - v) * a, vm = (v + v1) / 2, turn = Math.tan(steer) / m.wheelbase, w = vm * turn;
    const byGyro = gyro && now() - gyro.at < 0.6, dth = byGyro ? turned : w * dt; if (byGyro) turned = 0;
    const mid = th + dth / 2, sn = Math.sin(mid), cs = Math.cos(mid), dd = Math.abs(vm) * dt;
    still = Math.abs(v1) < 0.06 && want === 0;
    if (still && byGyro && Math.abs(dth) > 0.002) { s[2] = wrap(th + dth); P[2][2] += dth * dth * 0.1; }   // carried or turned by hand
    if (still) { s[3] = 0; P[3][3] = Math.min(P[3][3], 0.01); return; }   // parked: it can't spin or creep
    s = [x + vm * sn * dt, y + vm * cs * dt, wrap(th + dth), v1, k];
    odo += dd; moved = true;
    // F = how a small error now becomes an error after the step
    const dv = 1 - a / 2, dk = want * a / 2, F = [
      [1, 0, vm * cs * dt, sn * dt * dv, sn * dt * dk],
      [0, 1, -vm * sn * dt, cs * dt * dv, cs * dt * dk],
      byGyro ? [0, 0, 1, 0, 0] : [0, 0, 1, turn * dt * dv, turn * dt * dk],
      [0, 0, 0, 1 - a, want * a], [0, 0, 0, 0, 1]];
    const T = Array.from({ length: N }, () => new Float64Array(N)), R = Array.from({ length: N }, () => new Float64Array(N));
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { let q = 0; for (let l = 0; l < N; l++) q += F[i][l] * P[l][j]; T[i][j] = q; }
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { let q = 0; for (let l = 0; l < N; l++) q += T[i][l] * F[j][l]; R[i][j] = q; }
    // what the model gets wrong: slip, slopes, bumps, steering slop
    R[0][0] += 0.03 * dd; R[1][1] += 0.03 * dd;
    R[2][2] += byGyro ? 0.00002 * dt + 0.0004 * Math.abs(dth) : 0.004 * dd + 0.05 * Math.abs(w) * dt;
    R[3][3] += 0.6 * dt; R[4][4] = Math.min(0.5, R[4][4] + 0.0004 * dt);
    P = R;
  }

  // One measurement. H = which state it sees, e = measured minus expected, r = its variance.
  function correct(i, e, r, noHeading) {
    const S = P[i][i] + r, K = new Float64Array(N);
    for (let j = 0; j < N; j++) K[j] = P[j][i] / S;
    if (noHeading) { K[2] = K[3] = K[4] = 0; }
    for (let j = 0; j < N; j++) s[j] += K[j] * e;
    const row = Float64Array.from(P[i]), R = Array.from({ length: N }, () => new Float64Array(N));
    // Joseph form, stays valid even with parts of K set to zero
    for (let a = 0; a < N; a++) for (let b = 0; b < N; b++) R[a][b] = P[a][b] - K[a] * row[b] - row[a] * K[b] + K[a] * K[b] * S;
    P = R; s[2] = wrap(s[2]); s[4] = clamp(s[4], 0.2, 3);
  }
  // Keeps the drawn position where it was and lets the correction glide in.
  function gently(fn, t) {
    const b = shown(t); fn(); const x = s[0], y = s[1], h = s[2], lead = leadAt(t);
    off = { x: b.x - x - lead.x, y: b.y - y - lead.y, h: wrap(b.h - h), t };
    if (Math.hypot(off.x, off.y) > 30) off = { x: 0, y: 0, h: 0, t };   // too far to glide: jump
  }
  function leadAt(t) { const d = clock === null || still ? 0 : clamp(t - clock, 0, lastFeed !== null && t - lastFeed < 1.5 ? 0.4 : 1.3); return { x: s[3] * Math.sin(s[2]) * d, y: s[3] * Math.cos(s[2]) * d }; }
  function shown(t) {
    const f = Math.exp(-Math.max(0, t - off.t) / 0.7), l = leadAt(t);
    return { x: s[0] + l.x + off.x * f, y: s[1] + l.y + off.y * f, h: s[2] + off.h * f };
  }
  function remember(t) {
    hist.push([t, s[0], s[1], s[2], s[3]]); while (hist.length && hist[0][0] < t - 4) hist.shift();
    if (!placed) return;
    const l = trail[trail.length - 1];
    if (!l || Math.hypot(l.x - s[0], l.y - s[1]) > 0.5) {
      trail.push({ x: s[0], y: s[1], ...toLL(s[0], s[1]) });
      if (trail.length > 3000) trail = trail.filter((p, i) => i % 2 || i > 2000);     // never grows forever
    }
  }
  function past(t) {
    if (!hist.length) return [t, ...s];
    let i = hist.length - 1; while (i > 0 && hist[i][0] > t) i--;
    const a = hist[i], b = hist[i + 1]; if (!b || t <= a[0]) return a;
    const f = (t - a[0]) / (b[0] - a[0]); return [t, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, a[3] + wrap(b[3] - a[3]) * f, a[4] + (b[4] - a[4]) * f];
  }

  function feed(q) {
    if (!q || q.engine === false || !num(q.steer_us) || !num(q.speed_us)) return;
    const t = num(q.ts) ? q.ts : now(), cfg = q.settings || {};
    if (clock === null || t - clock > 2 || t < clock - 2) { clock = t; lastFeed = t; remember(t); return; }
    const dt = clamp(t - clock, 0, 0.5); clock = Math.max(clock, t); lastFeed = t;
    const f = q.armed ? clamp((q.speed_us - 1500) / 500, -1, 1) : 0;
    const push = Math.sign(f) * Math.max(0, Math.abs(f) - m.dead) / (1 - m.dead);   // below about 18% the motor only whines
    let want = 0, tau = 0.5;
    if (f > 0.02) { want = m.vmax * push; tau = 0.35; braked = false; }
    else if (f < -0.02) {
      if (s[3] > 0.5 && !braked) braked = true;
      if (braked) tau = 0.2; else { want = m.vmax * push; tau = 0.35; }             // the first pull only brakes, the second reverses
    } else braked = false;
    const steer = (cfg.steer_flip ? -1 : 1) * clamp((q.steer_us - 1500 - (cfg.steer_trim || 0)) / (cfg.steer_range || 350), -1, 1) * m.maxSteerDeg * D;
    predict(dt, want || 0, tau, steer);
    remember(clock);
  }

  // {y: how far the phone has turned since it started, degrees clockwise, b: which start}
  function motion(q) {
    if (!q || !num(q.y)) return;
    const at = now(), was = gyro; gyro = { y: q.y, b: q.b, at };
    if (!was || was.b !== q.b || at - was.at > 1.5) { turned = 0; return; }          // a fresh start: only later changes count
    const d = q.y - was.y; if (Math.abs(d) < 180) turned += d * D;
  }

  function gps(g) {
    if (!g || !num(g.lat) || !num(g.lon) || Math.abs(g.lat) > 90 || Math.abs(g.lon) > 180) return;
    const t = now(), acc = num(g.acc) && g.acc > 0 ? g.acc : 15;
    if (acc > 60) return;                                                        // too vague to help
    if (lastGps && num(g.ts) && g.ts === lastGps.ts) return;
    const ts = num(g.ts) ? (g.ts > 1e11 ? g.ts / 1000 : g.ts) : 0;
    const at = t - ts > -0.3 && t - ts < 3.5 ? Math.min(t, ts) : t - m.latency;     // the phone's clock, if it agrees with ours
    const engine = lastFeed !== null && t - lastFeed < 1.5;
    if (!engine) {                                                               // no engine data: carry on from the last GPS speed
      const dt = clock === null ? 0 : clamp(t - clock, 0, 2); clock = t;
      if (dt && num(g.speed) && g.speed > 0.7) { P[0][0] += 4 * dt; P[1][1] += 4 * dt; P[2][2] += 0.3 * dt; P[3][3] += dt; }
      if (dt && !still) { const go = s[3] * dt; s[0] += go * Math.sin(s[2]); s[1] += go * Math.cos(s[2]); odo += Math.abs(go); remember(t); }
    }
    const [zx, zy] = toXY(g.lat, g.lon), first = !lastGps;
    lastGps = { t, ts: g.ts, acc };
    const course = num(g.heading) && g.heading >= 0 ? g.heading : null;
    const place = () => {
      const h = s[2] / D, k = s[4], pk = P[4][4], ph = P[2][2], v = s[3];
      start(g.lat, g.lon, course !== null && g.speed > 1.5 && !(v < -0.3) ? course : h, Math.max(3, acc), 0);
      s[3] = v; s[4] = k; P[4][4] = pk; P[2][2] = Math.max(ph, 0.2); placed = true; trail = []; gpsUsed++; remember(t);
    };
    if (!placed || (first && !lastSet && Math.hypot(zx - s[0], zy - s[1]) > Math.max(40, 4 * acc))) { place(); return; }

    const p = past(at), ex = zx - p[1], ey = zy - p[2];
    // GPS errors last for many seconds, so each fix counts for less than its own number says. Late ones a bit less again.
    const lateness = Math.max(0, t - at - 1), r = Math.pow(Math.max(acc, 3) * 1.6, 2) + Math.pow(lateness * Math.abs(p[4]), 2);
    const d2 = ex * ex / (P[0][0] + r) + ey * ey / (P[1][1] + r);
    if (d2 > 9) {                                                                // a jump: ignore it, unless it keeps saying the same
      rejects.push({ zx: ex, zy: ey, t, acc }); rejects = rejects.filter(q => t - q.t < 12).slice(-5);
      const a = rejects[0];
      if (rejects.length >= 5 && rejects.every(q => Math.hypot(q.zx - a.zx, q.zy - a.zy) < 2 * Math.max(acc, 5))) place();
      return;
    }
    rejects = [];
    gently(() => {
      const bx = s[0], by = s[1], parked = still && engine;
      correct(0, ex, parked ? r * 3 : r, parked);
      correct(1, zy - p[2] - (s[1] - by), parked ? r * 3 : r, parked);
      if (!parked) {
        if (num(g.speed) && g.speed >= 0) {
          const sign = p[4] < -0.2 ? -1 : 1, spd = sign * g.speed;
          correct(3, spd - p[4], engine ? 0.5 : 0.2);
          // full gas for a while and still slower than expected: learn the scale (through the covariance)
        }
        if (course !== null && g.speed > 1.5 && acc < 20 && Math.abs(p[4]) > 0.8) {      // only above walking pace
          const c = course * D + (p[4] < 0 ? Math.PI : 0), sd = (6 + 16 / g.speed) * D;
          correct(2, wrap(c - p[3]), sd * sd);
        }
      }
      if (!engine) still = !(num(g.speed) && g.speed > 0.7);
      const dx = s[0] - bx, dy = s[1] - by; for (const h of hist) { h[1] += dx; h[2] += dy; }
      if (!engine) remember(t);
    }, t);
    gpsUsed++;
  }

  // "The truck is here." heading may be left out.
  function set(lat, lon, heading) {
    if (!num(lat) || !num(lon)) return;
    const h = num(heading) ? heading : s[2] / D, k = s[4], pk = P[4][4], ph = num(heading) ? 0.1 : P[2][2];
    start(lat, lon, h, 1.5, 0); s[4] = k; P[4][4] = pk; P[2][2] = ph; still = true; placed = true; lastSet = true; trail = []; rejects = [];
    remember(clock === null ? now() : clock);
  }

  function current() {
    const t = now(), q = shown(t), fresh = lastGps && t - lastGps.t < 5, engine = lastFeed !== null && t - lastFeed < 1.5;
    const spread = Math.sqrt(P[0][0] + P[1][1]);
    return {
      ...toLL(q.x, q.y), heading: ((q.h / D) % 360 + 360) % 360, speed: still ? 0 : s[3],
      acc: placed ? clamp(1.3 * spread + (fresh ? 0.15 * lastGps.acc : 0), 0.8, 500) : null,   // the truth is inside this about 9 times in 10
      source: !placed ? 'none' : fresh ? (engine ? 'gps+estimate' : 'gps') : 'estimate',
      gps_age: lastGps ? t - lastGps.t : null, distance: odo, scale: s[4], placed
    };
  }
  reset();
  return { feed, gps, motion, set, current, reset, trail: () => trail };
}

// A pretend drive along the route in world.json, for the demo. It returns poses for setPose() and never sends anything.
export function createDemo(world) {
  const r = (world && world.demo || []).map(q => ({ lon: q[0], lat: q[1] }));
  if (r.length < 2) return null;
  const kx = 111320 * Math.cos(r[0].lat * D), dist = (a, b) => Math.hypot((a.lat - b.lat) * 110950, (a.lon - b.lon) * kx);
  const along = [0]; for (let i = 1; i < r.length; i++) along.push(along[i - 1] + dist(r[i - 1], r[i]));
  const length = along[along.length - 1];
  const raw = q => { q = clamp(q, 0, length); let i = 1; while (i < along.length - 1 && along[i] < q) i++; const f = (q - along[i - 1]) / (along[i] - along[i - 1]), a = r[i - 1], b = r[i]; return [a.lat + (b.lat - a.lat) * f, a.lon + (b.lon - a.lon) * f]; };
  const round = q => { let a = 0, o = 0; for (let k = -6; k <= 6; k++) { const p = raw(q + k * 0.8); a += p[0] / 13; o += p[1] / 13; } return [a, o]; };
  const at = q => { const p = round(q), a = round(q - 1.2), b = round(q + 1.2); return { lat: p[0], lon: p[1], heading: (Math.atan2((b[1] - a[1]) * kx, (b[0] - a[0]) * 110950) / D + 360) % 360 }; };
  let q = 0, v = 0, trail = [];
  return {
    length, at,
    step(dt) {                                       // seconds since the last call; returns a pose, done:true at the end
      const bend = Math.abs(wrap((at(q + 6).heading - at(q).heading) * D)) / D, want = q > length - 10 ? Math.max(0.5, (length - q) / 3) : bend > 12 ? 3 : 6;
      v += (want - v) * (1 - Math.exp(-dt / 0.8)); q = Math.min(length, q + v * dt);
      const p = at(q), l = trail[trail.length - 1]; if (!l || dist(p, l) > 0.5) trail.push({ lat: p.lat, lon: p.lon });
      return { ...p, speed: v, acc: 1, source: 'demo', distance: q, done: q >= length - 0.4 };
    },
    trail: () => trail, restart() { q = 0; v = 0; trail = []; }
  };
}
