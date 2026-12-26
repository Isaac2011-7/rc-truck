export { createDemo } from '/web/pose-real.js';
export function createPose() {
  let p = { lat: 1, lon: 1, heading: 20, speed: 0, acc: 20, source: 'estimate' }, at = 0;
  return { feed(s) { if (performance.now() - at > 2000) Object.assign(p, { source: 'estimate', speed: s.armed ? s.gas * 9 : 0 }); }, gps(g) { at = performance.now(); Object.assign(p, g, { source: 'gps' }); }, set(lat, lon, heading) { p = { ...p, lat, lon, heading }; window.__set = [lat, lon, heading]; }, current: () => p, reset() {}, trail: () => [] };
}
