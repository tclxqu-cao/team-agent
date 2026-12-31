import { describe, expect, it } from "vitest";
import { accountWorkspaceDeviceUrl, connectWorkspaceComputerUrl, selectInitialWorkspaceComputer } from "./workspace-device-route";

const first = { id: "first", name: "第一台在线电脑", online: true };
const scanned = { id: "scanned", name: "扫码电脑", online: true };
const offline = { id: "offline", name: "离线电脑", online: false };
const devices = [offline, first, scanned];

describe("account workspace entry", () => {
  it("opens the first online computer from the ordinary account entry", () => {
    expect(selectInitialWorkspaceComputer("", devices).selected).toEqual(first);
    expect(selectInitialWorkspaceComputer("", [offline]).selected).toBeUndefined();
    expect(selectInitialWorkspaceComputer("", []).selected).toBeUndefined();
  });

  it("keeps the scanned or chosen computer and its linked session", () => {
    const url = new URL(accountWorkspaceDeviceUrl("https://account.example.test", scanned.id));
    url.searchParams.set("session", "device-session");
    expect(url.pathname).toBe("/web");
    expect(selectInitialWorkspaceComputer(url.search, devices))
      .toEqual({ selected: scanned, explicit: true, session: "device-session" });
  });

  it("does not substitute another computer when an explicit one is offline or absent", () => {
    expect(selectInitialWorkspaceComputer("?device=offline", devices).selected).toEqual(offline);
    expect(selectInitialWorkspaceComputer("?device=missing", devices))
      .toMatchObject({ explicit: true, selected: undefined });
  });

  it("keeps cloud session links, the chooser and the server-only view on the server", () => {
    for (const search of ["?session=server-session", "?view=devices", "?view=cloud", "?view=bots"]) {
      expect(selectInitialWorkspaceComputer(search, devices).selected).toBeUndefined();
    }
  });

  it("opens the chosen computer directly from another computer", () => {
    expect(connectWorkspaceComputerUrl("https://account.example.test", scanned.id))
      .toBe("https://account.example.test/cloud-device/scanned?connect=1");
  });
});
