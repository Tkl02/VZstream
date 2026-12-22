import type { Profile } from "./stream";

const idleRefreshMs = 1000;

export type CaptureSource = { id: string; kind: "monitor" | "window"; name: string };

declare global {
  interface Window {
    dstreamCapture?: {
      list(): Promise<CaptureSource[]>;
      start(request: string, source: string, height: number, fps: number): Promise<void>;
      stop(request: string): Promise<void>;
    };
    MediaStreamTrackGenerator?: new (options: { kind: "video" | "audio" }) => MediaStreamTrack & {
      writable: WritableStream<VideoFrame | AudioData>;
    };
  }
}

export async function selectSource(): Promise<CaptureSource | undefined> {
  const bridge = window.dstreamCapture;
  if (!bridge) throw new Error("Abra o aplicativo desktop para selecionar a fonte de captura.");
  const sources = await bridge.list();
  if (!sources.length) throw new Error("O Windows não encontrou monitores ou janelas disponíveis.");

  const picker = document.createElement("dialog");
  picker.className = "source-picker";
  picker.setAttribute("aria-labelledby", "source-picker-title");
  picker.innerHTML = `
    <form method="dialog">
      <h2 id="source-picker-title">Compartilhar tela</h2>
      <p>Monitores transmitem só vídeo. Em janelas, o som é incluído quando pode ser isolado.</p>
      <label>Fonte de vídeo<select autofocus required aria-label="Fonte de vídeo"></select></label>
      <div class="picker-actions">
        <button class="btn secondary" value="cancel" formnovalidate>Cancelar</button>
        <button class="btn primary" value="share">Compartilhar</button>
      </div>
    </form>`;

  const select = picker.querySelector("select")!;
  for (const [kind, label] of [["monitor", "Monitores"], ["window", "Janelas"]] as const) {
    const group = document.createElement("optgroup");
    group.label = label;
    for (const source of sources.filter((item) => item.kind === kind)) {
      group.append(new Option(source.name, source.id));
    }
    if (group.childElementCount) select.append(group);
  }
  document.body.append(picker);
  return new Promise((resolve) => {
    picker.addEventListener("close", () => {
      const selection = picker.returnValue === "share" ? sources.find(({ id }) => id === select.value) : undefined;
      picker.remove();
      resolve(selection);
    }, { once: true });
    picker.showModal();
  });
}

export type NativeSession = {
  stream: MediaStream;
  setProfile(profile: Profile): void;
  setBorder(visible: boolean): Promise<boolean>;
  stop(): void;
};

export type AudioStatus = "monitor" | "starting" | "ready" | "shared" | "unavailable";

type NativeMessage =
  | { type: "frame"; width: number; height: number; pixels: Uint8Array }
  | { type: "audio"; pcm: Uint8Array<ArrayBuffer> }
  | { type: "audio-status"; status: AudioStatus }
  | { type: "border"; status: "on" | "off" | "denied" | "failed" }
  | { type: "end"; reason: string };

