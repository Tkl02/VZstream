const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

async function verify({ bindPlayer, qualityDialog, bindQualityPicker }) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const find = selector => document.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  document.body.innerHTML = `
    <button id="open-quality"></button><span id="active-quality"></span>${qualityDialog}
    <section id="player" class="player"><div class="media"><video></video></div>
      <div class="panel-bottom"><button id="fullscreen"><span></span></button></div>
      <span id="player-message"></span>
    </section>`;

  const applied = [];
  bindQualityPicker(async profile => { applied.push(profile); return true; });
  find("#open-quality").click();
  check(!find("#auto") && find('[data-height="720"][aria-pressed="true"]') &&
    find('[data-fps="30"][aria-pressed="true"]'), "Initial selection");
  find('[data-height="1440"]').click();
  find('[data-fps="60"]').click();
  find("#apply-profile").click();
  await wait(20);
  find("#open-quality").click();
  find("#default-quality").click();
  find("#apply-profile").click();
  await wait(20);
  check(JSON.stringify(applied) === JSON.stringify([{height:1440,fps:60},{height:720,fps:30}]), "Profile changes");

  const stop = bindPlayer(find("video"));
  const player = find("#player");
  const visible = () => getComputedStyle(find(".panel-bottom")).opacity === "1";
  const move = () => player.dispatchEvent(new PointerEvent("pointermove"));
  await player.requestFullscreen();
  await wait(1200);
  move();
  await wait(1200);
  check(visible(), "Early hide");
  await wait(950);
  check(!visible(), "Idle controls still visible");
  move();
  check(visible(), "Pointer did not restore controls");
  await document.exitFullscreen();
  await wait(2100);
  check(visible() && !player.classList.contains("controls-hidden"), "Windowed controls hidden");
  stop();
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false, webPreferences:{backgroundThrottling:false}});
  await win.loadFile(path.join(__dirname, "peer.html"));
  const assets = path.join(__dirname, "../dist/assets");
  const css = fs.readdirSync(assets).find(file => file.endsWith(".css"));
  await win.webContents.insertCSS(fs.readFileSync(path.join(assets, css), "utf8"));
  const modules = ["ui/dom", "stream", "player/layout", "player/controls", "studio/quality"];
  const code = modules.map(name => {
    const source = fs.readFileSync(path.join(__dirname, "../src", name + ".ts"), "utf8");
    const js = ts.transpileModule(source, {
      compilerOptions: {target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS},
    }).outputText;
    return `{const exports = {}; ${js}\n modules["${path.basename(name)}"] = exports;}`;
  }).join("\n");
  await win.webContents.executeJavaScript(`(async () => {
    const modules = {};
    const require = name => modules[name.split("/").pop()];
    ${code}
    await (${verify})({...modules.controls, ...modules.quality});
  })()`, true);
  console.log("Quality and fullscreen OK");
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => app.exit(1), 20000);
