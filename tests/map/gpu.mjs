// Real GPU time for each drawn picture, from the graphics card's own timer:  node tests\map\gpu.mjs
import { serve, chrome, sleep } from './browser.mjs';
const port = +process.env.RC_PORT || 8841, srv = await serve(port), c = await chrome(`http://127.0.0.1:${port}/tests/map/page.html`, { w: 1920, h: 1080 }); await sleep(5000);
for (const v of ['chase', 'high']) { await c.eval(`map.setView("${v}");0`); await sleep(1500);
  console.log(v, '1920x1080', await c.eval(`(async()=>{const g=map._gl,e=g.getExtension('EXT_disjoint_timer_query_webgl2');if(!e)return 'no timer';const o=[];for(let i=0;i<60;i++){const q=g.createQuery(),f=map.info().frames;g.beginQuery(e.TIME_ELAPSED_EXT,q);while(map.info().frames===f)await new Promise(requestAnimationFrame);g.endQuery(e.TIME_ELAPSED_EXT);while(!g.getQueryParameter(q,g.QUERY_RESULT_AVAILABLE))await new Promise(r=>setTimeout(r,2));o.push(g.getQueryParameter(q,g.QUERY_RESULT)/1e6);g.deleteQuery(q)}o.sort((a,b)=>a-b);return 'gpu ms: middle '+o[30].toFixed(2)+', slowest '+o[59].toFixed(2)})()`)); }
await c.close(); srv.close(); process.exit(0);
