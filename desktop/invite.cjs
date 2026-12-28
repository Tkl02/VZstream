const { createHash, timingSafeEqual } = require("node:crypto");
const { isIP } = require("node:net");
const { networkInterfaces } = require("node:os");
const tls = require("node:tls");
const WebSocket = require("ws");

const PREFIX = "DSTREAM2.";
const SIGNAL_PORT = 8787;
const MAX_MESSAGE = 64 * 1024;
const MAX_INVITE = 768;

function normalizeAddress(value) {
  if (typeof value !== "string" || value.includes("%")) return;
  const family = isIP(value);
  if (family === 4) {
    const first = Number(value.split(".")[0]);
    if (first > 0 && first < 224 && first !== 127 && !value.startsWith("169.254.") && !value.endsWith(".255")) return value;
  }
  if (family === 6) {
    const address = new URL("https://[" + value + "]/").hostname.slice(1, -1);
    if (/^(?:[23][0-9a-f]{3}|f[cd][0-9a-f]{2}):/.test(address)) return address;
  }
}

function directRoutes(port, ipv6, interfaces = networkInterfaces()) {
  const routes = [];
  for (const entry of Object.values(interfaces).flat()) {
    if (!entry || entry.internal || (!ipv6 && entry.family === "IPv6")) continue;
    const address = normalizeAddress(entry.address);
    if (address && !routes.some(r => r.address === address)) routes.push({address, port});
  }
  // Reserve space for a gateway lease and avoid crowding out IPv4 with temporary IPv6 addresses.
  return [4, 6].flatMap(family => routes.filter(r => isIP(r.address) === family)
    .sort((a,b) => Number(isPublic(b.address)) - Number(isPublic(a.address))).slice(0, 3));
}

function advertisedEndpoint(value) {
  const literal = normalizeAddress(value);
  if (literal) return { address: literal, port: SIGNAL_PORT };
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(value);
  const address = match && normalizeAddress(match[1] ?? match[2]);
  const port = match && Number(match[3]);
  if (!address || !port || port < 1024 || port > 65535) {
    throw new Error("Use um IP válido. Para informar a porta externa, use IP:porta ou [IPv6]:porta.");
  }
  return { address, port };
}

function isPublic(address) {
  if (isIP(address) === 6) return /^(2|3)/.test(address);
  const [first, second] = address.split(".").map(Number);
  return !(first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 169 && second === 254)
    || (first === 100 && second >= 64 && second <= 127));
}

function encodeInvite({ routes, code, token, fingerprint }) {
  const parts = [routes.map(r => [r.address, r.port]), code, token, fingerprint];
  const invite = PREFIX + Buffer.from(JSON.stringify(parts)).toString("base64url");
  parseInvite(invite);
  return invite;
}

function parseInvite(invite) {
  const invalid = () => { throw new Error("Convite inválido. Use a mesma versão do DStream e copie o convite completo."); };
  if (typeof invite !== "string" || invite.length > MAX_INVITE || !invite.startsWith(PREFIX)) invalid();
  const encoded = invite.slice(PREFIX.length);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) invalid();
  let parts;
  try { parts = JSON.parse(bytes.toString("utf8")); } catch { invalid(); }
  if (!Array.isArray(parts) || parts.length !== 4) invalid();
  const [list, code, token, fingerprint] = parts;
  if (!Array.isArray(list) || !list.length || list.length > 7
      || typeof code !== "string" || !/^[A-Za-z0-9]{8}$/.test(code)
      || ![token, fingerprint].every(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) invalid();
  const seen = new Set();
  const routes = list.map(pair => {
    if (!Array.isArray(pair) || pair.length !== 2) invalid();
    const address = normalizeAddress(pair[0]);
    const port = pair[1];
    const key = address + "/" + port;
    if (!address || !Number.isInteger(port) || port < 1024 || port > 65535 || seen.has(key)) invalid();
    seen.add(key);
    return { address, port };
  });
  return { routes, code, token, fingerprint };
}

function openPinnedWebSocket({ address, port, fingerprint }, signal) {
  const host = isIP(address) === 6 ? "[" + address + "]" : address;
  const expected = Buffer.from(fingerprint, "hex");
  return new WebSocket("wss://" + host + ":" + port + "/ws", {
    followRedirects: false,
    perMessageDeflate: false,
    maxPayload: MAX_MESSAGE,
    handshakeTimeout: 7000,
    signal,
    createConnection: (_options, callback) => {
      // The invite supplies the trust anchor. Hand the socket to HTTP only after checking it.
      const socket = tls.connect({ host: address, port, signal, minVersion: "TLSv1.3", rejectUnauthorized: false });
      const deadline = setTimeout(() => socket.destroy(new Error("Tempo esgotado na conexão TLS.")), 6500);
      socket.once("close", () => clearTimeout(deadline));
      const fail = error => callback(error);
      socket.once("error", fail);
      socket.once("secureConnect", () => {
        const raw = socket.getPeerCertificate()?.raw;
        if (!raw || !timingSafeEqual(createHash("sha256").update(raw).digest(), expected)) {
          const error = new Error("O certificado do transmissor não corresponde ao convite.");
          error.code = "DSTREAM_PIN_MISMATCH";
          socket.destroy(error);
          return;
        }
        clearTimeout(deadline);
        socket.removeListener("error", fail);
        callback(null, socket);
      });
    },
  });
}

module.exports = {
  SIGNAL_PORT, MAX_MESSAGE, advertisedEndpoint, MAX_INVITE, directRoutes, isPublic, normalizeAddress, encodeInvite, parseInvite, openPinnedWebSocket,
};
