import { cloudRelayOrigin as validateOrigin, cloudDeviceRelayOrigin as validateDeviceOrigin } from "../domain/relay-address.mjs";
import { phoneConnection as connectionFor, type PhoneRoute } from "../domain/phone-connection";

export { isCloudNodeGrant } from "../domain/relay-address.mjs";

// Read on demand so a refreshed gateway configuration applies to subsequent requests.
function configuredRelay(): string {
  return process.env.AGENTROAM_CLOUD_RELAY_URL || "https://connect.kaiwuyouwei.com";
}

export function cloudRelayOrigin(value: unknown, configured = configuredRelay()) {
  return validateOrigin(value, configured);
}

export function cloudDeviceRelayOrigin(deviceId: string, value: unknown, configured = configuredRelay()) {
  return validateDeviceOrigin(deviceId, value, configured);
}

export function phoneConnection(route: PhoneRoute, now: number) {
  return connectionFor(route, now, configuredRelay());
}
