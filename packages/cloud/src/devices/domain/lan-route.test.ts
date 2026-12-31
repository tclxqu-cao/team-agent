import { expect, it } from "vitest";
import { onLocalSubnet, privateLanInterfaces } from "./lan-route.mjs";

it("limits LAN selection to active private IPv4 interfaces supplied by the host", () => {
  const lan = { address: "192.168.1.8", family: "IPv4", cidr: "192.168.1.8/24", internal: false };
  const local = privateLanInterfaces({
    en0: [lan, { ...lan, family: "IPv6" }],
    en1: [{ ...lan, address: "203.0.113.1" }, { ...lan, cidr: null }],
    lo0: [{ ...lan, internal: true }],
  });
  expect(local).toEqual([lan]);
  expect(onLocalSubnet("192.168.1.23", local)).toBe(true);
  expect(onLocalSubnet("192.168.2.23", local)).toBe(false);
  expect(onLocalSubnet("192.168.1.23", [])).toBe(false);
});
