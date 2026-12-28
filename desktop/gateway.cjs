// Only the native helper chooses the gateway. Never accept routing control URLs
// or mapping targets from an invite or a remote participant.
const { createSocket } = require("node:dgram");
const { randomBytes } = require("node:crypto");
const { networkInterfaces } = require("node:os");
const { isIP } = require("node:net");
const { normalizeAddress, isPublic } = require("./invite.cjs");

const seconds = 120;
const privateV4 = ip => isIP(ip) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const bytes = ip => Buffer.from(ip.split(".").map(Number));
const mapped = ip => Buffer.concat([Buffer.alloc(10), Buffer.from([255,255]), bytes(ip)]);
const v4 = buf => [...buf].join(".");

function localInterface(gateway, interfaces = networkInterfaces()) {
  if (!privateV4(gateway)) return;
  const matches = Object.values(interfaces).flat().filter(i => {
    if (!i || i.internal || !privateV4(i.address) || i.address === gateway) return false;
    const mask = bytes(i.netmask).readUInt32BE();
    return mask && ((bytes(i.address).readUInt32BE() ^ bytes(gateway).readUInt32BE()) & mask) === 0;
  });
  if (matches.length === 1) return matches[0].address;
}

function exchange({local, gateway}, packet, port = 5351) {
  return new Promise((resolve, reject) => {
    const s = createSocket("udp4");
    let done = false;
    const finish = data => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { s.close(); } catch {}
      if (data && data.length <= 4096) resolve(data);
      else reject(new Error("Sem resposta do roteador"));
    };
    const timer = setTimeout(finish, 600);
    s.once("error", () => finish());
    s.once("message", finish);
    s.bind(0, local, () => {
      if (!done) s.connect(port, gateway, () => { if (!done) s.send(packet); });
    });
  });
}

async function pcp(net, lease, ttl, send = exchange) {
  const b = Buffer.alloc(60);
  b[0] = 2; b[1] = 1;
  b.writeUInt32BE(ttl, 4);
  mapped(net.local).copy(b, 8);
  lease.nonce.copy(b, 24);
  b[36] = lease.tcp ? 6 : 17;
  b.writeUInt16BE(lease.internal, 40);
  b.writeUInt16BE(lease.port || 0, 42);
  if (lease.address) mapped(lease.address).copy(b, 44);
  const r = await send(net, b);
  if (r.length < 60 || r[0] !== 2 || r[1] !== 129 || r[3] !== 0 ||
      !b.subarray(24,42).equals(r.subarray(24,42)) ||
      !r.subarray(44,56).equals(mapped(net.local).subarray(0,12))) throw Error("PCP");
  return { address: v4(r.subarray(56,60)), port: r.readUInt16BE(42), ttl: r.readUInt32BE(4) };
}

async function pmp(net, lease, ttl, send = exchange) {
  let address = lease.address;
  if (ttl) {
    const ip = await send(net, Buffer.alloc(2));
    if (ip.length !== 12 || ip.readUInt32BE() !== 0x00800000) throw Error("NAT-PMP");
    address = v4(ip.subarray(8));
    if (!normalizeAddress(address) || !isPublic(address)) throw Error("NAT privado");
  }
  const b = Buffer.alloc(12);
  b[1] = lease.tcp ? 2 : 1;
  b.writeUInt16BE(lease.internal, 4);
  b.writeUInt16BE(ttl ? lease.port || 0 : 0, 6);
  b.writeUInt32BE(ttl, 8);
  const r = await send(net, b);
  if (r.length !== 16 || r[0] !== 0 || r[1] !== b[1]+128 || r.readUInt16BE(2) ||
      r.readUInt16BE(8) !== lease.internal) throw Error("NAT-PMP");
  return { address, port: r.readUInt16BE(10), ttl: r.readUInt32BE(12) };
}

async function createLease(net, map, internal, tcp, valid, lost) {
  const lease = { internal, tcp, nonce: randomBytes(12) };
  let closed = false, timer, updating;
  const release = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    await updating?.catch(() => {});
    if (lease.port) await map(net, lease, 0).catch(() => {});
  };
  const renew = async () => {
    if (!await valid() || closed) throw Error("Sessão encerrada");
    updating = map(net, lease, seconds);
    const previous = lease.port && [lease.address, lease.port];
    const next = await updating;
    Object.assign(lease, next);
    if (closed) return;
    if (!Number.isInteger(next.port) || next.port > 65535 || !normalizeAddress(next.address) || !isPublic(next.address) || next.port < 1024 ||
        !Number.isInteger(next.ttl) || next.ttl < 30 || next.ttl > seconds ||
        (previous && (previous[0] !== next.address || previous[1] !== next.port))) throw Error("Concessão inválida");
    timer = setTimeout(() => renew().catch(() => {
      if (!closed) { void release(); lost(); }
    }), next.ttl * 500);
    timer.unref();
  };
  try { await renew(); } catch (error) { await release(); throw error; }
  return { address: lease.address, port: lease.port, release };
}

