// Passes messages between the PC ("pc") and the truck ("car").
// It can't drive the truck itself: every driving message is signed with a key
// that only the PC and the truck have.
// It also serves the phone's camera page and links the phone ("phone") to the
// dashboard ("view"). Video uses its own object, so it can't hold up driving.
import { DurableObject } from "cloudflare:workers";
import PAGE from "./cam.html";
import WATCH from "./watch.html";
import CAMERA from "./camera.txt";      // a copy of pc\web\camera.js
import REMOTE from "./remote.html";     // a helper's phone remote. It talks to the PC only, never to the truck

// lane1 to lane4: extra connections from the phone that carry only pictures.
const LANES = ["lane1", "lane2", "lane3", "lane4"];
const OTHER = { pc: "car", car: "pc", phone: "view", view: "phone", remote: "pc", lane1: "view", lane2: "view", lane3: "view", lane4: "view" };
const isLane = (role) => LANES.includes(role);
const isCam = (role) => role === "phone" || role === "view" || isLane(role);
const MAX_TEXT = 20000;      // connection set-up messages are a few kB
const MAX_FRAME = 600000;    // one video frame
const TURN = "https://rtc.live.cloudflare.com/v1/turn/keys/";
const TURN_LIFE = 14400;     // seconds a TURN password works
const TURN_REUSE = 3600;     // seconds the same one is handed out

// Cloudflare's TURN servers pass video on over UDP when no straight link is possible.
// Needs the secrets TURN_KEY_ID and TURN_KEY_API_TOKEN. Without them: plain STUN, as before.
async function askTurn(env) {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return [];
  const r = await fetch(TURN + encodeURIComponent(env.TURN_KEY_ID) + "/credentials/generate-ice-servers", {
    method: "POST", signal: AbortSignal.timeout(4000),
    headers: { Authorization: "Bearer " + env.TURN_KEY_API_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl: TURN_LIFE }),
  });
  if (!r.ok) { console.log("TURN answered " + r.status); return []; }
  const s = [].concat((await r.json()).iceServers || []).find((x) => x && x.username && x.credential);
  if (!s) return [];
  const all = [].concat(s.urls), udp = all.filter((u) => /^turn:.*:3478\?transport=udp$/.test(u));
  const pick = [udp[0] || all.find((u) => /transport=udp/.test(u)), all.find((u) => /^turns:.*:443\?/.test(u)), all.find((u) => /^turn:.*:3478\?transport=tcp/.test(u))];
  return [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: pick.filter(Boolean), username: s.username, credential: s.credential }];
}

// The same kind of help from the free Open Relay project (metered.ca), 20 GB a month, no card.
// Needs the secrets METERED_APP (the name before .metered.live) and METERED_KEY.
const METERED = "https://APP.metered.live";
async function askMetered(env) {
  if (!env.METERED_KEY || !/^[a-z0-9-]+$/i.test(env.METERED_APP || "")) return [];
  const r = await fetch(METERED.replace("APP", env.METERED_APP) + "/api/v1/turn/credentials?apiKey=" + encodeURIComponent(env.METERED_KEY), { signal: AbortSignal.timeout(4000) });
  if (!r.ok) { console.log("Open Relay answered " + r.status); return []; }
  const all = [].concat(await r.json()).filter((s) => s && s.username && s.credential).map((s) => ({ ...s, urls: String([].concat(s.urls)[0]) }));
  const pick = [all.find((s) => /^turn:/.test(s.urls) && !/transport=tcp/.test(s.urls)), all.find((s) => /^turns:/.test(s.urls)) || all.find((s) => /:443\?transport=tcp/.test(s.urls))].filter(Boolean);
  return pick.length ? [{ urls: "stun:stun.cloudflare.com:3478" }, ...pick.map(({ urls, username, credential }) => ({ urls, username, credential }))] : [];
}

async function sameKey(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all(
    [a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v)))
  );
  return crypto.subtle.timingSafeEqual(x, y);
}

