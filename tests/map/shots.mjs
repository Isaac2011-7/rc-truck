// Pictures and timing of the 3D map in headless Chrome:  node tests\map\shots.mjs
import { serve, chrome, sleep, ROOT } from './browser.mjs'; import path from 'node:path';
const port = +process.env.RC_PORT || 8841, dir = path.join(ROOT, 'tests', 'map', 'shots'), srv = await serve(port), url = `http://127.0.0.1:${port}/tests/map/page.html`;
const c = await chrome(url); const out = {}, info = () => c.eval('(()=>{const i=map.info();delete i.world;delete i.home;return i})()'), P = f => path.join(dir, f);
await sleep(2000); await c.shot(P('after-2-seconds.jpg')); out.at2s = await info().catch(e => String(e));
await sleep(6000); await c.shot(P('chase-1.jpg')); await c.eval('window.acc=6;0'); await sleep(5000); await c.shot(P('chase-2-uncertain.jpg'));
await c.eval('gaps.length=0;0'); await sleep(4000); out.gaps = await c.eval('(()=>{const g=[...gaps].sort((a,b)=>a-b);return{n:g.length,p50:g[g.length>>1],p95:g[g.length*.95|0],max:g.at(-1)}})()'); out.chase = await info();
await c.eval('map.setView("eye");0'); await sleep(3000); await c.shot(P('eye.jpg'));
await c.eval('map.setView("high");0'); await sleep(4000); await c.shot(P('high.jpg')); out.high = await info();
// true GPU cost: draw and wait for it to finish
out.gpu = await c.eval('(()=>{const e=map._gl.getExtension("WEBGL_debug_renderer_info");return e?map._gl.getParameter(e.UNMASKED_RENDERER_WEBGL):""})()');
await c.eval('map.setVisible(false);0'); const a = await info(); await sleep(1500); const b = await info(); out.pausedFrames = b.frames - a.frames; await c.eval('map.setVisible(true);0'); await sleep(500); out.resumedFrames = (await info()).frames - b.frames;
await c.eval('document.getElementById("m").className="small";map.setView("high");0'); await sleep(1500); await c.shot(P('small-high.jpg')); await c.eval('map.setView("chase");0'); await sleep(2500); await c.shot(P('small-chase.jpg'));
out.errors = c.log; console.log(JSON.stringify(out, null, 1)); await c.close(); srv.close(); process.exit(0);
