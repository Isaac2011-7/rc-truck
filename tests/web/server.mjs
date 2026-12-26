// Fake server for the dashboard. No truck, no relay. Usage: node server.mjs   (RC_PORT, STUBS=1)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), pc = path.resolve(here, '../../pc'), web = process.env.RC_WEB || path.join(pc, 'web');   // RC_WEB: try a new version of the page from another folder
const TYPE = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', jpg: 'image/jpeg', png: 'image/png', glb: 'model/gltf-binary', hdr: 'application/octet-stream', wasm: 'application/wasm', bin: 'application/octet-stream' };
export const got = [];                 // every message the page sent
export const base = { t: 'state', run: 'test', engine: true, wheel: true, wheel_name: 'G920', relay_ok: true, truck_online: true, armed: false, want_go: false, why: '', note: '', error: '', delay_ms: 124, delay_p95: 160, rssi: -51, steer: 0, steer_out: 0, gas: 0, brake: 0, steer_us: 1500, speed_us: 1500, settings: { speed_limit: 50, steer_gain: 3, tension: 10, brake_limit: 35, steer_trim: 0, steer_flip: false, steer_expo: .3, steer_range: 350 }, learn: null };
export const ctl = { state: { ...base }, silent: false, noWs: false, stubs: true };
const socks = new Set();
export const dropAll = () => { for (const s of socks) s.destroy(); };
function frame(s) { const b = Buffer.from(s), h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]); return Buffer.concat([h, b]); }
export function serve(port) {
  const srv = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x').pathname;
    const send = (f) => fs.readFile(f, (e, b) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': TYPE[f.split('.').pop()] || 'application/octet-stream', 'Cache-Control': 'no-store' }); r.end(b); } });
    if (u === '/') return send(path.join(web, 'index.html'));
    if (u === '/world.json') return send([path.join(pc, 'world.json'), path.join(web, 'demo-world.json')].find(f => fs.existsSync(f)));   // no map of your own: the made-up one
    if (u === '/cam-config') { r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(JSON.stringify({ ws: `ws://127.0.0.1:${port}/nocam`, phone_url: `http://127.0.0.1:${port}/cam#k=TEST`, cam_key: 'TEST' })); }
    if (u === '/note') { r.writeHead(204); return r.end(); }
    const m = /^\/(web|art)\/([\w./-]+)$/.exec(u);
    if (!m || m[2].includes('..')) { r.writeHead(404); return r.end(); }
    if (ctl.stubs && m[1] === 'web' && ['camera.js', 'map3d.js', 'pose.js'].includes(m[2])) return send(path.join(here, 'stubs', m[2]));
    if (u === '/web/pose-real.js') return send(path.join(web, 'pose.js'));
    send(m[1] === 'web' ? path.join(web, m[2]) : path.join(pc, m[1], m[2]));
  });
  srv.on('upgrade', (q, s) => {
    s.on('error', () => {});
    if (q.url !== '/ws' || ctl.noWs) return s.destroy();
    s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
    socks.add(s); s.on('close', () => socks.delete(s));
    let buf = Buffer.alloc(0);
    s.on('data', d => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 6) { const n = buf[1] & 127; if (buf.length < 6 + n) break; const k = buf.subarray(2, 6), o = Buffer.from(buf.subarray(6, 6 + n)); for (let i = 0; i < n; i++) o[i] ^= k[i & 3]; if ((buf[0] & 15) === 8) return s.destroy(); got.push({ at: Date.now(), ...JSON.parse(o) }); buf = buf.subarray(6 + n); }
    });
  });
  const timer = setInterval(() => { if (ctl.silent) return; const st = typeof ctl.state === 'function' ? ctl.state(Date.now() / 1000) : ctl.state, f = frame(JSON.stringify({ ...st, ts: Date.now() / 1000 })); for (const s of socks) s.write(f); }, 50);
  return new Promise(ok => srv.listen(port, '127.0.0.1', () => ok(() => { clearInterval(timer); dropAll(); srv.close(); })));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) { ctl.stubs = process.env.STUBS === '1'; const port = +(process.env.RC_PORT || 8831); await serve(port); console.log('http://127.0.0.1:' + port + '/'); }
