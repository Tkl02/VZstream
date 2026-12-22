import "./style.css";
import logo from "./assets/dstream-logo.png";
import logIn from "lucide/icons/log-in.svg?raw";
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
import { DirectRoom, bitrate, initialProfile, type Profile } from "./stream";
import { selectSource, startCapture, type AudioStatus, type NativeSession } from "./capture";
import { fitViewerVideo } from "./video-layout";

const app = document.querySelector<HTMLDivElement>("#app")!;
let room: DirectRoom | undefined;
let capture: NativeSession | undefined;
let audioStatus: AudioStatus = "starting";
let startedAt = 0;
let viewTimer = 0;
let playbackTimer = 0;
let stopVideoLayout: (() => void) | undefined;
let auto = true;
let qualityBusy = false;
let current = initialProfile;
let attempt = 0;
const profiles: Profile[] = [
  { height: 480, fps: 30 }, { height: 720, fps: 30 },
  { height: 720, fps: 60 }, { height: 1080, fps: 30 },
  { height: 1080, fps: 60 }, { height: 1440, fps: 30 }, { height: 1440, fps: 60 },
];

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const setText = (id: string, text: string) => { el(id).textContent = text; };
const resolutionOptions = [480, 720, 1080, 1440] as const;
const resolutionLabel = (height: Profile["height"]) => height === 1440 ? "QHD (1440p)" : `${height}p`;
const profileLabel = ({ height, fps }: Profile) => `${resolutionLabel(height)} · ${fps} fps`;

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
  const activeRoom = room;
  room = undefined;
  activeRoom?.close();
  capture?.stop();
  capture = undefined;
  window.clearInterval(viewTimer);
  window.clearTimeout(playbackTimer);
  stopVideoLayout?.();
  stopVideoLayout = undefined;
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  qualityBusy = false;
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
            <input id="join-code" placeholder="Cole o convite" autocomplete="off" spellcheck="false" maxlength="300" required />
          </label>
          <button class="btn secondary" type="submit">Entrar ${arrow}</button>
        </div>
      </form>
    </section>
    <section class="home-card">
      <div class="card-intro"><div class="glyph">${monitor}</div><div>
        <h2>Iniciar uma transmissão</h2>
        <p>Escolha um monitor ou janela e envie o código aos seus amigos.</p>
      </div></div>
      <div class="card-control">
        <button class="btn primary full" id="start" type="button">Transmitir tela ${arrow}</button>
        <details class="network-options">
          <summary>Endereço do convite</summary>
          <label class="code-field"><span class="sr-only">IP ou IP e porta externa</span>
            <input id="host-address" placeholder="IP ou IP:porta externa" autocomplete="off" spellcheck="false" maxlength="64" aria-describedby="host-help" />
          </label>
          <small id="host-help">Em branco, o DStream detecta o IP público e inclui a rede local no convite.</small>
        </details>
      </div>
    </section>
    <p class="notice" id="home-message" role="status"></p>
  `, "Só entra na sala quem tem o convite.", "Disponível", true);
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
  const address = el<HTMLInputElement>("host-address").value.trim();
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
    present(session.stream, selected.name, address);
  } catch (error) {
    if (generation === attempt) home(error instanceof Error ? error.message : "A captura falhou.");
  } finally {
    button.disabled = false;
  }
}

function present(source: MediaStream, sourceName: string, address: string) {
  let invite = "";
  current = initialProfile;
  auto = true;
  startedAt = Date.now();
  layout("Estúdio", `
    <div class="view-heading">
      <div><h1>Estúdio de transmissão</h1><p>Acompanhe a prévia e ajuste a qualidade durante a live.</p></div>
      <div class="room-code">
        <div><span>Código da sala</span><strong id="room-code">Aguardando</strong><span id="invite-scope" hidden>Convite da rede local</span></div>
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
        <p class="audio-warning" id="audio-warning" role="alert" hidden>
          O Windows mistura o som de várias janelas. Para retomar o áudio, deixe aberta só a janela transmitida desse aplicativo. No navegador, você pode manter várias guias nela.
        </p>
        <button class="setting quality-trigger" id="open-quality" type="button" aria-haspopup="dialog" aria-controls="quality-popup">
          ${signal}<div><strong>Qualidade de vídeo</strong><small id="active-quality">Automática · 720p · 30 fps</small></div>${chevron}
        </button>
        <label class="setting border-setting">
          ${monitor}<div><strong id="border-label">Janela de stream</strong><small id="border-state" role="status">Borda amarela ativa</small></div>
          <input id="stream-border" type="checkbox" checked aria-labelledby="border-label" aria-describedby="border-state" />
        </label>
        <p id="studio-message" class="notice" role="status"></p>
        <div class="settings-bottom">
          <div class="spectators">${users} <span id="people">0 de 10 espectadores</span></div>
          <button id="end" class="btn danger full" type="button">${square} Encerrar transmissão</button>
        </div>
      </aside>
    </div>
    <dialog class="source-picker quality-picker" id="quality-popup" aria-labelledby="quality-title">
      <form id="quality-form">
        <h2 id="quality-title">Qualidade de vídeo</h2>
        <label class="switch-row"><span>Modo automático</span><input id="auto" type="checkbox" role="switch" autofocus /></label>
        <fieldset id="manual">
          <legend>Resolução</legend>
          <div class="choices">
            ${resolutionOptions.map((height) => `<button type="button" data-height="${height}" aria-pressed="false">${resolutionLabel(height)}</button>`).join("")}
          </div>
          <p class="choice-label">Taxa de quadros</p>
          <div class="choices">
            ${[30, 60].map((fps) => `<button type="button" data-fps="${fps}" aria-pressed="false">${fps} fps</button>`).join("")}
          </div>
        </fieldset>
        <p id="quality-message" class="notice" role="status"></p>
        <div class="picker-actions">
          <button id="cancel-quality" class="btn secondary" type="button">Cancelar</button>
          <button id="apply-profile" class="btn primary" type="submit">Aplicar qualidade</button>
        </div>
      </form>
    </dialog>`, "O convite expira quando você encerra a transmissão.", "Criando sala");

  const preview = el<HTMLVideoElement>("media");
  preview.onresize = () => {
    if (preview.videoWidth) setText("capture-size", `${preview.videoWidth} × ${preview.videoHeight}`);
  };
  preview.srcObject = source;
  setText("source", sourceName);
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
  bindQualityPicker();
  bindStreamBorder();
  el<HTMLInputElement>("stream-audio").onchange = (event) => {
    const track = source.getAudioTracks()[0];
    if (track) track.enabled = (event.currentTarget as HTMLInputElement).checked;
    syncStudioAudio();
  };
  room = new DirectRoom(source, address, {
    ready: (code, shareable, localOnly) => {
      invite = shareable ?? "";
      setText("status", "Ao vivo");
      setText("room-code", code);
      el("invite-scope").hidden = !localOnly;
      el<HTMLButtonElement>("copy").disabled = !invite;
    },
    error: home,
    count: (count) => {
      setText("people", `${count} de 10 espectadores`);
    },
  });

  syncStudioAudio();

  let nextCheck = Date.now() + 4000;
  let stable = 0;
  viewTimer = window.setInterval(async () => {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    setText("elapsed", [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((unit) => String(unit).padStart(2, "0")).join(":"));
    if (!auto || qualityBusy || Date.now() < nextCheck) return;
    nextCheck = Date.now() + 4000;
    const activeRoom = room;
    const estimate = await activeRoom?.availableBitrate();
    if (activeRoom !== room || !auto || estimate === undefined) return;
    const target = [...profiles].reverse().find((profile) => estimate >= bitrate(profile)) || profiles[0];
    const difference = bitrate(target) - bitrate(current);
    if (difference < 0 || (difference > 0 && ++stable >= 3)) {
      stable = 0;
      await changeProfile(target);
    }
    if (difference === 0) stable = 0;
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
    shared: "Som pausado · somente vídeo",
    unavailable: "Áudio indisponível para esta janela",
    ready: control.checked ? "Som da janela selecionada" : "Áudio silenciado",
  };
  el("audio-warning").hidden = audioStatus !== "shared";
  setText("audio-state", messages[audioStatus]);
}

function bindStreamBorder() {
  const checkbox = el<HTMLInputElement>("stream-border");
  let visible = true;

  checkbox.onchange = async () => {
    const activeCapture = capture;
    if (!activeCapture) return;
    const requested = checkbox.checked;
    checkbox.checked = visible;
    checkbox.disabled = true;
    setText("border-state", "Alterando a borda no Windows…");
    try {
      visible = await activeCapture.setBorder(requested);
      if (checkbox.isConnected) setText("border-state", visible ? "Borda amarela ativa" : "Borda amarela desativada");
    } catch (error) {
      if (checkbox.isConnected) setText("border-state", (error as Error).message);
    } finally {
      checkbox.checked = visible;
      checkbox.disabled = false;
    }
  };
}

function bindQualityPicker() {
  const dialog = el<HTMLDialogElement>("quality-popup");
  const automatic = el<HTMLInputElement>("auto");
  const manual = el<HTMLFieldSetElement>("manual");
  const choices = [...manual.querySelectorAll<HTMLButtonElement>(".choices button")];
  let draft = current;

  function sync() {
    manual.disabled = automatic.checked;
    for (const button of choices) {
      const selected = button.dataset.height === String(draft.height) || button.dataset.fps === String(draft.fps);
      button.setAttribute("aria-pressed", String(selected));
    }
  }

  el("open-quality").onclick = () => {
    draft = current;
    automatic.checked = auto;
    setText("quality-message", "");
    sync();
    dialog.showModal();
  };
  el("cancel-quality").onclick = () => dialog.close();
  automatic.onchange = sync;
  for (const button of choices) {
    button.onclick = () => {
      if (button.dataset.height) draft = { ...draft, height: Number(button.dataset.height) as Profile["height"] };
      if (button.dataset.fps) draft = { ...draft, fps: Number(button.dataset.fps) as Profile["fps"] };
      sync();
    };
  }
  el<HTMLFormElement>("quality-form").onsubmit = async (event) => {
    event.preventDefault();
    if (await changeProfile(automatic.checked ? current : draft, automatic.checked)) dialog.close();
  };
}

async function changeProfile(profile: Profile, automatic = auto) {
  const activeRoom = room;
  if (!activeRoom || qualityBusy) return false;
  qualityBusy = true;
  const button = el<HTMLButtonElement>("apply-profile");
  button.disabled = true;
  try {
    capture?.setProfile(profile);
    await activeRoom.setProfile(profile);
    if (activeRoom !== room) return false;
    current = profile;
    auto = automatic;
    setText("active-quality", `${auto ? "Automática" : "Manual"} · ${profileLabel(profile)}`);
    setText("studio-message", "");
    return true;
  } catch {
    if (activeRoom === room) {
      const message = el<HTMLDialogElement>("quality-popup").open ? "quality-message" : "studio-message";
      setText(message, "A fonte não aceitou este perfil de vídeo.");
    }
    return false;
  } finally {
    if (activeRoom === room) qualityBusy = false;
    button.disabled = false;
  }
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
  stopVideoLayout = fitViewerVideo(video);
  const viewerAudio = bindViewerAudio(video);
  const player = el("player");
  const full = el<HTMLButtonElement>("fullscreen");
  player.addEventListener("fullscreenchange", () => {
    const fullscreen = document.fullscreenElement === player;
    full.setAttribute("aria-pressed", String(fullscreen));
    full.querySelector("span")!.textContent = fullscreen ? "Sair da tela cheia" : "Tela cheia";
  });
  full.onclick = async () => {
    setText("player-message", "");
    try {
      if (document.fullscreenElement === player) await document.exitFullscreen();
      else await player.requestFullscreen();
    } catch {
      if (player.isConnected) setText("player-message", "Não foi possível mudar o modo de tela cheia.");
    }
  };
  video.onplaying = () => {
    window.clearTimeout(playbackTimer);
    el("waiting").hidden = true;
    full.disabled = false;
    setText("status", "Conectado");
  };
  video.onresize = () => {
    if (video.videoWidth) setText("incoming", `${video.videoWidth} × ${video.videoHeight}`);
  };
  room = new DirectRoom(null, invite, {
    ready: (joined) => {
      setText("watch-code", joined);
      setText("waiting-message", "Sala encontrada. Estabelecendo a conexão direta…");
    },
    connected: () => {
      if (video.videoWidth > 0) return;
      setText("status", "Aguardando vídeo");
      setText("waiting-message", "Conexão direta estabelecida. Aguardando a primeira imagem…");
      window.clearTimeout(playbackTimer);
      playbackTimer = window.setTimeout(() => {
        if (video.videoWidth === 0) home("A conexão direta foi estabelecida, mas nenhuma imagem chegou. Tente entrar novamente.");
      }, 12000);
    },
    error: home,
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
}

function bindViewerAudio(video: HTMLVideoElement) {
  const mute = el<HTMLButtonElement>("mute-audio");
  const volume = el<HTMLInputElement>("volume");
  video.volume = Number(volume.value) / 100;

  let hostAvailable = true;
  function sync() {
    const available = hostAvailable && video.srcObject instanceof MediaStream && video.srcObject.getAudioTracks().length > 0;
    const muted = video.muted || video.volume === 0;
    mute.disabled = volume.disabled = !available;
    mute.innerHTML = !available || muted ? volumeOff : volumeOn;
    mute.setAttribute("aria-label", muted ? "Ativar som" : "Silenciar áudio");
    setText("viewer-audio-state", available ? (muted ? "Som silenciado" : "Som da transmissão") : "Sem áudio");
  }

  mute.onclick = () => {
    if (video.volume === 0) {
      volume.value = "80";
      video.volume = 0.8;
      video.muted = false;
    } else {
      video.muted = !video.muted;
    }
    sync();
  };
  volume.oninput = () => {
    video.volume = Number(volume.value) / 100;
    video.muted = video.volume === 0;
    sync();
  };
  return {
    sync,
    setAvailable(available: boolean) {
      hostAvailable = available;
      sync();
    },
  };
}

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.fullscreenElement?.id === "player") {
    event.preventDefault();
    el<HTMLButtonElement>("fullscreen").click();
  }
});
window.addEventListener("pagehide", cleanup);
home();
