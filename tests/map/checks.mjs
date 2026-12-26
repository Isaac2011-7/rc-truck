// Harder checks: a place far from home, no internet, long use, clean removal, no WebGL:  node tests\map\checks.mjs
import { serve, chrome, sleep, ROOT } from './browser.mjs'; import path from 'node:path';
const port = +process.env.RC_PORT || 8841, S = f => path.join(ROOT, 'tests', 'map', 'shots', f), srv = await serve(port), url = `http://127.0.0.1:${port}/tests/map/page.html`, out = {};
let c = await chrome(url); await sleep(2500); const I = () => c.eval('(()=>{const i=map.info();delete i.world;delete i.home;return i})()');
out.pick = await c.eval('new Promise(ok=>{map.pick(p=>ok(typeof p.lat==="number"&&Math.abs(p.lat-map.info().home.lat)<.01));document.querySelector("canvas").dispatchEvent(new MouseEvent("click",{clientX:640,clientY:500}))})');
// 10 fast laps in 3 views: do the counts level off?
out.memory = []; for (let i = 0; i < 4; i++) { await c.eval(`hold=true;(async()=>{const d=demo.length;for(let s=0;s<d;s+=6){map.setPose({...demo.at(s),speed:6,acc:3});await new Promise(r=>setTimeout(r,25))}map.setView(["chase","high","eye","chase"][${i}])})()`); const q = await I(); out.memory.push([q.tiles, q.textures, q.geometries]); }
await c.eval('map.setPose({lat:51.5007,lon:-0.1246,heading:20,speed:0,acc:4,source:"gps"});map.setTrail([]);map.setView("high");0'); await sleep(3500); await c.shot(S('far-from-home.jpg')); out.far = (await I()).tiles_loaded;
await c.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
await c.eval('map.setPose({lat:48.8584,lon:2.2945,heading:0,speed:0,acc:4,source:"gps"});0'); await sleep(2500); out.offline = await c.eval('document.getElementById("m").innerText'); await c.shot(S('offline.jpg'));
await c.eval('hold=true;map.destroy();map.setPose({lat:1,lon:1});0'); out.left = await c.eval('document.getElementById("m").children.length'); out.errors = c.log.filter(x => !/ERR_INTERNET/.test(x)); await c.close();
c = await chrome(url, { args: ['--disable-3d-apis'], dbg: 8843 }); await sleep(1500); out.noWebgl = await c.eval('[map.info().error, document.getElementById("m").innerText]'); await c.close();
console.log(JSON.stringify(out)); srv.close(); process.exit(0);
