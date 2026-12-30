export type Profile = { height: 480 | 720 | 1080 | 1440; fps: 30 | 60 };
export const initialProfile: Profile = { height: 720, fps: 30 };

type Signal =
  | { type: "ready"; code: string }
  | { type: "error"; code: string }
  | { type: "viewer" | "left"; peer: string }
  | { type: "offer" | "answer"; peer?: string; data: RTCSessionDescriptionInit }
  | { type: "ice"; peer?: string; data: RTCIceCandidateInit }
  | { type: "ended" };

declare global {
  interface Window {
    dstreamSignaling?: {
      open(request: string, mode: "host" | "viewer", value: string): Promise<void>;
      close(request: string): Promise<void>;
    };
  }
}


const signalErrors: Record<string, string> = {
  invalid: "Convite inválido ou transmissão encerrada.",
  limited: "Muitas tentativas de acesso. Aguarde um minuto e tente novamente.",
  full: "A sala atingiu o limite de 10 espectadores.",
  busy: "O serviço de sinalização está ocupado. Tente novamente.",
};

function bitrate(profile: Profile) {
  const base = { 480: 1_600_000, 720: 3_000_000, 1080: 5_000_000, 1440: 9_000_000 }[profile.height];
  return profile.fps === 60 ? Math.round(base * 1.55) : base;
}

interface RoomCallbacks {
  ready: (code: string, invite?: string) => void;
  invitation?: (state: "open" | "opening" | "closed" | "offline", invite?: string, rotated?: boolean) => void;
  warning?: (message: string) => void;
  viewers?: (ids: string[]) => void;
  stats?: (id: string, summary: string) => void;
  error: (message: string, retryable?: boolean | "direct") => void;
  count?: (count: number) => void;
  stream?: (stream: MediaStream) => void;
  connected?: () => void;
  audioAvailable?: (available: boolean) => void;
}

type Peer = {
  connection: RTCPeerConnection;
  pendingIce: RTCIceCandidateInit[];
  local: Routes;
  remote: Routes;
  rejected: number;
  stunCode?: number;
  onAnswer?: () => void;
  timeout: number;
  udpReady: boolean;
  wasConnected: boolean;
  retry?: number;
  restarts: number;
  control: RTCDataChannel;
  routeReady: boolean;
  lastVideo?: { timestamp: number; bytes: number; frames: number };
  media?: MediaStream;
  audioSender?: RTCRtpSender;
  stopWatching?: () => void;
};

// Store only route kinds and error codes. ICE strings, addresses and credentials
// must never appear in a status message or diagnostic report.
type Routes = { udp: boolean; mapped: boolean };

function noteRoute(routes: Routes, value?: string) {
  if (!value || !isDirectUdpCandidate(value)) return;
  routes.udp = true;
  if (/\styp\ssrflx(?:\s|$)/i.test(value)) routes.mapped = true;
}

function noteDescription(routes: Routes, description: RTCSessionDescriptionInit) {
  for (const line of description.sdp?.split(/\r?\n/) ?? []) {
    if (line.startsWith("a=candidate:")) noteRoute(routes, line.slice(2));
  }
}

// Candidate-pair counters can include earlier ICE attempts on this connection.
async function checks(connection: RTCPeerConnection) {
  try {
    const stats = await Promise.race([
      connection.getStats(),
      new Promise<undefined>(resolve => window.setTimeout(resolve, 350)),
    ]);
    if (!stats) return;
    let sent = 0, received = 0, replies = 0, pairs = 0;
    stats.forEach(row => {
      if (row.type !== "candidate-pair") return;
      pairs++;
      sent += row.requestsSent ?? 0;
      received += row.requestsReceived ?? 0;
      replies += row.responsesReceived ?? 0;
    });
    if (pairs) return { sent, received, replies };
  } catch { /* Diagnostics are optional. */ }
}

type CheckCounts = Awaited<ReturnType<typeof checks>>;

function noInbound(counts: CheckCounts) {
  return !!counts && counts.sent > 0 && counts.received === 0 && counts.replies === 0;
}

