import "./style.css";
import logo from "./assets/dstream-logo.png";
import logIn from "lucide/icons/log-in.svg?raw";
import switchCamera from "lucide/icons/switch-camera.svg?raw";
import monitor from "lucide/icons/monitor.svg?raw";
import arrow from "lucide/icons/arrow-right.svg?raw";
import back from "lucide/icons/arrow-left.svg?raw";
import copy from "lucide/icons/copy.svg?raw";
import shield from "lucide/icons/shield-check.svg?raw";
import volumeOff from "lucide/icons/volume-x.svg?raw";
import volumeOn from "lucide/icons/volume-2.svg?raw";
import maximize from "lucide/icons/maximize.svg?raw";
import square from "lucide/icons/square.svg?raw";
import signal from "lucide/icons/signal.svg?raw";
import chevron from "lucide/icons/chevron-right.svg?raw";
import users from "lucide/icons/users.svg?raw";
import hash from "lucide/icons/hash.svg?raw";
import check from "lucide/icons/check.svg?raw";
import download from "lucide/icons/download.svg?raw";
import refresh from "lucide/icons/refresh-cw.svg?raw";
import { version as buildVersion } from "../package.json";
import { DirectRoom, initialProfile } from "./stream";
import { selectSource, startCapture, type CaptureSource, type AudioStatus, type NativeSession } from "./capture";
import { el, setText } from "./ui/dom";
import { bindViewerAudio } from "./player/audio";
import { bindPlayer } from "./player/controls";
import { bindQualityPicker, profileLabel, qualityDialog } from "./studio/quality";

const app = document.querySelector<HTMLDivElement>("#app")!;
let room: DirectRoom | undefined;
let capture: NativeSession | undefined;
let studioLifetime: AbortController | undefined;
let audioStatus: AudioStatus = "starting";
let startedAt = 0;
let viewTimer = 0;
let playbackTimer = 0;
let reconnectTimer = 0;
let stopPlayer: (() => void) | undefined;
let attempt = 0;
type UpdateStatus = "checking" | "current" | "available" | "unknown";
declare global {
  interface Window {
    dstreamUpdates?: {
      check(): void;
      onStatus(listener: (state: { status: UpdateStatus; busy: boolean; version: string }) => void): void;
    };
  }
}

const versionButton = document.createElement("button");
versionButton.type = "button";
versionButton.className = "version-button";
versionButton.id = "app-version";
versionButton.onclick = () => window.dstreamUpdates?.check();

function showVersion(status: UpdateStatus, busy: boolean, version: string) {
  const messages = {
    checking: "Verificando atualizações…",
    current: "Versão atualizada. Clique para verificar novamente.",
    available: "Atualização disponível. Clique para ver a nova versão.",
    unknown: busy ? "Verificação de atualizações indisponível." : "Não foi possível verificar a versão. Clique para tentar novamente.",
  };
  const icon = status === "current" ? check : status === "available" ? download : refresh;
  versionButton.dataset.status = status;
  versionButton.disabled = busy;
  versionButton.innerHTML = icon;
  versionButton.append("v" + version);
  versionButton.title = messages[status];
  versionButton.setAttribute("aria-label", "DStream " + version + ". " + messages[status]);
}

showVersion("unknown", true, buildVersion);
window.dstreamUpdates?.onStatus(({ status, busy, version }) => showVersion(status, busy, version));

function layout(section: string, content: string, note: string, status: string, centered = false) {
  app.innerHTML = `
    <div class="shell">
      <header class="bar">
        <div class="brand"><img class="brand-mark" src="${logo}" alt="" draggable="false" />DStream</div>
        <div class="bar-side"><span class="section-name">${section}</span><span class="pill" id="status">${status}</span></div>
      </header>
      <main class="${centered ? "home" : "workspace"}">${content}</main>
      <footer class="footer"><span>${shield} ${note}</span></footer>
    </div>`;
}

function cleanup() {
  attempt++;
  studioLifetime?.abort();
  studioLifetime = undefined;
  const activeRoom = room;
  room = undefined;
  activeRoom?.close();
  capture?.stop();
  capture = undefined;
  window.clearInterval(viewTimer);
  window.clearTimeout(reconnectTimer);
  window.clearTimeout(playbackTimer);
  stopPlayer?.();
  stopPlayer = undefined;
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
}

