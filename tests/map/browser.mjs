// Test helper: a small local server and a headless Chrome driven over its debug port. No extra packages.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.css': 'text/css', '.wasm': 'application/wasm' };
export function serve(port, routes = {}) {
  const srv = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x'); let f = null;
    for (const [pre, dir] of Object.entries({ ...routes, '/tests/': path.join(ROOT, 'tests'), '/web/': path.join(ROOT, 'pc', 'web') }))
      if (u.pathname.startsWith(pre)) { f = path.join(dir, path.normalize(u.pathname.slice(pre.length))); break; }
    if (u.pathname === '/world.json' && !routes['/']) f = path.join(ROOT, 'pc', 'world.json');
    if (u.pathname === '/map-config') { let k = { provider: null, key: null }; if (!process.env.NO_MAP_KEY) try { k = JSON.parse(fs.readFileSync(path.join(ROOT, 'pc', 'map_key.json'), 'utf8')); } catch {} if (process.env.BAD_MAP_KEY) k.key = 'wrong'; r.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return r.end(JSON.stringify(k)); }
    if (u.pathname === '/state.json') { r.writeHead(200, { 'content-type': 'application/json' }); return r.end('{"run":"1","base":0,"n":0,"samples":[],"cfg":{"steer_range":350,"steer_trim":0,"steer_flip":false}}'); }
    if (!f || !fs.existsSync(f) || !fs.statSync(f).isFile()) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }); fs.createReadStream(f).pipe(r);
  });
  return new Promise(ok => srv.listen(port, '127.0.0.1', () => ok(srv)));
}
export async function chrome(url, { w = 1280, h = 720, args = [], dbg = 8842 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcmap-'));
  const p = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', `--remote-debugging-port=${dbg}`, `--user-data-dir=${dir}`, '--no-first-run', '--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist', `--window-size=${w},${h}`, '--hide-scrollbars', '--mute-audio', ...args, 'about:blank'], { stdio: 'ignore' });
  let t; for (let i = 0; i < 60 && !t; i++) { await sleep(150); try { t = (await (await fetch(`http://127.0.0.1:${dbg}/json`)).json()).find(x => x.type === 'page'); } catch {} }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise(o => ws.onopen = o);
  let id = 0; const wait = new Map(), log = [];
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) { wait.get(m.id)?.(m); wait.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') log.push(m.params.exceptionDetails.exception?.description || 'error'); else if (m.method === 'Runtime.consoleAPICalled' && /error|warn/.test(m.params.type)) log.push(m.params.args.map(a => a.value ?? a.description).join(' ')); };
  const send = (method, params = {}) => new Promise(ok => { wait.set(++id, ok); ws.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  return { log, send,
    eval: async x => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw Error(r.result.exceptionDetails.exception?.description || 'eval'); return r.result?.result?.value; },
    shot: async f => { const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 88 }); fs.writeFileSync(f, Buffer.from(r.result.data, 'base64')); },
    close: async () => { await send('Browser.close'); ws.close(); await sleep(600); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } };
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