function explainFailure(peer: Peer, host: boolean, counts: CheckCounts) {
  const pc = peer.connection;
  const label = (routes: Routes) => routes.mapped ? "STUN" : routes.udp ? "UDP" : "nenhuma";
  const context = [
    "local " + label(peer.local), "remota " + label(peer.remote),
    "ICE " + pc.iceConnectionState,
    ...(peer.stunCode && !peer.local.mapped ? ["STUN " + peer.stunCode] : []),
    ...(counts ? ["testes enviados " + counts.sent + ", recebidos " + counts.received + ", respostas " + counts.replies] : []),
    ...(peer.rejected ? ["recusadas " + peer.rejected] : []),
  ].join(" · ");
  let cause: string;
  if (!pc.remoteDescription) {
    cause = host ? "A resposta do espectador não chegou." : "A oferta do transmissor não chegou.";
  } else if (pc.signalingState !== "stable") {
    cause = "A renegociação da conexão não foi concluída.";
  } else if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
    cause = "Há uma rota ICE, mas o canal de mídia seguro por UDP não foi confirmado.";
  } else if (!peer.local.udp) {
    cause = "Este PC não anunciou nenhuma rota UDP.";
  } else if (!peer.remote.udp) {
    cause = "Nenhuma rota UDP do outro PC foi aceita.";
  } else if (!peer.local.mapped && peer.stunCode) {
    cause = "O STUN falhou neste PC e nenhuma rota direta conectou.";
  } else if (!peer.local.mapped || !peer.remote.mapped) {
    cause = "Sem conexão direta. Faltou uma rota STUN em pelo menos um PC.";
  } else if (noInbound(counts)) {
    cause = "Os dois PCs anunciaram rotas, mas este PC não recebeu testes nem respostas UDP. Verifique a rede dos dois PCs e tente outra conexão em um deles.";
  } else {
    cause = "Os dois PCs anunciaram rotas STUN, mas não foi possível estabelecer o UDP direto.";
  }
  return (peer.wasConnected ? "A conexão direta caiu. " : "") + cause + " [" + context + "]";
}

function isDirectUdpCandidate(candidate: string) {
  return /^candidate:\S+\s+\d+\s+udp\s+\d+\s+\S+\s+\d+\s+typ\s+(host|srflx|prflx)(?:\s|$)/i.test(candidate);
}

function udpDescription({ type, sdp }: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  return {
    type,
    sdp: sdp?.split(/\r?\n/)
      .filter(line => !line.startsWith("a=candidate:") || isDirectUdpCandidate(line.slice(2)))
      .join("\r\n"),
  };
}

function isDirectUdpEndpoint(candidate: RTCIceCandidate) {
  return candidate.protocol === "udp" && (candidate.type === "host" || candidate.type === "srflx" || candidate.type === "prflx");
}

function preferScreenCodec(transceiver: RTCRtpTransceiver) {
  const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs;
  if (!codecs) return;

  const preferred = codecs.filter((codec) => codec.mimeType.toLowerCase() === "video/h264");
  const alternatives = codecs.filter((codec) => codec.mimeType.toLowerCase() !== "video/h264");
  transceiver.setCodecPreferences([...preferred, ...alternatives]);
}

export class DirectRoom {
  private transport?: MessagePort;
  private bridge = window.dstreamSignaling;
  private invite?: string;
  private peers = new Map<string, Peer>();
  private closed = false;
  private messageQueue = Promise.resolve();
  private profile = initialProfile;
  private audioAvailable = false;

  private opened = false;
  private paused = false;
  private reconnect?: number;
  private attempts = 0;
  private stableSignal?: number;
  private deadline?: number;
  private request?: string;

  constructor(private source: MediaStream | null, value: string, private callbacks: RoomCallbacks) {
    this.openLobby(value);
  }

