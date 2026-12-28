const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { execFileSync, spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { join } = require("node:path");
const { directRoutes, parseInvite, encodeInvite, openPinnedWebSocket } = require("../desktop/invite.cjs");
const { localInterface, createLease, pcp, pmp, gatewayUrl } = require("../desktop/gateway.cjs");
const exe = join(__dirname, "../signaling/target/release/dstream-signaling.exe");
const net = {gateway:"192.168.1.1",local:"192.168.1.7"};
const interfaces = { eth: [
  { address:net.local, netmask:"255.255.255.0", family:"IPv4" },
  { address:"2001:db8::1", family:"IPv6" },
  { address:"fe80::1", family:"IPv6" },
  { address:"127.0.0.1", internal:true, family:"IPv4" }
] };

test("convite com várias rotas e limites de entrada", () => {
  const routes = directRoutes(23456, true, interfaces);
  assert.deepEqual(routes, [{address:net.local,port:23456},{address:"2001:db8::1",port:23456}]);
  const session = {routes,code:"abcd1234",token:"a".repeat(64),fingerprint:"b".repeat(64)};
  assert.deepEqual(parseInvite(encodeInvite(session)),session);
  for (const address of ["localhost","127.0.0.1","::1","169.254.169.254","::ffff:127.0.0.1","ff02::1"]) {
    assert.throws(() => encodeInvite({...session,routes:[{address,port:8787}]}));
  }
  assert.throws(() => encodeInvite({...session,token:"a".repeat(32)}));
  assert.throws(() => encodeInvite({...session,routes:[...routes,...routes]}));
  assert.throws(() => parseInvite(encodeInvite(session)+"!"));
  assert.throws(() => parseInvite("DSTREAM2."+"A".repeat(800)));
});

test("apenas gateway local inequívoco, sem URLs externas", () => {
  assert.equal(localInterface(net.gateway,interfaces),net.local);
  assert.equal(localInterface("192.168.2.1",interfaces),undefined);
  assert.equal(localInterface(net.gateway,{...interfaces,dup:interfaces.eth}),undefined);
  const base = gatewayUrl("http://192.168.1.1:5000/root.xml",net.gateway);
  assert.equal(gatewayUrl("/igd",net.gateway,base).pathname,"/igd");
  for (const destination of ["//example.org/","http://192.168.1.1@localhost/","//192.168.1.9/","file:///foo"]) {
    assert.throws(() => gatewayUrl(destination,net.gateway,base));
  }
});

test("PCP valida nonce e porta, NAT-PMP valida concessão", async () => {
  const lease = {internal:8787,nonce:Buffer.alloc(12,4),tcp:true};
  const mock = async (_,b) => {
    assert.equal(b[36],6);
    const r = Buffer.from(b);
    r[1] = 129;
    r.writeUInt16BE(45000,42);
    r.set([0xff,0xff,203,0,113,1],54);
    return r;
  };
  const result = {port:45000,address:"203.0.113.1",ttl:120};
  assert.deepEqual(await pcp(net,lease,120,mock),result);
  for (const index of [24,36,40,55]) {
    await assert.rejects(pcp(net,lease,120,async (...args) => {
      const r = await mock(...args); r[index] ^= 1; return r;
    }));
  }
  assert.deepEqual(await pmp(net,lease,120,async (_,b) => {
    if (!b[1]) return Buffer.from([0,128,0,0,0,0,0,0,203,0,113,1]);
    assert.equal(b[1],2);
    const r = Buffer.alloc(16);
    r[1] = 130;
    b.copy(r,8,4);
    r.writeUInt16BE(45000,10);
    return r;
  }),result);
});

test("concessão temporária, renovação e remoção única", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const calls = [];
  const map = async (_,lease,ttl) => {
    calls.push(ttl);
    return {port:42000,address:"203.0.113.1",ttl};
  };
  const lease = await createLease(net,map,8787,true,()=>true,assert.fail);
  t.mock.timers.tick(60000);
  await new Promise(setImmediate);
  await lease.release();
  await lease.release();
  t.mock.timers.tick(120000);
  assert.deepEqual(calls,[120,120,0]);
  await assert.rejects(createLease(net, map,8787,true,()=>false,assert.fail));
  const infinite = async (...args) => ({...await map(...args),ttl:0});
  await assert.rejects(createLease(net, infinite,8787,true,()=>true,assert.fail));
  assert.deepEqual(calls,[120,120,0,120,0]);
});

