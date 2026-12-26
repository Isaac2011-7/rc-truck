// Headless check of the dashboard: a screenshot of each state plus behaviour tests.
// node run.mjs            with stand-in camera and map
// node run.mjs real       with the real camera.js, map3d.js and pose.js
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, ctl, base, got, dropAll } from './server.mjs';
const REAL = process.argv[2] === 'real', port = +(process.env.RC_PORT || 8831), here = path.dirname(fileURLToPath(import.meta.url)), shots = path.join(here, 'shots');
fs.mkdirSync(shots, { recursive: true }); ctl.stubs = !REAL;
const wait = ms => new Promise(r => setTimeout(r, ms));
const close = await serve(port), prof = fs.mkdtempSync(path.join(os.tmpdir(), 'truck-ui-'));
const chrome = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + prof, '--no-first-run', '--hide-scrollbars', '--enable-unsafe-swiftshader', '--use-angle=d3d11', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const browserWs = await new Promise((ok, no) => { let s = ''; chrome.stderr.on('data', d => { s += d; const m = /ws:\/\/\S+/.exec(s); if (m) ok(m[0]); }); setTimeout(() => no(new Error('Chrome did not start')), 15000); });
const tab = (await (await fetch('http://' + new URL(browserWs).host + '/json')).json()).find(t => t.type === 'page');
const c = new WebSocket(tab.webSocketDebuggerUrl); await new Promise(r => { c.onopen = r; });
let id = 0; const wait4 = new Map(), errors = []; let fails = 0;
c.onmessage = e => { const m = JSON.parse(e.data); if (m.id) { wait4.get(m.id)?.(m); wait4.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); else if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errors.push(m.params.args.map(a => a.value || a.description).join(' ')); else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url || '')); };
const cdp = (method, params = {}) => new Promise((r, no) => { const i = ++id; wait4.set(i, r); c.send(JSON.stringify({ id: i, method, params })); setTimeout(() => no(new Error(method + ' timed out')), 20000).unref(); });
const js = async x => { const r = await cdp('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description); return r.result?.result?.value; };
const size = (w, h) => cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
const open = async (hash = '') => { await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/${hash}` }); await wait(REAL ? 5000 : 900); };
const key = async (k, code, vk, txt) => { await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, text: txt }); await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); await wait(150); };
const click = async (x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); await wait(150); };
const at = s => js(`(()=>{const r=document.querySelector('${s}').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log((ok ? 'ok    ' : 'FAIL  ') + name + (extra ? '  ' + extra : '')); };
const overlap = `(()=>{const a=['#state','#links','#fix','#phone','#dash','#controls','#settings','#pip','#demoBar','#slow'].map(s=>[s,document.querySelector(s)]).filter(([s,e])=>e.offsetWidth&&getComputedStyle(e).visibility!=='hidden').map(([s,e])=>[s,e.getBoundingClientRect()]);const o=[];for(let i=0;i<a.length;i++){const r=a[i][1];if(r.left<-1||r.top<-1||r.right>innerWidth+1||r.bottom>innerHeight+1)o.push(a[i][0]+' off screen');for(let j=i+1;j<a.length;j++){const q=a[j][1];if(r.left<q.right-1&&q.left<r.right-1&&r.top<q.bottom-1&&q.top<r.bottom-1)o.push(a[i][0]+' over '+a[j][0])}}return o.join(', ')})()`;
let W;
const shot = async n => { await wait(350); const o = await js(overlap); check(`layout ${n} ${W}`, !o, o); const r = await cdp('Page.captureScreenshot', { format: 'jpeg', quality: 88 }); fs.writeFileSync(path.join(shots, `${REAL ? 'real-' : ''}${n}-${W}.jpg`), Buffer.from(r.result.data, 'base64')); };
const cam = (s, m) => REAL ? null : js(`window.__cam.set('${s}',${JSON.stringify(m || '')})`);
const driving = t => ({ ...base, armed: true, want_go: true, gas: .55 + .1 * Math.sin(t), steer: -.3, steer_out: -.42, steer_us: 1353, speed_us: 1640 });
try {
  for (const m of ['Page', 'Runtime', 'Log']) await cdp(m + '.enable');
  for (const [w, h] of REAL ? [[1920, 1080]] : [[1920, 1080], [1280, 720], [3440, 1440]]) {
    W = w; await size(w, h);
    if (REAL) {
      ctl.state = { ...base }; await open(); await shot('no-camera-qr');
      check('real QR drawn', await js(`(()=>{const q=document.querySelector('#qr'),d=q.getContext('2d').getImageData(0,0,q.width,q.height).data;let n=0;for(let i=0;i<d.length;i+=4)if(d[i+3]>200&&d[i]<80)n++;return n>1000})()`));
      check('key not shown', !(await js(`document.body.innerText.includes('TEST')||document.body.innerHTML.includes('k=TEST')`)));
      await open('#demo'); await wait(9000); await shot('demo'); break;
    }
    ctl.state = { t: 'state', engine: false }; await open(); await shot('1-no-engine');
    ctl.state = { ...base, truck_online: false }; await shot('2-truck-silent');
    ctl.state = { ...base, wheel: false }; await shot('3-wheel-missing');
    ctl.state = { ...base }; await shot('4-no-camera-qr');
    await cam('live'); await shot('5-stopped');
    ctl.state = { ...base, want_go: true }; await shot('6-starting');
    ctl.state = driving; await js('window.__cam.gps(true)'); await wait(700); await shot('7-driving');
    await key('m', 'KeyM', 77, 'm'); await shot('8-driving-map-big'); await key('m', 'KeyM', 77, 'm');
    const word = () => js(`document.querySelector('#lVideo em').textContent+'|'+!document.querySelector('#slow').hidden`);
    for (const [q, want] of [['Weak', 'Weak|false'], ['Bad', 'Bad|true']]) { await js(`window.__quality='${q}'`); await wait(900); const w = await word(); check('Camera says ' + q + ' ' + W, w === want, w); }
    await shot('15-slow-picture'); await key('s', 'KeyS', 83, 's'); await shot('15-slow-picture-settings'); await key('s', 'KeyS', 83, 's');
    await js('window.__quality=undefined'); await wait(3000); check('Older camera without the word ' + W, await word() === 'Good|false', await word());
    await cam('stalled'); await shot('9-frozen'); await cam('live');
    ctl.state = { ...base, why: 'you pressed stop' }; await key('s', 'KeyS', 83, 's'); await shot('10-settings'); await key('s', 'KeyS', 83, 's');
    ctl.state = { ...base, learn: { title: 'Step 2 of 5: steering', body: ['Turn the wheel all the way to the left.', 'Hold it there.'], wait: 'enter' } }; await shot('11-wheel-setup');
    ctl.state = { ...base }; await open('#demo'); await wait(5000); await shot('12-demo');
  }
  if (!REAL) {
    W = 1920; await size(1920, 1080); ctl.state = driving; await open(); await cam('live');
    const last = () => got[got.length - 1]?.t, clear = () => { got.length = 0; };
    clear(); await key(' ', 'Space', 32, ' '); check('Space stops', got.length === 1 && last() === 'stop');
    await key('s', 'KeyS', 83, 's'); await js(`document.querySelector('#r-speed_limit').focus()`); clear(); await key(' ', 'Space', 32, ' '); check('Space stops with a slider focused', got.length === 1 && last() === 'stop');
    clear(); await key('Enter', 'Enter', 13, '\r'); check('Enter does nothing with a slider focused', got.length === 0);
    await js(`document.querySelector('#closeSettings').focus()`); clear(); await key(' ', 'Space', 32, ' '); check('Space stops with a button focused, and does not press it', got.length === 1 && last() === 'stop' && await js(`document.body.classList.contains('drawer')`));
    await js(`(()=>{const i=document.createElement('input');i.id='tmp';document.body.append(i);i.focus()})()`); clear(); await key(' ', 'Space', 32, ' '); check('Space stops with a text field focused', last() === 'stop' && await js(`document.querySelector('#tmp').value===''`)); await js(`document.querySelector('#tmp').remove()`);
    clear(); await key('k', 'KeyK', 75, 'k'); check('A key with no job stops', last() === 'stop');
    clear(); await click(...await at('#stop')); check('STOP button, one message', got.length === 1 && last() === 'stop');
    clear(); await js(`window.dispatchEvent(new Event('blur'))`); await wait(100); check('Losing focus sends nothing', got.length === 0);
    ctl.state = { ...base }; await wait(150); clear(); await key('Enter', 'Enter', 13, '\r'); check('Enter goes', got.length === 1 && last() === 'go');
    clear(); await click(...await at('#go')); await key('Enter', 'Enter', 13, '\r'); check('GO button, then Enter: one each', got.length === 2 && got.every(g => g.t === 'go'));
    // slider: drag for a second while the engine keeps saying 50
    clear(); const box = await js(`(()=>{const r=document.querySelector('#r-speed_limit').getBoundingClientRect();return [r.x,r.y+r.height/2,r.width]})()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: box[0] + 20, y: box[1], button: 'left', clickCount: 1 }); const t0 = Date.now();
    for (let i = 0; i < 60; i++) { await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box[0] + 20 + i * 6, y: box[1], button: 'left', buttons: 1 }); await wait(16); }
    const held = await js(`+document.querySelector('#r-speed_limit').value`), secs = (Date.now() - t0) / 1000;
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box[0] + 374, y: box[1], button: 'left', clickCount: 1 }); await wait(250);
    const sets = got.filter(g => g.t === 'set'); check('Slider: 10 a second or fewer', sets.length > 1 && sets.length <= secs * 10 + 2, `${sets.length} in ${secs.toFixed(1)} s`); check('Slider: stays under the mouse', held > 80 && sets.at(-1).v === held, `held ${held}, last sent ${sets.at(-1)?.v}`);
    await wait(900); check('Slider: then shows the engine\'s value', await js(`+document.querySelector('#r-speed_limit').value`) === 50);
    await key('s', 'KeyS', 83, 's');
    // engine goes quiet
    ctl.state = driving; await wait(300); const w0 = Date.now(); ctl.silent = true; while (await js(`document.body.dataset.state`) !== 'off' && Date.now() - w0 < 3000) await wait(20);
    const gone = Date.now() - w0; await wait(300); check('Quiet engine shown within a second', gone < 1000, gone + ' ms'); check('Old numbers cleared', (await js(`document.querySelector('#lTruck b').textContent+document.querySelector('#limit b').textContent`)) === '----');
    W = 1920; await shot('13-engine-lost'); ctl.silent = false; await wait(300); check('Comes back', await js(`document.body.dataset.state`) === 'driving');
    ctl.noWs = true; dropAll(); await wait(500); check('Dropped link shown', await js(`document.body.dataset.state`) !== 'driving' || (await wait(600), await js(`document.body.dataset.state`) === 'off')); clear(); await key(' ', 'Space', 32, ' '); const warn = await js(`!document.querySelector('#toast').hidden`);
    errors.splice(0, 1e9, ...errors.filter(e => !/WebSocket connection to .*\/ws/.test(e)));
    ctl.noWs = false; await wait(3000); check('STOP while cut off: warns, and is sent on reconnect', warn && got.some(g => g.t === 'stop')); check('Reconnects', await js(`document.body.dataset.state`) === 'driving');
    errors.splice(0, 1e9, ...errors.filter(e => !/WebSocket connection to .*\/ws/.test(e)));
    // start position
    ctl.state = { ...base }; await key('s', 'KeyS', 83, 's'); await js(`[...document.querySelectorAll('#rows button')].find(b=>b.textContent.startsWith('Set where')).click()`); await wait(200); await click(900, 500); await click(1000, 500); const set = await js('window.__set'); check('Start position: two clicks, points east', set && Math.abs(set[2] - 90) < 1, JSON.stringify(set?.[2]));
    // broken parts must not take STOP down
    clear(); await cdp('Network.enable'); await cdp('Network.setBlockedURLs', { urls: ['*camera.js', '*map3d.js', '*pose.js'] }); const e0 = errors.length; await open(); clear(); await key(' ', 'Space', 32, ' '); check('Camera, map and position all broken: STOP and status still work', last() === 'stop' && await js(`document.body.dataset.state`) === 'stopped'); W = 1920; await shot('14-parts-broken'); errors.length = e0;
    await cdp('Network.setBlockedURLs', { urls: [] }); clear(); await open('#demo'); await key(' ', 'Space', 32, ' '); await key('Enter', 'Enter', 13, '\r'); check('Demo sends nothing', got.length === 0);
  }
  if (REAL) errors.splice(0, 1e9, ...errors.filter(e => !e.includes('/nocam')));   // this test has no camera relay on purpose
  check('No console errors', !errors.length, [...new Set(errors)].slice(0, 6).join(' | '));
} catch (e) { fails++; console.log('FAIL  ' + e.stack); }
await cdp('Browser.close').catch(() => {}); close(); await wait(500); try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* still closing */ }
console.log(fails ? fails + ' failed' : 'all passed'); process.exit(fails ? 1 : 0);