  private openLobby(value: string) {
    if (this.closed || this.paused || this.request) return;
    const request = this.request = crypto.randomUUID();
    this.deadline = window.setTimeout(() => this.lostLobby("O serviço de salas não respondeu."), 20000);
    if (!this.bridge) {
      queueMicrotask(() => this.fail("Abra o aplicativo desktop para usar um convite."));
      return;
    }
    window.addEventListener("message", this.attach);
    void this.bridge.open(request, this.source ? "host" : "viewer", value).catch((error: Error) => {
      if (request === this.request) this.lostLobby(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ""));
    });
  }

  // Dropping the lobby must never dispose an established RTCPeerConnection.
  private releaseLobby() {
    const request = this.request;
    this.request = undefined;
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.stableSignal);
    window.clearTimeout(this.reconnect);
    window.removeEventListener("message", this.attach);
    this.transport?.close();
    this.transport = undefined;
    if (request) void this.bridge?.close(request).catch(() => undefined);
  }

  private lostLobby(message: string, retryable = false) {
    if (!this.request || this.closed) return;
    this.releaseLobby();
    if (!this.source) {
      const peer = this.peers.get("");
      // The last candidates and the DataChannel handshake can cross in flight.
      if (peer?.connection.remoteDescription) return;
      return this.fail(message, retryable);
    }
    if (!this.opened) return this.fail(message);
    this.invite = undefined;
    this.callbacks.invitation?.("offline");
    this.callbacks.warning?.("Sinalização indisponível. As conexões P2P continuam. Ao reabrir, compartilhe o novo convite.");
    const delay = [5000, 15000, 45000][this.attempts++];
    if (delay) this.reconnect = window.setTimeout(() => this.openLobby(""), delay);
  }

  private attach = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== location.origin || !this.request ||
        event.data?.type !== "dstream-signaling-port" || event.data.request !== this.request || !event.ports[0]) return;
    window.removeEventListener("message", this.attach);
    const port = this.transport = event.ports[0];
    port.onmessageerror = () => {
      if (this.transport === port) this.lostLobby("A sinalização foi interrompida.");
    };
    port.onmessage = ({ data }) => {
      this.messageQueue = this.messageQueue.then(async () => {
        if (this.closed || this.transport !== port) return;
        if (typeof data === "string") {
          await this.receive(JSON.parse(data) as Signal);
        } else if (data?.type === "failure") {
          if (data.fatal) this.fail(data.message);
          else this.lostLobby(data.message, data.retryable);
        } else if (data?.type === "setup" && this.source) {
          this.invite = data.invite;
        }
      }).catch(() => {
        if (this.transport === port) this.lostLobby("Não foi possível negociar a conexão.");
      });
    };
  };

  close() {
    if (this.closed) return;
    this.closed = true;
    this.releaseLobby();
    for (const id of this.peers.keys()) this.remove(id);
  }

  private fail(message: string, retryable: boolean | "direct" = false) {
    if (this.closed) return;
    this.close();
    this.callbacks.error(message, retryable);
  }

  private send(message: object) {
    this.transport?.postMessage(JSON.stringify(message));
  }

  // Closing admissions retires the old invite. Only a new lobby can admit more viewers.
  setAdmissions(open: boolean) {
    if (!this.source || this.closed || !this.opened) return;
    this.paused = !open;
    this.releaseLobby();
    this.invite = undefined;
    for (const [id, peer] of this.peers) if (!peer.wasConnected) this.remove(id);
    this.callbacks.invitation?.(open ? "opening" : "closed");
    if (open) {
      this.attempts = 0;
      this.openLobby("");
    }
  }

  rotate() {
    if (!this.source || this.closed || !this.opened) return;
    // Revoke locally before attempting any network operation, including if offline.
    for (const id of this.peers.keys()) this.remove(id);
    this.setAdmissions(!this.paused && !!this.invite);
  }

  kick(id: string) {
    const peer = this.peers.get(id);
    if (!this.source || !peer) return;
    if (!peer.wasConnected) this.send({type:"kick", peer:id});
    this.remove(id);
  }

  private control(peer: Peer, command: "hello" | "ready" | "live" | "audio-on" | "audio-off" | "bye") {
    if (peer.control.readyState !== "open") return;
    try { peer.control.send(command); } catch { peer.control.close(); }
  }

  private remove(id: string) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    window.clearTimeout(peer.timeout);
    window.clearTimeout(peer.retry);
    this.control(peer, "bye");
    peer.control.onmessage = null;
    peer.control.onopen = null;
    peer.control.onclose = null;
    peer.control.onerror = null;
    peer.control.close();
    peer.connection.ondatachannel = null;
    peer.stopWatching?.();
    peer.connection.onconnectionstatechange = null;
    peer.connection.oniceconnectionstatechange = null;
    peer.connection.onicecandidate = null;
    peer.connection.onicecandidateerror = null;
    peer.connection.ontrack = null;
    peer.connection.close();
    this.updateCount();
  }

  private updateCount() {
    const connected = [...this.peers.values()].filter((peer) => peer.udpReady);
    this.callbacks.count?.(connected.length);
    this.callbacks.viewers?.([...this.peers.keys()]);
  }

  private createPeer(id: string) {
    const connection = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }], iceTransportPolicy: "all", bundlePolicy: "max-bundle" });
    const directFailure = async () => {
      if (this.peers.get(id) !== peer) return;
      const counts = await checks(connection);
      if (this.peers.get(id) !== peer || peer.udpReady) return;
      const reason = explainFailure(peer, !!this.source, counts);
      if (this.source) {
        this.callbacks.warning?.(reason);
        this.remove(id);
      } else {
        // A new viewer admission gives both endpoints fresh peer connections.
        // Keep explicit kicks, expired invites and protocol failures terminal.
        const retry = peer.wasConnected || (peer.local.mapped && peer.remote.mapped && noInbound(counts));
        this.fail(reason, retry ? "direct" : false);
      }
    };
    const peer: Peer = {
      local: {udp:false,mapped:false},
      remote: {udp:false,mapped:false},
      rejected: 0,
      connection,
      pendingIce: [],
      control: connection.createDataChannel("dstream-control-v1", { negotiated: true, id: 0, ordered: true }),
      routeReady: false,
      timeout: window.setTimeout(directFailure, this.source ? 20000 : 23000),
      udpReady: false, wasConnected: false, restarts: 0,
    };
    this.peers.set(id, peer);
    this.updateCount();

    const control = peer.control;
    let hello = false;
    let acknowledged = false;
    const connected = () => {
      if (peer.udpReady || this.peers.get(id) !== peer) return;
      const first = !peer.wasConnected;
      peer.udpReady = true;
      peer.wasConnected = true;
      window.clearTimeout(peer.retry);
      peer.retry = undefined;
      window.clearTimeout(peer.timeout);
      if (first) {
        // No more discovery servers for this PC. ICE connectivity checks between
        // peers continue independently of the lobby.
        try { connection.setConfiguration({...connection.getConfiguration(), iceServers: []}); } catch { /* Existing transport stays active. */ }
        if (!this.source) this.releaseLobby();
      }
      if (!this.source) {
        this.callbacks.connected?.();
        if (peer.media) this.callbacks.stream?.(peer.media);
      }
      this.updateCount();
    };

    // Both endpoints must verify their UDP route before the host commits and
    // tells the viewer to release WSS. A WebSocket close can then race safely.
    const handshake = () => {
      if (!peer.routeReady || control.readyState !== "open") return;
      if (peer.wasConnected) return connected();
      if (this.source && !hello) {
        hello = true;
        this.control(peer, "hello");
      } else if (!this.source && hello && !acknowledged) {
        acknowledged = true;
        this.control(peer, "ready");
      } else if (this.source && acknowledged) {
        connected();
        this.control(peer, "live");
        this.control(peer, peer.audioSender?.track && this.audioAvailable ? "audio-on" : "audio-off");
      }
    };
    const controlLost = () => {
      if (this.peers.get(id) !== peer) return;
      if (this.source) this.remove(id);
      else this.fail("A transmissão terminou ou o canal P2P foi fechado.");
    };
    control.onopen = handshake;
    control.onclose = controlLost;
    control.onerror = controlLost;
    control.onmessage = ({data}) => {
      if (this.peers.get(id) !== peer) return;
      if (data === "bye") return controlLost();
      if (this.source) {
        if (data !== "ready" || !hello || acknowledged) return this.kick(id);
        acknowledged = true;
        handshake();
      } else if (data === "hello" && !hello) {
        hello = true;
        handshake();
      } else if (data === "live" && acknowledged && !peer.wasConnected) {
        if (!peer.routeReady) return controlLost();
        connected();
      } else if (peer.wasConnected && (data === "audio-on" || data === "audio-off")) {
        this.callbacks.audioAvailable?.(data === "audio-on");
      } else {
        controlLost();
      }
    };
    // No remotely opened or arbitrary auxiliary channels.
    connection.ondatachannel = event => event.channel.close();

    const transports = new Set<RTCIceTransport>();
    const verifyUdp = () => {
      if (connection.connectionState !== "connected" || this.peers.get(id) !== peer ||
          !["connected", "completed"].includes(connection.iceConnectionState)) return;
      for (const { sender, receiver } of connection.getTransceivers()) {
        const ice = (sender.transport ?? receiver.transport)?.iceTransport;
        if (!ice || transports.has(ice)) continue;
        ice.addEventListener("selectedcandidatepairchange", verifyUdp);
        transports.add(ice);
      }

      const pairs = [...transports].map(ice => ice.getSelectedCandidatePair());
      if (pairs.some(pair => pair && (!isDirectUdpEndpoint(pair.local) || !isDirectUdpEndpoint(pair.remote)))) {
        // Refuse an unverified path immediately, even after a selected-pair change.
        if (this.source) this.kick(id);
        else this.fail("A rota selecionada não é UDP direto. Conexão encerrada.");
        return;
      }
      if (!pairs.length || pairs.some(pair => !pair)) return;
      peer.routeReady = true;
      window.clearTimeout(peer.retry);
      peer.retry = undefined;
      handshake();
    };
    peer.stopWatching = () => {
      for (const ice of transports) ice.removeEventListener("selectedcandidatepairchange", verifyUdp);
    };
    connection.onicecandidateerror = event => {
      peer.stunCode = event.errorCode;
    };
    connection.onicecandidate = ({ candidate }) => {
      if (!peer.wasConnected && candidate && isDirectUdpCandidate(candidate.candidate)) {
        noteRoute(peer.local, candidate.candidate);
        this.send({ type: "ice", peer: id, data: candidate.toJSON() });
      }
    };
    const scheduleRestart = (delay: number) => {
      if (!this.source || peer.wasConnected || peer.routeReady || peer.restarts >= 2 || peer.udpReady || peer.retry !== undefined) return;
      peer.retry = window.setTimeout(async () => {
        peer.retry = undefined;
        if (this.peers.get(id) !== peer || peer.udpReady || connection.signalingState !== "stable" ||
            !connection.remoteDescription || ["connected", "completed"].includes(connection.iceConnectionState)) return;
        peer.restarts++;
        this.callbacks.stats?.(id, "Tentando uma nova rota UDP…");
        try {
          const offer = await connection.createOffer({iceRestart:true});
          if (this.peers.get(id) !== peer || peer.udpReady) return;
          peer.local = {udp:false, mapped:false};
          peer.stunCode = undefined;
          await connection.setLocalDescription(offer);
          if (connection.localDescription && this.peers.get(id) === peer) {
            noteDescription(peer.local, connection.localDescription);
            this.send({type:"offer", peer:id, data:udpDescription(connection.localDescription)});
          }
        } catch { directFailure(); }
      }, delay);
    };
    // A stalled initial ICE check need not emit "failed" before the app deadline.
    // Retry after an answer, and keep a hard deadline across state changes.
    peer.onAnswer = () => scheduleRestart(6000);
    const stateChanged = () => {
      if (this.peers.get(id) !== peer) return;
      const states: string[] = [connection.iceConnectionState, connection.connectionState];
      const failed = states.includes("failed");
      if (!failed && !states.includes("disconnected")) {
        verifyUdp();
        return;
      }
      peer.routeReady = false;
      if (peer.udpReady) {
        peer.udpReady = false;
        this.updateCount();
        // Allow transient direct-path loss. A full reconnect needs a new admission.
        peer.timeout = window.setTimeout(directFailure, this.source ? 20000 : 15000);
        if (!this.source) this.callbacks.warning?.("Recuperando conexão direta…");
      }
      scheduleRestart(failed ? 200 : 1500);
    };
    connection.oniceconnectionstatechange = stateChanged;
    connection.onconnectionstatechange = stateChanged;
    connection.ontrack = ({ track, streams, receiver }) => {
      if ("jitterBufferTarget" in receiver && track.kind === "video") {
        try { receiver.jitterBufferTarget = 40; } catch { /* Keep Chromium defaults. */ }
      }
      peer.media = streams[0] || new MediaStream([track]);
      if (peer.udpReady) this.callbacks.stream?.(peer.media);
    };
    return peer;
  }

  private async receive(signal: Signal) {
    if (signal.type === "ready") {
      window.clearTimeout(this.deadline);
      if (!this.source) this.createPeer("");
      else {
        this.callbacks.invitation?.("open", this.invite, this.opened);
        this.stableSignal = window.setTimeout(() => { this.attempts = 0; }, 60000);
      }
      this.opened = true;
      this.callbacks.ready(signal.code, this.invite);
      return;
    }
    if (signal.type === "error") return this.lostLobby(signalErrors[signal.code] || "Erro de sinalização.");
    if (signal.type === "ended") return this.lostLobby("A transmissão foi encerrada.");
    const id = signal.peer || "";
    if (this.peers.get(id)?.wasConnected) return;
    if (signal.type === "left") return this.remove(id);
    if (signal.type === "viewer" && this.source) {
      if (!id || this.peers.has(id)) return;
      if (this.peers.size >= 10 || this.paused) return this.send({type:"full",peer:id});
      const peer = this.createPeer(id);
      const { connection } = peer;
      try {
        const options: RTCRtpTransceiverInit = { direction: "sendonly", streams: [this.source] };
        const video = connection.addTransceiver(this.source.getVideoTracks()[0], options);
        // Reserve an empty audio sender for monitor → window switches.
        // No audio is captured or sent until a window has a live, enabled track.
        const audio = this.audioAvailable && this.source.getAudioTracks()[0];
        peer.audioSender = connection.addTransceiver(audio || "audio", options).sender;
        preferScreenCodec(video);
        await this.configureSender(video.sender);
        await connection.setLocalDescription(await connection.createOffer());
        if (connection.localDescription) {
          noteDescription(peer.local, connection.localDescription);
          this.send({ type: "offer", peer: id, data: udpDescription(connection.localDescription) });
        }
      } catch {
        if (this.peers.get(id) === peer) {
          this.callbacks.warning?.("Não foi possível criar a oferta de áudio e vídeo para este espectador.");
          this.remove(id);
        }
      }
      return;
    }
    const peer = this.peers.get(id);
    if (!peer) return;
    const { connection } = peer;
    const accept = async (candidate: RTCIceCandidateInit) => {
      try {
        await connection.addIceCandidate(candidate);
        noteRoute(peer.remote, candidate.candidate);
      } catch {
        // A delayed candidate from a previous ICE generation must not end this viewer.
        peer.rejected++;
      }
    };
    try {
      if (signal.type === "ice" && isDirectUdpCandidate(signal.data.candidate ?? "")) {
        if (connection.remoteDescription) await accept(signal.data);
        else if (peer.pendingIce.length < 128) peer.pendingIce.push(signal.data);
      }
      if (signal.type === "offer" || signal.type === "answer") {
        const description = udpDescription(signal.data);
        await connection.setRemoteDescription(description);
        peer.remote = {udp:false, mapped:false};
        noteDescription(peer.remote, description);
        if (signal.type === "answer") peer.onAnswer?.();
        for (const candidate of peer.pendingIce.splice(0)) {
          await accept(candidate);
        }
        if (signal.type === "offer") {
          for (const transceiver of connection.getTransceivers()) {
            if (transceiver.receiver.track.kind === "video") preferScreenCodec(transceiver);
          }
          peer.local = {udp:false, mapped:false};
          peer.stunCode = undefined;
          await connection.setLocalDescription(await connection.createAnswer());
          if (connection.localDescription) {
            noteDescription(peer.local, connection.localDescription);
            this.send({ type: "answer", data: udpDescription(connection.localDescription) });
          }
        }
      }
    } catch {
      if (this.source) {
        this.callbacks.warning?.("Falha ao processar a resposta de mídia do espectador.");
        this.remove(id);
      } else this.fail("A negociação com o PC transmissor falhou.");
    }
  }

  private async configureSender(sender: RTCRtpSender) {
    if (sender.track?.kind !== "video") return;
    const parameters = sender.getParameters();
    if (!parameters.encodings?.length) return;
    // Capture already fits the source to the profile. Let WebRTC pace each
    // connection without feeding its own bandwidth estimate back as a cap.
    parameters.degradationPreference = "maintain-resolution";
    const encoding = parameters.encodings[0];
    encoding.scaleResolutionDownBy = 1;
    encoding.maxBitrate = bitrate(this.profile) * 2;
    encoding.maxFramerate = this.profile.fps;
    await sender.setParameters(parameters);
  }

  setAudioAvailable(available: boolean) {
    if (!this.source || available === this.audioAvailable) return;
    this.audioAvailable = available;
    // Keep the negotiated audio slot so resuming never interrupts the video.
    const track = available ? this.source.getAudioTracks()[0] : null;
    for (const [id, peer] of this.peers) {
      void peer.audioSender?.replaceTrack(track).then(() => {
        if (this.peers.get(id) === peer && peer.wasConnected && this.audioAvailable === available) {
          this.control(peer, track ? "audio-on" : "audio-off");
        }
      }).catch(() => {
        if (this.peers.get(id) === peer && peer.wasConnected && this.audioAvailable === available) {
          this.control(peer, "audio-off");
        }
      });
    }
  }

  async setProfile(profile: Profile) {
    if (!this.source) return;
    const previous = this.profile;
    this.profile = profile;
    const apply = () => Promise.allSettled([...this.peers].map(async ([id, peer]) => {
      const sender = peer.connection.getSenders().find(s => s.track?.kind === "video");
      if (!sender) return;
      try {
        await this.configureSender(sender);
      } catch (error) {
        if (this.peers.get(id) === peer) throw error;
      }
    }));
    const failed = (await apply()).find(result => result.status === "rejected");
    if (failed) {
      this.profile = previous;
      await apply();
      throw failed.reason;
    }
  }

  async refreshStats() {
    await Promise.allSettled([...this.peers].filter(([,p]) => p.udpReady).map(async ([id,peer]) => {
      const report = await peer.connection.getStats();
      if (this.peers.get(id) !== peer) return;
      const summary: string[] = [];
      report.forEach(stat => {
        if (stat.type === "remote-inbound-rtp" && stat.kind === "video") {
          if (Number.isFinite(stat.fractionLost)) summary.push("perda " + (stat.fractionLost * 100).toFixed(1) + "%");
          if (Number.isFinite(stat.jitter)) summary.push("jitter " + Math.round(stat.jitter * 1000) + " ms");
        }
        if (stat.type === "outbound-rtp" && stat.kind === "video" && stat.frameHeight) {
          const last = peer.lastVideo;
          const sample = { timestamp: stat.timestamp, bytes: stat.bytesSent, frames: stat.framesEncoded };
          peer.lastVideo = sample;
          summary.push(stat.frameHeight + "p");
          if (last && sample.timestamp > last.timestamp && sample.frames >= last.frames && sample.bytes >= last.bytes) {
            const seconds = (sample.timestamp - last.timestamp) / 1000;
            summary.push(Math.round((sample.frames - last.frames) / seconds) + " fps",
              ((sample.bytes - last.bytes) * 8 / seconds / 1e6).toFixed(1) + " Mbps");
          }
          if (stat.qualityLimitationReason === "bandwidth") summary.push("limite de rede");
          if (stat.qualityLimitationReason === "cpu") summary.push("limite de processamento");
        }
        if (stat.type !== "transport" || !stat.selectedCandidatePairId) return;
        const pair = report.get(stat.selectedCandidatePairId);
        if (Number.isFinite(pair?.currentRoundTripTime)) summary.push("RTT " + Math.round(pair.currentRoundTripTime * 1000) + " ms");
      });
      this.callbacks.stats?.(id, summary.join(" · "));
    }));
  }
}
