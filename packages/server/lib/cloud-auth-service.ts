import { createCloudAuthService } from "@agent/cloud";
import { getServerBaseDir } from "./host/server-data-dir";

export const cloudAuthService = createCloudAuthService(getServerBaseDir());
