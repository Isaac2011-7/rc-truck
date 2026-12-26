// The map, seen from the air at a tilt. It has two kinds of ground:
//   google: Google's photorealistic 3D tiles, the same thing Google Earth shows. Used when /map-config has a Cesium ion key.
//   photo:  Esri photos from above on real ground heights, with OpenStreetMap street names. Shown while Google loads, and
//           whenever Google can't be used (no key, key refused, limit reached, no internet, no 3D there). No made-up buildings.
// The free Google plan counts sessions. One is opened per page load and kept. Nothing here reloads in a loop.
// Map requests go to Cesium, Google and Esri and are the only thing that leaves the PC. The key is never written anywhere.
import * as THREE from './vendor/three.module.min.js';

const D = Math.PI / 180, ROOT_Z = 14, MAX_Z = 20, HAZE = 0xc4d0d8, BLUE = '#1f7bff';
const TILE = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}?blankTile=false`;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)), ease = (dt, tau) => 1 - Math.exp(-dt / tau);
const turnTo = (a, b) => ((b - a + 540) % 360 + 360) % 360 - 180;
const VIEWS = {                       // pitch = degrees down, wide = how much ground fits (1 = normal), low = how far below the middle the truck sits
  chase: { pitch: 54, wide: 1, fov: 34, low: 0.3 },
  eye: { pitch: 38, wide: 0.72, fov: 38, low: 0.42 },
  high: { pitch: 90, wide: 1.3, fov: 34, low: 0 }          // straight down, north is up
};

const VIEWS_3D = {                    // with Google's real houses and trees a lower, closer look is better, but never near the ground
  chase: { pitch: 47, wide: 0.86, fov: 34, low: 0.36 },
  eye: { pitch: 35, wide: 0.6, fov: 40, low: 0.44 },
  high: { pitch: 90, wide: 1.2, fov: 34, low: 0 }
};

export async function createMap(container, opts = {}) {
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  const add = css => { const e = document.createElement('div'); e.style.cssText = css; container.appendChild(e); return e; };
  const font = '"Segoe UI",Arial,sans-serif';
  const note = add(`position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);max-width:86%;z-index:2;background:rgba(14,18,23,.82);color:#f0f3f7;font:500 14px/1.35 ${font};padding:8px 14px;border-radius:8px;text-align:center;pointer-events:none;display:none`);
  const credit = add(`position:absolute;right:0;bottom:0;z-index:2;background:rgba(14,18,23,.55);color:#eef2f5;font:11px/1.3 ${font};padding:2px 7px;pointer-events:none;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis`);
  const legend = add(`position:absolute;left:14px;bottom:12px;z-index:2;display:none;align-items:center;gap:10px;color:#fff;font:600 11px/1 ${font};text-shadow:0 0 3px #000,0 0 2px #000;pointer-events:none`);
  legend.innerHTML = '<svg width="30" height="30" viewBox="-15 -15 30 30"><circle r="14" fill="rgba(14,18,23,.55)" stroke="rgba(255,255,255,.35)"/><g><path d="M0-11 4 0H-4Z" fill="#ff5a4d"/><path d="M0 11 4 0H-4Z" fill="#f2f5f7"/></g></svg><div><div style="margin-bottom:3px"></div><div style="height:4px;border:1.5px solid #fff;border-top:0;filter:drop-shadow(0 0 1px #000)"></div></div>';
  const needle = legend.querySelector('g'), scaleBox = legend.lastChild, scaleText = scaleBox.firstChild, scaleBar = scaleBox.lastChild;
  let noteText = null; const say = t => { if (t !== noteText) { noteText = t; note.textContent = t || ''; note.style.display = t ? 'block' : 'none'; } };

  let renderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', stencil: false }); }
  catch (e) {                         // no 3D on this PC: say so and leave the rest of the page alone
    say('The map can\'t start on this PC. Driving and the camera still work.');
    const no = () => {};
    return { setPose: no, setView: no, setTrail: no, pick: () => no, resize: no, setVisible: no, destroy() { note.remove(); credit.remove(); legend.remove(); }, info: () => ({ ok: false, error: 'no-webgl' }) };
  }
  const canvas = renderer.domElement; canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;outline:none';
  container.prepend(canvas); renderer.setClearColor(HAZE);
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(34, 1, 1, 9000), maxAniso = renderer.capabilities.getMaxAnisotropy();

  let dead = false, visible = opts.visible !== false, view = VIEWS[opts.view] ? opts.view : 'chase', dirty = true, raf = 0, world = null, W = 1, H = 1;
  let org = null, pose = null, cur = null, camH = 0, groundY = 0, cam = { ...VIEWS[view] }, quality = 1, span = 0, texel = 0, zoom = 1, zoomTo = 1, pix = 0.001, dist = 100;
  const hand = { x: 0, z: 0, yaw: 0, tilt: 0, until: 0, on: false };       // what the mouse has moved
  const stat = { avg: 16.7, frames: 0, cpu: 0, loaded: 0, failed: 0, lastOk: 0, lastFail: 0 };

  // ---- places ----
  const X = lon => (lon - org.lon) * org.kx, Z = lat => -(lat - org.lat) * org.ky;
  const LL = (x, z) => ({ lat: org.lat - z / org.ky, lon: org.lon + x / org.kx });
  const lon2x = (lon, z) => (lon + 180) / 360 * 2 ** z, lat2y = (lat, z) => (1 - Math.asinh(Math.tan(lat * D)) / Math.PI) / 2 * 2 ** z;
  const x2lon = (x, z) => x / 2 ** z * 360 - 180, y2lat = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** z))) / D;
  function ground(lat, lon) {         // outside the prepared area it carries on level from the edge
    const e = world && world.elev; if (!e || Math.abs(lat - e.lat0) > 0.06 || Math.abs(lon - e.lon0) > 0.06) return 0;
    const fx = clamp((lon - e.lon0) / e.dx - 0.5, 0, e.nx - 1.001), fy = clamp((e.lat0 - lat) / e.dy - 0.5, 0, e.ny - 1.001);
    const i = fx | 0, j = fy | 0, a = fx - i, b = fy - j, k = j * e.nx + i, h = e.cm;
    return ((h[k] * (1 - a) + h[k + 1] * a) * (1 - b) + (h[k + e.nx] * (1 - a) + h[k + e.nx + 1] * a) * b) / 100;
  }
  const groundXZ = (x, z) => { const p = LL(x, z); return ground(p.lat, p.lon); };

  // ---- photo tiles ----
  // The photo is drawn exactly as delivered (no light, no colour conversion), with a sharper filter when it is enlarged,
  // a touch more contrast and colour, and haze only far away. Tiles are painted from coarse to fine without a depth
  // test, so a new sharp tile simply fades in on top of the blurry one: no gaps, no flicker, no popping.
  const tileMat = new THREE.ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false,
    uniforms: { map: { value: null }, alpha: { value: 0 }, haze: { value: new THREE.Vector3((HAZE >> 16) / 255, (HAZE >> 8 & 255) / 255, (HAZE & 255) / 255) } },
    vertexShader: 'varying vec2 v; varying float d; void main(){ v = uv; vec4 p = modelViewMatrix * vec4(position, 1.); d = length(p.xyz); gl_Position = projectionMatrix * p; }',
    fragmentShader: `uniform sampler2D map; uniform float alpha; uniform vec3 haze; varying vec2 v; varying float d;
      vec3 sharp(vec2 uv){                                  // Catmull-Rom: enlarges without the smeary look
        vec2 p = uv * 256., c = floor(p - .5) + .5, f = p - c;
        vec2 w0 = f * (-.5 + f * (1. - .5 * f)), w1 = 1. + f * f * (-2.5 + 1.5 * f), w2 = f * (.5 + f * (2. - 1.5 * f)), w3 = f * f * (-.5 + .5 * f), w12 = w1 + w2;
        vec2 a = (c - 1.) / 256., b = (c + w2 / w12) / 256., e = (c + 2.) / 256.;
        vec4 s = vec4(0.);
        s += vec4(textureLod(map, vec2(b.x, a.y), 0.).rgb, 1.) * w12.x * w0.y; s += vec4(textureLod(map, vec2(a.x, b.y), 0.).rgb, 1.) * w0.x * w12.y;
        s += vec4(textureLod(map, b, 0.).rgb, 1.) * w12.x * w12.y; s += vec4(textureLod(map, vec2(e.x, b.y), 0.).rgb, 1.) * w3.x * w12.y; s += vec4(textureLod(map, vec2(b.x, e.y), 0.).rgb, 1.) * w12.x * w3.y;
        return s.rgb / s.a; }
      void main(){
        vec2 w = fwidth(v) * 256.; float m = max(w.x, w.y);
        vec3 c = texture2D(map, v, -.5).rgb; if (m < 1.) c = mix(c, sharp(v), smoothstep(1., .85, m));
        c = clamp(c, 0., 1.); float l = dot(c, vec3(.3, .59, .11)); c = clamp(mix(vec3(l), c, 1.14), 0., 1.);
        c = mix(c, c * c * (3. - 2. * c), .16); c = pow(c, vec3(.95));
        gl_FragColor = vec4(mix(c, haze, .92 * smoothstep(500., 3200., d)), alpha); }`
  });
  const tiles = new Map(), queue = new Map(); let busy = 0, epoch = 0, meshes = 0; const abort = new AbortController();
  async function picture(z, x, y) {
    const r = await fetch(TILE(z, x, y), { signal: abort.signal, referrerPolicy: 'no-referrer' });
    if (r.status === 404) return null;
    if (!r.ok) throw Error('tile ' + r.status);
    const b = await r.blob(); stat.loaded++; stat.lastOk = performance.now(); return b;
  }
  function node(z, x, y) {
    const key = z + '/' + x + '/' + y; let n = tiles.get(key);
    if (!n) {
      const x0 = X(x2lon(x, z)), x1 = X(x2lon(x + 1, z)), z0 = Z(y2lat(y, z)), z1 = Z(y2lat(y + 1, z)); let lo = 1e9, hi = -1e9;
      for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) { const h = groundXZ(x0 + (x1 - x0) * i / 4, z0 + (z1 - z0) * j / 4); lo = Math.min(lo, h); hi = Math.max(hi, h); }
      n = { key, z, x, y, x0, x1, z0, z1, size: x1 - x0, box: new THREE.Box3(new THREE.Vector3(x0, lo - 1, z0), new THREE.Vector3(x1, hi + 1, z1)), state: 0, mesh: null, used: 0, retry: 0, fails: 0, rank: 0, alpha: 0 }; tiles.set(key, n);
    }
    return n;
  }
  function shape(n) {                 // a small grid that follows the ground
    const g = new THREE.BufferGeometry(), s = n.z >= 19 ? 8 : 16, w = s + 1, pos = new Float32Array(w * w * 3), uv = new Float32Array(w * w * 2), idx = [];
    for (let j = 0, k = 0; j < w; j++) for (let i = 0; i < w; i++, k++) {
      const u = i / s, v = j / s, px = n.x0 + (n.x1 - n.x0) * u, pz = n.z0 + (n.z1 - n.z0) * v;
      pos[k * 3] = px; pos[k * 3 + 1] = groundXZ(px, pz); pos[k * 3 + 2] = pz; uv[k * 2] = u; uv[k * 2 + 1] = v;
      if (i < s && j < s) idx.push(k, k + w, k + 1, k + 1, k + w, k + w + 1);
    }
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); g.setIndex(idx); return g;
  }
  function pump() {
    if (dead || busy >= 16 || !queue.size) return;
    for (const n of [...queue.values()].sort((a, b) => a.rank - b.rank).slice(0, 16 - busy)) {
      queue.delete(n.key); const e = epoch; busy++; n.state = 1;
      picture(n.z, n.x, n.y).then(b => b && createImageBitmap(b)).then(img => {
        if (dead || e !== epoch || tiles.get(n.key) !== n) { img && img.close(); return; }
        if (!img) { n.state = 3; dirty = true; return; }                         // no photo this sharp here: the bigger one stays
        const t = new THREE.Texture(img); t.flipY = false; t.anisotropy = maxAniso; t.needsUpdate = true; t.onUpdate = () => { img.close(); t.onUpdate = null; };
        const m = tileMat.clone(); m.uniforms.map.value = t; renderer.initTexture(t);   // to the graphics card now, so the unpacked picture is freed at once
        n.mesh = new THREE.Mesh(shape(n), m); n.mesh.renderOrder = n.z; n.mesh.visible = false; n.mesh.frustumCulled = false; n.mesh.matrixAutoUpdate = false;
        scene.add(n.mesh); meshes++; n.state = 2; n.alpha = stat.loaded < 3 ? 1 : 0; dirty = true;
      }).catch(() => {
        if (dead) return; n.state = 0; n.retry = performance.now() + 3000; const up = tiles.get([n.z - 1, n.x >> 1, n.y >> 1].join('/'));
        if (n.z > 17 && navigator.onLine && up && up.state === 2) { if (++n.fails > 1) { n.state = 3; dirty = true; } } else { stat.failed++; stat.lastFail = performance.now(); }
      }).finally(() => { busy--; if (e === epoch) pump(); });
    }
  }
  function drop(n) { if (n.mesh) { scene.remove(n.mesh); n.mesh.geometry.dispose(); n.mesh.material.uniforms.map.value.dispose(); n.mesh.material.dispose(); n.mesh = null; meshes--; } tiles.delete(n.key); }
  const fr = new THREE.Frustum(), frNext = new THREE.Frustum(), m4 = new THREE.Matrix4(), box = new THREE.Box3(), shown = new Set(); let next = new Set(), asking = false;
  function visit(n, inView, t) {                                   // true = this patch is fully covered by finished pictures
    n.used = t; const far = Math.max(1, n.box.distanceToPoint(camera.position));
    if (asking && n.state === 0 && t > n.retry) { n.rank = (inView ? 0 : 1e6) + n.z * 1e4 + far; queue.set(n.key, n); }
    let full = false;
    if (n.z < MAX_Z && n.state !== 3 && n.size / 256 > far * pix * 1.05) {
      full = true;
      for (let q = 0; q < 4; q++) {
        const c = node(n.z + 1, n.x * 2 + (q & 1), n.y * 2 + (q >> 1)), see = inView && fr.intersectsBox(c.box);
        if (see) { if (!visit(c, true, t)) full = false; } else { box.copy(c.box).expandByScalar(span * 0.12); if (frNext.intersectsBox(box)) visit(c, false, t); }
      }
    }
    if (!inView || full) return true;
    if (!n.mesh) return false;
    next.add(n); return n.alpha >= 1;
  }
  let lastAsk = 0;
  function tileTick(t, dt) {
    asking = t - lastAsk > 100; if (asking) { lastAsk = t; queue.clear(); }
    m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse); fr.setFromProjectionMatrix(m4);
    const lead = clamp(cur.v, -4, 12) * 3; m4.multiply(new THREE.Matrix4().makeTranslation(-Math.sin(cur.h * D) * lead, 0, Math.cos(cur.h * D) * lead)); frNext.setFromProjectionMatrix(m4);   // where the view will be in 3 seconds
    const p = LL(cur.x, cur.z), cx = Math.floor(lon2x(p.lon, ROOT_Z)), cy = Math.floor(lat2y(p.lat, ROOT_Z)); next.clear();
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const n = node(ROOT_Z, cx + i, cy + j); if (fr.intersectsBox(n.box)) visit(n, true, t); }
    for (const n of shown) if (!next.has(n)) { if (n.mesh) n.mesh.visible = false; dirty = true; }
    for (const n of next) {
      if (!shown.has(n)) { n.mesh.visible = true; dirty = true; }
      if (n.alpha < 1) { n.alpha = Math.min(1, n.alpha + dt / 0.3); dirty = true; } n.mesh.material.uniforms.alpha.value = n.alpha;
    }
    shown.clear(); for (const n of next) shown.add(n);
    if (asking) {
      pump(); let fine = 0; const q = tiles.get([MAX_Z, Math.floor(lon2x(p.lon, MAX_Z)), Math.floor(lat2y(p.lat, MAX_Z))].join('/')), r = tiles.get([19, Math.floor(lon2x(p.lon, 19)), Math.floor(lat2y(p.lat, 19))].join('/')), s = tiles.get([18, Math.floor(lon2x(p.lon, 18)), Math.floor(lat2y(p.lat, 18))].join('/'));
      if (s && s.state === 3) fine = s.size / 128; else if (r && r.state === 3) fine = r.size / 128; else if (q && q.state === 3) fine = q.size / 128;
      texel = fine;                                                // how coarse the best photo here is, when it isn't the sharpest kind
      if (tiles.size > 380) for (const n of [...tiles.values()].filter(n => t - n.used > 1500 && n.state !== 1).sort((a, b) => a.used - b.used).slice(0, tiles.size - 300)) drop(n);
    }
  }
  function clearWorld() { epoch++; for (const n of [...tiles.values()]) drop(n); shown.clear(); next.clear(); queue.clear(); clearLabels(); }
  function setOrigin(lat, lon) { clearWorld(); org = { lat, lon, kx: 111412.84 * Math.cos(lat * D) - 93.5 * Math.cos(3 * lat * D), ky: 111132.92 - 559.82 * Math.cos(2 * lat * D) + 1.175 * Math.cos(4 * lat * D) }; if (!G.on) placeLabels(); if (G.tiles) seat(); G.path.clear(); trailWas = ''; dirty = true; }

  // ---- things drawn on the ground: always over the photo ----
  const flat = o => ({ transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide, ...o });
  const canvasTex = (w, h, draw) => { const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d')); const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = maxAniso; return t; };
  // the truck: a navigation arrow with a white edge and a soft shadow, the same size on screen at any height
  const truck = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial(flat({ map: canvasTex(256, 256, g => {
    const path = new Path2D('M128 34 L198 206 Q203 220 189 214 L134 188 Q128 185 122 188 L67 214 Q53 220 58 206 Z'); g.lineJoin = 'round';
    g.save(); g.shadowColor = 'rgba(0,0,0,.6)'; g.shadowBlur = 20; g.shadowOffsetY = 5; g.strokeStyle = g.fillStyle = '#fff'; g.lineWidth = 21; g.stroke(path); g.fill(path); g.restore();
    g.fillStyle = BLUE; g.fill(path); g.save(); g.clip(path); g.fillStyle = 'rgba(0,30,110,.28)'; g.fillRect(128, 0, 128, 256); g.restore();
  }) }))); truck.renderOrder = 100; truck.matrixAutoUpdate = false; truck.frustumCulled = false; truck.visible = false; scene.add(truck);
  // how sure we are: a faint circle with a thin line
  const disc = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 2.1).rotateX(-Math.PI / 2), new THREE.ShaderMaterial(flat({ uniforms: { a: { value: 1 } }, vertexShader: 'varying vec2 p; void main(){ p = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
    fragmentShader: 'uniform float a; varying vec2 p; void main(){ float r = length(p), w = fwidth(r); float f = smoothstep(1., 1. - w, r), l = 1. - smoothstep(.6 * w, 1.6 * w, abs(r - 1. + w)); gl_FragColor = vec4(mix(vec3(.25, .55, 1.), vec3(.85, .93, 1.), l), a * max(f * .11, l * .6)); }' }))); disc.renderOrder = 60; disc.frustumCulled = false; disc.visible = false; scene.add(disc);

  // ---- where it has been: a thin line that fades out behind ----
  const MAXP = 700, trailGeo = new THREE.BufferGeometry(); for (const [n, s] of [['position', 3], ['side', 2], ['mix2', 2]]) trailGeo.setAttribute(n, new THREE.BufferAttribute(new Float32Array(MAXP * 2 * s), s).setUsage(THREE.DynamicDrawUsage));
  { const idx = new Uint16Array((MAXP - 1) * 6); for (let i = 0; i < MAXP - 1; i++) idx.set([i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3], i * 6); trailGeo.setIndex(new THREE.BufferAttribute(idx, 1)); trailGeo.setDrawRange(0, 0); }
  const trailMesh = new THREE.Mesh(trailGeo, new THREE.ShaderMaterial(flat({ uniforms: { w: { value: 1 } }, vertexShader: 'attribute vec2 side, mix2; uniform float w; varying vec2 q; void main(){ q = mix2; gl_Position = projectionMatrix * modelViewMatrix * vec4(position + vec3(side.x, 0., side.y) * w, 1.); }',
    fragmentShader: 'varying vec2 q; void main(){ float e = abs(q.x), a = 1. - smoothstep(.75, 1., e); gl_FragColor = vec4(mix(vec3(.12, .48, 1.), vec3(1.), smoothstep(.42, .6, e)), a * q.y); }' }))); trailMesh.frustumCulled = false; trailMesh.renderOrder = 70; scene.add(trailMesh);
  let trailPts = [], trailWas = '';
  function drawTrail() {
    const last = trailPts[trailPts.length - 1], key = trailPts.length + '|' + cur.x.toFixed(2) + ',' + cur.z.toFixed(2) + (last ? last.lat ?? last[1] : ''); if (key === trailWas) return; trailWas = key; dirty = true;
    const pts = [[cur.x, cur.z]]; let run = 0;                      // from the truck backwards
    for (let i = trailPts.length - 1; i >= 0 && pts.length < MAXP && run < 260; i--) { const q = trailPts[i], x = X(q.lon ?? q[0]), z = Z(q.lat ?? q[1]), l = pts[pts.length - 1], s = Math.hypot(x - l[0], z - l[1]); if (pts.length === 1 ? s < 1.2 && i > trailPts.length - 6 : s < 0.4) continue; run += s; pts.push([x, z, run]); }
    const a = trailGeo.attributes, total = Math.max(60, run); let n = 0;
    for (let i = 0; i < pts.length; i++) { const p = pts[i], b = pts[Math.max(0, i - 2)], c = pts[Math.min(pts.length - 1, i + 2)], dx = c[0] - b[0], dz = c[1] - b[1], d = Math.hypot(dx, dz) || 1, y = surf(p[0], p[1]), f = 0.95 * Math.pow(1 - clamp((p[2] || 0) / total, 0, 1), 0.8);
      for (const s of [1, -1]) { a.position.setXYZ(n, p[0], y, p[1]); a.side.setXY(n, -dz / d * s, dx / d * s); a.mix2.setXY(n++, s, f); } }
    for (const k in a) a[k].needsUpdate = true; trailGeo.setDrawRange(0, Math.max(0, pts.length - 1) * 6);
  }

  // ---- street names, lying along the street ----
  let spots = [], names = new Map(), labels = [], lastLabels = 0;
  function clearLabels() { for (const l of labels) { scene.remove(l.s); l.s.material.dispose(); } labels = []; spots = []; for (const n of names.values()) n.tex.dispose(); names = new Map(); }
  function placeLabels() {                                         // fixed places every 60 m on the straighter bits
    const e = world && world.elev; if (!e || !world.roads) return;
    for (const r of world.roads) {
      const p = r.p.map(q => [X(e.lon0 + q[0] / 1e7), Z(e.lat0 + q[1] / 1e7)]), at = [0]; for (let i = 1; i < p.length; i++) at.push(at[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
      const len = at[at.length - 1], on = d => { d = clamp(d, 0, len); let i = 1; while (i < p.length - 1 && at[i] < d) i++; const f = (d - at[i - 1]) / (at[i] - at[i - 1] || 1); return [p[i - 1][0] + (p[i][0] - p[i - 1][0]) * f, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * f]; };
      for (let d = Math.min(30, len / 2); d < len - Math.min(20, len / 3); d += 60) { const a = on(d - 14), b = on(d + 14), c = on(d), bend = Math.abs(turnTo(Math.atan2(c[1] - a[1], c[0] - a[0]) / D, Math.atan2(b[1] - c[1], b[0] - c[0]) / D)); if (bend < 14) spots.push({ n: r.n, k: r.k, x: c[0], z: c[1], dx: b[0] - a[0], dz: b[1] - a[1], y: groundXZ(c[0], c[1]) }); }
    }
  }
  function nameTex(n) {
    let t = names.get(n); if (t) return t;
    const f = `600 34px ${font}`, g0 = document.createElement('canvas').getContext('2d'); g0.font = f; const w = Math.ceil(g0.measureText(n).width) + 24;
    t = { w, tex: canvasTex(w, 56, g => { g.font = f; g.textBaseline = 'middle'; g.textAlign = 'center'; g.lineJoin = 'round'; g.strokeStyle = 'rgba(12,18,24,.78)'; g.lineWidth = 8; g.shadowColor = 'rgba(0,0,0,.6)'; g.shadowBlur = 5; g.strokeText(n, w / 2, 28); g.shadowBlur = 0; g.fillStyle = '#fff'; g.fillText(n, w / 2, 28); }) }; names.set(n, t); return t;
  }
  const v3 = new THREE.Vector3(), scr = (x, y, z) => { v3.set(x, y, z).project(camera); return [(v3.x + 1) / 2 * W, (1 - v3.y) / 2 * H, v3.z]; };
  function labelTick(t, dt) {
    const k = small ? 0.3 : 0.4, tp = scr(cur.x, groundY, cur.z);                      // 34 px letters shown at about 10 or 14 px
    if (t - lastLabels > 200) {
      lastLabels = t; const near = [], has = new Set(labels.filter(l => l.want).map(l => l.p));
      for (const p of spots) { if (Math.abs(p.x - cur.x) + Math.abs(p.z - cur.z) > span * 6) continue; const s = scr(p.x, p.y, p.z), hw = nameTex(p.n).w * k / 2; if (s[2] > 1 || s[0] < hw + 6 || s[0] > W - hw - 6 || s[1] < 20 || s[1] > H - 26) continue;
        const off = Math.hypot(s[0] - tp[0], s[1] - tp[1]); if (off < (small ? 48 : 85) + hw * 0.6) continue; near.push({ p, s, hw, r: off + p.k * 10 - (has.has(p) ? 160 : 0) }); }
      near.sort((a, b) => a.r - b.r); const ok = [];
      for (const q of near) { if (ok.length >= (small ? 3 : 7)) break; if (ok.every(o => { const d = Math.hypot(o.s[0] - q.s[0], o.s[1] - q.s[1]); return d > o.hw + q.hw + 24 && (o.p.n !== q.p.n || d > Math.max(W * 0.45, 260)); })) ok.push(q); }
      const want = new Set(ok.map(o => o.p)); for (const l of labels) l.want = want.has(l.p);
      for (const p of want) if (!labels.some(l => l.p === p)) { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: nameTex(p.n).tex, transparent: true, opacity: 0, depthTest: false, depthWrite: false })); s.position.set(p.x, p.y, p.z); s.renderOrder = 80; s.frustumCulled = false; scene.add(s); labels.push({ p, s, want: true, a: 0, flip: 0 }); }
    }
    for (const l of [...labels]) {
      const to = l.want ? 0.95 : 0; if (l.a !== to) { l.a = to > l.a ? Math.min(to, l.a + dt / 0.35) : Math.max(to, l.a - dt / 0.25); dirty = true; } l.s.material.opacity = l.a;
      if (!l.want && l.a <= 0) { scene.remove(l.s); l.s.material.dispose(); labels.splice(labels.indexOf(l), 1); continue; }
      const c = scr(l.p.x, l.p.y, l.p.z), d = camera.position.distanceTo(l.s.position), b = scr(l.p.x + l.p.dx * 0.3, l.p.y, l.p.z + l.p.dz * 0.3); let a = Math.atan2(c[1] - b[1], b[0] - c[0]);
      if (!l.flip) l.flip = Math.cos(a) < 0 ? -1 : 1; else if (Math.cos(a) * l.flip < -0.2) l.flip = -l.flip;           // never upside down, and no flicker when straight up
      if (l.flip < 0) a += Math.PI; l.s.material.rotation = a; const t2 = names.get(l.p.n), px = pix * quality * Math.min(devicePixelRatio || 1, 2) * k * depth(l.s.position); l.s.scale.set(t2.w * px, 56 * px, 1);
    }
  }
  const fwd = new THREE.Vector3(), depth = p => v3.copy(p).sub(camera.position).dot(fwd);      // straight-ahead distance, which is what sets the size on screen

  // ---- drawing ----
  let small = false, last = 0, slow = 0, calm = 0, legendWas = ''; const camWas = new THREE.Matrix4(), look = new THREE.Vector3(), up = new THREE.Vector3(), side = new THREE.Vector3(), nose = new THREE.Vector3();
  function resize() {
    const w = container.clientWidth, h = container.clientHeight; if (!w || !h) return;
    W = w; H = h; small = w < innerWidth * 0.5; renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2) * quality); renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); dirty = true; span = 0;
    creditWas = ''; showCredit(); tune(); legend.style.display = 'flex'; scaleBox.style.display = small ? 'none' : 'block'; legend.style.left = small ? '6px' : '14px'; legend.style.bottom = small ? '18px' : '14px'; legend.firstChild.setAttribute('width', small ? 24 : 32); legend.firstChild.setAttribute('height', small ? 24 : 32); legendWas = '';
  }
  function frame(t) {
    raf = requestAnimationFrame(frame);
    const gap = t - last; if (gap < (small ? 29 : 12)) return; last = t;   // 60 a second is plenty, 30 for the small map beside the video
    const dt = Math.min(gap / 1000, 0.1); if (!pose) return;
    const t0 = performance.now();
    if (gap < 200) stat.avg += (gap - (small ? 16.7 : 0) - stat.avg) * 0.05;
    // adapt: slow frames lower the sharpness, a long calm stretch brings it back
    if (stat.avg > 21) { if (++slow > 45 && quality > 0.5) { quality = Math.max(0.5, quality - 0.15); slow = 0; calm = 0; stat.avg = 16.7; resize(); } } else { slow = 0; if (stat.avg < 17.6 && quality < 1 && ++calm > 900) { quality = Math.min(1, quality + 0.15); calm = 0; resize(); } }

    if (Math.hypot(X(pose.lon), Z(pose.lat)) > (G.on ? 2500 : 15000)) { const c = cur && LL(cur.x, cur.z); setOrigin(pose.lat, pose.lon); if (c) { cur.x = X(c.lon); cur.z = Z(c.lat); if (Math.hypot(cur.x, cur.z) > 5000) cur = null; } }
    const tx = X(pose.lon), tz = Z(pose.lat);
    if (!cur || Math.hypot(tx - cur.x, tz - cur.z) > 30) { const first = !cur, near = cur && Math.hypot(tx - cur.x, tz - cur.z) < 1500; cur = { x: tx, z: tz, h: pose.heading, acc: pose.acc, v: pose.speed }; if (first) camH = view === 'high' ? 0 : cur.h; if (!G.on) groundY = groundXZ(tx, tz); else if (near) { G.lastY = null; G.path.clear(); groundY = surf(tx, tz); } else { G.still = false; G.lastY = null; G.hit = false; G.on = false; G.offs = []; G.since = t; G.tiles.group.visible = false; scene.fog = null; placeLabels(); groundY = groundXZ(tx, tz); creditWas = ''; showCredit(); } hand.x = hand.z = 0; }
    const k = ease(dt, 0.09); cur.x += (tx - cur.x) * k; cur.z += (tz - cur.z) * k; cur.h += turnTo(cur.h, pose.heading) * k; cur.v += (pose.speed - cur.v) * ease(dt, 1.2); cur.acc += (pose.acc - cur.acc) * ease(dt, 0.6);
    const v = (G.on ? VIEWS_3D : VIEWS)[view], e = ease(dt, 0.4); for (const q in cam) cam[q] += (v[q] - cam[q]) * e;
    camH += turnTo(camH, view === 'high' ? 0 : cur.h) * ease(dt, view === 'high' ? 0.4 : 0.75);
    if (!hand.on && !stopPick && t > hand.until) { const r = ease(dt, 0.7); for (const q of ['x', 'z', 'yaw', 'tilt']) { hand[q] -= hand[q] * r; if (Math.abs(hand[q]) < 0.005) hand[q] = 0; } }
    zoom += (zoomTo - zoom) * ease(dt, 0.12); if (Math.abs(zoom - zoomTo) < 1e-4) zoom = zoomTo;

    // how much ground to show: close enough to see cars, never closer than the photo is sharp, wider when fast
    const want = Math.max(clamp(H * 0.1, 78, 140), H * texel * 0.62) * (1 + 0.035 * clamp(Math.abs(cur.v), 0, 14)); span = span ? span + (want - span) * ease(dt, 0.9) : want;
    const s = span * cam.wide * zoom, pitch = clamp(cam.pitch + hand.tilt + (cam.pitch < 80 ? G.tilt : 0), 24, 90) * D, yaw = (camH + hand.yaw) * D, fx = Math.sin(yaw), fz = -Math.cos(yaw), sp = Math.sin(pitch), cp = Math.cos(pitch);
    if (Math.abs(camera.fov - cam.fov) > 0.01) { camera.fov = cam.fov; camera.updateProjectionMatrix(); }
    const tan = Math.tan(camera.fov * D / 2); dist = s / 2 / tan; pix = 2 * tan / (H * quality * Math.min(devicePixelRatio || 1, 2));
    groundY += (surf(cur.x, cur.z) - groundY) * ease(dt, 0.3);
    const ahead = cam.low * s / 2 / sp; look.set(cur.x + fx * ahead + hand.x, groundY, cur.z + fz * ahead + hand.z);
    camera.position.set(look.x - fx * dist * cp, groundY + dist * sp, look.z - fz * dist * cp); if (!G.on) camera.position.y = Math.max(camera.position.y, groundXZ(camera.position.x, camera.position.z) + 12);
    camera.up.set(fx * sp, cp, fz * sp); camera.lookAt(look); camera.near = dist * 0.05; camera.far = dist + 9000; camera.updateProjectionMatrix(); camera.updateMatrixWorld(); camera.getWorldDirection(fwd);

    // the arrow lies on the ground but leans a little to the camera, so it stays easy to read
    const gy = surf(cur.x, cur.z); truck.position.set(cur.x, gy, cur.z); const size = (small ? 62 : 92) * pix * quality * Math.min(devicePixelRatio || 1, 2) * depth(truck.position);
    up.copy(camera.position).sub(truck.position).normalize().multiplyScalar(0.8); up.y += 0.6; up.normalize(); nose.set(Math.sin(cur.h * D), 0, -Math.cos(cur.h * D)); nose.addScaledVector(up, -nose.dot(up)).normalize(); side.crossVectors(nose, up);
    truck.matrix.makeBasis(side, nose, up).scale(v3.set(size, size, size)).setPosition(cur.x, gy, cur.z); truck.matrixWorldNeedsUpdate = true; const vis = pose.source !== 'none'; if (vis !== truck.visible) { truck.visible = vis; dirty = true; }
    const r = cur.acc, da = vis ? clamp((r - size * 0.4) / (size * 0.25), 0, 1) : 0; disc.visible = da > 0; disc.material.uniforms.a.value = da; disc.position.set(cur.x, gy, cur.z); disc.scale.setScalar(Math.max(r, 0.01));
    trailMesh.material.uniforms.w.value = size * (small ? 0.045 : 0.04);
    if (G.on) texel = 0; else { tileTick(t, dt); labelTick(t, dt); } googleTick(t, dt); drawTrail();
    const key = cur.h.toFixed(1) + r.toFixed(1) + cur.x.toFixed(2) + cur.z.toFixed(2); if (key !== keyWas) { keyWas = key; dirty = true; }
    if (dirty || !camWas.equals(camera.matrixWorld)) {                                 // nothing moved = nothing drawn
      camWas.copy(camera.matrixWorld); dirty = false; renderer.render(scene, camera); stat.frames++;
      const mpp = s / H; let ft = 1000; for (const f of [20, 50, 100, 200, 500, 1000]) if (f * 0.3048 / mpp > 55) { ft = f; break; }
      const lk = Math.round(-yaw / D) + '|' + ft + '|' + Math.round(ft * 0.3048 / mpp); if (lk !== legendWas) { legendWas = lk; needle.setAttribute('transform', `rotate(${(-yaw / D).toFixed(1)})`); scaleText.textContent = ft + ' ft'; scaleBar.style.width = Math.round(ft * 0.3048 / mpp) + 'px'; }
    }
    stat.cpu += (performance.now() - t0 - stat.cpu) * 0.05;
    const down = G.on ? G.bad > 6 && G.badAt > G.okAt && !navigator.onLine : stat.lastFail > stat.lastOk && stat.failed > 2;
    say(down ? 'No map pictures right now. Check the internet. The position still works.' : pose.source === 'none' ? 'Waiting for a position.' : t < toastEnd && toast ? toast : null); note.style.top = down || t < toastEnd ? '16%' : '50%';
  }
  let keyWas = '';
  function run() { cancelAnimationFrame(raf); raf = 0; if (visible && !dead) { last = performance.now(); stat.avg = 16.7; slow = 0; dirty = true; raf = requestAnimationFrame(frame); } }

  // ---- mouse: wheel zooms, drag moves, right-drag turns and tilts. It glides back to the truck by itself. Never takes the keyboard. ----
  let grab = null, moved = false;
  const down = ev => { if (ev.button > 2) return; ev.preventDefault(); grab = { x: ev.clientX, y: ev.clientY, turn: ev.button === 2 || ev.ctrlKey || ev.shiftKey, far: 0 }; moved = false; try { canvas.setPointerCapture(ev.pointerId); } catch {} };
  const move = ev => {
    if (!grab) return; const dx = ev.clientX - grab.x, dy = ev.clientY - grab.y; grab.far += Math.abs(dx) + Math.abs(dy); grab.x = ev.clientX; grab.y = ev.clientY; if (grab.far < 5) return; moved = true; hand.on = true; if (!stopPick) canvas.style.cursor = 'grabbing';
    if (grab.turn) { hand.yaw += dx * 0.3; hand.tilt = clamp(hand.tilt - dy * 0.2, 24 - cam.pitch, 90 - cam.pitch); return; }
    const m = span * cam.wide * zoom / H, yaw = (camH + hand.yaw) * D, a = -dx * m, b = dy * m / Math.sin(clamp(cam.pitch + hand.tilt, 24, 90) * D); hand.x += Math.cos(yaw) * a + Math.sin(yaw) * b; hand.z += Math.sin(yaw) * a - Math.cos(yaw) * b; const l = Math.hypot(hand.x, hand.z); if (l > 1500) { hand.x *= 1500 / l; hand.z *= 1500 / l; }
  };
  const drop1 = () => { if (!grab) return; grab = null; hand.on = false; hand.until = performance.now() + 3000; if (!stopPick) canvas.style.cursor = ''; };
  const wheel = ev => { ev.preventDefault(); zoomTo = clamp(zoomTo * Math.exp(clamp(ev.deltaY * (ev.deltaMode ? 30 : 1), -240, 240) * 0.0014), 0.4, 9); };
  const stopFocus = ev => ev.preventDefault(), reset = () => { zoomTo = 1; hand.until = 0; };
  canvas.addEventListener('pointerdown', down); canvas.addEventListener('pointermove', move); canvas.addEventListener('pointerup', drop1); canvas.addEventListener('pointercancel', drop1); canvas.addEventListener('lostpointercapture', drop1);
  canvas.addEventListener('wheel', wheel, { passive: false }); canvas.addEventListener('mousedown', stopFocus); canvas.addEventListener('contextmenu', stopFocus); canvas.addEventListener('dblclick', reset);

  // ---- what the page uses ----
  function setPose(p) {
    if (dead || !p || !isFinite(p.lat) || !isFinite(p.lon) || p.lat === null || p.lon === null) return;
    if (!org) setOrigin(p.lat, p.lon);
    pose = { lat: +p.lat, lon: +p.lon, heading: isFinite(p.heading) ? +p.heading : pose ? pose.heading : 0, speed: isFinite(p.speed) ? +p.speed : 0, acc: isFinite(p.acc) ? Math.max(0, +p.acc) : 0, source: p.source || '' };
  }
  let stopPick = null;
  function pick(fn) {                 // the next click on the map gives fn({lat, lon}). Returns a function that cancels it. Dragging only moves the map.
    if (stopPick) stopPick();
    const click = ev => {
      if (!org || !cur || moved) return; const b = canvas.getBoundingClientRect(); ray.setFromCamera(new THREE.Vector2((ev.clientX - b.left) / b.width * 2 - 1, 1 - (ev.clientY - b.top) / b.height * 2), camera);
      const o = ray.ray.origin, d = ray.ray.direction; if (d.y > -0.02) return; let y = groundY, x = 0, z = 0; for (let i = 0; i < 12; i++) { const l = (y - o.y) / d.y; x = o.x + d.x * l; z = o.z + d.z * l; y += (surf(x, z) - y) * 0.8; }
      if (G.on) { const h = shoot(o, d); if (h) { x = h.point.x; z = h.point.z; } }
      stopPick(); fn(LL(x, z));
    };
    canvas.addEventListener('click', click); canvas.style.cursor = 'crosshair';
    return stopPick = () => { canvas.removeEventListener('click', click); canvas.style.cursor = ''; stopPick = null; };
  }
  const watch = new ResizeObserver(resize); watch.observe(container);
  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); cancelAnimationFrame(raf); say('The map stopped for a moment.'); });
  canvas.addEventListener('webglcontextrestored', () => { if (org) setOrigin(org.lat, org.lon); cur = null; noteText = ''; run(); });

  // ---- Google's 3D tiles ----
  const ION_ASSET = 2275207; let toast = '', toastEnd = 0;
  const G = { T: null, tiles: null, draco: null, on: false, sessions: 0, tries: 0, y: 0, hit: false, off: null, offs: [], path: new Map(), lastY: null, jump: 0, sense: 0, since: 0, born: 0, bad: 0, badAt: 0, okAt: 0, healAt: 0, why: '', credits: 0, key: null, timer: 0, blocked: 0, tilt: 0 };
  const gcam = new THREE.PerspectiveCamera(), ray = new THREE.Raycaster(), rayO = new THREE.Vector3(), rayD = new THREE.Vector3(); ray.firstHitOnly = true; const gfog = new THREE.Fog(HAZE, 900, 7000);
  const shoot = (o, d) => { ray.set(o, d); ray.far = 20000; const h = ray.intersectObject(G.tiles.group, true)[0]; return h || null; };
  const under = (x, z, top) => { const h = shoot(rayO.set(x, top, z), rayD.set(0, -1, 0)); return h ? h.point.y : null; };
  const inArea = (x, z) => { const e = world && world.elev; if (!e) return false; const p = LL(x, z); return p.lon > e.lon0 && p.lon < e.lon0 + e.dx * e.nx && p.lat < e.lat0 && p.lat > e.lat0 - e.dy * e.ny; };
  // Height of the drawn ground. In the prepared area: the real bare-earth heights, shifted to match Google's, so trees, cars
  // and roofs can't lift the truck. Elsewhere: the lowest thing nearby, and sudden steps up are taken for a tree or a roof.
  function surf(x, z) {
    if (!G.on) return groundXZ(x, z);
    if (G.off !== null && inArea(x, z)) return groundXZ(x, z) + G.off;
    const q = G.path.get(Math.round(x / 3) + ',' + Math.round(z / 3)); return q !== undefined ? q : G.y;
  }
  function feel(t, dt) {
    if (t - G.sense > (G.on ? 160 : 250)) {
      G.sense = t; const hs = []; for (let i = 0; i < 9; i++) { const a = i * 0.7854, d = i ? 3 : 0, h = under(cur.x + Math.cos(a) * d, cur.z + Math.sin(a) * d, G.hit ? G.y + 400 : 9000); if (h !== null) hs.push(h); }
      if (hs.length) {
        hs.sort((a, b) => a - b); const m = hs[Math.floor(hs.length * 0.25)];
        if (!G.on) { G.still = G.hit && m > -500 && Math.abs(m - G.y) < 1.5; G.y = G.lastY = m; G.hit = true; G.offs = [m - groundXZ(cur.x, cur.z)]; G.off = G.offs[0]; }
        else if (inArea(cur.x, cur.z)) { G.offs.push(m - groundXZ(cur.x, cur.z)); if (G.offs.length > 90) G.offs.shift(); const o = [...G.offs].sort((a, b) => a - b); G.want = o[Math.floor(o.length * 0.3)]; G.lastY = m; }
        else if (G.lastY === null) { G.lastY = G.y = m; G.jump = 0; } else { const step = m - G.lastY; if (step > 1.2 && G.jump < 40) G.jump++; else { G.lastY = m; G.jump = 0; } }
      }
      if (G.on) { const top = rayO.copy(camera.position); top.y = groundY + dist * Math.sin(cam.pitch * D); const yaw = camH * D, a = cam.low * span * cam.wide * zoom / 2 / Math.sin(cam.pitch * D) - dist * Math.cos(cam.pitch * D); top.x = cur.x + Math.sin(yaw) * a; top.z = cur.z - Math.cos(yaw) * a;
        rayD.set(cur.x, G.y + 1, cur.z).sub(top); const far = rayD.length(), h = shoot(top, rayD.normalize()); G.blocked = h && h.distance < far - 5 ? 1 : 0; }
    }
    if (G.on) {
      if (G.off !== null && G.want !== undefined) G.off += (G.want - G.off) * ease(dt, 0.8);
      const inA = inArea(cur.x, cur.z), to = inA ? groundXZ(cur.x, cur.z) + G.off : G.lastY ?? G.y; G.y = inA ? to : G.y + (to - G.y) * ease(dt, 0.35);
      if (!inA) { G.path.set(Math.round(cur.x / 3) + ',' + Math.round(cur.z / 3), G.y); if (G.path.size > 900) G.path.delete(G.path.keys().next().value); }
    }
    G.tilt += (G.blocked * 20 - G.tilt) * ease(dt, G.blocked ? 0.9 : 2.2);
  }
  function seat() {                   // puts Google's globe so that this map's 0,0 is at the origin, x east, y up, z south
    const m = new THREE.Matrix4(); G.T.WGS84_ELLIPSOID.getEastNorthUpFrame(org.lat * D, org.lon * D, 0, m); m.invert().premultiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
    const g = G.tiles.group; m.decompose(g.position, g.quaternion, g.scale); g.updateMatrixWorld(true);
  }
  function tune() { if (!G.tiles) return; G.tiles.errorTarget = small ? 18 : 10; G.tiles.downloadQueue.maxJobs = small ? 6 : 14; G.tiles.parseQueue.maxJobs = small ? 1 : 3; const c = G.tiles.lruCache; c.maxBytesSize = (small ? 260 : 420) * 2 ** 20; c.minBytesSize = (small ? 180 : 300) * 2 ** 20; }
  const queues = on => { if (!G.tiles) return; for (const q of [G.tiles.downloadQueue, G.tiles.parseQueue, G.tiles.processNodeQueue]) { if (!q) continue; q.autoUpdate = on; if (on) q.scheduleJobRun(); } };
  function endGoogle(why, retry) {
    if (G.tiles) { scene.remove(G.tiles.group); try { G.tiles.dispose(); } catch {} G.tiles = null; } if (G.draco) { G.draco.dispose(); G.draco = null; }
    const was = G.on; G.on = false; G.hit = false; G.off = null; G.want = undefined; G.offs = []; G.path.clear(); G.tilt = G.blocked = 0; G.why = why; scene.fog = null;
    if (was && org) { placeLabels(); groundY = cur ? groundXZ(cur.x, cur.z) : 0; } resize();
    if (why && !dead) { toast = why === 'empty' ? 'Google has no 3D here. This is the photo map.' : 'Google\'s 3D map isn\'t available right now. This is the photo map.'; toastEnd = performance.now() + 7000; }
    if (retry && G.tries < 4 && !dead) { clearTimeout(G.timer); G.timer = setTimeout(startGoogle, [0, 45e3, 180e3, 900e3][G.tries]); }     // only a lost connection is tried again, and slowly
  }
  async function startGoogle() {
    if (dead || G.tiles || !G.key) return; G.tries++;
    try { G.T = G.T || await import('./vendor/tiles3d.min.js'); } catch { return endGoogle('library', false); }
    if (dead) return; const T = G.T, tiles = G.tiles = new T.TilesRenderer(); let code = 0;
    tiles.registerPlugin(new T.CesiumIonAuthPlugin({ apiToken: G.key, assetId: ION_ASSET, autoRefreshToken: false }));
    G.draco = new T.DRACOLoader(); G.draco.setDecoderPath(new URL('./vendor/draco/', import.meta.url).href); G.draco.setWorkerLimit(2);
    tiles.registerPlugin(new T.GLTFExtensionsPlugin({ dracoLoader: G.draco, autoDispose: false })); tiles.registerPlugin(new T.TilesFadePlugin({ fadeDuration: 260, maximumFadeOutTiles: 60 }));
    tiles.fetchOptions = { cache: 'no-store', referrerPolicy: 'strict-origin-when-cross-origin' };                         // Google's rules: pictures aren't kept on disk
    tiles.addEventListener('load-root-tileset', e => { if (G.tiles !== tiles || !e.tileset) return; G.sessions++; G.born = G.okAt = performance.now(); G.bad = 0; });
    tiles.addEventListener('needs-update', () => { dirty = true; }); tiles.addEventListener('tile-visibility-change', () => { dirty = true; });
    tiles.addEventListener('load-model', e => { G.okAt = performance.now(); G.bad = 0; dirty = true; e.scene.traverse(o => { if (o.material && o.material.map) o.material.map.anisotropy = 8; }); });
    tiles.addEventListener('load-error', e => {
      if (G.tiles !== tiles || dead) return; G.bad++; G.badAt = performance.now(); const m = String(e.error && e.error.message || ''); code = +(m.match(/\b(4\d\d|5\d\d)\b/) || [])[1] || 0;
      if (!tiles.root) { const net = /fetch|network/i.test(m) && !(code >= 400 && code < 500); setTimeout(() => G.tiles === tiles && endGoogle(net ? 'network' : 'refused', net), 0); }
      else if (G.bad > 14 && G.badAt - G.okAt > 6000 && code >= 400 && code < 500) { const old = G.badAt - G.born > 40 * 60e3; setTimeout(() => { if (G.tiles !== tiles) return; endGoogle(old ? '' : 'refused', false); if (old) { G.tries = 0; startGoogle(); } }, 0); }   // a session ends after some hours: open one new one
    });
    tiles.group.visible = false; scene.add(tiles.group); tiles.setCamera(gcam); G.since = performance.now(); tune(); if (org) seat();
  }
  function googleTick(t, dt) {
    const tiles = G.tiles; if (!tiles) return;
    gcam.copy(camera, false); if (!G.on) gcam.position.y += (G.hit && G.y > -500 ? G.y : 0) - groundY; gcam.updateMatrixWorld(true); const pr = renderer.getPixelRatio(); tiles.setResolution(gcam, W * pr, H * pr); tiles.update();
    if (!tiles.root) return; feel(t, dt);
    if (G.bad && t - G.healAt > 20000 && navigator.onLine) { G.healAt = t; tiles.resetFailedTiles(); }
    if (!G.on && G.hit && t - G.since > 600) {
      const full = tiles.loadProgress; if (G.still && (full >= 0.97 || (t - G.since > 9000 && full > 0.6))) {
        let fine = 1e9; for (const q of tiles.visibleTiles) fine = Math.min(fine, q.geometricError); G.fine = fine;
        if (fine > 24 && full >= 0.97) return endGoogle('empty', false);                                                 // only a rough shape here: the photo is sharper
        G.on = true; tiles.group.visible = true; scene.fog = gfog; for (const n of [...tiles_()]) drop(n); shown.clear(); next.clear(); queue.clear(); epoch++; clearLabels(); groundY = G.y; trailWas = ''; toast = ''; resize(); dirty = true;
      }
    }
    if (G.on && t - G.credits > 700) { G.credits = t; showCredit(); }
  }
  const tiles_ = () => tiles.values();
  let creditWas = '';
  function showCredit() {
    let k;
    if (G.on) { const a = G.tiles.getAttributions().filter(q => q.type === 'string').map(q => q.value).join('; ').replace(/;\s*/g, ' · '); k = 'g' + small + a; if (k === creditWas) return;
      credit.textContent = ''; credit.style.whiteSpace = 'normal'; credit.style.textAlign = 'right'; const h = small ? 11 : 16;
      for (const [f, n] of [['google-credit.png', 'Google'], ['ion-credit.png', 'Cesium ion']]) { const i = new Image(); i.alt = n; i.src = new URL('./vendor/' + f, import.meta.url).href; i.style.cssText = 'height:' + h + 'px;vertical-align:middle;margin-right:7px'; credit.append(i); }
      credit.append((a ? 'Map data: ' + a + ' · ' : '') + 'Upgrade for commercial use.'); }
    else { k = 'p' + small; if (k === creditWas) return; credit.style.whiteSpace = 'nowrap'; credit.textContent = W < 520 ? 'Powered by Esri | Esri, Maxar | © OpenStreetMap' : 'Powered by Esri | Photo: Esri, Maxar, Earthstar Geographics, GIS User Community | Street names © OpenStreetMap contributors'; }
    creditWas = k; credit.style.fontSize = W < 520 ? '9px' : '11px';
  }

  const api = {
    setPose, setTrail(p) { trailPts = p || []; }, pick, resize,
    setView(v) { if (VIEWS[v]) { view = v; hand.until = 0; dirty = true; } },
    setVisible(v) { v = !!v; if (v !== visible) { visible = v; if (v) resize(); queues(v); run(); } },
    destroy() {
      if (dead) return; dead = true; clearTimeout(G.timer); cancelAnimationFrame(raf); endGoogle('', false); abort.abort(); watch.disconnect(); if (stopPick) stopPick(); clearWorld();
      scene.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) { o.material.map && o.material.map.dispose(); o.material.dispose(); } }); tileMat.dispose(); renderer.dispose(); renderer.forceContextLoss(); canvas.remove(); note.remove(); credit.remove(); legend.remove();
    },
    info: () => ({ ok: true, map: G.on ? 'google' : 'photo', google: G.key ? { why: G.why, sessions: G.sessions, tries: G.tries, progress: G.tiles ? +G.tiles.loadProgress.toFixed(2) : 0, drawn: G.tiles ? G.tiles.visibleTiles.size : 0, cache_mb: G.tiles ? Math.round((G.tiles.lruCache.cachedBytes || 0) / 2 ** 20) : 0, finest: G.fine, height_shift: G.off, blocked: G.blocked, bad: G.bad } : null, view, visible, fps: Math.round(1000 / (stat.avg + (small ? 16.7 : 0))), frame_ms: +(stat.avg + (small ? 16.7 : 0)).toFixed(1), cpu_ms: +stat.cpu.toFixed(2), frames: stat.frames, quality, zoom, tiles: tiles.size, drawn: shown.size, tiles_loaded: stat.loaded, tiles_failed: stat.failed, loading: busy + queue.size, labels: labels.length, textures: renderer.info.memory.textures, geometries: renderer.info.memory.geometries, home: world && world.home || null, world }),
    _gl: renderer.getContext()
  };
  resize();
  try { world = opts.world && typeof opts.world === 'object' ? opts.world : await (await fetch(opts.world || '/world.json')).json(); if (!world || world.v !== 2) world = null; } catch { world = null; }
  if (dead) return api;
  if (pose || (world && world.home)) { const p = pose || world.home; setOrigin(p.lat, p.lon); if (!pose) setPose({ ...p, acc: 8, source: 'estimate' }); } else say('Waiting for a position.');
  run();
  if (opts.google !== false) fetch('/map-config', { cache: 'no-store' }).then(q => q.ok ? q.json() : null).then(c => { if (c && c.provider === 'ion' && c.key) { G.key = c.key; startGoogle(); } }).catch(() => {});
  return api;
}
