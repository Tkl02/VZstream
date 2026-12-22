export type Profile = { height: 480 | 720 | 1080 | 1440; fps: 30 | 60 };
export const initialProfile: Profile = { height: 720, fps: 30 };

type Signal =
  | { type: "ready"; code: string }
  | { type: "error"; code: string }
  | { type: "viewer" | "left"; peer: string }
  | { type: "offer" | "answer"; peer?: string; data: RTCSessionDescriptionInit }
  | { type: "ice"; peer?: string; data: RTCIceCandidateInit }
  | { type: "audio-available"; data: boolean }
  | { type: "ended" };

declare global {
  interface Window {
    dstreamSignaling?: {
      open(request: string, mode: "host" | "viewer", value: string): Promise<void>;
      close(request: string): Promise<void>;
    };
  }
}

const stunUrl = import.meta.env.VITE_DSTREAM_STUN_URL?.trim() || "stun:stun.cloudflare.com:3478";

const signalErrors: Record<string, string> = {
  invalid: "Convite inválido ou transmissão encerrada.",
  limited: "Muitas tentativas de acesso. Aguarde um minuto e tente novamente.",
  full: "A sala atingiu o limite de 10 espectadores.",
  busy: "O serviço de sinalização está ocupado. Tente novamente.",
};

export function bitrate(profile: Profile) {
  const base = { 480: 1_600_000, 720: 3_000_000, 1080: 5_000_000, 1440: 9_000_000 }[profile.height];
  return profile.fps === 60 ? Math.round(base * 1.55) : base;
}

interface RoomCallbacks {
  ready: (code: string, invite?: string, localOnly?: boolean) => void;
  error: (message: string) => void;
  count?: (count: number) => void;
  stream?: (stream: MediaStream) => void;
  connected?: () => void;
  audioAvailable?: (available: boolean) => void;
}

