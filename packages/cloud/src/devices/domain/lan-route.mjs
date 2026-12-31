import { X509Certificate } from "node:crypto";
import { BlockList, isIPv4 } from "node:net";

export const lanServerName = "agentroam-lan.invalid";
export const lanWorkspacePath = "/api/cloud-auth/devices/self/lan-workspace";

const privateNetworks = new BlockList();
for (const [address, prefix] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16]]) {
  privateNetworks.addSubnet(address, prefix, "ipv4");
}
function isPrivateAddress(value) {
  return typeof value === "string" && isIPv4(value) && privateNetworks.check(value, "ipv4");
}

export function privateLanInterfaces(interfaces) {
  return Object.values(interfaces).flat().filter(entry => entry && !entry.internal
    && entry.family === "IPv4" && isPrivateAddress(entry.address) && entry.cidr);
}

export function onLocalSubnet(address, interfaces) {
  if (!isPrivateAddress(address)) return false;
  const localNetworks = new BlockList();
  for (const { cidr } of interfaces) {
    const [network, prefix] = cidr.split("/");
    localNetworks.addSubnet(network, Number(prefix), "ipv4");
  }
  return localNetworks.check(address, "ipv4");
}

export function readLanRoute(value) {
  if (!value || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
    || !Array.isArray(value.addresses) || value.addresses.length > 8
    || typeof value.certificate !== "string" || value.certificate.length > 2_048
    || !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(value.certificate)) return null;
  const addresses = [...new Set(value.addresses.filter(isPrivateAddress))];
  if (!addresses.length) return null;
  try {
    const certificate = new X509Certificate(value.certificate);
    if (certificate.ca || certificate.checkHost(lanServerName) !== lanServerName) return null;
    return { addresses, port: value.port, certificate: certificate.toString() };
  } catch {
    return null;
  }
}
