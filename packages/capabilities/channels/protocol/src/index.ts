/** Stable v1 wire contract. IDs are opaque and scoped to a connection. */
export interface Capabilities {
  version: 1;
  name: string;
  receive: "all" | "mentions" | "none";
  send: boolean;
  echoIds: boolean;
  receipts?: boolean;
  qr?: boolean;
  members?: boolean;
  accountLabel?: string;
  supportsMentions?: boolean;
}
export interface Destination {
  id: string;
  kind: "group" | "person" | "service";
  canSend?: boolean;
  name: string;
}
export interface DirectoryPage { items: Destination[]; next?: string }
export interface ChannelEvent {
  id: string;
  destination: string;
  author: { id: string; name: string; bot?: boolean };
  text: string;
  at: string;
  mentionsSelf?: boolean;
  /** AgentRoam member ids resolved by the provider. Never infer a person from a display name. */
  targets?: string[];
  threadId?: string;
  history?: boolean;
  self?: boolean;
  deliveryId?: string;
}
export interface EventPage { events: ChannelEvent[]; cursor: string }
export interface Delivery {
  deliveryId: string;
  destination: string;
  text: string;
  replyTo?: string;
  threadId?: string;
}
export interface Receipt {
  status: "accepted" | "delivered" | "failed" | "unknown";
  remoteId?: string;
}
export interface Authorization {
  ticket: string;
  status: "waiting" | "confirming" | "connected" | "expired";
  qr?: string;
  verificationCode?: string;
  token?: string;
}
/** Each subscription is scoped to one binding, even when two discussions follow the same destination. */
export interface Subscription {
  /** Resolves after the first page has been committed. */
  ready: Promise<void>;
  close(): void;
}
export interface EventSubscription {
  destination: string;
  cursor?: string;
  /** Synchronous durable commit. Throwing aborts the stream without acknowledging this page. */
  commit(page: EventPage): void;
  disconnected(): void;
}

export type ChannelOperation = "manifest" | "directory" | "auth/qr" | "messages" | "events" | "receipts";
export type ChannelClientFrame =
  | { type: "request"; id: string; op: ChannelOperation; body: unknown }
  | { type: "subscribe"; id: string; destination: string; cursor?: string }
  | { type: "ack"; id: string; cursor: string }
  | { type: "unsubscribe"; id: string };
export type ChannelServerFrame =
  | { type: "response"; id: string; result: unknown }
  | { type: "error"; id: string }
  | { type: "events"; id: string; page: EventPage }
  | { type: "receipt"; deliveryId: string; receipt: Receipt };

/** Only signal this when no delivery frame was written. An ambiguous failure requires a receipt check. */
export interface ChannelNotSentError extends Error { code: "CHANNEL_NOT_SENT" }

export interface ChannelProvider {
  subscribe?(input: EventSubscription): Subscription;
  onReceipt?(listener: (deliveryId: string, receipt: Receipt) => void): void;
  connected?(): boolean;
  close?(): void;
  capabilities(): Promise<Capabilities>;
  cancelAuthorization?(ticket: string): Promise<void>;
  authorize(ticket?: string): Promise<Authorization>;
  members?(destination: string): Promise<{ items: { id: string; name: string }[]; complete: boolean }>;
  directory(query: string, cursor?: string): Promise<DirectoryPage>;
  /** Without a cursor, server returns a high-water mark and optional passive history. */
  read(destination: string, cursor?: string): Promise<EventPage>;
  send(delivery: Delivery): Promise<Receipt>;
  receipt(deliveryId: string, remoteId?: string): Promise<Receipt>;
}
