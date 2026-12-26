// The same places along the demo ride, for before/after:  node tests\map\compare.mjs <prefix> [other web folder] [extra]
// "extra" also takes: turning by mouse, zoom, far from home. A web folder outside the project lets a new version be tried before it is saved.
import { serve, chrome, sleep, ROOT } from './browser.mjs'; import path from 'node:path';
const [pre = 'new', web, more] = process.argv.slice(2), port = +process.env.RC_PORT || 8841, S = f => path.join(ROOT, 'tests', 'map', 'shots', pre + '-' + f + '.jpg');
const srv = await serve(port, web && web !== '-' ? { '/web/map3d.js': path.join(web, 'map3d.js') } : {}), url = `http://127.0.0.1:${port}/tests/map/page.html`, out = {};
const c = await chrome(url, { w: 1920, h: 1080, dbg: port + 1 }), info = () => c.eval('(()=>{const i=map.info();delete i.world;delete i.home;return i})()').catch(e => String(e));
await sleep(1600); await c.shot(S('first')); out.first = await info();
const go = m => c.eval(`hold=true;(async()=>{const tr=[];for(let s=Math.max(0,${m}-45);s<=${m};s+=.25){const p=demo.at(s);if(!tr.length||s%.5==0)tr.push({lat:p.lat,lon:p.lon});map.setTrail(tr);map.setPose({...p,speed:5,acc:window.acc||2});await new Promise(r=>setTimeout(r,16))}})()`);
const len = await c.eval('demo.length'); out.length = len;
await go(len * .3); await sleep(1500); await c.shot(S('chase')); out.chase = await info();
await c.eval('map.setView("high");0'); await sleep(2600); await c.shot(S('high')); await c.eval('map.setView("eye");0'); await sleep(2600); await c.shot(S('eye')); await c.eval('map.setView("chase");0');
const turn = await c.eval('(()=>{let b=0,q=0;for(let s=50;s<demo.length-20;s+=2){const d=Math.abs(((demo.at(s+8).heading-demo.at(s-8).heading+540)%360)-180);if(d>b){b=d;q=s}}return q})()');
await go(turn); await c.shot(S('turning'));
await c.eval('document.head.insertAdjacentHTML("beforeend","<style>#m.small{width:430px!important;height:270px!important}</style>");document.getElementById("m").className="small";window.acc=9;0'); await go(len * .3); await sleep(1800);
const r = await c.send('Page.captureScreenshot', { format: 'png', clip: { x: 1920 - 448, y: 1080 - 288, width: 434, height: 274, scale: 1 } }); (await import('node:fs')).writeFileSync(S('pip').replace('.jpg', '.png'), Buffer.from(r.result.data, 'base64')); out.pip = await info();
if (more) {
  await c.eval('document.getElementById("m").className="";window.acc=3;0'); await go(len * .3);
  const M = (type, x, y, o = {}) => c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...o });
  await c.eval('document.body.insertAdjacentHTML("beforeend","<input id=f style=position:absolute;top:0>");f.focus();0');
  await M('mousePressed', 900, 500, { buttons: 1, clickCount: 1 }); for (let i = 1; i <= 10; i++) await M('mouseMoved', 900 + i * 30, 500 + i * 12, { buttons: 1 }); await M('mouseReleased', 1200, 620, { clickCount: 1 }); await sleep(900); await c.shot(S('dragged')); out.focusKept = await c.eval('document.activeElement.id==="f"'); await c.eval('f.remove();0');
  await sleep(6000); await c.shot(S('returned')); await M('mouseWheel', 900, 500, { button: 'none', deltaX: 0, deltaY: 900 }); for (let i = 0; i < 4; i++) await M('mouseWheel', 900, 500, { button: 'none', deltaX: 0, deltaY: 240 }); await sleep(2500); await c.shot(S('zoomed-out')); out.zoom = (await info()).zoom;
  await c.eval('document.querySelector("canvas").dispatchEvent(new MouseEvent("dblclick"));map.setTrail([]);map.setPose({lat:51.5007,lon:-0.1246,heading:20,speed:0,acc:4,source:"gps"});0'); await sleep(4500); await c.shot(S('far-from-home')); out.far = await info();
}
out.errors = c.log; console.log(JSON.stringify(out, null, 0)); await c.close(); srv.close(); process.exit(0);
