import { ChannelBridge, CollaborationService } from "@agent/collaboration";
import { collaborationStorage } from "./storage";
import { ChannelRegistry } from "@agent/channels";
import { SharingWorker } from "./sharing";
import { ServerCollaborationRuntime } from "./runtime";

const shared = globalThis as typeof globalThis & {
  __collaboration?: CollaborationService;
  __channels?: ChannelBridge;
  __sharing?: SharingWorker;
};
export function collaborationService(): CollaborationService {
  if (!shared.__collaboration) {
    const storage = collaborationStorage();
    const runtime = new ServerCollaborationRuntime();
    const service = new CollaborationService(
      storage.discussions,
      runtime,
      undefined,
      (error) => console.error("Collaboration scheduler:", error),
    );
    const registry = new ChannelRegistry();
    const bridge = new ChannelBridge(storage.channels, {
      members(room) {
        const state = service.discussion(room);
        const current = service.group(state.groupId);
        return (state.groupSnapshot ?? current).members.filter(member => current.members.some(m => m.id === member.id));
      },
      receive: (room, message, targets, coordinate) => { service.receive(room, message, targets, coordinate); },
    }, registry.open.bind(registry));
    const shares = new SharingWorker(service, storage.shares, storage.localRooms);
    shared.__sharing = shares;
    runtime.openReply = (id,member)=>shares.discussionReply(id,member);
    setInterval(() => void shares.tick().catch(() => {}), 4000).unref();
    shared.__channels = bridge;
    shared.__collaboration = service;
    setInterval(() => void bridge.tick().catch(() => console.warn("渠道同步失败")), 2000).unref();
    const timer = setInterval(() => {
      void service
        .tick()
        .catch((error) => console.error("Collaboration scheduler:", error));
    }, 1000);
    timer.unref();
    void service
      .tick()
      .catch((error) => console.error("Collaboration recovery:", error));
  }
  return shared.__collaboration;
}

export function channelBridge() {
  collaborationService();
  return shared.__channels!;
}

export function sharingWorker() {
  collaborationService();
  return shared.__sharing!;
}
