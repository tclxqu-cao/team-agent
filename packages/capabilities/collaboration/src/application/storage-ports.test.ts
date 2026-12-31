import { expect, it } from "vitest";
import { ChannelBridge } from "../bindings/service";
import type { ChannelRepository } from "../bindings/ports";
import { SharedRooms } from "../sharing/service";
import type { Room, SharedRoomRepository } from "../sharing/ports";

it("checks membership and invite limits against an in-memory room", () => {
  const room: Room = {
    id: "r", owner: "host", node: "pc", source: "s", token: "link", code: "CODE",
    locked: true, title: "Test", updated: 1, agents: [], snapshot: false,
  };
  const members = new Set<string>();
  const store = {
    transaction: <T>(work: () => T) => work(),
    active: (key: string) => key === room.token ? room : undefined,
    membership: (_room: string, id: string) => members.has(id) ? { removed: 0 } : undefined,
    limits: () => ({ visible: 1, expires: 0, capacity: 1, used: members.size }),
    join: (_room, user) => { members.add(user.id); },
  } satisfies Partial<SharedRoomRepository>;
  const service = new SharedRooms(store as SharedRoomRepository);
  const join = (id: string, code: string) => service.write("link", { id, name: id }, { op: "join", code });
  expect(() => join("a", "BAD")).toThrow("邀请码");
  join("a", "code");
  join("a", "code");
  expect(() => join("b", "code")).toThrow("上限");
  expect([...members]).toEqual(["a"]);
});

it("lists deliveries through the channel repository without opening a provider", async () => {
  const store = {
    accounts: () => [],
    links: () => [],
    deliveries: room => [{ id: "d", link: "l", message: room, state: "pending" }],
  } satisfies Partial<ChannelRepository>;
  const bridge = new ChannelBridge(store as ChannelRepository, { members: () => [], receive() {} },
    () => { throw new Error("Unexpected channel connection"); });
  await expect(bridge.command({ op: "list", room: "r" })).resolves.toMatchObject({
    deliveries: [{ message: "r", state: "pending" }],
  });
});
