// Stand-in map: a flat plan with roads and an arrow.
export async function createMap(box) {
  const c = document.createElement('canvas'); c.style.cssText = 'width:100%;height:100%;display:block'; box.append(c); const g = c.getContext('2d'); let p = { heading: 0 }, cb = null;
  const draw = () => { const w = c.width = box.clientWidth, h = c.height = box.clientHeight; g.fillStyle = '#93ab72'; g.fillRect(0, 0, w, h); g.strokeStyle = '#a9adae'; g.lineWidth = w / 14; g.beginPath(); g.moveTo(w * .1, h * 1.1); g.bezierCurveTo(w * .4, h * .7, w * .5, h * .5, w * .55, -10); g.moveTo(0, h * .35); g.lineTo(w, h * .42); g.stroke(); g.fillStyle = '#c9b799'; for (let i = 0; i < 8; i++) g.fillRect(w * (i % 4) * .27 + w * .02, h * (i < 4 ? .08 : .72), w * .12, h * .13); g.save(); g.translate(w / 2, h * .55); g.rotate(p.heading * Math.PI / 180); g.fillStyle = '#d3202f'; g.beginPath(); g.moveTo(0, -w / 40); g.lineTo(w / 60, w / 50); g.lineTo(-w / 60, w / 50); g.fill(); g.restore(); };
  c.onclick = e => cb?.({ lat: 1 - e.offsetY / 1e5, lon: 1 + e.offsetX / 1e5 });
  window.__poses = 0; draw();
  return { setPose(q) { p = q; window.__poses++; draw(); }, setView(v) { window.__view = v; }, setTrail() {}, pick(f) { const once = p => { cb = null; f(p); }; cb = once; return () => { if (cb === once) cb = null; }; }, resize: draw, setVisible() {}, destroy() {}, info: () => ({}) };
}
