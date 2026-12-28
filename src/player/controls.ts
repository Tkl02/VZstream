import { el, setText } from "../ui/dom";
import { fitViewerVideo } from "./layout";

const idleMs = 2000;

export function bindPlayer(video: HTMLVideoElement) {
  const stopLayout = fitViewerVideo(video);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let timer = 0;

  function reveal() {
    window.clearTimeout(timer);
    player.classList.remove("controls-hidden");
    if (document.fullscreenElement === player) {
      timer = window.setTimeout(() => player.classList.add("controls-hidden"), idleMs);
    }
  }

  const player = el("player");
  const full = el<HTMLButtonElement>("fullscreen");
  player.addEventListener("fullscreenchange", () => {
    reveal();
    const fullscreen = document.fullscreenElement === player;
    full.setAttribute("aria-pressed", String(fullscreen));
    full.querySelector("span")!.textContent = fullscreen ? "Sair da tela cheia" : "Tela cheia";
  }, { signal });
  full.onclick = async () => {
    setText("player-message", "");
    try {
      if (document.fullscreenElement === player) await document.exitFullscreen();
      else await player.requestFullscreen();
    } catch {
      if (player.isConnected) setText("player-message", "Não foi possível mudar o modo de tela cheia.");
    }
  };

  for (const name of ["pointermove", "pointerdown", "focusin"]) {
    player.addEventListener(name, reveal, { signal });
  }
  window.addEventListener("keydown", event => {
    if (document.fullscreenElement !== player) return;
    reveal();
    if (event.key === "Escape") {
      event.preventDefault();
      full.click();
    }
  }, { signal });

  return () => {
    lifetime.abort();
    window.clearTimeout(timer);
    stopLayout();
  };
}
