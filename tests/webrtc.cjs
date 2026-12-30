// Real Chromium WebRTC with synthetic video. Optional local Worker bridge.
const { app, BrowserWindow, protocol, ipcMain, MessageChannelMain } = require("electron");
const fs = require("node:fs");
const ts = require("typescript");
const path = require("node:path");

async function smoke(DirectRoom, real, modeTest) {
  let offers = 0;
  const seen = {host:{},viewer:{}};
  const summary = () => JSON.stringify({offers,seen});
  const ports = {};
  if (modeTest !== "all") setTimeout(()=>console.log("ICE probe "+summary()),5500);
  let started = false;
  let interrupted = false;
  let recovered = false;
  let host, viewer, audio, firstInvite;
  let currentViewer, kicked = false, ended = false;
  const audioStates = [];
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 120; i++) {
      if (await predicate()) return;
      await new Promise(r=>setTimeout(r,50));
    }
    throw Error("Timeout " + label);
  };
  const channel = (request, mode) => {
    const { port1, port2 } = new MessageChannel();
    window.postMessage({type:"dstream-signaling-port",request}, "*", [port2]);
    ports[mode] = port1;
    if (mode === "viewer") currentViewer = request;
    port1.onmessage = ({data}) => {
      const message = JSON.parse(data);
      if (message.type === "offer") offers++;
      // Only the in-memory test bridge filters routes. Never print ICE strings, addresses or SDP.
      const drop = modeTest === "missing" || (modeTest === "retry" && offers < 2) ||
        (modeTest === "stalled" && offers < 3);
      if (message.type === "ice") {
        const kind = new RTCIceCandidate(message.data).type;
        seen[mode][kind] = (seen[mode][kind] ?? 0) + 1;
        if (drop || (modeTest === "mapped" && kind !== "srflx")) return;
      }
      if (message.data?.sdp && (drop || modeTest === "mapped")) {
        message.data.sdp = message.data.sdp.split("\r\n").filter(line => !line.startsWith("a=candidate:")).join("\r\n");
      }
      if (mode === "host") {
        if (message.peer !== currentViewer) return;
        delete message.peer;
        ports.viewer.postMessage(JSON.stringify(message));
      } else {
        ports.host.postMessage(JSON.stringify({...message,peer:request}));
      }
    };
    port1.postMessage(JSON.stringify({type:"ready",code:"12345678"}));
    if (mode === "viewer") ports.host.postMessage(JSON.stringify({type:"viewer",peer:request}));
  };
  if (!real) window.dstreamSignaling = {open:async (...args)=>channel(...args),close:async()=>{}};
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext("2d");
  const timer = setInterval(()=>{
    ctx.fillStyle = "hsl("+Math.floor(performance.now()%360)+" 80% 50%)";
    ctx.fillRect(0,0,640,360);
  },33);
  const source = canvas.captureStream(30);
  if (real) {
    audio = new AudioContext();
    const destination = audio.createMediaStreamDestination();
    const tone = audio.createOscillator();
    tone.connect(destination);
    tone.start();
    await audio.resume();
    source.addTrack(destination.stream.getAudioTracks()[0]);
  }
  const video = document.createElement("video");
  video.muted = true;
  document.body.append(video);
  try {
    return await new Promise((resolve,reject)=>{
      const error = (msg, retryable) => {
        if (modeTest === "disconnect" && interrupted && !recovered && retryable === "direct") {
          recovered = true;
          started = false;
          ports.host.postMessage(JSON.stringify({type:"left",peer:currentViewer}));
          join("test");
          return;
        }
        if (modeTest === "missing" && msg.includes("remota nenhuma") && offers >= 2 &&
            !/DSTREAM[34]|candidate:|[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/.test(msg)) {
          return resolve({diagnostic:msg,offers});
        }
        reject(new Error(msg+" "+summary()));
      };
      setTimeout(()=>error("Nenhum quadro"),29000);
      const join = invite => {
        viewer = new DirectRoom(null,invite || "test",{
          error:(msg,retryable)=>{
            if (kicked && !retryable && msg.includes("P2P")) { ended = true; return; }
            error(msg,retryable);
          },
          audioAvailable:available=>audioStates.push(available),
          ready:()=>{},stream:async media=>{
          if (started) return;
          started = true;
          video.srcObject = media;
          await video.play();
          video.requestVideoFrameCallback(async () => {
            const peer = [...host.peers.values()][0];
            const stats = await peer.connection.getStats();
            const info = [...stats.values()].find(row=>row.type==="outbound-rtp" && row.kind==="video");
            if (!peer.udpReady || !info?.framesEncoded || !video.videoWidth) return error("No decoded frame");
            if (real) {
              try {
                await waitFor(()=>!viewer.request && !host.request && !host.invite, "desligamento da sinalização");
                const before = video.getVideoPlaybackQuality().totalVideoFrames;
                const pc = viewer.peers.get("").connection;
                await waitFor(()=>audioStates[0] === false, "áudio inicial");
                host.setAudioAvailable(true);
                await waitFor(async()=>audioStates.at(-1) === true && [...(await pc.getStats()).values()]
                  .some(r=>r.type==="inbound-rtp" && r.kind==="audio" && r.bytesReceived>0), "áudio P2P");
                host.setAudioAvailable(false);
                await waitFor(()=>audioStates.at(-1) === false, "silenciar");
                await host.setProfile({height:1080,fps:60});
                await waitFor(()=>video.getVideoPlaybackQuality().totalVideoFrames > before + 15, "vídeo P2P");
                if (host.request || viewer.request || !peer.udpReady) throw Error("Unexpected signaling");
                // A new lobby must not replace the existing peer or reuse the invite.
                await waitFor(()=>host.invite && host.invite !== firstInvite, "novo convite");
                host.setAdmissions(false);
                if (host.request || host.invite || !peer.udpReady || viewer.peers.get("").connection !== pc) {
                  throw Error("Closing admissions affected the session");
                }
                kicked = true;
                host.kick([...host.peers.keys()][0]);
                await waitFor(()=>ended && !host.peers.size && !viewer.peers.size, "remoção P2P");
                return resolve({udp:true,offline:true,audioStates,kicked:ended});
              } catch (e) { return reject(e); }
            }
            if (modeTest === "disconnect" && !interrupted) {
              interrupted = true;
              // Simulate an asymmetric loss after real media has been decoded.
              // Signaling remains up and the host still sees a healthy link.
              const pc = viewer.peers.get("").connection;
              Object.defineProperty(pc, "iceConnectionState", { value:"disconnected" });
              pc.dispatchEvent(new Event("iceconnectionstatechange"));
              return;
            }
            if (modeTest === "disconnect" && (!recovered || offers !== 2)) return error("Viewer did not rejoin");
            if (modeTest === "stalled" && offers !== 3) return error("Missing second ICE restart");
            await host.refreshStats();
            if (modeTest === "all" && !real) {
              try {
                const sender = peer.connection.getSenders().find(s => s.track?.kind === "video");
                const initial = sender.getParameters();
                if (initial.degradationPreference !== "maintain-resolution" ||
                    initial.encodings[0].maxFramerate !== 30 || initial.encodings[0].maxBitrate !== 6000000) {
                  throw Error("Expected default 720p30");
                }
                const originalStats = peer.connection.getStats.bind(peer.connection);
                // An initial low ICE estimate must not resize a manual profile or
                // leave a stale bitrate cap behind after a profile change.
                await host.setProfile({height:1440, fps:60});
                peer.connection.getStats = async () => new Map([
                  ["transport", {type:"transport", selectedCandidatePairId:"pair"}],
                  ["pair", {type:"candidate-pair", availableOutgoingBitrate:400000}],
                ]);
                try {
                  await host.refreshStats();
                } finally {
                  peer.connection.getStats = originalStats;
                }
                const manual = sender.getParameters();
                const enc = manual.encodings[0];
                if (manual.degradationPreference !== "maintain-resolution" || enc.scaleResolutionDownBy !== 1 ||
                    enc.maxFramerate !== 60 || enc.maxBitrate < 24000000) throw Error("Manual QHD profile reduced");
                await host.setProfile({height:720, fps:30});
                const restored = sender.getParameters();
                if (restored.degradationPreference !== "maintain-resolution" || restored.encodings[0].maxFramerate !== 30 ||
                    restored.encodings[0].maxBitrate >= enc.maxBitrate) throw Error("Default profile not restored");
              } catch (failure) {
                return reject(failure);
              }
            }
            if (modeTest === "missing") return error("Conexão inesperada");
            if (modeTest === "retry" && offers < 2) return error("ICE restart ausente");
            resolve({offers,seen,width:video.videoWidth,height:video.videoHeight,udp:peer.udpReady,frames:info.framesEncoded});
          });
        }});
      };
      host = new DirectRoom(source,"",{error,ready:(_,invite)=>{
        if (!viewer) { firstInvite = invite; join(invite); }
      }});
    });
  } finally {
    clearInterval(timer);
    await audio?.close();
    host?.close();
    viewer?.close();
    for(const track of source.getTracks()) track.stop();
  }
}

