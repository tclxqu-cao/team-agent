import { SQLiteAuthStore, WebAuthService } from "@agent/core";
import { getServerBaseDir } from "./host/server-data-dir";

export const cloudAuthService = new WebAuthService(new SQLiteAuthStore(getServerBaseDir()));
