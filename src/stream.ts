export type Profile = { height: 480 | 720 | 1080 | 1440; fps: 30 | 60 };
export const initialProfile: Profile = { height: 720, fps: 30 };

type Signal =
  | { type: "ready"; code: string }
  | { type: "error"; code: string }
  | { type: "viewer" | "left"; peer: string }
  | { type: "offer" | "answer"; peer?: string; data: RTCSessionDescriptionInit }
  | { type: "ice"; peer?: string; data: RTCIceCandidateInit }
  | { type: "ended" };

const localSignalUrl = "ws://127.0.0.1:8787/ws";
const signalUrl = import.meta.env.VITE_DSTREAM_SIGNAL_URL?.trim() || localSignalUrl;

declare global {
  interface Window {
    dstreamSignaling?: { ensureLocal(): Promise<void> };
  }
}

export async function prepareSignaling() {
  if (signalUrl !== localSignalUrl) return;
  await window.dstreamSignaling?.ensureLocal().catch((error: Error) => {
    throw new Error(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ""));
  });
}
const stunUrl = import.meta.env.VITE_DSTREAM_STUN_URL?.trim();
const rtcConfig: RTCConfiguration = { iceServers: stunUrl?.startsWith("stun:") ? [{ urls: stunUrl }] : [] };

const signalErrors: Record<string, string> = {
  invalid: "Código inválido ou transmissão encerrada.",
  full: "A sala atingiu o limite de 10 espectadores.",
  busy: "O serviço de sinalização está ocupado. Tente novamente.",
};

export function bitrate(profile: Profile) {
  const base = { 480: 1_600_000, 720: 3_000_000, 1080: 5_000_000, 1440: 9_000_000 }[profile.height];
  return profile.fps === 60 ? Math.round(base * 1.55) : base;
}

interface RoomCallbacks {
  ready: (code: string) => void;
  error: (message: string) => void;
  count?: (count: number) => void;
  stream?: (stream: MediaStream) => void;
  connected?: () => void;
}

type Peer = {
  connection: RTCPeerConnection;
  pendingIce: RTCIceCandidateInit[];
  timeout: number;
};

const directCandidate = (candidate: RTCIceCandidateInit) =>
  !!candidate.candidate && !/\btyp relay(?:\s|$)/.test(candidate.candidate);

function preferScreenCodec(transceiver: RTCRtpTransceiver) {
  const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs;
  if (!codecs) return;

  const preferred = codecs.filter((codec) => codec.mimeType.toLowerCase() === "video/h264");
  const alternatives = codecs.filter((codec) => codec.mimeType.toLowerCase() !== "video/h264");
  transceiver.setCodecPreferences([...preferred, ...alternatives]);
}

export class DirectRoom {
  private socket: WebSocket;
  private peers = new Map<string, Peer>();
  private closed = false;
  private deadline: number;
  private messageQueue = Promise.resolve();
  private profile = initialProfile;

  constructor(private source: MediaStream | null, code: string, private callbacks: RoomCallbacks) {
    this.socket = new WebSocket(signalUrl);
    this.deadline = window.setTimeout(() => this.fail("O serviço de sinalização não respondeu."), 8000);
    this.socket.onopen = () => this.send(source ? { type: "host" } : { type: "join", code });
    this.socket.onerror = () => this.fail(signalUrl === localSignalUrl
      ? "O serviço local de sinalização ficou indisponível. Tente novamente."
      : "Não foi possível conectar à sinalização configurada. Verifique o servidor e a conexão.");
    this.socket.onclose = () => this.fail("A conexão com o serviço de sinalização foi encerrada.");
    this.socket.onmessage = (event) => {
      this.messageQueue = this.messageQueue.then(async () => {
        if (!this.closed && typeof event.data === "string") {
          await this.receive(JSON.parse(event.data) as Signal);
        }
      }).catch(() => this.fail("Não foi possível negociar a conexão."));
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    window.clearTimeout(this.deadline);
    for (const id of this.peers.keys()) this.remove(id);
    this.socket.close();
  }

  private fail(message: string) {
    if (this.closed) return;
    this.close();
    this.callbacks.error(message);
  }

  private send(message: object) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private remove(id: string) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    window.clearTimeout(peer.timeout);
    peer.connection.onconnectionstatechange = null;
    peer.connection.onicecandidate = null;
    peer.connection.ontrack = null;
    peer.connection.close();
    this.updateCount();
  }