app.commandLine.appendSwitch("autoplay-policy","no-user-gesture-required");
protocol.registerSchemesAsPrivileged([{scheme:"app",privileges:{standard:true,secure:true}}]);
app.whenReady().then(async()=>{
  protocol.handle("app",()=>new Response(fs.readFileSync(path.join(__dirname,"peer.html")),{headers:{"Content-Type":"text/html"}}));
  const port = process.argv.find(item=>item.startsWith("--worker-port="))?.split("=")[1];
  if (port) {
    const {connect} = require("../desktop/cloud-session.cjs");
    const links = new Map();
    let dropHost;
    ipcMain.handle("signaling:open",(event,request,mode,value)=>{
      const {port1,port2} = new MessageChannelMain();
      const link = connect("ws://127.0.0.1:"+Number(port)+"/v1",mode==="host",value,
        data=>port1.postMessage(data),message=>port1.postMessage({type:"failure",message}));
      port1.on("message",({data})=>link.post(data));
      // A real viewer must release its own socket before we cut the host link.
      if (mode === "host") dropHost = () => {
        link.close();
        port1.postMessage({type:"failure",message:"Worker offline",retryable:true});
      };
      const close = () => {
        if (!links.delete(request)) return;
        link.close();
        if (mode === "viewer") setTimeout(dropHost,100);
      };
      links.set(request,close);
      port1.on("close",close);
      port1.start();
      event.sender.postMessage("signaling:port",{request},[port2]);
    });
    ipcMain.handle("signaling:close",(_,request)=>links.get(request)?.());
  }
  const win = new BrowserWindow({show:false,webPreferences:{preload:port ? path.resolve(__dirname,"../desktop/preload.cjs") : undefined,backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false}});
  win.webContents.on("console-message",event=>{ if (event.message?.startsWith("ICE probe")) console.log(event.message); });
  await win.loadURL("app://dstream/");
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname,"../src/stream.ts"),"utf8"),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  }).outputText;
  const mode = process.argv.includes("--disconnect") ? "disconnect" : process.argv.includes("--stalled") ? "stalled" : process.argv.includes("--missing") ? "missing" : process.argv.includes("--retry") ? "retry" : process.argv.includes("--mapped") ? "mapped" : "all";
  const result = await win.webContents.executeJavaScript("(()=>{const exports={};"+code+";return ("+smoke+" )(exports.DirectRoom,"+Boolean(port)+","+JSON.stringify(mode)+")})()");
  console.log("WebRTC OK",JSON.stringify(result));
  app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
setTimeout(()=>{console.error("WebRTC timeout");app.exit(1);},34000);
