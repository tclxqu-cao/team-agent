import { writeFile } from "node:fs/promises";
import { relayOrigin } from "../dist/tunnel/self-hosted-provider.js";
import { normalizeCloudServer } from "../dist/account/cloud-account.js";

const release = process.argv.includes("--release");
const releaseDefault = release ? "https://connect.kaiwuyouwei.com" : undefined;
const configured = process.env.AGENTROAM_DEFAULT_HTTPS_RELAY?.trim() || releaseDefault;
const defaults = configured ? { url: relayOrigin(configured).origin } : {};
const releaseAccount = release ? "https://account.connect.kaiwuyouwei.com" : undefined;
const accountSetting = process.env.AGENTROAM_DEFAULT_CLOUD_ACCOUNT_URL?.trim() || releaseAccount;
const accountUrl = accountSetting ? normalizeCloudServer(accountSetting) : undefined;
if (release && accountUrl && !accountUrl.startsWith("https://")) {
  throw new Error("AGENTROAM_DEFAULT_CLOUD_ACCOUNT_URL must be an HTTPS origin for release packages");
}
await writeFile(new URL("../dist/self-hosted-relay.json", import.meta.url), JSON.stringify(defaults) + "\n");
await writeFile(new URL("../dist/cloud-account-default.json", import.meta.url), JSON.stringify({ url: accountUrl }) + "\n");