test("Windows identifica o processo dono do socket UDP", {skip:process.platform!=="win32"}, async t => {
  const s = require("node:dgram").createSocket("udp4");
  t.after(()=>s.close());
  s.bind(0,"127.0.0.1");
  await once(s,"listening");
  const pid = execFileSync(exe,["--udp-owner",String(s.address().port),"127.0.0.1"],{windowsHide:true});
  assert.equal(Number(pid),process.pid);
});

test("WSS real em loopback, pinagem, expulsão e rotação", {timeout:15000}, async t => {
  const child = spawn(exe,["--loopback"],{windowsHide:true});
  const sockets = [];
  t.after(()=>{ for(const s of sockets) s.terminate(); child.stdin.end(); });
  const [line] = await once(createInterface({input:child.stdout}),"line");
  const {port,token,hostToken,code,fingerprint} = JSON.parse(line);
  assert.equal(token.length,64);
  const connect = async (pin=fingerprint) => {
    const ws = openPinnedWebSocket({address:"127.0.0.1",port,fingerprint:pin},new AbortController().signal);
    sockets.push(ws);
    await once(ws,"open");
    return ws;
  };
  await assert.rejects(connect("0".repeat(64)),{code:"DSTREAM_PIN_MISMATCH"});
  const message = async ws => JSON.parse((await once(ws,"message"))[0]);
  const send = (ws,obj) => ws.send(JSON.stringify(obj));
  const host = await connect();
  send(host,{type:"host",token:hostToken});
  assert.equal((await message(host)).type,"ready");
  const join = async token => {
    const ws = await connect();
    send(ws,{type:"join",code,token});
    return [ws,await message(ws)];
  };
  const admitted = message(host);
  const [viewer,ready] = await join(token);
  assert.equal(ready.type,"ready");
  const {peer} = await admitted;
  const ended = message(viewer);
  const left = message(host);
  send(host,{type:"kick",peer});
  assert.equal((await ended).type,"ended");
  assert.equal((await left).type,"left");
  const admittedAgain = message(host);
  const [second] = await join(token);
  await admittedAgain;
  const disconnected = message(second);
  send(host,{type:"rotate"});
  const rotated = await message(host);
  assert.equal(rotated.type,"rotated");
  assert.equal((await disconnected).type,"ended");
  assert.equal((await join(token))[1].code,"invalid");
  assert.equal((await join(rotated.token))[1].type,"ready");
});

test("IGD v2 solicita prazo finito e não remove concessões de terceiros", async () => {
  const { igd } = require("../desktop/gateway.cjs");
  const description = "<service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:2</serviceType><controlURL>/control</controlURL></service>";
  const reply = async () => Buffer.from("HTTP/1.1 200 OK\r\nLocation: http://192.168.1.1:5000/root.xml\r\n");
  let owner,deleted = 0;
  const request = async (_,url,action,fields) => {
    if (!action) return description;
    assert.equal(url.pathname,"/control");
    switch(action) {
      case "GetExternalIPAddress": return "<NewExternalIPAddress>203.0.113.2</NewExternalIPAddress>";
      case "AddAnyPortMapping":
        assert.equal(fields.LeaseDuration,120);
        assert.equal(fields.InternalClient,net.local);
        owner = fields.PortMappingDescription;
        return "<NewReservedPort>49999</NewReservedPort>";
      case "GetSpecificPortMappingEntry":
        return "<NewPortMappingDescription>"+owner+"</NewPortMappingDescription><NewInternalPort>8787</NewInternalPort><NewInternalClient>"+net.local+"</NewInternalClient><NewLeaseDuration>119</NewLeaseDuration>";
      case "DeletePortMapping": deleted++; return "";
      default: assert.fail(action);
    }
  };
  const map = await igd(net,reply,request);
  const lease = await createLease(net,map,8787,true,()=>true,assert.fail);
  assert.equal(lease.port,49999);
  owner = "outro";
  await lease.release();
  assert.equal(deleted,0);
  const second = await createLease(net,map,8787,true,()=>true,assert.fail);
  await second.release();
  assert.equal(deleted,1);
});
