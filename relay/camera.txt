// Live picture from the phone on the truck.
//   direct: WebRTC over UDP, straight from the phone or through a TURN server ("path" says which).
//   relay: single pictures through the Cloudflare WebSocket relay, over a few connections.
// The relay leads. Direct runs beside it as a tiny backup picture and takes the lead only when the relay stays bad.
// Why: on a real drive on cellular the relay was back to a full-size picture in 5-10 s after a bad moment,
// with 65-100 ms delay. Direct took 30 s and more, with 130-160 ms. opts.prefer = "direct" turns it round.
// Freshness first: late pictures are skipped, and a frozen or late picture is reported within a second.
//
// delay_ms is measured from the moment the phone's page gets a picture to the moment this page has it
// ready to show. It leaves out the camera chip and the monitor, which add more (a guess: 40-80 ms).
//   relay:  measured on each picture, with the phone's clock lined up by ping.
//   direct: added up from half the ping time, packing time, waiting in the buffer and unpacking time.

const FROZEN_MS = 700;       // no new picture for this long = frozen
const LATE_MS = 1000;        // a picture older than this doesn't count as live
const PROVE_MS = 1500;       // direct must run this long before it takes over from the relay
const GAP_MS = 350;          // a missing picture may hold up the next ones this long (plus two ping times) before asking for a fresh start
const BACKUP_MS = 400;       // the relay's picture is this old: show the backup if that is alive
const RETRY = [0, 5000, 12000, 25000, 50000];