type Peer = {
  connection: RTCPeerConnection;
  pendingIce: RTCIceCandidateInit[];
  timeout: number;
  udpReady: boolean;
  media?: MediaStream;
  audioSender?: RTCRtpSender;
  stopWatching?: () => void;
};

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
  private request = crypto.randomUUID();
  private invite?: string;
  private localOnly = false;
  private iceServers: RTCIceServer[] = [];
  private peers = new Map<string, Peer>();
  private closed = false;
  private deadline: number;
  private messageQueue = Promise.resolve();
  private profile = initialProfile;
  private audioAvailable = false;

  constructor(private source: MediaStream | null, value: string, private callbacks: RoomCallbacks) {
    this.deadline = window.setTimeout(() => this.fail("A sinalização não respondeu. Confira o endereço e a porta."), 12000);
    if (!this.bridge) {
      queueMicrotask(() => this.fail("Abra o aplicativo desktop para usar um convite."));
      return;
    }
    window.addEventListener("message", this.attach);
    void this.bridge.open(this.request, source ? "host" : "viewer", value).catch((error: Error) => {
      this.fail(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ""));
    });
  }

  private attach = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== location.origin ||
        event.data?.type !== "dstream-signaling-port" || event.data.request !== this.request || !event.ports[0]) {
      return;
    }
    window.removeEventListener("message", this.attach);
    this.transport = event.ports[0];
    this.transport.onmessageerror = () => this.fail("A comunicação com a sinalização foi interrompida.");
    this.transport.onmessage = ({ data }) => {
      this.messageQueue = this.messageQueue.then(async () => {
        if (this.closed) return;
        if (typeof data === "string") {
          await this.receive(JSON.parse(data) as Signal);
        } else if (data?.type === "failure") {
          this.fail(data.message);
        } else if (data?.type === "setup") {
          this.invite = data.invite;
          this.localOnly = !data.internet;
          if (data.internet && stunUrl.startsWith("stun:")) this.iceServers = [{ urls: stunUrl }];
        }
      }).catch(() => this.fail("Não foi possível negociar a conexão."));
    };
  };

  close() {
    if (this.closed) return;
    this.closed = true;
    window.clearTimeout(this.deadline);
    for (const id of this.peers.keys()) this.remove(id);
    window.removeEventListener("message", this.attach);
    this.transport?.close();
    void this.bridge?.close(this.request).catch(() => undefined);
  }

  private fail(message: string) {
    if (this.closed) return;
    this.close();
    this.callbacks.error(message);
  }

  private send(message: object) {
    this.transport?.postMessage(JSON.stringify(message));
  }

  private remove(id: string) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    window.clearTimeout(peer.timeout);
    peer.stopWatching?.();
    peer.connection.onconnectionstatechange = null;
    peer.connection.onicecandidate = null;
    peer.connection.ontrack = null;
    peer.connection.close();
    this.updateCount();
  }

  private updateCount() {
    const connected = [...this.peers.values()].filter((peer) => peer.udpReady);
    this.callbacks.count?.(connected.length);
  }

  private createPeer(id: string) {
    const connection = new RTCPeerConnection({ iceServers: this.iceServers });
    const directFailure = () => this.source
      ? this.remove(id)
      : this.fail("Não foi possível receber a transmissão por UDP direto. Verifique se a rede permite esse tipo de conexão.");
    const peer: Peer = {
      connection,
      pendingIce: [],
      timeout: window.setTimeout(directFailure, 16000),
      udpReady: false,
    };
    this.peers.set(id, peer);

    const transports = new Set<RTCIceTransport>();
    const verifyUdp = () => {
      if (connection.connectionState !== "connected" || this.peers.get(id) !== peer) return;
      for (const { sender, receiver } of connection.getTransceivers()) {
        const ice = (sender.transport ?? receiver.transport)?.iceTransport;
        if (!ice || transports.has(ice)) continue;
        ice.addEventListener("selectedcandidatepairchange", verifyUdp);
        transports.add(ice);
      }

      const pairs = [...transports].map(ice => ice.getSelectedCandidatePair());
      if (pairs.some(pair => pair && (!isDirectUdpEndpoint(pair.local) || !isDirectUdpEndpoint(pair.remote)))) {
        directFailure();
        return;
      }
      if (!pairs.length || pairs.some(pair => !pair) || peer.udpReady) return;
      peer.udpReady = true;
      window.clearTimeout(peer.timeout);
      if (!this.source) {
        this.callbacks.connected?.();
        if (peer.media) this.callbacks.stream?.(peer.media);
      }
      this.updateCount();
    };
    peer.stopWatching = () => {
      for (const ice of transports) ice.removeEventListener("selectedcandidatepairchange", verifyUdp);
    };
    connection.onicecandidate = ({ candidate }) => {
      if (candidate && isDirectUdpCandidate(candidate.candidate)) {
        this.send({ type: "ice", peer: id, data: candidate.toJSON() });
      }
    };
    connection.onconnectionstatechange = () => {
      switch (connection.connectionState) {
        case "connected":
          verifyUdp();
          break;
        case "failed":
          directFailure();
          break;
        case "disconnected":
          peer.udpReady = false;
          this.updateCount();
          window.clearTimeout(peer.timeout);
          peer.timeout = window.setTimeout(directFailure, 10000);
          break;
      }
    };
    connection.ontrack = ({ track, streams }) => {
      peer.media = streams[0] || new MediaStream([track]);
      if (peer.udpReady) this.callbacks.stream?.(peer.media);
    };
    return peer;
  }

  private async receive(signal: Signal) {
    if (signal.type === "ready") {
      window.clearTimeout(this.deadline);
      if (!this.source) this.createPeer("");
      this.callbacks.ready(signal.code, this.invite, this.localOnly);
      return;
    }
    if (signal.type === "error") return this.fail(signalErrors[signal.code] || "Erro de sinalização.");
    if (signal.type === "ended") return this.fail("A transmissão foi encerrada.");
    if (signal.type === "audio-available") {
      if (!this.source) this.callbacks.audioAvailable?.(signal.data);
      return;
    }
    const id = signal.peer || "";
    if (signal.type === "left") return this.remove(id);
    if (signal.type === "viewer" && this.source) {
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
          this.send({ type: "offer", peer: id, data: udpDescription(connection.localDescription) });
          this.send({ type: "audio-available", peer: id, data: this.audioAvailable });
        }
      } catch {
        this.remove(id);
      }
      return;
    }
    const peer = this.peers.get(id);
    if (!peer) return;
    const { connection } = peer;
    try {
      if (signal.type === "ice" && isDirectUdpCandidate(signal.data.candidate ?? "")) {
        if (connection.remoteDescription) await connection.addIceCandidate(signal.data);
        else if (peer.pendingIce.length < 128) peer.pendingIce.push(signal.data);
      }
      if (signal.type === "offer" || signal.type === "answer") {
        await connection.setRemoteDescription(udpDescription(signal.data));
        for (const candidate of peer.pendingIce.splice(0)) {
          await connection.addIceCandidate(candidate).catch(() => undefined);
        }
        if (signal.type === "offer") {
          for (const transceiver of connection.getTransceivers()) {
            if (transceiver.receiver.track.kind === "video") preferScreenCodec(transceiver);
          }
          await connection.setLocalDescription(await connection.createAnswer());
          if (connection.localDescription) {
            this.send({ type: "answer", data: udpDescription(connection.localDescription) });
          }
        }
      }
    } catch {
      if (this.source) this.remove(id);
      else this.fail("A negociação com o PC transmissor falhou.");
    }
  }

  private async configureSender(sender: RTCRtpSender) {
    if (sender.track?.kind !== "video") return;
    const parameters = sender.getParameters();
    if (!parameters.encodings?.length) return;
    parameters.degradationPreference = "maintain-resolution";
    parameters.encodings[0].scaleResolutionDownBy = 1;
    parameters.encodings[0].maxBitrate = bitrate(this.profile);
    parameters.encodings[0].maxFramerate = this.profile.fps;
    // The native capture process also caps the frame dimensions and cadence.
    await sender.setParameters(parameters).catch(() => undefined);
  }

  setAudioAvailable(available: boolean) {
    if (!this.source || available === this.audioAvailable) return;
    this.audioAvailable = available;
    // Keep the negotiated audio slot so resuming never interrupts the video.
    const track = available ? this.source.getAudioTracks()[0] : null;
    for (const [id, peer] of this.peers) {
      this.send({ type: "audio-available", peer: id, data: available });
      void peer.audioSender?.replaceTrack(track).catch(() => {
        if (this.peers.get(id) === peer && this.audioAvailable === available) {
          this.send({ type: "audio-available", peer: id, data: false });
        }
      });
    }
  }

  async setProfile(profile: Profile) {
    if (!this.source) return;
    this.profile = profile;
    await Promise.allSettled([...this.peers.values()].flatMap(({ connection }) =>
      connection.getSenders().map((sender) => this.configureSender(sender))));
  }

  async availableBitrate() {
    const reports = await Promise.allSettled([...this.peers.values()]
      .filter(peer => peer.udpReady)
      .map(({ connection }) => connection.getStats()));
    const estimates: number[] = [];
    for (const report of reports) {
      if (report.status !== "fulfilled") continue;
      report.value.forEach((stat) => {
        if (stat.type === "transport" && typeof stat.selectedCandidatePairId === "string") {
          const pair = report.value.get(stat.selectedCandidatePairId);
          if (typeof pair?.availableOutgoingBitrate === "number") estimates.push(pair.availableOutgoingBitrate);
        }
      });
    }
    if (!estimates.length) return undefined;
    return Math.min(...estimates) * 0.8;
  }
}
