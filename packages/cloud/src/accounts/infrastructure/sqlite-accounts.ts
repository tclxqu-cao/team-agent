import { SQLiteAuthStore, WebAuthService } from "@agent/core";

export function createCloudAuthService(dataDir: string) {
  return new WebAuthService(new SQLiteAuthStore(dataDir));
}