export function startCapture(
  source: CaptureSource,
  profile: Profile,
  onEnd: (reason: string) => void,
  onAudioStatus: (status: AudioStatus) => void,
): Promise<NativeSession> {
  const bridge = window.dstreamCapture;
  const Track = window.MediaStreamTrackGenerator;
  if (!bridge || !Track || typeof VideoFrame === "undefined") {
    return Promise.reject(new Error("O aplicativo não conseguiu preparar a trilha de vídeo nativa."));
  }

  const request = crypto.randomUUID();
  const track = new Track({ kind: "video" });
  track.contentHint = "detail";
  const writer = track.writable.getWriter();
  const audioTrack = source.kind === "window" && typeof AudioData !== "undefined"
    ? new Track({ kind: "audio" }) : undefined;
  const audioWriter = audioTrack?.writable.getWriter();
  const stream = new MediaStream(audioTrack ? [track, audioTrack] : [track]);
  if (audioTrack) audioTrack.contentHint = "music";
  else onAudioStatus(source.kind === "monitor" ? "monitor" : "unavailable");

  return new Promise((resolve, reject) => {
    let port: MessagePort | undefined;
    let firstFrame = true;
    let closed = false;
    let cached: VideoFrame | undefined;
    let lastWrite = 0;
    let idleTimer = 0;
    let lastAudioTimestamp = 0;
    let pendingBorder: { resolve(visible: boolean): void; reject(error: Error): void } | undefined;

    function stop() {
      if (closed) return;
      closed = true;
      window.removeEventListener("message", attachPort);
      window.clearTimeout(timeout);
      window.clearInterval(idleTimer);
      cached?.close();
      pendingBorder?.reject(new Error("A captura foi encerrada."));
      pendingBorder = undefined;
      port?.close();
      track.stop();
      audioTrack?.stop();
      void audioWriter?.abort().catch(() => undefined);
      void writer.abort().catch(() => undefined);
      void bridge!.stop(request).catch(() => undefined);
    }

    function fail(reason: string) {
      if (closed) return;
      stop();
      if (firstFrame) reject(new Error(reason));
      else onEnd(reason);
    }

    async function write(frame: VideoFrame) {
      lastWrite = performance.now();
      try { await writer.write(frame); }
      finally { frame.close(); }
    }

    function refreshIdleFrame() {
      if (closed || !cached || performance.now() - lastWrite < idleRefreshMs ||
          (writer.desiredSize ?? 0) <= 0) return;
      // Windows may stop emitting frames for static content. New peers still need an image.
      const replay = new VideoFrame(cached, { timestamp: Math.round(performance.now() * 1000) });
      void write(replay).catch(() => fail("O aplicativo não conseguiu reenviar a imagem da captura."));
    }

    async function writeAudio(pcm: Uint8Array<ArrayBuffer>) {
      if (!audioWriter) return;
      const now = Math.round(performance.now() * 1000);
      const expected = lastAudioTimestamp + 10000;
      const timestamp = lastAudioTimestamp && Math.abs(now - expected) < 30000
        ? expected : Math.max(now, lastAudioTimestamp + 1);
      lastAudioTimestamp = timestamp;
      try {
        const audio = new AudioData({
          format: "s16",
          sampleRate: 48000,
          numberOfFrames: 480,
          numberOfChannels: 2,
          timestamp,
          data: pcm,
        });
        try { await audioWriter.write(audio); }
        finally { audio.close(); }
        if (!closed) port?.postMessage({ type: "pull-audio" });
      } catch {
        if (!closed) onAudioStatus("unavailable");
      }
    }

    async function receive({ data }: MessageEvent<NativeMessage>) {
      if (closed) return;
      if (data.type === "end") return fail(data.reason);
      if (data.type === "audio") return writeAudio(data.pcm);
      if (data.type === "audio-status") {
        if (audioTrack) onAudioStatus(data.status);
        return;
      }
      if (data.type === "border") {
        const change = pendingBorder;
        pendingBorder = undefined;
        if (data.status === "on" || data.status === "off") {
          change?.resolve(data.status === "on");
        } else {
          change?.reject(new Error(data.status === "denied"
            ? "O Windows manteve a borda. Permita desativá-la nas configurações de privacidade."
            : "O capturador não conseguiu mudar a borda."));
        }
        return;
      }
      if (data.type !== "frame") return;
      try {
        const frame = new VideoFrame(data.pixels, {
          format: "I420",
          codedWidth: data.width,
          codedHeight: data.height,
          timestamp: Math.round(performance.now() * 1000),
          colorSpace: { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false },
        });
        cached?.close();
        cached = frame.clone();
        await write(frame);
      } catch {
        return fail("O aplicativo não conseguiu receber os quadros da captura.");
      }
      if (closed) return;
      if (firstFrame) {
        firstFrame = false;
        window.clearTimeout(timeout);
        idleTimer = window.setInterval(refreshIdleFrame, idleRefreshMs);
        resolve({
          stream,
          stop,
          setProfile: ({ height, fps }) => port?.postMessage({ type: "profile", height, fps }),
          setBorder: (visible) => new Promise((resolveBorder, rejectBorder) => {
            if (closed || !port || pendingBorder) {
              rejectBorder(new Error("O controle da borda está indisponível."));
              return;
            }
            pendingBorder = { resolve: resolveBorder, reject: rejectBorder };
            port.postMessage({ type: "border", visible });
          }),
        });
      }
      port?.postMessage({ type: "pull" });
    }

    function attachPort(event: MessageEvent) {
      if (event.source !== window || event.origin !== location.origin ||
          event.data?.type !== "dstream-capture-port" || event.data.request !== request || !event.ports[0]) {
        return;
      }
      window.removeEventListener("message", attachPort);
      port = event.ports[0];
      port.onmessage = (message) => void receive(message);
      port.onmessageerror = () => fail("A conexão com a captura nativa foi interrompida.");
      port.postMessage({ type: "pull" });
      if (audioWriter) port.postMessage({ type: "pull-audio" });
    }

    const timeout = window.setTimeout(() => fail("O capturador não recebeu imagem da fonte selecionada."), 8000);
    window.addEventListener("message", attachPort);
    void bridge.start(request, source.id, profile.height, profile.fps).catch((error: Error) => fail(error.message));
  });
}