// The camera has its own key, made from the relay key. It can't be turned back into it.
async function camKey(relayKey, what = "cam-v1") {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    "raw", enc.encode(relayKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(what)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

function camPage(url, page = PAGE) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const ws = (url.protocol === "https:" ? "wss://" : "ws://") + url.host;
  return new Response(page.replaceAll("__NONCE__", nonce), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        `default-src 'none'; script-src 'nonce-${nonce}'${page === WATCH ? " " + url.origin + "/watch.js" : ""}; style-src 'nonce-${nonce}'; ` +
        `connect-src ${ws}; media-src 'self' blob: mediastream:; img-src data:; ` +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Permissions-Policy": "camera=(self), geolocation=(self), accelerometer=(self), gyroscope=(self), magnetometer=(self), screen-wake-lock=(self), microphone=()",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function camSocket(request, env, url) {
  const lane = url.searchParams.get("lane"), who = url.searchParams.get("role");
  const role = who === "phone" && lane ? "lane" + lane : who === "phone" || who === "view" ? who : "";
  if (!isCam(role)) return new Response("Not found\n", { status: 404 });
  const protocols = (request.headers.get("Sec-WebSocket-Protocol") || "").split(",").map((s) => s.trim());
  const key = (protocols.find((p) => p.startsWith("k.")) || "").slice(2);
  if (!env.RELAY_KEY || !protocols.includes("rc-cam") ||
      !(await sameKey(key, await camKey(env.RELAY_KEY)))) {
    return new Response("Wrong key\n", { status: 403 });
  }
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    return new Response("Key OK\n");
  }
  // Pass on only what the object needs, not the key. "net" tells whether the phone is on the PC's own Wi-Fi.
  const cf = request.cf || {}, ip = request.headers.get("CF-Connecting-IP") || "";
  const net = { ip: ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip, asn: cf.asn || 0, org: String(cf.asOrganization || "").slice(0, 60), colo: cf.colo || "" };
  return env.TRUCK.get(env.TRUCK.idFromName("video")).fetch(
    new Request("https://video/" + role, { headers: { Upgrade: "websocket", "X-Net": encodeURIComponent(JSON.stringify(net)) } }));
}

// The phone remote has its own key, so the camera link can never drive.
async function remoteSocket(request, env) {
  const protocols = (request.headers.get("Sec-WebSocket-Protocol") || "").split(",").map((s) => s.trim());
  const key = (protocols.find((p) => p.startsWith("k.")) || "").slice(2);
  if (!env.RELAY_KEY || !protocols.includes("rc-remote") || !(await sameKey(key, await camKey(env.RELAY_KEY, "remote-v1")))) {
    return new Response("Wrong key\n", { status: 403 });
  }
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") return new Response("Key OK\n");
  return env.TRUCK.get(env.TRUCK.idFromName("truck")).fetch(new Request("https://truck/remote", { headers: { Upgrade: "websocket" } }));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/") return new Response("RC truck relay is running.\n");
    if (path === "/cam" && request.method === "GET") return camPage(url);
    // A screen for any computer's browser. It only shows the camera. The key is in the link, after the #.
    if (path === "/watch" && request.method === "GET") return camPage(url, WATCH);
    if (path === "/watch.js" && request.method === "GET") {
      return new Response(CAMERA, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }
    if (path === "/cam-ws") return camSocket(request, env, url);
    if (path === "/remote" && request.method === "GET") return camPage(url, REMOTE);
    if (path === "/remote-ws") return remoteSocket(request, env);
    if (path !== "/pc" && path !== "/car" && path !== "/cam-log") return new Response("Not found\n", { status: 404 });
    const key = request.headers.get("X-Relay-Key") || "";
    if (!env.RELAY_KEY || !(await sameKey(key, env.RELAY_KEY))) {
      return new Response("Wrong key\n", { status: 403 });
    }
    if (path === "/cam-log") return env.TRUCK.get(env.TRUCK.idFromName("video")).fetch("https://video/log");
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("Key OK\n");
    }
    return env.TRUCK.get(env.TRUCK.idFromName("truck")).fetch(request);
  },
};

