import volumeOff from "lucide/icons/volume-x.svg?raw";
import volumeOn from "lucide/icons/volume-2.svg?raw";
import { el, setText } from "../ui/dom";

export function bindViewerAudio(video: HTMLVideoElement) {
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