  private updateCount() {
    const connected = [...this.peers.values()].filter((peer) => peer.connection.connectionState === "connected");
    this.callbacks.count?.(connected.length);
  }

  private createPeer(id: string) {
    const connection = new RTCPeerConnection(rtcConfig);
    const directFailure = () => this.source
      ? this.remove(id)
      : this.fail("Não foi possível conectar diretamente ao PC de quem transmite.");
    const peer: Peer = {
      connection,
      pendingIce: [],
      timeout: window.setTimeout(directFailure, 16000),
    };
    this.peers.set(id, peer);

    connection.onicecandidate = ({ candidate }) => {
      if (candidate && directCandidate(candidate)) this.send({ type: "ice", peer: id, data: candidate.toJSON() });
    };
    connection.onconnectionstatechange = () => {
      switch (connection.connectionState) {
        case "connected":
          window.clearTimeout(peer.timeout);
          if (!this.source) this.callbacks.connected?.();
          break;
        case "failed":
          directFailure();
          break;
        case "disconnected":
          window.clearTimeout(peer.timeout);
          peer.timeout = window.setTimeout(directFailure, 10000);
          break;
      }
      this.updateCount();
    };
    connection.ontrack = ({ track, streams }) => {
      this.callbacks.stream?.(streams[0] || new MediaStream([track]));
    };
    return peer;
  }

  private async receive(signal: Signal) {
    if (signal.type === "ready") {
      window.clearTimeout(this.deadline);
      if (!this.source) this.createPeer("");
      this.callbacks.ready(signal.code);
      return;
    }
    if (signal.type === "error") return this.fail(signalErrors[signal.code] || "Erro de sinalização.");
    if (signal.type === "ended") return this.fail("A transmissão foi encerrada.");
    const id = signal.peer || "";
    if (signal.type === "left") return this.remove(id);
    if (signal.type === "viewer" && this.source) {
      const { connection } = this.createPeer(id);
      try {
        for (const track of this.source.getTracks()) {
          const transceiver = connection.addTransceiver(track, {
            direction: "sendonly",
            streams: [this.source],
          });
          if (track.kind === "video") {
            preferScreenCodec(transceiver);
            await this.configureSender(transceiver.sender);
          }
        }
        await connection.setLocalDescription(await connection.createOffer());
        this.send({ type: "offer", peer: id, data: connection.localDescription });
      } catch {
        this.remove(id);
      }
      return;
    }
    const peer = this.peers.get(id);
    if (!peer) return;
    const { connection } = peer;
    try {
      if (signal.type === "ice" && directCandidate(signal.data)) {
        if (connection.remoteDescription) await connection.addIceCandidate(signal.data);
        else if (peer.pendingIce.length < 128) peer.pendingIce.push(signal.data);
      }
      if (signal.type === "offer" || signal.type === "answer") {
        await connection.setRemoteDescription(signal.data);
        for (const candidate of peer.pendingIce.splice(0)) {
          await connection.addIceCandidate(candidate).catch(() => undefined);
        }
        if (signal.type === "offer") {
          for (const transceiver of connection.getTransceivers()) {
            if (transceiver.receiver.track.kind === "video") preferScreenCodec(transceiver);
          }
          await connection.setLocalDescription(await connection.createAnswer());
          this.send({ type: "answer", data: connection.localDescription });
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

  async setProfile(profile: Profile) {
    if (!this.source) return;
    this.profile = profile;
    await Promise.allSettled([...this.peers.values()].flatMap(({ connection }) =>
      connection.getSenders().map((sender) => this.configureSender(sender))));
  }

  async availableBitrate() {
    const reports = await Promise.allSettled([...this.peers.values()]
      .filter(({ connection }) => connection.connectionState === "connected")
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