export function createCamera(container, opts = {}) {
  const now = () => performance.now();
  const handlers = {};
  const emit = (name, ...a) => { for (const f of handlers[name] || []) { try { f(...a); } catch (e) { console.error(e); } } };

  // ---------- picture elements ----------
  if (getComputedStyle(container).position === "static") container.style.position = "relative";
  container.style.overflow = "hidden";
  const video = document.createElement("video");
  video.muted = video.autoplay = video.playsInline = true;
  video.disablePictureInPicture = true;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
  for (const el of [video, canvas]) {
    el.style.cssText = "position:absolute;left:50%;top:50%;object-fit:" + (opts.fit || "contain");
    container.appendChild(el);
  }
  // The video stays underneath, always drawn, so its new pictures can be counted. The relay picture covers it.
  canvas.style.background = "#000"; canvas.style.visibility = "hidden";
  let rot = 0;
  function layout() {
    const side = rot % 180 !== 0, w = container.clientWidth, h = container.clientHeight;
    for (const el of [video, canvas]) {
      el.style.width = (side ? h : w) + "px"; el.style.height = (side ? w : h) + "px";
      el.style.transform = "translate(-50%,-50%) rotate(" + rot + "deg)";
    }
  }
  const sizer = new ResizeObserver(layout);
  sizer.observe(container);
  layout();

  // ---------- state ----------
  let cfg = opts.config || null, running = false, tick = 0, statTimer = 0;
  let quality = opts.quality === "sharp" ? "sharp" : "smooth";
  let ws = null, wsOpen = false, wsHeard = 0, wsTries = 0, wsTimer = 0, taken = false, everOpen = false;
  let phoneOn = false, boot = null, camOk = true, since = 0, ever = false;
  let state = "off", message = "", mode = null;
  let pc = null, sid = null, dc = null, pcBorn = 0, pcFrames = 0, directAt = -1e9, restartAt = 0, iceFailed = false, pcTotal = 0;
  let tries = 0, nextDirect = 0, seen = 0;
  let relayAsked = false, relayAskedAt = 0, relayAt = -1e9, relayAge = null, relayTotal = 0, relayBytes = 0, lateAt = -1e9;
  let clock = null, rtt = null, pings = new Map(), pingId = 0, encMs = null, shownAt = -1e9;
  let servers = null, serversAt = -1e9, startTimer = 0,  freezeAt = -1e9, phoneNum = {}, far = {};
  let lead = opts.prefer === "direct" ? "direct" : "relay", leadAt = 0, relayBad = 0, smallRuns = 0, stay = 20000;
  let directSince = 0, benchUntil = 0, badRuns = 0, stuckRuns = 0, refresh = false, refreshAt = -1e9, relaySkipped = 0, freshAsks = 0, wsCount = 0, pcCount = 0;

  function set(s, m = "") {
    if (s === state && m === message) return;
    state = s; message = m;
    note("state " + s + (m ? " " + m : ""));
    const f = s === "stalled" ? "grayscale(1) brightness(.45)" : "";
    video.style.filter = canvas.style.filter = f;
    emit("state", s, m);
  }
  function choose(m) {
    if (m === mode) return;
    mode = m;
    if (!m) { dropDirect(); video.srcObject = null; }
    canvas.style.visibility = m === "relay" ? "visible" : "hidden";
  }

  // Which path carries the real picture. The other one sends next to nothing, or nothing.
  function setLead(l, why) {
    const t = now();
    if (l === "direct") stay = t - leadAt < 40000 && leadAt ? Math.min(120000, stay * 2) : 20000;      // the relay failed again soon: give direct longer
    lead = l; leadAt = t; relayBad = smallRuns = 0;
    note("lead " + l + ": " + why); tell({ t: "lead", on: l });
  }

  // ---------- link to the relay ----------
  async function config() {
    if (!cfg) {
      const r = await fetch("/cam-config", { cache: "no-store" });
      if (!r.ok) throw new Error("no camera settings");
      cfg = await r.json();
    }
    return cfg;
  }
  async function connect() {
    clearTimeout(wsTimer);
    if (!running || taken) return;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; try { ws.close(); } catch {} ws = null; }
    wsOpen = false; wsTries++; wsHeard = now();
    const again = () => { clearTimeout(wsTimer); wsTimer = setTimeout(connect, Math.min(4000, 300 * wsTries + 200)); };
    try { await config(); } catch { return again(); }
    if (!running || ws) return;
    const w = ws = new WebSocket(cfg.ws + "?role=view", ["rc-cam", "k." + cfg.cam_key]);
    w.binaryType = "arraybuffer";
    w.onopen = () => { wsOpen = everOpen = true; wsTries = 0; wsCount++; wsHeard = now(); };
    w.onmessage = (e) => {
      wsHeard = now();
      if (typeof e.data !== "string") return picture(e.data);
      if (e.data === "P") return;
      let m; try { m = JSON.parse(e.data); } catch { return; }
      hear(m);
    };
    w.onclose = (e) => {
      wsOpen = false; relayAsked = false;
      if (e.code === 4000) { taken = true; dropDirect(); } else again();
    };
  }
  const tell = (m) => { if (wsOpen) { try { ws.send(JSON.stringify(m)); } catch {} } };

  function hear(m) {
    if (m.t === "peer") phone(m.on);
    else if (m.t === "join") phone(true);
    else if (m.t === "leave") { phoneOn = false; relayAsked = false; }
    else if (m.t === "hi") {
      phoneOn = true; camOk = m.cam !== false; turn(m.rot);
      const fresh = boot !== m.boot;
      if (fresh && boot) dropDirect();
      if (fresh) { clock = null; pings.clear(); }
      boot = m.boot; relayAsked = false;
      tell({ t: "lead", on: lead });
      if (m.relay) since = -1e9;                     // it needed the relay a moment ago: don't wait
      if (directLive()) return;
      if (fresh || !pc || pcFrames < 5) soonDirect(); else if (t0() > 1000) { restartAt = now(); tell({ t: "restart", s: sid }); }
    }
    else if (m.t === "servers") {
      serversAt = now();
      if (Array.isArray(m.list) && m.list.length) { servers = m.list; if (pc) { try { pc.setConfiguration(rtcConf()); } catch {} } }
      if (startTimer) { clearTimeout(startTimer); startTimer = 0; startDirect(); }
    }
    else if (m.t === "num") { const { t, ...rest } = m; phoneNum = rest; phoneNum.at = now(); encMs = m.enc; }
    else if (m.t === "net") { note("phone internet: " + m.org + " (" + m.colo + "), this computer (" + m.pc + "), same internet: " + m.same); emit("net", m); }
    else if (m.t === "say") note("phone " + String(m.what).slice(0, 60));
    else if (m.t === "offer" && m.s === sid) answer(m.sdp);
    else if (m.t === "ice" && m.s === sid && pc) { const p = pc; ready.then(() => p.addIceCandidate(m.c)).catch(() => {}); }
    else if (m.t === "pong") pong(m);
    else if (m.t === "cam") camOk = m.ok;
    else if (m.t === "rot") turn(m.rot);
    else if (m.t === "vcfg") decoderConf = { codec: m.codec, codedWidth: m.w, codedHeight: m.h, optimizeForLatency: true };
    else if (m.t === "gps") emit("gps", { lat: m.lat, lon: m.lon, acc: m.acc, speed: m.speed, heading: m.heading, ts: m.ts });
    else if (m.t === "mo") emit("motion", m);
    else if (m.t === "phone") { encMs = m.enc_ms; const { t, ...rest } = m; emit("phone", rest); }
  }
  function phone(on) {
    if (on && !phoneOn) since = now();
    phoneOn = on;
  }
  function turn(r) { if (Number.isFinite(r) && r !== rot) { rot = r; layout(); } }

  // ---------- delay ----------
  function ping() {
    const id = ++pingId, s = JSON.stringify({ t: "ping", id });
    pings.set(id, now());
    if (pings.size > 20) pings.delete(pings.keys().next().value);
    if (mode === "direct" && dc && dc.readyState === "open") { try { dc.send(s); return; } catch {} }
    if (wsOpen) ws.send(s);
  }
  let samples = [];
  function pong(m) {
    const t0 = pings.get(m.id), t = now();
    if (t0 == null) return;
    pings.delete(m.id);
    rtt = t - t0;
    samples.push({ rtt, off: (t0 + t) / 2 - m.pt, at: t });
    samples = samples.filter((s) => t - s.at < 30000);
    clock = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;   // the quickest ping lines up the clocks best
  }

  // ---------- straight from the phone ----------
  let ready = Promise.resolve();
  const rtcConf = () => ({ iceServers: servers || [{ urls: "stun:stun.cloudflare.com:3478" }], bundlePolicy: "max-bundle" });
  const t0 = () => now() - restartAt;
  // Wait a moment for the TURN addresses, so the first try already has every path.
  function soonDirect() {
    if (now() - serversAt < 1800000) return startDirect();
    if (!startTimer) startTimer = setTimeout(() => { startTimer = 0; startDirect(); }, 1200);
  }
  const directLive = () => !!pc && pcFrames >= 5 && now() - directAt < FROZEN_MS;
  function dropDirect() {
    if (pc) { pc.ontrack = pc.ondatachannel = pc.onicecandidate = pc.onconnectionstatechange = null; pc.close(); }
    pc = dc = null; sid = null; pcFrames = 0; stat = null; far = {};
  }
  function startDirect() {
    dropDirect();
    if (!window.RTCPeerConnection || !wsOpen) return;
    if (now() - serversAt > 1800000) { serversAt = now() - 1790000; tell({ t: "servers" }); }
    sid = Math.random().toString(36).slice(2, 10);
    pcBorn = now(); iceFailed = false; restartAt = 0;
    nextDirect = pcBorn + 9000 + RETRY[Math.min(tries++, RETRY.length - 1)];
    const s = sid; pcCount++;
    const p = pc = new RTCPeerConnection(rtcConf());
    p.onicecandidate = (e) => { if (e.candidate && p === pc) tell({ t: "ice", s, c: e.candidate.toJSON() }); };
    p.onconnectionstatechange = () => { if (p === pc && p.connectionState === "failed") iceFailed = true; };
    p.ondatachannel = (e) => {
      dc = e.channel;
      dc.onmessage = (x) => { if (p === pc) { try { hear(JSON.parse(x.data)); } catch {} } };
    };
    p.ontrack = (e) => {
      // No extra waiting. In the tests, holding pictures 40-80 ms on purpose did not reduce freezes.
      try { e.receiver.jitterBufferTarget = 0; } catch {}
      try { e.receiver.playoutDelayHint = 0; } catch {}
      video.srcObject = new MediaStream([e.track]);
      video.play().catch(() => {});
    };
    tell({ t: "want", s, q: quality });
  }
  function answer(sdp) {
    const p = pc, s = sid;
    ready = (async () => {
      await p.setRemoteDescription({ type: "offer", sdp });
      await p.setLocalDescription(await p.createAnswer());
      if (p === pc) tell({ t: "answer", s, sdp: p.localDescription.sdp });
    })();
    ready.catch(() => { if (p === pc) iceFailed = true; });
  }
  function directFrame() {
    seen = quality_().totalVideoFrames;
    if (!pc) return;
    directAt = now(); pcFrames++; pcTotal++;
  }
  const quality_ = () => (video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : { totalVideoFrames: 0 });
  if (video.requestVideoFrameCallback) {
    const loop = () => { video.requestVideoFrameCallback(loop); directFrame(); };
    video.requestVideoFrameCallback(loop);
  }

  // ---------- through the relay ----------
  let decoder = null, decoderConf = null, waitKey = true, keyAskedAt = 0, codecs = ["avc", "vp8", "jpeg"], jpegBusy = false, jpegNext = null;
  if (!("VideoDecoder" in window)) codecs = ["jpeg"];
  let held = new Map(), have = new Set(), lastN = 0;     // pictures waiting for one before them; ones already unpacked; the newest
  function askKey() { if (now() - keyAskedAt > 400 + (rtt || 0)) { keyAskedAt = now(); freshAsks++; tell({ t: "key" }); } }
  function closeDecoder() { if (decoder) { try { decoder.close(); } catch {} } decoder = null; waitKey = true; held.clear(); have.clear(); lastN = 0; }
  function badCodec() {
    closeDecoder();
    const c = decoderConf && decoderConf.codec.startsWith("avc") ? "avc" : "vp8";
    if (codecs.length > 1) codecs = codecs.filter((x) => x !== c);
    relayAsked = false;
  }
  const age = (t) => (clock == null ? null : Math.max(0, now() - (t + clock)));
  function drawn(t, w, h, src) {
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.drawImage(src, 0, 0, w, h);
    relayAge = age(t); relayTotal++;
    if (relayAge == null || relayAge < LATE_MS) relayAt = now(); else lateAt = now();
  }
  function picture(buf) {
    if (buf.byteLength < 17) return;
    const d = new DataView(buf), layer = d.getUint8(1), back = d.getUint16(2), kind = d.getUint8(0), n = d.getUint32(4), t = d.getFloat64(8);
    tell({ t: "ack", n });
    if (!relayAsked) return;                       // the direct link has taken over
    relayBytes += buf.byteLength;
    const body = new Uint8Array(buf, 16);
    if (kind === 3) { jpegNext = { body, t }; return jpeg(); }
    if (n <= lastN && lastN - n < 1000) { relaySkipped++; return; }      // too late: a newer one is on the screen
    if (!decoderConf) return askKey();
    if (kind === 1) return unpack({ kind, layer, n, t, body });
    if (held.size > 40) held.delete(held.keys().next().value);
    held.set(n, { kind, layer, n, t, body, dep: n - back, at: now() });
    release();
  }
  // Unpack every waiting picture whose base picture is there. They can arrive out of order.
  function release() {
    for (let more = true; more;) {
      more = false;
      for (const f of [...held.values()].sort((a, b) => a.n - b.n)) {
        if (f.n <= lastN) { held.delete(f.n); relaySkipped++; } else if (have.has(f.dep)) { held.delete(f.n); unpack(f); more = true; }
      }
    }
    const first = held.values().next().value;
    if (first && now() - first.at > GAP_MS + 2 * Math.min(rtt || 0, 400)) askKey();
  }
  function unpack({ kind, layer, n, t, body }) {
    if (kind === 1) { waitKey = false; have.clear(); for (const k of held.keys()) if (k < n) { held.delete(k); relaySkipped++; } }
    else if (waitKey) return askKey();
    // Fell behind: throw the pile away and carry on from a new complete picture.
    if (kind !== 1 && decoder && decoder.decodeQueueSize > 4) { waitKey = true; relaySkipped++; have.clear(); decoder.reset(); decoder.conf = null; return askKey(); }
    lastN = n;
    if (!layer) { have.add(n); if (have.size > 60) have.delete(have.values().next().value); }
    try {
      if (!decoder || decoder.state === "closed") {
        const mine = decoder = new VideoDecoder({
          output(f) {
            const at = f.timestamp / 1000;
            // If a newer picture is already unpacked or waiting, it replaces this one on its own turn.
            if (mine === decoder) drawn(at, f.displayWidth, f.displayHeight, f);
            f.close();
          },
          error() { if (mine === decoder) badCodec(); },
        });
      }
      if (decoder.conf !== decoderConf) { decoder.configure(decoderConf); decoder.conf = decoderConf; if (kind !== 1) { waitKey = true; return askKey(); } }
      decoder.decode(new EncodedVideoChunk({ type: kind === 1 ? "key" : "delta", timestamp: Math.round(t * 1000), data: body }));
    } catch { return badCodec(); }
    if (kind === 1) release();
  }
  async function jpeg() {
    if (jpegBusy) return;
    jpegBusy = true;
    while (jpegNext) {
      const { body, t } = jpegNext; jpegNext = null;
      try { const b = await createImageBitmap(new Blob([body], { type: "image/jpeg" })); drawn(t, b.width, b.height, b); b.close(); } catch {}
    }
    jpegBusy = false;
  }
  const relayLive = () => relayAsked && now() - relayAt < FROZEN_MS;

  // ---------- the brain, 10 times a second ----------
  function step() {
    const t = now();
    if (!video.requestVideoFrameCallback && quality_().totalVideoFrames !== seen) directFrame();
    const dl = directLive(), rl = relayLive();
    if (dl || rl) { ever = true; shownAt = t; }
    if (dl) tries = 0; else directSince = 0;
    if (dl && !directSince) directSince = t;
    const proven = lead === "direct" && dl && t - directSince > PROVE_MS && t > benchUntil;

    // Relay on until direct has proved itself, then off.
    const want = phoneOn && !proven;

    if (wsOpen && want && (!relayAsked || (!rl && t - relayAskedAt > 3000))) {
      if (!relayAsked) closeDecoder();
      relayAsked = true; relayAskedAt = t;
      tell({ t: "relay", on: true, codecs, q: quality });
    } else if (proven && relayAsked) { relayAsked = false; tell({ t: "relay", on: false }); closeDecoder(); }

    if (refresh && rl) { refresh = false; startDirect(); }

    // Mend or replace the direct link.
    if (phoneOn && wsOpen && !dl) {
      if (pc && pcFrames >= 5) {
        if (!restartAt && lead === "relay" && t - directAt < 3000) {} // only the backup, and maybe just a short gap
        else if (!restartAt) { restartAt = t; tell({ t: "restart", s: sid }); }
        else if (t - restartAt > 4000) startDirect();
      } else if (!startTimer && (!pc || t > nextDirect)) soonDirect();
    } else if (dl) restartAt = 0;

    if (held.size) release();
    if (proven || (dl && (!rl || (lead === "relay" && t - relayAt > BACKUP_MS)))) choose("direct"); else if (rl) choose("relay");

    if (taken) set("error", "Another window is showing the camera. Press start here to take it back.");
    else if (!camOk && phoneOn && ever) set("stalled", "PICTURE FROZEN. The phone's camera is paused.");
    else if (dl || rl) set("live", mode === "direct" ? (pathNow().startsWith("turn") ? "Through the fast relay" : "Straight from the phone") : "Through the relay");
    else if (ever && (phoneOn || t - shownAt < 10000)) set("stalled", t - lateAt < FROZEN_MS ? "PICTURE FROZEN. The picture is too late to drive by." : "PICTURE FROZEN");
    else if (!wsOpen) {
      if (wsTries > 3) set("error", everOpen ? "No link to the relay. Trying again." : "Can't reach the camera relay. Run SETUP again if this stays.");
      else set("connecting", "Connecting to the relay");
    }
    else if (!phoneOn) { ever = false; choose(null); set("waiting", "Open the camera page on the phone"); }
    else set("connecting", "Linking to the phone");
  }

  // ---------- numbers ----------
  let stat = null, last = null;
  async function stats() {
    const t = now();
    if (wsOpen) { try { ws.send("p"); } catch {} }
    if (running && !taken && t - wsHeard > 5000 && ws) connect();
    if (!running) return;
    ping();
    const cur = { t, d: pcTotal, r: relayTotal, b: relayBytes }, p = last;
    last = cur;
    if (!p || !mode) return;
    const s = (t - p.t) / 1000, more = {}, out = { mode, fps: 0, delay_ms: null, w: 0, h: 0, kbps: 0, rtt_ms: rtt == null ? null : Math.round(rtt) };
    if (mode === "relay") {
      Object.assign(out, { fps: Math.round((cur.r - p.r) / s), w: canvas.width, h: canvas.height,
        kbps: Math.round((cur.b - p.b) * 8 / 1000 / s), delay_ms: relayAge == null ? null : Math.round(relayAge) });
    } else {
      out.fps = Math.round((cur.d - p.d) / s); out.w = video.videoWidth; out.h = video.videoHeight;
      const c = pc;
      if (c) try {
        const all = await c.getStats(); let pair = null;
        all.forEach((r) => { if (r.type === "transport" && r.selectedCandidatePairId) pair = all.get(r.selectedCandidatePairId); });
        if (pair) { const l = all.get(pair.localCandidateId) || {}, r = all.get(pair.remoteCandidateId) || {}; far = { lt: l.candidateType, rt: r.candidateType, pr: l.relayProtocol || l.protocol }; }
        all.forEach((r) => {
          if (r.type !== "inbound-rtp" || r.kind !== "video") return;
          Object.assign(more, { lost: r.packetsLost, fz: r.freezeCount, fzms: Math.round((r.totalFreezesDuration || 0) * 1000), drop: r.framesDropped, pli: r.pliCount });
          if (stat && r.freezeCount > stat.fz) freezeAt = t;
          if (stat && r.packetsReceived > stat.pr) more.loss = Math.round(Math.max(0, r.packetsLost - stat.pl) / (r.packetsReceived - stat.pr + Math.max(0, r.packetsLost - stat.pl)) * 100);
          const x = { b: r.bytesReceived, n: r.framesDecoded, e: r.jitterBufferEmittedCount, j: r.jitterBufferDelay, dt: r.totalDecodeTime, t, fz: r.freezeCount, pl: r.packetsLost, pr: r.packetsReceived };
          if (stat && x.n > stat.n && x.e > stat.e) {
            out.kbps = Math.round((x.b - stat.b) * 8 / (t - stat.t));
            const wait = (x.j - stat.j) / (x.e - stat.e) * 1000, dec = (x.dt - stat.dt) / (x.n - stat.n) * 1000;
            if (rtt != null) out.delay_ms = Math.round(rtt / 2 + (encMs || 0) + wait + dec);
            more.jb = Math.round(wait);
          }
          stat = x;
        });
      } catch {}
    }
    if (!running) return;
    if (t - shownAt > 200) freezeAt = t;
    // After a bad patch the browser can go on holding pictures back long after the link is fine again.
    // Then show the relay's picture for a moment and start direct afresh.
    stuckRuns = lead === "direct" && mode === "direct" && more.jb > 220 && rtt < 130 && !(more.loss > 1) ? stuckRuns + 1 : 0;
    if (stuckRuns >= 4 && t - refreshAt > 30000) { stuckRuns = 0; refreshAt = t; refresh = true; benchUntil = t + 4000; note("direct holds pictures back, starting it afresh"); }
    const d = out.delay_ms, sick = t - freezeAt;
    out.path = pathNow();
    // The relay stays bad while the backup gets through: let direct lead. Give the lead back when direct is poor.
    if (lead === "relay") {
      const ill = phoneOn && (mode !== "relay" || state === "stalled" || out.fps < 8 || d > 600);
      relayBad = ill ? relayBad + 1 : Math.max(0, relayBad - 1);
      if (relayBad >= 4 && directLive()) setLead("direct", "the relay stays bad");
    } else if (opts.prefer !== "direct" && mode === "direct") {
      smallRuns = Math.max(out.w, out.h) <= 480 || out.fps < 15 || d > 400 ? smallRuns + 1 : 0;
      if (smallRuns >= 4 && t - leadAt > stay) setLead("relay", "direct is poor");
    }
    // Direct only crawls along: show the relay's picture until direct has been fine for a while.
    badRuns = lead === "direct" && mode === "direct" && t - directSince > 4000 && (out.fps < 6 || out.delay_ms > 900) ? badRuns + 1 : 0;
    if (badRuns >= 3) { badRuns = 0; benchUntil = t + 10000; note("direct is too slow, back to the relay"); }
    out.quality = state === "stalled" || out.fps < 10 || d > 700 || sick < 1500 ? "Bad" : out.fps < 18 || d > 350 || sick < 5000 || more.loss > 8 ? "Weak" : "Good";
    if (out.quality !== word) { word = out.quality; note("quality " + word); }
    emit("stats", out);
    const n = phoneNum, tidy =(o) => Object.fromEntries(Object.entries(o).filter(([k, x]) => x != null && x !== "" && k !== "at"));
    row({ k: "pc", ...tidy({ path: out.path, quality: out.quality, ...(mode === "direct" ? far : {}), fps: out.fps, w: out.w, h: out.h, kbps: out.kbps, delay: out.delay_ms, rtt: out.rtt_ms,
      skipped: relaySkipped, fresh: freshAsks, ws_opens: wsCount, rtc_opens: pcCount, ...more }) });
    if (n.at && t - n.at < 1500) row({ k: "phone", ...tidy(n) });
  }
  let word = "";
  const pathNow = () => mode === "relay" ? "websocket" : mode !== "direct" ? "" : String(phoneNum.path).startsWith("turn-") ? (phoneNum.path === "turn-pc" ? "turn-" + (far.pr || "udp") : phoneNum.path) : far.lt === "relay" ? "turn-" + far.pr : "direct";

  // ---------- black box: numbers only. No keys, addresses or places. ----------
  // POST /cam-log, JSON: {"v":1,"run":"<this page's id>","rows":[{"ts":<unix ms>,"k":"pc"|"phone"|"event",...}]}
  const RUN = Math.random().toString(36).slice(2, 8);
  let rows = [], unsaved = [], logBad = false, notes = 0, noteAt = -1e9, sending = false;
  function row(o) {
    rows.push({ ts: Date.now(), ...o });
    if (opts.save) { unsaved.push(rows[rows.length - 1]); if (unsaved.length > 3000) unsaved.shift(); }
    if (rows.length > 1500) rows.shift();
    // Without the log on the PC's server: only the odd line, as /note takes few.
    if (logBad && notes < 90 && (o.k === "event" || (o.k === "phone" && now() - noteAt > 30000))) {
      if (o.k === "phone") noteAt = now();
      notes++; fetch("/note", { method: "POST", body: ("camera " + JSON.stringify(o)).slice(0, 290) }).catch(() => {});
    }
  }
  function note(text) { row({ k: "event", what: text }); }
  // opts.save: the relay keeps the numbers, for a page that has no server of its own.
  function save() {
    if (!wsOpen || !unsaved.length) return;
    const some = []; let size = 0;
    while (unsaved.length && some.length < 40 && size < 14000) { size += JSON.stringify(unsaved[0]).length; some.push(unsaved.shift()); }
    tell({ t: "log", run: RUN, rows: some });
  }
  async function sendLog() {
    if (opts.save) return save();
    if (!rows.length || sending || logBad || opts.log === false) return;
    sending = true;
    const some = rows.splice(0, 40);
    try {
      const r = await fetch("/cam-log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ v: 1, run: RUN, rows: some }) });
      if (r.status === 404 || r.status === 405) { logBad = true; note("no /cam-log on this PC, short notes only"); }
    } catch { rows = some.concat(rows).slice(-1500); }
    sending = false;
  }
  let logTimer = 0;
  const api = {
    async start() {
      if (running && !taken) return;
      running = true; taken = false; ever = false; phoneOn = false; wsTries = 0; since = now();
      set("connecting", "Connecting to the relay");
      clearInterval(tick); clearInterval(statTimer);
      tick = setInterval(step, 100); statTimer = setInterval(stats, 1000);
      clearInterval(logTimer); logTimer = setInterval(sendLog, 3000);
      await connect();
    },
    stop() {
      running = false;
      clearInterval(tick); clearInterval(statTimer); clearTimeout(wsTimer); clearTimeout(startTimer); startTimer = 0; clearInterval(logTimer);
      if (wsOpen) tell({ t: "relay", on: false });
      if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; try { ws.close(1000); } catch {} }
      ws = null; wsOpen = phoneOn = relayAsked = false; boot = null; last = null;
      dropDirect(); closeDecoder(); video.srcObject = null; choose(null);
      set("off"); sendLog();
    },
    destroy() {
      api.stop();
      sizer.disconnect(); video.remove(); canvas.remove();
      for (const k in handlers) delete handlers[k];
    },
    // A short text of the last 25 minutes at most: every event, and the numbers once every 10 seconds.
    report() {
      const at = {};
      return rows.filter((r) => r.k === "event" || (r.ts - (at[r.k] || 0) >= 9500 && (at[r.k] = r.ts))).slice(-200)
        .map(({ ts, ...r }) => new Date(ts).toTimeString().slice(0, 8) + " " + JSON.stringify(r)).join("\n");
    },
    phoneUrl: () => (cfg ? cfg.phone_url : ""),        // empty until the settings are loaded
    async qr(target) { await config(); drawQR(target, cfg.phone_url); },
    on(name, fn) { (handlers[name] = handlers[name] || []).push(fn); return api; },
    setQuality(q) { quality = q === "sharp" ? "sharp" : "smooth"; tell({ t: "q", q: quality }); },
    turnPicture(deg) { turn(deg); tell({ t: "rot", rot: deg }); },   // extra: 0, 90, 180 or 270, for a phone nobody can reach
  };
  return api;
}

