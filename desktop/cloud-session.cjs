const { createHash, randomBytes, createCipheriv, createDecipheriv, hkdfSync } = require("node:crypto");
const WebSocket = require("ws");

const prefix = "DSTREAM4.";
const id = v => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const proof = key => createHash("sha256").update("DStream/4/access").update(key).digest("hex");
const errors = {
  403: "O convite expirou ou a transmissão foi encerrada.",
  409: "Sala ocupada ou limite de 10 espectadores atingido.",
  429: "Limite de conexões atingido. Aguarde um minuto.",
};

function parseInvite(value) {
  if (typeof value === "string" && value.startsWith(prefix) && value.length === prefix.length + 86) {
    const payload = value.slice(prefix.length);
    const bytes = Buffer.from(payload, "base64url");
    if (bytes.length === 64 && bytes.toString("base64url") === payload) {
      return {room:bytes.toString("hex",0,16), epoch:bytes.toString("hex",16,32), secret:bytes.subarray(32)};
    }
  }
  throw Error("Use o convite DSTREAM4 completo e a mesma versão do app.");
}

function endpoint(value) {
  if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/?$/i.test(value ?? "")) {
    throw Error("Este build ainda não tem um Worker configurado. Consulte CLOUDFLARE.md.");
  }
  return "wss://" + new URL(value).hostname + "/v1";
}

// The Worker receives a separate admission proof. The invite secret never leaves
// the two clients. New room epochs and peer IDs isolate replays between sessions.
function channel(secret, epoch, peer, owner) {
  const derive = direction => hkdfSync("sha256", secret, Buffer.from(epoch,"hex"),
    "DStream/4/" + peer + "/" + direction, 32);
  const outgoing = derive(owner ? "host" : "viewer");
  const incoming = derive(owner ? "viewer" : "host");
  let sent = 0, received = 0;
  return {
    seal(message) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", outgoing, iv);
      const data = cipher.update(JSON.stringify([++sent,message]));
      return Buffer.concat([iv,data,cipher.final(),cipher.getAuthTag()]).toString("base64url");
    },
    open(body) {
      const bytes = Buffer.from(body,"base64url");
      const decipher = createDecipheriv("aes-256-gcm", incoming, bytes.subarray(0,12));
      decipher.setAuthTag(bytes.subarray(-16));
      const [counter, message] = JSON.parse(Buffer.concat([
        decipher.update(bytes.subarray(12,-16)),decipher.final()
      ]).toString("utf8"));
      if (counter !== received + 1) throw Error("Sequência inválida");
      received = counter;
      return message;
    },
  };
}

function allowed(message, fromHost) {
  const {type,data} = message;
  if (type === "full" || type === "probe") return fromHost && data === undefined;
  if (type === "ice") return typeof data?.candidate === "string" && data.candidate.length <= 2048 &&
    /^candidate:\S+\s+\d+\s+udp\s+\d+\s+\S+\s+\d+\s+typ\s+(host|srflx|prflx)(?:\s|$)/i.test(data.candidate);
  return type === (fromHost ? "offer" : "answer") && data?.type === type && typeof data.sdp === "string"
    && data.sdp.length < 62000 && validControlSection(data.sdp);
}

// Only the WebRTC SCTP transport used by our negotiated DataChannel.
function validControlSection(sdp) {
  const sections = sdp.split(/\r?\n/).filter(line=>/^m=application\b/i.test(line));
  return sections.length === 1 && /^m=application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/.test(sections[0]);
}