export class Truck extends DurableObject {
  async fetch(request) {
    const role = new URL(request.url).pathname.slice(1);
    if (role === "log") return new Response(this.log().exec("SELECT text FROM (SELECT id, text FROM log ORDER BY id DESC LIMIT 1500) ORDER BY id").toArray().map((r) => r.text).join("\n"));
    // Only one of each at a time: the newest one wins.
    for (const old of this.ctx.getWebSockets(role)) {
      try { old.close(4000, "replaced"); } catch {}
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [role]);
    if (isCam(role)) {
      // "p" is answered with "P" without waking the object. Pages use it to spot a dead link.
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("p", "P"));
      if (isLane(role)) {
        return new Response(null, {
          status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "rc-cam" },
        });
      }
      try { server.serializeAttachment(JSON.parse(decodeURIComponent(request.headers.get("X-Net")))); } catch {}
      const on = this.ctx.getWebSockets(OTHER[role]).some((w) => w.readyState === WebSocket.OPEN);
      server.send(JSON.stringify({ t: "peer", on }));
      this.send(OTHER[role], JSON.stringify({ t: "join", role }));
      this.sendNet();
      this.ctx.waitUntil(this.sendServers(server));
      return new Response(null, {
        status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "rc-cam" },
      });
    }
    if (role === "remote") {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("p", "P"));
      return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "rc-remote" } });
    }
    this.send(OTHER[role], "J," + role); // "someone joined"
    return new Response(null, { status: 101, webSocket: client });
  }

  send(role, data) {
    for (const ws of this.ctx.getWebSockets(role)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try { ws.send(data); } catch {}
    }
  }

  // Tells both sides whose internet the phone uses, and whether it is the PC's own. No addresses are sent.
  sendNet() {
    const [a, b] = ["phone", "view"].map((r) => this.ctx.getWebSockets(r).filter((w) => w.readyState === WebSocket.OPEN).map((w) => w.deserializeAttachment()).pop());
    if (!a || !b) return;
    const same = a.ip && a.ip === b.ip ? "yes" : a.asn && a.asn === b.asn ? "maybe" : "no";
    const m = JSON.stringify({ t: "net", same, org: a.org, colo: a.colo, pc: b.colo });
    this.send("phone", m); this.send("view", m);
  }

  // The camera's numbers from the last tests. No keys, addresses or places.
  log() {
    const sql = this.ctx.storage.sql;
    if (!this.logReady) { sql.exec("CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT)"); this.logReady = true; }
    return sql;
  }
  keep(text) {
    const id = this.log().exec("INSERT INTO log (text) VALUES (?) RETURNING id", text).one().id;
    if (id % 100 === 0) this.log().exec("DELETE FROM log WHERE id < ?", id - 4000);
  }

  async sendServers(ws) {
    if (!this.turn || Date.now() - this.turn.at > TURN_REUSE * 1000) {
      const mine = this.turn = { at: Date.now(), list: askTurn(this.env).catch(() => []).then((l) => (l.length ? l : askMetered(this.env))).catch(() => []) };
      if (!(await mine.list).length && this.turn === mine) mine.at = Date.now() - (TURN_REUSE - 30) * 1000;   // failed or not set up: ask again in 30 s
    }
    const list = await this.turn.list;
    try { ws.send(JSON.stringify({ t: "servers", list })); } catch {}
  }

  async webSocketMessage(ws, message) {
    const [role] = this.ctx.getTags(ws);
    const text = typeof message === "string";
    const ok = !isCam(role) ? text && message.length <= 300
      : text ? message.length <= MAX_TEXT && !isLane(role)
      : (role === "phone" || isLane(role)) && message.byteLength <= MAX_FRAME;
    if (!ok) {
      ws.close(4001, "bad message");
      return;
    }
    if (ws.readyState !== WebSocket.OPEN && isCam(role)) return; // a replaced phone or page
    if (isCam(role) && message === '{"t":"servers"}') return this.sendServers(ws);
    if (role === "view" && text && message.startsWith('{"t":"log"')) return this.keep(message);
    // The remote only ever reaches the PC, and the PC's "M," messages only reach the remote.
    if (role === "remote") return this.send("pc", "R," + message);
    if (role === "pc" && message.startsWith("M,")) return this.send("remote", message.slice(2));
    this.send(OTHER[role], message);
  }

  async webSocketClose(ws, code) {
    const [role] = this.ctx.getTags(ws);
    if (!isLane(role) && this.ctx.getWebSockets(role).every((w) => w === ws || w.readyState !== WebSocket.OPEN)) {
      this.send(OTHER[role], isCam(role) ? JSON.stringify({ t: "leave", role }) : "L," + role); // "someone left"
    }
    try { ws.close(code >= 3000 ? code : 1000); } catch {}
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws, 1000);
  }
}