function home(message = "") {
  cleanup();
  layout("Início", `
    <section class="home-card">
      <div class="card-intro"><div class="glyph">${logIn}</div><div>
        <h1>Entrar em uma sala</h1>
        <p>Cole o convite enviado por quem está transmitindo.</p>
      </div></div>
      <form id="join-form" class="card-control">
        <div class="join-row">
          <label class="code-field">${hash}<span class="sr-only">Convite</span>
            <input id="join-code" placeholder="Cole o convite" autocomplete="off" spellcheck="false" maxlength="128" required />
          </label>
          <button class="btn secondary" type="submit">Entrar ${arrow}</button>
        </div>
      </form>
    </section>
    <section class="home-card">
      <div class="card-intro"><div class="glyph">${monitor}</div><div>
        <h2>Iniciar uma transmissão</h2>
        <p>Escolha um monitor ou janela e envie o convite aos seus amigos.</p>
      </div></div>
      <div class="card-control">
        <button class="btn primary full" id="start" type="button">Transmitir tela ${arrow}</button>
        <small>Vídeo e áudio diretamente entre os participantes.</small>
      </div>
    </section>
    <p class="notice" id="home-message" role="status"></p>
  `, "Só entra na sala quem tem o convite.", "Disponível", true);
  app.querySelector(".footer")!.append(versionButton);
  setText("home-message", message);
  el("join-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const invite = el<HTMLInputElement>("join-code").value.trim();
    if (!invite) return;
    cleanup();
    watch(invite);
  });
  el("start").onclick = () => void start();
}

async function start() {
  const generation = ++attempt;
  const button = el<HTMLButtonElement>("start");
  button.disabled = true;
  setText("home-message", "");
  try {
    const selected = await selectSource();
    if (!selected || generation !== attempt) return;
    setText("home-message", "Abrindo a fonte de vídeo…");
    audioStatus = "starting";
    const session = await startCapture(selected, initialProfile, (reason) => {
      if (generation === attempt) home(reason);
    }, (status) => {
      if (generation !== attempt) return;
      audioStatus = status;
      syncStudioAudio();
    });
    if (generation !== attempt) {
      session.stop();
      return;
    }
    capture = session;
    present(session.stream, selected);
  } catch (error) {
    if (generation === attempt) home(error instanceof Error ? error.message : "A captura falhou.");
  } finally {
    button.disabled = false;
  }
}

