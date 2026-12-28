// Real Chromium WebRTC with synthetic video. Optional local Worker bridge.
const { app, BrowserWindow, protocol, ipcMain, MessageChannelMain } = require("electron");
const fs = require("node:fs");
const ts = require("typescript");
const path = require("node:path");

async function smoke(DirectRoom, real) {
  const ports = {};
  let started = false;
  let host, viewer;
  const channel = (request, mode) => {
    const { port1, port2 } = new MessageChannel();
    window.postMessage({type:"dstream-signaling-port",request}, "*", [port2]);
    ports[mode] = port1;
    port1.onmessage = ({data}) => {
      const message = JSON.parse(data);
      if (mode === "host") {
        delete message.peer;
        ports.viewer.postMessage(JSON.stringify(message));
      } else {
        ports.host.postMessage(JSON.stringify({...message,peer:"test"}));
      }
    };
    port1.postMessage(JSON.stringify({type:"ready",code:"12345678"}));
    if (mode === "viewer") ports.host.postMessage(JSON.stringify({type:"viewer",peer:"test"}));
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
  const video = document.createElement("video");
  video.muted = true;
  document.body.append(video);
  try {
    return await new Promise((resolve,reject)=>{
      const error = msg => reject(new Error(msg));
      host = new DirectRoom(source,"",{error,ready:(_,invite)=>{
        viewer = new DirectRoom(null,invite || "test",{error,ready:()=>{},stream:async media=>{
          if (started) return;
          started = true;
          video.srcObject = media;
          await video.play();
          video.requestVideoFrameCallback(async () => {
            const peer = [...host.peers.values()][0];
            const stats = await peer.connection.getStats();
            const info = [...stats.values()].find(row=>row.type==="outbound-rtp" && row.kind==="video");
            if (!peer.udpReady || !info?.framesEncoded || !video.videoWidth) return error("No decoded frame");
            await host.availableBitrate();
            resolve({width:video.videoWidth,height:video.videoHeight,udp:peer.udpReady,frames:info.framesEncoded});
          });
        }});
      }});
    });
  } finally {
    clearInterval(timer);
    host?.close();
    viewer?.close();
    for(const track of source.getTracks()) track.stop();
  }
}

protocol.registerSchemesAsPrivileged([{scheme:"app",privileges:{standard:true,secure:true}}]);
app.whenReady().then(async()=>{
  protocol.handle("app",()=>new Response(fs.readFileSync(path.join(__dirname,"peer.html")),{headers:{"Content-Type":"text/html"}}));
  const port = process.argv.find(item=>item.startsWith("--worker-port="))?.split("=")[1];
  if (port) {
    const {connect} = require("../desktop/cloud-session.cjs");
    ipcMain.handle("signaling:open",(event,request,mode,value)=>{
      const {port1,port2} = new MessageChannelMain();
      const link = connect("ws://127.0.0.1:"+Number(port)+"/v1",mode==="host",value,
        data=>port1.postMessage(data),message=>port1.postMessage({type:"failure",message}));
      port1.on("message",({data})=>link.post(data));
      port1.on("close",()=>link.close());
      port1.start();
      event.sender.postMessage("signaling:port",{request},[port2]);
    });
    ipcMain.handle("signaling:close",()=>{});
  }
  const win = new BrowserWindow({show:false,webPreferences:{preload:port ? path.resolve(__dirname,"../desktop/preload.cjs") : undefined,backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await win.loadURL("app://dstream/");
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname,"../src/stream.ts"),"utf8"),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  }).outputText;
  const result = await win.webContents.executeJavaScript("(()=>{const exports={};"+code+";return ("+smoke+" )(exports.DirectRoom,"+Boolean(port)+")})()");
  console.log("WebRTC OK",JSON.stringify(result));
  app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
setTimeout(()=>{console.error("WebRTC timeout");app.exit(1);},22000);
