import { KeyObject, webcrypto } from "node:crypto";
import { createServer, request as requestHttps } from "node:https";
import { Readable } from "node:stream";
import { connect } from "node:tls";
import { X509CertificateGenerator } from "@peculiar/x509";
import { networkInterfaces } from "node:os";
import { privateLanInterfaces, lanServerName, onLocalSubnet, readLanRoute } from "../domain/lan-route.mjs";

const connectTimeout = 650;

async function createIdentity() {
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name: `CN=${lanServerName}`, notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 365 * 86_400_000), signingAlgorithm: algorithm, keys,
  }, webcrypto);
  return { certificate: certificate.toString("pem"), key: KeyObject.from(keys.privateKey).export({ format: "pem", type: "pkcs8" }) };
}

function lanInterfaces() {
  return privateLanInterfaces(networkInterfaces());
}

export async function listenLanWorkspace({ handle, upgrade, interfaces = lanInterfaces }) {
  const { certificate, key } = await createIdentity();
  const server = createServer({ cert: certificate, key, minVersion: "TLSv1.2" }, (req, res) => {
    if (!onLocalSubnet(req.socket.remoteAddress, interfaces())) { res.writeHead(403).end(); return; }
    handle(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    if (!onLocalSubnet(socket.remoteAddress, interfaces())) { socket.destroy(); return; }
    upgrade(req, socket, head);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => { server.off("error", reject); resolve(); });
  });
  const port = server.address().port;
  return {
    route: () => readLanRoute({ addresses: interfaces().map(entry => entry.address).slice(0, 8), port, certificate }),
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

export async function connectLanWorkspace(value, { signal, interfaces = lanInterfaces } = {}) {
  const route = readLanRoute(value);
  if (!route || signal?.aborted) return null;
  const local = interfaces();
  const addresses = route.addresses.filter(address => onLocalSubnet(address, local));
  const pending = new Set();
  const cancel = () => {
    for (const socket of pending) socket.destroy(new Error("LAN connection aborted"));
  };
  const deadline = setTimeout(cancel, connectTimeout);
  signal?.addEventListener("abort", cancel, { once: true });
  let winner;
  try {
    winner = await Promise.any(addresses.map(host => new Promise((resolve, reject) => {
      const socket = connect({ host, port: route.port, servername: lanServerName, ca: route.certificate,
        minVersion: "TLSv1.2" });
      pending.add(socket);
      socket.once("error", reject);
      socket.once("secureConnect", () => resolve(socket));
    })));
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
    for (const socket of pending) if (socket !== winner) socket.destroy();
  }
  return { socket: winner, origin: `https://${winner.remoteAddress}:${route.port}`, certificate: route.certificate };
}

// Send on the exact socket which already passed TLS validation. Until that
// handshake succeeds, none of the operation or its body has been sent.
export function requestLanWorkspace(socket, url, options) {
  return new Promise((resolve, reject) => {
    const request = requestHttps(url, {
      method: options.method, headers: { ...options.headers, connection: "close" },
      signal: options.signal, createConnection: () => socket,
    }, response => {
      const noBody = [204, 205, 304].includes(response.statusCode);
      if (noBody) response.resume();
      resolve(new Response(noBody ? null : Readable.toWeb(response), {
        status: response.statusCode, headers: response.headers,
      }));
    });
    request.once("error", reject);
    if (options.body) {
      const body = Readable.fromWeb(options.body);
      body.once("error", error => request.destroy(error));
      body.pipe(request);
    } else request.end();
  });
}
