const { createHash, timingSafeEqual } = require("node:crypto");
const { isIP } = require("node:net");
const { networkInterfaces } = require("node:os");
const tls = require("node:tls");
const WebSocket = require("ws");

const PREFIX = "DSTREAM1.";
const SIGNAL_PORT = 8787;
const MAX_MESSAGE = 64 * 1024;
const PUBLIC_IP_URL = "https://api64.ipify.org";

function normalizeAddress(value) {
  if (typeof value !== "string" || value.includes("%")) return;
  const family = isIP(value);
  if (family === 4) {
    const first = Number(value.split(".")[0]);
    if (first > 0 && first < 224) return value;
  }
  if (family === 6) {
    const address = new URL("https://[" + value + "]/").hostname.slice(1, -1);
    if (address !== "::" && !address.startsWith("ff") && !address.startsWith("::ffff:")) return address;
  }
}

function defaultAddress() {
  const entries = Object.values(networkInterfaces()).flat().filter(Boolean);
  const available = entries.filter(entry => !entry.internal && !/^(169\.254\.|fe[89ab])/i.test(entry.address));
  return available.find(entry => entry.family === "IPv4")?.address
    ?? available.find(entry => entry.family === "IPv6")?.address
    ?? "127.0.0.1";
}

function advertisedEndpoint(value) {
  if (value === "") return { address: defaultAddress(), port: SIGNAL_PORT };
  const literal = normalizeAddress(value);
  if (literal) return { address: literal, port: SIGNAL_PORT };
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(value);
  const address = match && normalizeAddress(match[1] ?? match[2]);
  const port = match && Number(match[3]);
  if (!address || !port || port > 65535) {
    throw new Error("Use um IP válido. Para informar a porta externa, use IP:porta ou [IPv6]:porta.");
  }
  return { address, port };
}

function usesStun(address) {
  if (isIP(address) === 6) return /^(2|3)/.test(address);
  const [first, second] = address.split(".").map(Number);
  return !(first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 169 && second === 254)
    || (first === 100 && second >= 64 && second <= 127));
}

async function discoverPublicAddress(signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
  try {
    const response = await fetch(PUBLIC_IP_URL, {
      signal: deadline, redirect: "error", cache: "no-store",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    if (!response.body) return;
    let text = "";
    for await (const chunk of response.body) {
      text += Buffer.from(chunk).toString("latin1");
      if (text.length > 64) return;
    }
    const address = normalizeAddress(text.trim());
    return address && usesStun(address) ? address : undefined;
  } catch {
    // A failed lookup must still let the host share a LAN invite.
    return undefined;
  }
}

function encodeInvite({ address, port, code, token, fingerprint, localAddress }) {
  const parts = [address, port, code, token, fingerprint];
  if (localAddress) parts.push(localAddress);
  return PREFIX + Buffer.from(JSON.stringify(parts)).toString("base64url");
}

function parseInvite(invite) {
  try {
    if (invite.length > 300 || !invite.startsWith(PREFIX)) throw new Error();
    const encoded = invite.slice(PREFIX.length);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error();
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) throw new Error();
    const parts = JSON.parse(bytes.toString("utf8"));
    if (!Array.isArray(parts) || (parts.length !== 5 && parts.length !== 6)) throw new Error();
    const [ip, port, code, token, fingerprint, localIp] = parts;
    const address = normalizeAddress(ip);
    const localAddress = normalizeAddress(localIp);
    if (parts.length === 6 && (!localAddress || localAddress === address)) throw new Error();
    if (!address || !Number.isInteger(port) || port < 1 || port > 65535
        || typeof code !== "string" || !/^[A-Za-z0-9]{8}$/.test(code)
        || typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)
        || typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error();
    return localAddress ? { address, port, code, token, fingerprint, localAddress }
      : { address, port, code, token, fingerprint };
  } catch {
    throw new Error("Convite inválido. Peça a quem transmite para copiar o convite completo.");
  }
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
  SIGNAL_PORT, MAX_MESSAGE, advertisedEndpoint, discoverPublicAddress, usesStun, encodeInvite, parseInvite, openPinnedWebSocket,
};
