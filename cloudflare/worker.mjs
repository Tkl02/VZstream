import { DurableObject } from "cloudflare:workers";

const id = () => crypto.randomUUID().replaceAll("-", "");
const hex = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const proof = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const deny = status => new Response(null, {status});
const send = (ws, data) => ws.send(JSON.stringify(data));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const h = request.headers;
    if (url.pathname !== "/v1" || url.search || request.method !== "GET") return deny(404);
    if (h.get("Upgrade")?.toLowerCase() !== "websocket" || h.has("Origin")) return deny(403);
    const room = h.get("X-Room");
    const role = h.get("X-Role");
    if (!hex(room) || !proof(h.get("X-Proof")) || !["host","viewer"].includes(role)
        || (role === "viewer" && !hex(h.get("X-Epoch")))) return deny(400);
    const key = h.get("CF-Connecting-IP") || "local";
    if (!(await env.JOINS.limit({key})).success) return deny(429);
    return env.ROOMS.getByName(room).fetch(request);
  }
};

// All room state is tied to accepted sockets. No per-room timers or database writes.
export class Room extends DurableObject {
  active(tag) {
    return this.ctx.getWebSockets(tag).filter(ws => ws.readyState === 1 && !ws.deserializeAttachment()?.left);
  }

  fetch(request) {
    const h = request.headers;
    const creating = h.get("X-Role") === "host";
    const host = this.active("host")[0];
    const auth = h.get("X-Proof");
    const current = host?.deserializeAttachment();
    if (creating && host) return deny(409);
    if (!creating) {
      if (!current || h.get("X-Epoch") !== current.epoch ||
          !crypto.subtle.timingSafeEqual(new TextEncoder().encode(auth), new TextEncoder().encode(current.auth))) return deny(403);
      if (this.active("viewer").length >= 10) return deny(409);
    }
    const [client, ws] = Object.values(new WebSocketPair());
    const peer = creating ? "host" : id();
    const epoch = creating ? id() : current.epoch;
    this.ctx.acceptWebSocket(ws, creating ? ["host"] : ["viewer",peer]);
    ws.serializeAttachment({peer, epoch, auth:creating ? auth : null, start:Date.now(), count:0});
    send(ws,{type:"ready",epoch,peer});
    if (!creating) send(host,{type:"viewer",peer});
    return new Response(null,{status:101,webSocket:client});
  }

  finish(ws) {
    const state = ws.deserializeAttachment();
    if (!state || state.left) return;
    ws.serializeAttachment({...state,left:true});
    const host = this.active("host")[0];
    if (state.peer === "host") {
      for (const viewer of this.active("viewer")) {
        if (viewer.deserializeAttachment().epoch === state.epoch) this.end(viewer);
      }
    } else if (host?.deserializeAttachment().epoch === state.epoch) {
      send(host,{type:"left",peer:state.peer});
    }
  }

  end(ws) {
    if (ws.readyState === 1) {
      send(ws,{type:"ended"});
      ws.close(1000,"ended");
    }
    this.finish(ws);
  }

  webSocketMessage(ws, raw) {
    const state = ws.deserializeAttachment();
    if (!state || state.left) return;
    const owner = state.peer === "host";
    if (Date.now()-state.start >= 5000) {state.start = Date.now(); state.count = 0;}
    if (typeof raw !== "string" || raw.length > 90000 || ++state.count > (owner ? 1400 : 140)) {
      return this.end(ws);
    }
    ws.serializeAttachment(state);
    let msg;
    try { msg = JSON.parse(raw); } catch { return this.end(ws); }
    if (owner && msg?.type === "rotate" && proof(msg.auth)) {
      state.auth = msg.auth;
      state.epoch = id();
      ws.serializeAttachment(state);
      for (const viewer of this.active("viewer")) this.end(viewer);
      send(ws,{type:"rotated",epoch:state.epoch});
      return;
    }
    if (owner && !hex(msg?.peer)) return;
    const target = this.active(owner ? msg.peer : "host")[0];
    if (!target || target.deserializeAttachment().epoch !== state.epoch) return;
    if (owner && msg.type === "kick") return this.end(target);
    if (msg?.type !== "packet" || typeof msg.body !== "string" ||
        !/^[A-Za-z0-9_-]+$/.test(msg.body)) return this.end(ws);
    send(target,{type:"packet",peer:owner ? msg.peer : state.peer,body:msg.body});
  }

  webSocketClose(ws, code, reason) {
    this.finish(ws);
    if (ws.readyState < 2) ws.close(1000,"closed");
  }
  webSocketError(ws) {
    this.finish(ws);
    if (ws.readyState < 2) ws.close(1011,"closed");
  }
}