function connect(url, owner, value, emit, failure) {
  const session = owner ? { room:randomBytes(16).toString("hex"), secret:randomBytes(32) } : parseInvite(value);
  const headers = {"X-Role":owner ? "host" : "viewer", "X-Room":session.room, "X-Proof":proof(session.secret)};
  if (!owner) headers["X-Epoch"] = session.epoch;
  const ws = new WebSocket(url, {headers, handshakeTimeout:9000, followRedirects:false,
    maxPayload:90000, perMessageDeflate:false});
  const peers = new Map();
  let closed = false, self, next, rotationTimer, heartbeat, alive = true;
  const code = session.room.slice(0,8).toUpperCase();
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(rotationTimer);
    peers.clear();
    ws.close(1000,"bye");
    const timer = setTimeout(()=>ws.terminate(),1500);
    timer.unref();
    ws.once("close",()=>clearTimeout(timer));
  }
  function fail(reason,retry = false) {
    if (closed) return;
    close();
    failure(reason, retry && !owner && !!self);
  }
  function send(message) {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 512*1024) return fail("Canal de sinalização congestionado.");
    ws.send(JSON.stringify(message));
  }
  function setup(rotated) {
    const invite = prefix + Buffer.concat([Buffer.from(session.room+session.epoch,"hex"),session.secret]).toString("base64url");
    emit({type:"setup",invite,rotated});
  }
  function packet(peer, message) {
    const link = peers.get(peer);
    if (link) send({type:"packet",peer,body:link.box.seal(message)});
  }
  function remove(peer) {
    if (peers.delete(peer)) emit(JSON.stringify({type:"left",peer}));
  }
  function receive(msg) {
    const {type,peer,epoch} = msg;
    if (type === "ended") return fail("A transmissão terminou ou o seu acesso foi removido.");
    if (type === "ready" && !self && id(epoch)) {
      if (owner ? peer !== "host" : (!id(peer) || epoch !== session.epoch)) throw Error();
      self = peer;
      session.epoch = epoch;
      if (owner) setup(false);
      else {
        peers.set(peer,{box:channel(session.secret,epoch,peer,false),authenticated:true});
        packet(peer,{type:"hello"});
      }
      emit(JSON.stringify({type:"ready",code}));
      return;
    }
    if (!self) throw Error();
    if (owner && type === "rotated" && next && id(epoch)) {
      clearTimeout(rotationTimer);
      peers.clear();
      session.epoch = epoch;
      session.secret = next;
      next = undefined;
      setup(true);
      return;
    }
    if (!id(peer)) throw Error();
    if (owner && type === "viewer" && !peers.has(peer) && peers.size < 10) {
      peers.set(peer,{box:channel(session.secret,session.epoch,peer,true),authenticated:false,created:Date.now()});
      return;
    }
    if (owner && type === "left") return remove(peer);
    const link = peers.get(peer);
    if (!link || type !== "packet") return;
    try {
      const message = link.box.open(msg.body);
      if (owner && !link.authenticated && message.type === "hello") {
        link.authenticated = true;
        emit(JSON.stringify({type:"viewer",peer}));
      } else if (link.authenticated && allowed(message,!owner)) {
        if (message.type === "full") return fail("A sala atingiu o limite de 10 espectadores.");
        emit(JSON.stringify({type:message.type, data:message.data, peer:owner ? peer : undefined}));
      } else throw Error();
    } catch {
      if (!owner) throw Error();
      send({type:"kick",peer});
      remove(peer);
    }
  }
  ws.on("message",(bytes,binary)=>{
    if (closed) return;
    try {
      if (binary) throw Error();
      receive(JSON.parse(bytes.toString()));
    } catch { fail("A sinalização não passou na validação de segurança."); }
  });
  ws.on("open",()=>{
    if (closed) return;
    heartbeat = setInterval(()=>{
      if (!alive) return fail("Conexão com a sala interrompida.",true);
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
      for (const [peer,link] of peers) {
        if (!link.authenticated && Date.now()-link.created > 10000) {
          send({type:"kick",peer});
          remove(peer);
        }
      }
    },20000);
  });
  ws.on("pong",()=>{alive=true;});
  ws.on("unexpected-response",(_,res)=>{
    res.resume();
    fail(errors[res.statusCode] ?? "Sinalização indisponível. Verifique o Worker e a cota gratuita.");
  });
  ws.on("error",()=>fail("Não foi possível conectar à sala. Verifique a rede e o Worker.",true));
  ws.on("close",code=>fail("A conexão com a sala foi encerrada.",code !== 1000));
  return {
    close,
    post(raw) {
      if (!self || closed || typeof raw !== "string" || Buffer.byteLength(raw) > 65536) return;
      try {
        const message = JSON.parse(raw);
        if (owner && message.type === "rotate" && !next) {
          next = randomBytes(32);
          send({type:"rotate",auth:proof(next)});
          rotationTimer = setTimeout(()=>fail("A revogação não foi confirmada. A sala foi encerrada."),8000);
          return;
        }
        const peer = owner ? message.peer : self;
        if (owner && message.type === "kick" && peers.has(peer)) {
          send({type:"kick",peer});
          remove(peer);
        } else if (peers.get(peer)?.authenticated && allowed(message,owner)) {
          packet(peer,{type:message.type,data:message.data});
        }
      } catch { fail("Falha na negociação da transmissão."); }
    }
  };
}

module.exports = {connect, parseInvite, endpoint, channel};
