const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { promisify } = require("node:util");
const { execFile } = require("node:child_process");
process.env.WRANGLER_SEND_METRICS = "false";
const {unstable_dev} = require("node:module").createRequire(path.resolve(__dirname,"../cloudflare/package.json"))("wrangler");
const { endpoint, channel, connect, parseInvite } = require("../desktop/cloud-session.cjs");

test("somente o domínio configurado pode receber a sinalização", () => {
  assert.equal(endpoint("https://dstream-signal.example.workers.dev/"),"wss://dstream-signal.example.workers.dev/v1");
  for (const url of ["","http://a.b.workers.dev","https://a.b.workers.dev@evil.org","https://a.b.workers.dev/path"]) {
    assert.throws(()=>endpoint(url));
  }
  for (const input of ["DSTREAM2.123","https://example.org","DSTREAM3."+"A".repeat(86),"DSTREAM4."+"!".repeat(86)]) {
    assert.throws(()=>parseInvite(input));
  }
});

test("sinalização autenticada rejeita adulteração, repetição e outra pessoa",()=>{
  const secret = randomBytes(32);
  const a = channel(secret,"11","abc",true);
  const b = channel(secret,"11","abc",false);
  const c = channel(secret,"11","xyz",false);
  const payload = a.seal({sdp:"sensitive"});
  assert.ok(!payload.includes("sensitive"));
  assert.throws(()=>c.open(payload));
  assert.throws(()=>b.open(payload.slice(0,6)+"XXX"+payload.slice(9)));
  assert.deepEqual(b.open(payload),{sdp:"sensitive"});
  assert.throws(()=>b.open(payload));
});

let mf, url;
test.before(async()=>{
  mf = await unstable_dev(path.resolve(__dirname,"../cloudflare/worker.mjs"),{
    config:path.resolve(__dirname,"../cloudflare/wrangler.toml"),
    local:true,port:0,ip:"127.0.0.1",persist:false,logLevel:"error",
    experimental:{disableExperimentalWarning:true,watch:false}
  });
  url = "ws://127.0.0.1:"+mf.port+"/v1";
});
test.after(async()=>{await mf?.stop();});

function client(t, invite) {
  const events = [];
  const push = data => events.push(typeof data === "string" ? JSON.parse(data) : data);
  const link = connect(url,!invite,invite,push,(reason)=>push({type:"failed",reason}));
  t.after(()=>link.close());
  return {
    close:link.close,
    send:msg=>link.post(JSON.stringify(msg)),
    async next(type) {
      for (let n=0; n<300; n++) {
        const idx = events.findIndex(e=>e.type===type);
        if (idx>=0) return events.splice(idx,1)[0];
        const error = events.find(e=>e.type==="failed");
        if (error) throw Error(error.reason);
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      throw Error("Faltou "+type+"; eventos "+events.map(e=>e.type));
    }
  };
}

test("sala real no workerd, negociação, expulsão, revogação e encerramento",async t=>{
  const host = client(t);
  const {invite} = await host.next("setup");
  const guest = client(t,invite);
  const {peer} = await host.next("viewer");
  const data = {type:"offer",sdp:"v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"};
  host.send({type:"offer",peer,data});
  assert.deepEqual((await guest.next("offer")).data,data);
  guest.send({type:"answer",data:{...data,type:"answer"}});
  assert.equal((await host.next("answer")).peer,peer);
  host.send({type:"kick",peer});
  assert.match((await guest.next("failed")).reason,/removido/);
  const second = client(t,invite);
  await host.next("viewer");
  host.send({type:"rotate"});
  const rotated = await host.next("setup");
  assert.notEqual(rotated.invite,invite);
  await second.next("failed");
  assert.match((await client(t,invite).next("failed")).reason,/expirou/);
  const third = client(t,rotated.invite);
  await host.next("viewer");
  host.close();
  await third.next("failed");
  assert.match((await client(t,rotated.invite).next("failed")).reason,/expirou/);
});

test("teste após implantação valida a sinalização",async()=>{
  await require("../cloudflare/verify.cjs").verify(url);
});

test("máximo de dez espectadores por sala",async t=>{
  const host = client(t);
  const {invite} = await host.next("setup");
  for(let i=0;i<10;i++) {
    client(t,invite);
    await host.next("viewer");
  }
  assert.match((await client(t,invite).next("failed")).reason,/limite/);
});

test("Electron mantém vídeo, áudio e controle P2P após queda da sinalização",async()=>{
  const {stdout} = await promisify(execFile)(require("electron"),[
    path.resolve(__dirname,"webrtc.cjs"),"--worker-port="+new URL(url).port
  ],{timeout:32000,windowsHide:true});
  assert.match(stdout,/WebRTC OK.*"udp":true,"offline":true,"audioStates":\[false,true,false\],"kicked":true/);
  console.log(stdout.trim());
});
