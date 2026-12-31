const deviceHostPattern = /^d-[a-f0-9]{32}$/;
const grantPattern = /^[A-Za-z0-9_-]{43}$/;

export function cloudRelayOrigin(value, configured) {
  try {
    const url = new URL(value);
    const relay = new URL(configured);
    const suffix = "." + relay.hostname;
    if (relay.protocol !== "https:" || url.protocol !== "https:" || url.port || url.username || url.password
        || !url.hostname.endsWith(suffix) || !deviceHostPattern.test(url.hostname.slice(0, -suffix.length))) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function isCloudNodeGrant(input) {
  return typeof input === "string" && grantPattern.test(input);
}

export function cloudDeviceRelayOrigin(deviceId, value, relayOrigin) {
  const origin = cloudRelayOrigin(value, relayOrigin);
  return origin && new URL(origin).hostname.split(".")[0] === "d-" + deviceId.replaceAll("-", "") ? origin : null;
}
