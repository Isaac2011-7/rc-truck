// A pretend phone network for the camera tests. It only talks to this PC (127.0.0.1).
//   tcpProxy: sits between the phone page and the relay. Lost packets hold up everything behind them, as in real TCP.
//   udpProxy: sits between the phone and one UDP address (the PC's WebRTC port, or a TURN server).
// "ms" is the round trip added; half goes each way. "stall" = [every, length] in ms: nothing moves, then it all arrives.
const net = require("net"), dgram = require("dgram");

const PROFILES = {
  good: { kbps: 8000, ms: 60, jitter: 15, loss: 0.005 },
  weak: { kbps: 1000, ms: 120, jitter: 60, loss: 0.02, stall: [20000, 1000] },
  very: { kbps: 300, ms: 200, jitter: 100, loss: 0.04 },
  lossy: { kbps: 3000, ms: 80, jitter: 30, loss: 0.05 },
  real: { kbps: 2200, ms: 55, jitter: 25, loss: 0.003, cut: [14000, 700], after: [3500, 400] },      // every 14 s: 0.7 s of nothing, then 3.5 s at 400 kbps
  none: { kbps: 100000, ms: 0, jitter: 0, loss: 0 },
};
const world = { p: PROFILES.none, since: Date.now(), born: Date.now(), udpBlocked: false,
  set(name) { this.p = PROFILES[name]; this.since = Date.now(); },
  moveAddress() { for (const f of movers) f(); } };          // Wi-Fi to cellular: everything on the old address goes silent
const movers = new Set();

function stallEnd(at) {              // if "at" falls in a stall, when does it end?
  const s = world.p.stall; if (!s) return at;
  const t = (at - world.since + s[0] / 2) % s[0];
  return t < s[1] ? at + s[1] - t : at;
}
// "cut": nothing gets through (UDP is lost, TCP waits and sends again). "after": slow for a while afterwards.
function cutEnd(now) { const c = world.p.cut; if (!c) return 0; const t = (now - world.since + c[0] / 2) % c[0]; return t < c[1] ? now + c[1] - t : 0; }
function rateNow(now) { const { cut: c, after: a, kbps } = world.p; if (!c) return kbps; const t = (now - world.since + c[0] / 2) % c[0]; return t < c[1] + a[0] ? a[1] : kbps; }
const air = { up: { free: 0 }, down: { free: 0 } };
class Pipe {
  constructor(tcp, up, deliver) { this.tcp = tcp; this.up = up; this.deliver = deliver; this.free = 0; this.own = 0; this.last = 0; this.waiting = 0; this.dropped = 0; this.line = []; }
  send(b) {
    const p = world.p, now = Date.now(), rtt = p.ms + p.jitter;
    // Everything the phone sends shares one radio link. A TCP connection is also held back by its own losses.
    const rate = rateNow(now) * (this.up ? 1 : 4), link = this.up ? air.up : air.down, bits = b.length * 8;
    const own = this.tcp && p.loss ? 1.22 * 1460 * 8 / Math.max(1, rtt) / Math.sqrt(p.loss) : rate;
    const cut = cutEnd(now); if (cut && !this.tcp) { this.dropped++; return; }
    if (!this.tcp && (Math.random() < p.loss || link.free - now > 300)) { this.dropped++; return; }          // 300 ms of queue, then drops
    link.free = Math.max(now, link.free) + bits / rate;
    this.own = Math.max(now, this.own) + bits / own;
    this.free = Math.max(link.free, this.own);
    let at = this.free + p.ms / 2 + Math.random() * p.jitter;
    if (this.tcp && Math.random() < p.loss * Math.ceil(b.length / 1460)) at += rtt + (Math.random() < 0.2 ? 200 : 20);
    if (cut) at = Math.max(at, cut + 50 + Math.random() * 250);
    at = this.last = Math.max(this.last, stallEnd(at));
    this.waiting += b.length;
    this.line.push([at, b]);          // strictly in order: a timer each could swap two of them
    if (this.line.length === 1) this.next();
  }
  next() {
    setTimeout(() => {
      const now = Date.now();
      while (this.line.length && this.line[0][0] <= now + 0.5) { const b = this.line.shift()[1]; this.waiting -= b.length; this.deliver(b); }
      if (this.line.length) this.next();
    }, Math.max(0, this.line[0][0] - Date.now()));
  }
}
function tcpProxy(port, to) {
  const all = new Set();
  const srv = net.createServer((a) => {
    const b = net.connect(to, "127.0.0.1"), dead = () => { a.destroy(); b.destroy(); all.delete(me); }, me = { off: false };
    all.add(me); a.setNoDelay(true); b.setNoDelay(true);
    const join = (x, y, up) => {
      const pipe = new Pipe(true, up, (d) => { if (!me.off) y.write(d); if (pipe.waiting < 48000) x.resume(); });
      x.on("data", (d) => { if (me.off) return; for (let i = 0; i < d.length; i += 1460) pipe.send(d.subarray(i, i + 1460)); if (pipe.waiting > 64000) x.pause(); });
      x.on("error", () => {}); x.on("close", () => { if (!me.off) setTimeout(dead, 300); });
    };
    join(a, b, true); join(b, a, false);
  }).listen(port, "127.0.0.1");
  movers.add(() => { for (const m of all) m.off = true; });
  return srv;
}
// One UDP address on the phone's side for each far address. Like a phone company's NAT.
const ups = new Map();
function udpProxy(toPort) {
  if (ups.has(toPort)) return ups.get(toPort);
  const made = new Promise((ok) => {
    const s = dgram.createSocket("udp4"), flows = new Map();
    s.on("message", (d, r) => {
      if (world.udpBlocked) return;
      let f = flows.get(r.port);
      if (!f) {
        const out = dgram.createSocket("udp4");
        f = { off: false, out, up: new Pipe(false, true, (x) => { if (!f.off) out.send(x, toPort, "127.0.0.1", () => {}); }), down: new Pipe(false, false, (x) => { if (!f.off) s.send(x, r.port, "127.0.0.1", () => {}); }) };
        out.on("message", (x) => { if (!f.off && !world.udpBlocked) f.down.send(x); }); out.on("error", () => {});
        flows.set(r.port, f);
      }
      if (!f.off) f.up.send(d);
    });
    s.on("error", () => {});
    movers.add(() => { for (const f of flows.values()) f.off = true; });
    s.bind(0, "127.0.0.1", () => ok(s.address().port));
  });
  ups.set(toPort, made);
  return made;
}
module.exports = { PROFILES, world, tcpProxy, udpProxy };
