import { cloudDeviceRelayOrigin } from "./relay-address.mjs";

const heartbeatWindowMs = 45_000;

export interface PhoneRoute {
  id: string;
  lastSeenAt: string;
  relayOrigin: string | null;
  relayUpdatedAt: number | null;
}

export function phoneConnection(route: PhoneRoute, now: number, relayOrigin: string) {
  if (!(now - Date.parse(route.lastSeenAt) < heartbeatWindowMs)) return "offline";
  if (!route.relayUpdatedAt || now - route.relayUpdatedAt >= heartbeatWindowMs
    || !cloudDeviceRelayOrigin(route.id, route.relayOrigin, relayOrigin)) return "awaiting-relay";
  return "ready";
}