// ---------- QR code (byte mode, medium error correction, sizes 1 to 15) ----------
const EC_LEN = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24];
const EC_BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10];

function rawModules(v) {
  let r = (16 * v + 128) * v + 64;
  if (v >= 2) { const a = Math.floor(v / 7) + 2; r -= (25 * a - 10) * a - 55; if (v >= 7) r -= 36; }
  return r;
}
function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
  return z;
}
export function makeQR(text) {
  const bytes = new TextEncoder().encode(text);
  let v = 1, cap;
  for (; ; v++) {
    if (v > 15) throw new Error("too long for a QR code");
    cap = Math.floor(rawModules(v) / 8) - EC_LEN[v] * EC_BLOCKS[v];
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= cap * 8) break;
  }
  const bits = [], put = (x, n) => { for (let i = n - 1; i >= 0; i--) bits.push((x >>> i) & 1); };
  put(4, 4); put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let p = 0xec; bits.length < cap * 8; p ^= 0xec ^ 0x11) put(p, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));

  // Error correction, block by block, then woven together.
  const ecLen = EC_LEN[v], nb = EC_BLOCKS[v], raw = Math.floor(rawModules(v) / 8);
  const short = nb - (raw % nb), shortLen = Math.floor(raw / nb);
  const gen = new Array(ecLen).fill(0); gen[ecLen - 1] = 1;
  for (let i = 0, root = 1; i < ecLen; i++, root = gfMul(root, 2))
    for (let j = 0; j < ecLen; j++) { gen[j] = gfMul(gen[j], root); if (j + 1 < ecLen) gen[j] ^= gen[j + 1]; }
  const blocks = [];
  for (let i = 0, k = 0; i < nb; i++) {
    const d = data.slice(k, k += shortLen - ecLen + (i < short ? 0 : 1)), ec = new Array(ecLen).fill(0);
    for (const b of d) { const f = b ^ ec.shift(); ec.push(0); gen.forEach((c, j) => { ec[j] ^= gfMul(c, f); }); }
    blocks.push({ d, ec });
  }
  const code = [];
  for (let i = 0; i <= shortLen - ecLen; i++) for (const b of blocks) if (i < b.d.length) code.push(b.d[i]);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) code.push(b.ec[i]);

  // Fixed patterns.
  const n = v * 4 + 17, m = Array.from({ length: n }, () => new Array(n).fill(false)), fixed = Array.from({ length: n }, () => new Array(n).fill(false));
  const dot = (x, y, on) => { if (x >= 0 && y >= 0 && x < n && y < n) { m[y][x] = !!on; fixed[y][x] = true; } };
  for (let i = 0; i < n; i++) { dot(6, i, i % 2 === 0); dot(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]])
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const r = Math.max(Math.abs(dx), Math.abs(dy)); dot(cx + dx, cy + dy, r !== 2 && r !== 4); }
  if (v >= 2) {
    const na = Math.floor(v / 7) + 2, stepBy = Math.ceil((v * 4 + 4) / (na * 2 - 2)) * 2, pos = [6];
    for (let p = n - 7; pos.length < na; p -= stepBy) pos.splice(1, 0, p);
    pos.forEach((y, i) => pos.forEach((x, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === na - 1) || (i === na - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) dot(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
  }
  if (v >= 7) {
    let r = v; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1f25);
    const b = (v << 12) | r;
    for (let i = 0; i < 18; i++) { const a = n - 11 + (i % 3), c = Math.floor(i / 3); dot(a, c, (b >>> i) & 1); dot(c, a, (b >>> i) & 1); }
  }
  const format = (mask) => {
    let r = mask; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);     // medium = 0
    const b = ((mask << 10) | r) ^ 0x5412, bit = (i) => (b >>> i) & 1;
    for (let i = 0; i <= 5; i++) dot(8, i, bit(i));
    dot(8, 7, bit(6)); dot(8, 8, bit(7)); dot(7, 8, bit(8));
    for (let i = 9; i < 15; i++) dot(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) dot(n - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) dot(8, n - 15 + i, bit(i));
    dot(8, n - 8, 1);
  };
  format(0);
  let k = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? n - 1 - vert : vert;
      if (!fixed[y][x] && k < code.length * 8) { m[y][x] = !!((code[k >>> 3] >>> (7 - (k & 7))) & 1); k++; }
    }
  }
  // Pick the pattern with the fewest long runs and solid squares, so phones read it easily.
  const masks = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
    (x, y) => ((x * y) % 2) + ((x * y) % 3), (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2];
  const flip = (f) => { for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x] && f(x, y) === 0) m[y][x] = !m[y][x]; };
  const cost = () => {
    let c = 0, dark = 0;
    for (let a = 0; a < n; a++) for (const get of [(b) => m[a][b], (b) => m[b][a]]) {
      let run = 1;
      for (let b = 1; b <= n; b++) { if (b < n && get(b) === get(b - 1)) run++; else { if (run >= 5) c += run - 2; run = 1; } }
    }
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (m[y][x]) dark++;
      if (x && y && m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) c += 3;
    }
    return c + Math.abs(dark / (n * n) - 0.5) * 200;
  };
  let best = 0, low = Infinity;
  masks.forEach((f, i) => { format(i); flip(f); const c = cost(); if (c < low) { low = c; best = i; } flip(f); });
  format(best); flip(masks[best]);
  return m;
}
function drawQR(target, text) {
  const m = makeQR(text), n = m.length + 8, s = Math.max(3, Math.floor((target.width || 300) / n));
  target.width = target.height = n * s;
  const c = target.getContext("2d");
  c.fillStyle = "#fff"; c.fillRect(0, 0, n * s, n * s);
  c.fillStyle = "#000";
  m.forEach((row, y) => row.forEach((on, x) => { if (on) c.fillRect((x + 4) * s, (y + 4) * s, s, s); }));
}
