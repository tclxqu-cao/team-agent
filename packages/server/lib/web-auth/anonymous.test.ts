import { describe, expect, it, vi } from "vitest";
import { anonymousPrincipal, requestPrincipal, setCloudAccountOwner } from "./anonymous";

function request(headers: Record<string, string> = {}) {
  return new Request("http://gateway.local/api/web-console/preferences", { headers });
}

function trustedHeaders(userId: string) {
  return {
    "x-agentroam-cloud-gateway": "gateway-secret",
    "x-agentroam-auth-kind": "account",
    "x-agentroam-user-id": userId,
    "x-agentroam-device-id": "browser-device",
  };
}

describe("request principal", () => {
  it("isolates cloud account data by the trusted gateway identity", () => {
    vi.stubEnv("AGENTROAM_CLOUD_MODE", "1");
    vi.stubEnv("AGENT_CLOUD_INTERNAL_TOKEN", "gateway-secret");
    try {
      expect(requestPrincipal(request(trustedHeaders("account-a"))).userId).toBe("account-a");
      expect(requestPrincipal(request(trustedHeaders("account-b"))).userId).toBe("account-b");
      expect(() => requestPrincipal(request())).toThrow("Invalid cloud gateway identity");
      expect(() => requestPrincipal(request({
        "x-agentroam-cloud-gateway": "attacker",
        "x-agentroam-auth-kind": "account",
        "x-agentroam-user-id": "account-b",
      }))).toThrow("Invalid cloud gateway identity");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the legacy shared workspace owner in local mode", () => {
    vi.stubEnv("AGENTROAM_CLOUD_MODE", "0");
    try {
      setCloudAccountOwner(null);
      expect(requestPrincipal(request()).userId).toBe(anonymousPrincipal().userId);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
