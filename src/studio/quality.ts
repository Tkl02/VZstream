import { initialProfile, type Profile } from "../stream";
import { el, setText } from "../ui/dom";

const resolutionOptions = [480, 720, 1080, 1440] as const;
const resolutionLabel = (height: Profile["height"]) => height === 1440 ? "QHD (1440p)" : `${height}p`;
export const profileLabel = ({ height, fps }: Profile) => `${resolutionLabel(height)} · ${fps} fps`;

export const qualityDialog = `<dialog class="source-picker quality-picker" id="quality-popup" aria-labelledby="quality-title">
  <form id="quality-form">
    <h2 id="quality-title">Qualidade de vídeo</h2>
    <button id="default-quality" type="button" class="btn secondary">Padrão · ${profileLabel(initialProfile)}</button>
    <fieldset>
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
</dialog>`;

export function bindQualityPicker(apply: (profile: Profile) => Promise<boolean>) {
  const dialog = el<HTMLDialogElement>("quality-popup");
  let current = initialProfile;
  const choices = [...dialog.querySelectorAll<HTMLButtonElement>(".choices button")];
  let draft = current;

  function sync() {
    for (const button of choices) {
      const selected = button.dataset.height === String(draft.height) || button.dataset.fps === String(draft.fps);
      button.setAttribute("aria-pressed", String(selected));
    }
  }

  el("open-quality").onclick = () => {
    draft = current;
    setText("quality-message", "");
    sync();
    dialog.showModal();
  };
  el("cancel-quality").onclick = () => dialog.close();
  el("default-quality").onclick = () => {
    draft = initialProfile;
    sync();
  };
  for (const button of choices) {
    button.onclick = () => {
      if (button.dataset.height) draft = { ...draft, height: Number(button.dataset.height) as Profile["height"] };
      if (button.dataset.fps) draft = { ...draft, fps: Number(button.dataset.fps) as Profile["fps"] };
      sync();
    };
  }
  const submit = el<HTMLButtonElement>("apply-profile");
  dialog.oncancel = event => {
    if (submit.disabled) event.preventDefault();
  };
  el<HTMLFormElement>("quality-form").onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const selection = draft;
    const buttons = dialog.querySelectorAll("button");
    buttons.forEach(button => { button.disabled = true; });
    try {
      if (!await apply(selection)) return;
      current = selection;
      setText("active-quality", profileLabel(current));
      dialog.close();
    } catch {
      if (dialog.isConnected) setText("quality-message", "A fonte não aceitou este perfil de vídeo.");
    } finally {
      buttons.forEach(button => { button.disabled = false; });
    }
  };
}
