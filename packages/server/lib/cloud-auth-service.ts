import { SQLiteAuthStore } from "../../core/src/infrastructure/SQLiteAuthStore";
import { WebAuthService } from "../../core/src/domain/auth/WebAuthService";
import { getServerBaseDir } from "./server-data-dir";

export const cloudAuthService = new WebAuthService(new SQLiteAuthStore(getServerBaseDir()));