// Only IGD v2, unicast to the default gateway. No XML entities, redirects,
// DNS lookups or arbitrary service hosts. Never call AddPortMapping on a new port.
const http = require("node:http");
const service = "urn:schemas-upnp-org:service:WANIPConnection:2";
function gatewayUrl(raw, gateway, base) {
  const url = new URL(raw, base);
  if (url.protocol !== "http:" || url.hostname !== gateway || url.username || url.password ||
      url.hash || url.search || !/^\/[a-z0-9_.:/-]+$/i.test(url.pathname)) throw Error("URL IGD");
  return url;
}
function request(net, url, action, fields = {}) {
  const body = action ? '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:' +
    action + ' xmlns:u="' + service + '">' + Object.entries(fields).map(([k,v]) =>
      "<New"+k+">"+v+"</New"+k+">").join("") + "</u:"+action+"></s:Body></s:Envelope>" : "";
  return new Promise((resolve, reject) => {
    const req = http.request(url, { agent:false, localAddress:net.local, method:action ? "POST":"GET",
      signal:AbortSignal.timeout(650), headers:action ? {
        "Content-Type":'text/xml; charset="utf-8"', SOAPAction:'"'+service+'#'+action+'"',
        "Content-Length":Buffer.byteLength(body)
      } : {} }, res => {
      let data = "";
      res.on("error", reject);
      res.setEncoding("utf8");
      res.on("data", chunk => {
        data += chunk;
        if (data.length > 65536) res.destroy(Error("Resposta IGD grande"));
      });
      res.on("end", () => {
        if (res.statusCode !== 200 || /<!DOCTYPE|<!ENTITY|:Fault/i.test(data)) reject(Error("IGD"));
        else resolve(data);
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
function field(xml, key) {
  const m = new RegExp("<"+key+">\\s*([^<]{1,512}?)\\s*</"+key+">").exec(xml);
  if (!m) throw Error("Resposta IGD inválida");
  return m[1];
}
async function igd(net, send = exchange, fetchXml = request) {
  const query = 'M-SEARCH * HTTP/1.1\r\nHOST: '+net.gateway+':1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: '+ service+'\r\n\r\n';
  const reply = (await send(net, Buffer.from(query), 1900)).toString("ascii");
  const location = /^location:[ \t]*(\S+)/im.exec(reply)?.[1];
  const base = gatewayUrl(location, net.gateway);
  const description = await fetchXml(net, base);
  const block = description.split("<service>").slice(1).map(s => s.split("</service>")[0])
    .find(s => s.includes("<serviceType>"+service+"</serviceType>"));
  const control = gatewayUrl(field(block, "controlURL"), net.gateway, base);
  const call = (action, fields) => fetchXml(net, control, action, fields);
  return async (_, lease, ttl) => {
    const key = { RemoteHost:"", ExternalPort:lease.port || 0, Protocol:lease.tcp ? "TCP":"UDP" };
    const label = "DStream-"+lease.nonce.toString("hex");
    const check = async () => {
      const info = await call("GetSpecificPortMappingEntry", key);
      if (field(info,"NewPortMappingDescription") !== label ||
          field(info,"NewInternalClient") !== net.local ||
          Number(field(info,"NewInternalPort")) !== lease.internal) throw Error("Outra concessão");
      return Number(field(info,"NewLeaseDuration"));
    };
    if (lease.port) await check();
    if (!ttl) return call("DeletePortMapping", key);
    const address = field(await call("GetExternalIPAddress"),"NewExternalIPAddress");
    if (isIP(address) !== 4 || !normalizeAddress(address) || !isPublic(address)) throw Error("NAT privado");
    const response = await call(lease.port ? "AddPortMapping" : "AddAnyPortMapping", {
      ...key, InternalPort:lease.internal, InternalClient:net.local, Enabled:1,
      PortMappingDescription:label, LeaseDuration:ttl
    });
    if (!lease.port) {
      const port = Number(field(response,"NewReservedPort"));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Porta IGD inválida");
      key.ExternalPort = lease.port = port;
    }
    return { address, port:lease.port, ttl:await check() };
  };
}

async function openGateway(gateway, port, signal, lost) {
  const local = localInterface(gateway);
  if (!local) return;
  const net = {gateway, local};
  const active = () => !signal.aborted && localInterface(gateway) === local;
  for (const factory of [() => pcp, () => pmp, () => igd(net)]) {
    if (!active()) break;
    try {
      const map = await factory();
      const lease = await createLease(net, map, port, true, active, lost);
      if (!active()) { await lease.release(); return; }
      signal.addEventListener("abort", () => void lease.release(), {once:true});
      return {
        local, address:lease.address, port:lease.port,
        media: (internal, valid, onLost) => createLease(net, map, internal, false, () => active() && valid(), onLost)
      };
    } catch { /* Try another finite lease protocol, then keep direct routes. */ }
  }
}

module.exports = { openGateway, localInterface, createLease, pcp, pmp, igd, gatewayUrl };
