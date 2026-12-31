import type { TaskRepository } from "./tasks";
export type Room = {
  id: string; owner: string; node: string; source: string; token: string; code: string;
  locked: boolean; title: string; agents: Agent[]; snapshot: boolean; updated: number;
};
export type RoomSummary = Pick<Room, "id" | "title" | "snapshot"> & {
  ownerName: string; memberCount: number; lastText: string; lastAt: number | null;
};
export type LinkLimits = { visible: number; expires: number; capacity: number; used: number };
export type Member = { id: string; name: string };
export type Agent = { id: string; name: string };
export type Chat = {
  seq: number; author: string; userId: string; text: string;
  target: string; status: string; reply: number; created: number;
};
export type Host = { userId: string; node: string; name: string };
export type HostMessage = { id: string; author: string; text: string };
export type MemberMessage = Omit<Chat, "seq"> & { id: string };

// Serialize writes to a room so checking capacity and admitting a member are atomic.
export interface SharedRoomRepository {
  readonly tasks: TaskRepository;
  transaction<T>(work: () => T): T;
  limits(room: string): LinkLimits | undefined;
  current(owner: string, node: string, source: string): Room | undefined;
  create(room: Room, ownerName: string, days: number, expires: number, capacity: number): void;
  revoke(room: string): void;
  unlist(room: string): void;
  rotateCode(room: string, code: string): void;
  rotateLink(room: string, token: string, code: string, now: number): void;
  syncMessages(room: string, messages: HostMessage[], agents: Agent[], now: number): void;
  acknowledge(room: string, seq: number, status: "queued" | "failed"): void;
  incoming(room: string, after: number): Chat[];
  approvedJobs(room: string): Chat[];
  list(user: string): RoomSummary[];
  byCode(code: string): Pick<Room, "id" | "token"> | undefined;
  active(key: string): Room | undefined;
  membership(room: string, user: string): { removed: number } | undefined;
  timeline(room: string, after: number): Chat[];
  updates(room: string, after: number): Pick<Chat, "seq" | "status">[];
  members(room: string): Member[];
  join(room: string, user: Member): void;
  isMember(room: string, id: string): boolean;
  hasMessage(room: string, seq: number): boolean;
  append(room: string, message: MemberMessage): number | undefined;
  removeMember(room: string, id: string): void;
  rejectPending(room: string, id: string): void;
  decide(room: string, seq: number, status: "approved" | "rejected"): void;
}

export type ShareCursor = {
  kind: "session" | "discussion"; id: string; room: string; scope: string; source: string;
  cursor: number; sent: string[]; snapshot: boolean;
};

export interface ShareSyncRepository {
  removeSource(scope: string, source: string): void;
  register(share: Omit<ShareCursor, "cursor">): void;
  active(): ShareCursor[];
  remove(room: string): void;
  has(room: string): boolean;
  checkpoint(room: string, cursor: number, sent: string[]): void;
}
