import { getDatabase } from "@agent/core";
import { createCloudAdminSqliteStore } from "@agent/cloud";
import {
  SQLiteChannelRepository, SQLiteCollaborationRepository, SQLiteSharedRoomRepository,
  SQLiteShareSyncRepository, SharedRooms, type CollaborationRepository,
} from "@agent/collaboration";
import { getServerBaseDir } from "../host/server-data-dir";

export function collaborationRepository(baseDir = getServerBaseDir()): CollaborationRepository {
  return new SQLiteCollaborationRepository(baseDir);
}

export function collaborationStorage() {
  // Channel receipt, outbox and discussion writes must participate in the same transaction.
  const baseDir = getServerBaseDir();
  const db = getDatabase(baseDir).db;
  return {
    discussions: collaborationRepository(baseDir),
    channels: new SQLiteChannelRepository(db),
    shares: new SQLiteShareSyncRepository(db),
    localRooms() {
      const userId = createCloudAdminSqliteStore(db).primaryWorkspaceOwner();
      if (!userId) throw new Error("请先完成服务器账号设置");
      return { userId, rooms: new SharedRooms(new SQLiteSharedRoomRepository(db)) };
    },
  };
}
