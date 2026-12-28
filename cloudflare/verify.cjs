const { connect, endpoint } = require("../desktop/cloud-session.cjs");
const config = require("../desktop/worker.json");

// Synthetic connection check. Never opens the capture service or sends an invite to stdout.
function verify(url) {
  return new Promise((resolve, reject) => {
    let host, viewer;
    const timeout = setTimeout(()=>finish("O Worker não concluiu o teste em 20 segundos."),20000);
    let done = false;
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      viewer?.close();
      host?.close();
      if (error) reject(new Error(error));
      else resolve();
    }
    try {
      host = connect(url,true,"",data=>{
        if (data.type === "setup") {
          viewer = connect(url,false,data.invite,raw=>{
            if (typeof raw === "string" && JSON.parse(raw).type === "audio-available") finish();
          },finish);
        } else if (typeof data === "string") {
          const {type,peer} = JSON.parse(data);
          if (type === "viewer") host.post(JSON.stringify({type:"audio-available",peer,data:false}));
        }
      },finish);
    } catch (error) { finish(error.message); }
  });
}

if (require.main === module) {
  Promise.resolve().then(()=>verify(endpoint(config.url))).then(()=>{
    console.log("Sala criada, acesso validado e mensagem criptografada recebida. Teste de sinalização concluído.");
  }).catch(error=>{ console.error(error.message); process.exitCode=1; });
}
module.exports = {verify};
