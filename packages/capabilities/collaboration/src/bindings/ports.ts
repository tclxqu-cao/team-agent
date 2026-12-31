import type { Capabilities, Delivery } from "@agent/channel-protocol";
import type { Binding } from "./domain";

export type Link = Binding & { id: string; room: string; cursor?: string; updated?: number; error?: string };
export type Connection = { id: string; name: string; provider: string; endpoint: string; token: string; caps: Capabilities; ticket?: string; validating?: boolean };
export type Outbox = { id: string; link: string; room: string; message: string; payload: Delivery; state: string; remote?: string };
export type IncomingReference = { link: string; remote: string; thread?: string | null };
export type DeliverySummary = Pick<Outbox, "id" | "link" | "message" | "state">;

// During transaction(), conversation writes and channel changes must commit together.
export interface ChannelRepository {
  readonly open: boolean;
  transaction<T>(work: () => T): T;
  accounts(): Connection[];
  saveAccount(account: Connection): void;
  deleteAccount(id: string): void;
  links(room?: string): Link[];
  put(link: Link): void;
  removeLink(id: string): void;
  inbox(id: string): IncomingReference | undefined;
  recordIncoming(id: string, link: string, remote: string, thread?: string): boolean;
  enqueue(link: Link, message: string, payload: Delivery): void;
  deliveries(room: string): DeliverySummary[];
  hasDelivered(link: string, remote: string): boolean;
  markDelivered(link: string, remote: string, deliveryId: string): void;
  confirmReceipt(account: string, id: string, status: string, remote?: string): { room: string } | undefined;
  retry(id: string, room: string): void;
  dropDelivery(id: string): void;
  claim(id: string, state: string, now: number, until: number): boolean;
  settle(id: string, status: string, remote: string | undefined, due: number): void;
  reschedulePending(id: string, due: number): void;
  markUnknown(id: string, due: number): void;
  pendingIn(room: string, now: number): Outbox[];
  dueDeliveries(now: number): Outbox[];
}