function present(source: MediaStream, selected: CaptureSource) {
  let invite = "";
  startedAt = Date.now();
  layout("Estúdio", `
    <div class="view-heading">
      <div><h1>Estúdio de transmissão</h1><p>Acompanhe a prévia e ajuste a qualidade durante a live.</p></div>
      <div class="room-code">
        <div><span>Código da sala</span><strong id="room-code">Aguardando</strong><span id="invite-scope" hidden>WebRTC · P2P</span></div>
        <button class="btn secondary" id="copy" type="button" disabled>${copy} Copiar convite</button>
      </div>
    </div>
    <div class="studio-grid">
      <section class="panel preview">
        <div class="panel-label">${monitor} Prévia da transmissão</div>
        <div class="media"><video id="media" autoplay muted playsinline aria-label="Prévia da tela compartilhada"></video></div>
        <div class="panel-bottom">
          <span class="stats"><span class="dot"></span><span id="source"></span><span id="capture-size" class="mono dim" title="Tamanho real da captura"></span></span>
          <span class="stats"><span class="dim">Duração</span><span id="elapsed" class="mono">00:00:00</span></span>
        </div>
      </section>
      <aside class="panel settings">
        <h2>Configurações</h2>
        <label class="setting border-setting">
          <span id="audio-icon"></span><div><strong id="audio-label">Áudio da transmissão</strong><small id="audio-state" role="status"></small></div>
          <input id="stream-audio" type="checkbox" aria-labelledby="audio-label" aria-describedby="audio-state" />
        </label>
        <button class="setting quality-trigger" id="open-quality" type="button" aria-haspopup="dialog" aria-controls="quality-popup">
          ${signal}<div><strong>Qualidade de vídeo</strong><small id="active-quality">${profileLabel(initialProfile)}</small></div>${chevron}
        </button>
        <label class="setting border-setting">
          ${monitor}<div><strong id="border-label">Janela de stream</strong><small id="border-state" role="status">Borda amarela ativa</small></div>
          <input id="stream-border" type="checkbox" checked aria-labelledby="border-label" aria-describedby="border-state" />
        </label>
        <button class="setting quality-trigger" id="switch-source" type="button" aria-haspopup="dialog">
          ${switchCamera}<div><strong>Mudar tela</strong><small>Escolher outro monitor ou janela</small></div>${chevron}
        </button>
        <details class="access"><summary>Gerenciar acesso</summary>
          <div id="participants"></div>
          <button type="button" id="admissions" class="btn secondary full" disabled>Fechar novas entradas</button>
          <button type="button" id="rotate" class="btn secondary full" disabled>Revogar convite e desconectar todos</button>
        </details>
        <p id="studio-message" class="notice" role="status"></p>
        <div class="settings-bottom">
          <div class="spectators">${users} <span id="people">0 de 10 espectadores</span></div>
          <button id="end" class="btn danger full" type="button">${square} Encerrar transmissão</button>
        </div>
      </aside>
    </div>
    ${qualityDialog}`, "O convite expira quando você encerra a transmissão.", "Criando sala");

  const preview = el<HTMLVideoElement>("media");
  preview.onresize = () => {
    if (preview.videoWidth) setText("capture-size", `${preview.videoWidth} × ${preview.videoHeight}`);
  };
  preview.srcObject = source;
  studioLifetime = new AbortController();
  bindSourcePicker(selected, studioLifetime.signal);
  el("end").onclick = () => home("Transmissão encerrada.");
  el("copy").onclick = async () => {
    try {
      if (!invite) return;
      await navigator.clipboard.writeText(invite);
      if (document.getElementById("studio-message")) setText("studio-message", "Convite copiado.");
    } catch {
      if (document.getElementById("studio-message")) setText("studio-message", "Não foi possível copiar o convite. Tente novamente.");
    }
  };
  bindQualityPicker(async profile => {
    const active = room;
    if (!active) return false;
    await active.setProfile(profile);
    if (active !== room) return false;
    capture?.setProfile(profile);
    return true;
  });
  bindStreamBorder();
  el<HTMLInputElement>("stream-audio").onchange = (event) => {
    const track = source.getAudioTracks()[0];
    if (track) track.enabled = (event.currentTarget as HTMLInputElement).checked;
    syncStudioAudio();
  };
  const admissions = el<HTMLButtonElement>("admissions");
  admissions.onclick = () => room?.setAdmissions(!invite);
  const rotate = el<HTMLButtonElement>("rotate");
  rotate.onclick = () => {
    if (!window.confirm("Invalidar o convite e desconectar todos os espectadores?")) return;
    room?.rotate();
  };
  const names = new Map<string, number>();
  let nextName = 1;
  room = new DirectRoom(source, "", {
    invitation: (state, next = "", rotated) => {
      const labels = {open:"WebRTC · P2P", opening:"Abrindo entradas…", closed:"Entradas fechadas", offline:"Entradas indisponíveis"};
      invite = next;
      setText("invite-scope", labels[state]);
      admissions.textContent = next ? "Fechar novas entradas" : "Reabrir entradas";
      admissions.disabled = state === "opening";
      if (!next) {
        setText("room-code", "—");
        setText("studio-message", "O convite anterior expirou. As entradas estão fechadas.");
      }
      if (rotated) setText("studio-message", "Entradas reabertas. Compartilhe o novo convite.");
      el<HTMLButtonElement>("copy").disabled = !invite;
    },
    warning: (message) => setText("studio-message", message),
    stats: (id, summary) => {
      const stat = document.getElementById("stats-" + id);
      if (stat) stat.textContent = summary;
    },
    viewers: ids => {
      for (const id of names.keys()) if (!ids.includes(id)) names.delete(id);
      el("participants").replaceChildren(...ids.map(id => {
        if (!names.has(id)) names.set(id, nextName++);
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "Desconectar espectador " + names.get(id);
        button.onclick = () => room?.kick(id);
        const line = document.createElement("div");
        const stat = document.createElement("small");
        stat.id = "stats-" + id;
        line.append(button, stat);
        return line;
      }));
    },
    ready: (code, shareable) => {
      invite = shareable ?? "";
      setText("status", "Ao vivo");
      setText("room-code", code);
      el("invite-scope").hidden = false;
      rotate.disabled = admissions.disabled = false;
      el<HTMLButtonElement>("copy").disabled = !invite;
    },
    error: home,
    count: (count) => {
      setText("people", `${count} de 10 espectadores`);
    },
  });

  syncStudioAudio();

  let nextCheck = Date.now() + 4000;
  viewTimer = window.setInterval(() => {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    setText("elapsed", [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((unit) => String(unit).padStart(2, "0")).join(":"));
    if (Date.now() >= nextCheck) {
      nextCheck = Date.now() + 4000;
      void room?.refreshStats();
    }
  }, 1000);
}

function syncStudioAudio() {
  const control = document.getElementById("stream-audio") as HTMLInputElement | null;
  if (!control) return;
  const track = capture?.stream.getAudioTracks()[0];
  control.disabled = audioStatus !== "ready" || !track;
  control.checked = !control.disabled && track?.enabled === true;
  room?.setAudioAvailable(control.checked);
  el("audio-icon").innerHTML = control.checked ? volumeOn : volumeOff;
  const messages: Record<AudioStatus, string> = {
    monitor: "Monitor · somente vídeo",
    starting: "Preparando o áudio do Windows…",
    unavailable: "Áudio indisponível para esta janela",
    ready: control.checked ? "Som do aplicativo" : "Áudio silenciado",
  };
  setText("audio-state", messages[audioStatus]);
}

function bindSourcePicker(initial: CaptureSource, signal: AbortSignal) {
  const button = el<HTMLButtonElement>("switch-source");
  const border = el<HTMLInputElement>("stream-border");
  const quality = el<HTMLButtonElement>("open-quality");
  let selected = initial;
  setText("source", selected.name);

  button.onclick = async () => {
    const session = capture;
    if (!session || button.disabled) return;
    button.disabled = border.disabled = quality.disabled = true;
    setText("studio-message", "");
    try {
      const next = await selectSource(selected.id, signal);
      if (!next || signal.aborted || next.id === selected.id) return;
      setText("studio-message", "Preparando a nova fonte…");
      await session.switchSource(next);
      if (signal.aborted) return;
      selected = next;
      setText("source", selected.name);
      setText("studio-message", "");
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : "Não foi possível mudar a tela.";
      setText("studio-message", message + " A fonte anterior continua ao vivo.");
    } finally {
      button.disabled = border.disabled = quality.disabled = false;
    }
  };
}

function bindStreamBorder() {
  const checkbox = el<HTMLInputElement>("stream-border");
  const switchButton = el<HTMLButtonElement>("switch-source");
  let visible = true;

  checkbox.onchange = async () => {
    const activeCapture = capture;
    if (!activeCapture) return;
    const requested = checkbox.checked;
    checkbox.checked = visible;
    switchButton.disabled = checkbox.disabled = true;
    setText("border-state", "Alterando a borda no Windows…");
    try {
      visible = await activeCapture.setBorder(requested);
      if (checkbox.isConnected) setText("border-state", visible ? "Borda amarela ativa" : "Borda amarela desativada");
    } catch (error) {
      if (checkbox.isConnected) setText("border-state", (error as Error).message);
    } finally {
      checkbox.checked = visible;
      switchButton.disabled = checkbox.disabled = false;
    }
  };
}

function watch(invite: string) {
  layout("Modo espectador", `
    <div class="view-heading">
      <div><h1>Assistir à transmissão</h1><p>Tela compartilhada pelo anfitrião.</p></div>
      <div class="watch-actions"><span class="room-tag">${hash}<span id="watch-code">Aguardando</span></span>
        <button class="btn secondary" id="leave" type="button">${back} Sair da sala</button>
      </div>
    </div>
    <section class="panel player" id="player">
      <div class="media">
        <video id="media" autoplay playsinline aria-label="Tela compartilhada"></video>
        <div class="waiting" id="waiting" role="status"><div class="glyph">${monitor}</div><p id="waiting-message">Procurando a sala…</p></div>
      </div>
      <div class="panel-bottom">
        <span class="stats">
          <button class="btn secondary" id="mute-audio" type="button" aria-label="Silenciar áudio" disabled>${volumeOn}</button>
          <input id="volume" class="viewer-volume" type="range" min="0" max="100" value="80" aria-label="Volume da transmissão" disabled />
          <span id="viewer-audio-state" class="dim">Aguardando áudio</span>
        </span>
        <span class="stats"><span id="incoming" class="mono"></span>
          <button class="btn secondary" id="fullscreen" type="button" aria-pressed="false" disabled>${maximize} <span>Tela cheia</span></button>
        </span>
      </div>
      <p id="player-message" class="notice player-message" role="status"></p>
    </section>`, "A reprodução começa no ponto atual da live.", "Conectando");

  el("leave").onclick = () => home();
  const video = el<HTMLVideoElement>("media");
  stopPlayer = bindPlayer(video);
  const viewerAudio = bindViewerAudio(video);
  const full = el<HTMLButtonElement>("fullscreen");
  video.onplaying = () => {
    window.clearTimeout(playbackTimer);
    el("waiting").hidden = true;
    full.disabled = false;
    setText("status", "Conectado · P2P");
  };
  const showSize = (fps?: number) => {
    if (!video.videoWidth) return;
    const size = `${video.videoWidth} × ${video.videoHeight}`;
    setText("incoming", fps === undefined ? size : `${size} · ${fps} fps`);
  };
  video.onresize = () => showSize();
  let lastPlayback = video.getVideoPlaybackQuality();
  viewTimer = window.setInterval(() => {
    const sample = video.getVideoPlaybackQuality();
    const elapsed = sample.creationTime - lastPlayback.creationTime;
    const displayed = sample.totalVideoFrames - sample.droppedVideoFrames;
    const delta = displayed - (lastPlayback.totalVideoFrames - lastPlayback.droppedVideoFrames);
    showSize(elapsed > 0 && delta >= 0 ? Math.round(delta * 1000 / elapsed) : undefined);
    lastPlayback = sample;
  }, 2000);
  let retries = 0;
  let connectedAt = 0;
  const connect = () => {
    room = new DirectRoom(null, invite, {
      warning: message => setText("player-message", message),
      ready: (joined) => {
        setText("watch-code", joined);
        setText("waiting-message", "Sala encontrada. Estabelecendo a conexão direta…");
      },
      connected: () => {
        connectedAt = performance.now();
        setText("player-message", "");
        if (video.videoWidth > 0) return;
        setText("status", "Aguardando vídeo");
        setText("waiting-message", "Conexão direta estabelecida. Aguardando a primeira imagem…");
        window.clearTimeout(playbackTimer);
        playbackTimer = window.setTimeout(() => {
          if (video.videoWidth === 0) home("A conexão direta foi estabelecida, mas nenhuma imagem chegou. Tente entrar novamente.");
        }, 12000);
      },
      error: (message, retryable) => {
        if (connectedAt && performance.now() - connectedAt >= 30000) retries = 0;
        connectedAt = 0;
        if (!retryable || retries >= (retryable === "direct" ? 1 : 2)) return home(message);
        window.clearTimeout(playbackTimer);
        full.disabled = true;
        video.srcObject = null;
        setText("incoming", "");
        setText("player-message", "");
        el("waiting").hidden = false;
        setText("status", "Reconectando");
        setText("waiting-message", "Recuperando a conexão com a sala…");
        reconnectTimer = window.setTimeout(connect, ++retries * 1000);
      },
      audioAvailable: viewerAudio.setAvailable,
      stream: (source) => {
        if (video.srcObject !== source) video.srcObject = source;
        viewerAudio.sync();
        void video.play().catch(() => {
          if (!video.isConnected) return;
          video.muted = true;
          viewerAudio.sync();
          void video.play().catch(() => {
            if (!video.isConnected) return;
            video.controls = true;
            el("waiting").hidden = true;
          });
        });
      },
    });
  };
  connect();
}

window.addEventListener("pagehide", cleanup);
home();
