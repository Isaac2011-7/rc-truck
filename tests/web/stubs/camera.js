// Stand-in camera: draws a moving daylight street. window.__cam lets the test set its state.
export function createCamera(box) {
  const c = document.createElement('canvas'); c.width = 1280; c.height = 720; c.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block'; box.append(c);
  const g = c.getContext('2d'), on = {}; let state = 'waiting', t = 0, timer, gps = false;
  const emit = (n, ...a) => (on[n] || []).forEach(f => f(...a));
  const draw = () => {
    if (state !== 'live') return; t += 1 / 30;
    let s = g.createLinearGradient(0, 0, 0, 330); s.addColorStop(0, '#6fa8dc'); s.addColorStop(1, '#eef4f7'); g.fillStyle = s; g.fillRect(0, 0, 1280, 330);
    g.fillStyle = '#86a35a'; g.fillRect(0, 330, 1280, 390); g.fillStyle = '#8d8f90'; g.beginPath(); g.moveTo(600, 330); g.lineTo(680, 330); g.lineTo(1350, 720); g.lineTo(-70, 720); g.fill();
    g.fillStyle = '#f3f1e6'; for (let i = 0; i < 9; i++) { const z = ((i + t * 2) % 9) / 9, y = 330 + 390 * z * z; g.fillRect(640 - 8 * z, y, 16 * z, 46 * z * z); }
    for (let i = 0; i < 6; i++) { const z = ((i + t) % 6) / 6, k = z * z, y = 330 + 200 * k; for (const d of [-1, 1]) { g.fillStyle = '#d8c7ad'; g.fillRect(640 + d * (120 + 800 * k) - 90 * k - 20, y - 260 * k - 20, 180 * k + 40, 260 * k + 20); g.fillStyle = '#4f6d38'; g.beginPath(); g.arc(640 + d * (80 + 520 * k), y - 90 * k - 10, 60 * k + 9, 0, 7); g.fill(); } }
  };
  window.__cam = { set(s, m) { state = s; emit('state', s, m); if (s === 'live') { draw(); emit('phone', { battery: 72 }); } }, gps(v) { gps = v; } };
  const stats = setInterval(() => { if (state === 'live') { emit('stats', { quality: window.__quality, mode: 'direct', fps: 30, delay_ms: 142, w: 1280, h: 720, kbps: 2400 }); if (gps) emit('gps', { lat: 1, lon: 1, acc: 4, speed: 5.4, heading: 20, ts: Date.now() }); } }, 500);
  return { start() { emit('state', state); timer = setInterval(draw, 33); }, stop() {}, destroy() { clearInterval(timer); clearInterval(stats); }, phoneUrl: () => 'https://example.invalid/cam#k=TEST',
    qr(cv) { const n = 29, q = cv.width / (n + 8), x = cv.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height); x.fillStyle = '#000'; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const f = (a, b) => { const r = Math.max(Math.abs(i - a), Math.abs(j - b)); return r <= 4 ? r === 3 || r <= 1 : null; }; const v = f(3, 3) ?? f(25, 3) ?? f(3, 25) ?? ((i * 7 + j * 13 + i * j) % 5 < 2); if (v) x.fillRect((i + 4) * q, (j + 4) * q, q + .5, q + .5); } },
    on(n, f) { (on[n] ||= []).push(f); }, setQuality() {} };
}
