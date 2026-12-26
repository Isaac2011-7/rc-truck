// Google 3D map in headless Chrome. ONE run = ONE Google session (the free plan counts them), so everything is done on one page:
//   node tests\map\google.mjs [folder with a map3d.js to try] [quick]
import { serve, chrome, sleep, ROOT } from './browser.mjs'; import path from 'node:path'; import fs from 'node:fs';
const [web, quick] = process.argv.slice(2), port = +process.env.RC_PORT || 8841, S = f => path.join(ROOT, 'tests', 'map', 'shots', 'new-google-' + f);
const srv = await serve(port, web && web !== '-' ? { '/web/map3d.js': path.join(web, 'map3d.js') } : {}), out = {};
const c = await chrome(`http://127.0.0.1:${port}/tests/map/page.html`, { w: 1920, h: 1080, dbg: port + 1 }), info = () => c.eval('(()=>{const i=map.info();delete i.world;delete i.home;i.heap_mb=Math.round(performance.memory.usedJSHeapSize/1048576);return i})()').catch(e => String(e));
const go = (m, back = 45) => c.eval(`hold=true;(async()=>{const tr=[];for(let s=Math.max(0,${m}-${back});s<=${m};s+=.25){const p=demo.at(s);if(!tr.length||s%.5==0)tr.push({lat:p.lat,lon:p.lon});map.setTrail(tr);map.setPose({...p,speed:5,acc:window.acc||2});await new Promise(r=>setTimeout(r,16))}})()`);
const settle = async (ms = 9000) => { for (const t = Date.now(); Date.now() - t < ms;) { await sleep(400); const i = await info(); if (i.map === 'google' && i.google.progress >= 1) return; } };
const t0 = Date.now(); await sleep(1500); await c.shot(S('first.jpg')); while (Date.now() - t0 < 20000) { const i = await info(); if (i.map === 'google') { out.google_after_ms = Date.now() - t0; break; } if (i.google?.why) break; await sleep(200); } out.start = await info();
const len = await c.eval('demo.length'); await go(len * .3); await settle(); await sleep(500); await c.shot(S('chase.jpg')); out.chase = await info();
await c.eval('map.setView("high");0'); await sleep(2500); await settle(); await c.shot(S('high.jpg')); await c.eval('map.setView("eye");0'); await sleep(2500); await settle(); await c.shot(S('eye.jpg')); await c.eval('map.setView("chase");0');
if (quick !== 'quick') {
  const turn = await c.eval('(()=>{let b=0,q=0;for(let s=50;s<demo.length-20;s+=2){const d=Math.abs(((demo.at(s+8).heading-demo.at(s-8).heading+540)%360)-180);if(d>b){b=d;q=s}}return q})()');
  await go(turn); await c.shot(S('turning.jpg'));
  // the most tree-covered place on the ride: where something keeps getting between the camera and the truck
  out.trees = await c.eval('(async()=>{let b=0,at=0,run=0;for(let s=20;s<demo.length-5;s+=1){map.setPose({...demo.at(s),speed:5,acc:2});await new Promise(r=>setTimeout(r,45));run=map.info().google.blocked?run+1:0;if(run>b){b=run;at=s}}return [Math.round(at),b]})()'); await go(out.trees[0]); await sleep(600); await c.shot(S('under-trees.jpg'));
}
await c.eval('document.head.insertAdjacentHTML("beforeend","<style>#m.small{width:430px!important;height:270px!important}</style>");document.getElementById("m").className="small";window.acc=9;0'); await go(len * .3); await sleep(1800);
const r = await c.send('Page.captureScreenshot', { format: 'png', clip: { x: 1920 - 448, y: 1080 - 288, width: 434, height: 274, scale: 1 } }); fs.writeFileSync(S('pip.png'), Buffer.from(r.result.data, 'base64')); out.pip = await info();
if (quick !== 'quick') {
  await c.eval('document.getElementById("m").className="";window.acc=2;0'); await sleep(500);
  out.times = await c.eval('(async()=>{const g=[];let w=performance.now();const t0=w;let s=0;while(performance.now()-t0<8000){await new Promise(requestAnimationFrame);const n=performance.now();g.push(n-w);w=n;s=(s+6*g.at(-1)/1000)%demo.length;map.setPose({...demo.at(s),speed:6,acc:2})}g.sort((a,b)=>a-b);return{frames:g.length,middle:+g[g.length>>1].toFixed(1),p95:+g[g.length*.95|0].toFixed(1),slowest:+g.at(-1).toFixed(1)}})()');
  // about 5 km, fast: 4 laps of the ride, then straight on out of the prepared area
  out.memory = []; for (let i = 0; i < 6; i++) { await c.eval(i < 3 ? '(async()=>{for(let s=0;s<demo.length;s+=1.2){map.setPose({...demo.at(s),speed:8,acc:2});await new Promise(r=>setTimeout(r,12))}})()' : `(async()=>{const h=map.info().home;for(let s=0;s<1100;s+=2.2){map.setPose({lat:h.lat+(${i - 3}*1100+s)/110920,lon:h.lon,heading:0,speed:12,acc:3});await new Promise(r=>setTimeout(r,14))}})()`); const q = await info(); out.memory.push({ map: q.map, tex: q.textures, geo: q.geometries, heap: q.heap_mb, cache: q.google?.cache_mb, sessions: q.google?.sessions }); }
  await c.eval('(async()=>{for(let i=0;i<120;i++){const h=map.info().home;map.setPose({lat:h.lat+(3298+i*.05)/110920,lon:h.lon,heading:0,speed:3,acc:3});await new Promise(r=>setTimeout(r,30))}})()'); await settle(); await c.shot(S('under-trees.jpg')); out.under = (await info()).google;
  out.gpu = await c.eval("(async()=>{const g=map._gl,e=g.getExtension('EXT_disjoint_timer_query_webgl2');if(!e)return 'no timer';const o=[];let s=100;for(let i=0;i<60;i++){const q=g.createQuery(),f=map.info().frames;map.setPose({...demo.at(s+=.4),speed:5,acc:2});g.beginQuery(e.TIME_ELAPSED_EXT,q);while(map.info().frames===f)await new Promise(requestAnimationFrame);g.endQuery(e.TIME_ELAPSED_EXT);while(!g.getQueryParameter(q,g.QUERY_RESULT_AVAILABLE))await new Promise(r=>setTimeout(r,2));o.push(g.getQueryParameter(q,g.QUERY_RESULT)/1e6);g.deleteQuery(q)}o.sort((a,b)=>a-b);return 'gpu ms: middle '+o[30].toFixed(2)+', slowest '+o[59].toFixed(2)})()");
  await c.eval('map.setTrail([]);map.setPose({lat:51.5007,lon:-0.1246,heading:20,speed:0,acc:4,source:"gps"});0'); await sleep(1500); await settle(12000); await sleep(800); await c.shot(S('far-from-home.jpg')); out.far = await info();
  await c.eval('map.setVisible(false);0'); const a = await info(); await sleep(1200); const b = await info(); out.pausedFrames = b.frames - a.frames;
}
out.end = await info(); out.errors = c.log.map(x => x.replace(/(key|token|session)=[^&\s]+/g, '$1=[hidden]').slice(0, 300)).slice(0, 6); console.log(JSON.stringify(out)); await c.close(); srv.close(); process.exit(0);
