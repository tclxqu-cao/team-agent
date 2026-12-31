import { afterEach, describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteDatabase } from "@agent/core";
import { RuntimeNotificationOutbox } from "./runtime-notification-outbox";
describe("Broker notification outbox", () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "todo-outbox-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const registry = join(root, "services");
    mkdirSync(registry);
    const db = new SQLiteDatabase(root); cleanup.push(() => db.close());
    const outbox = new RuntimeNotificationOutbox(db.db); cleanup.push(() => outbox.close());
    const previous = { serviceId: "development", ownerId: "old-owner", descriptorPath: "/old", discoveryDirectory: registry };
    const next = { serviceId: "installed", ownerId: "new-owner", descriptorPath: "/new", discoveryDirectory: registry };
    const register = (serviceId: string) => writeFileSync(join(registry, `${serviceId}.json`), JSON.stringify({ serviceId }));
    return { db, outbox, previous, next, register };
  }
  it("rolls back with the event transaction, deduplicates and survives broker replacement", () => {
    const { db, outbox } = fixture();
    outbox.set("session", { serviceId: "service", ownerId: "owner", descriptorPath: "/scoped", relayPath: "/relay" });
    const appendCompletion = () => outbox.append("session", "run", 1, { type: "done", finalText: "complete" }, 100, () => outbox.get("session"));
    expect(() => db.db.transaction(() => { appendCompletion(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.db.prepare("SELECT * FROM native_runtime_notification_outbox").all()).toHaveLength(0);
    appendCompletion();
    appendCompletion();
    expect(db.db.prepare("SELECT * FROM native_runtime_notification_outbox").all()).toHaveLength(1);
    outbox.close();
    const reopened = new RuntimeNotificationOutbox(db.db); cleanup.push(() => reopened.close());
    expect(reopened.get("session")?.serviceId).toBe("service");
    expect(() => reopened.set("session", { serviceId: "other", ownerId: "owner", descriptorPath: "/different" })).toThrow("another Todo scope");
  });
  it("binds the same idle conversation to the installed service after development stops", async () => {
    const { outbox, previous, next, register } = fixture();
    outbox.set("session", previous);
    register(next.serviceId);
    await outbox.bind("session", next, () => true);
    expect(outbox.get("session")).toEqual(next);
  });
  it("keeps the original scope while a previous service or runtime work remains", async () => {
    const { outbox, previous, next, register } = fixture();
    outbox.set("session", previous);
    register(next.serviceId);
    await expect(outbox.bind("session", next, () => false)).rejects.toThrow("another Todo scope");
    await expect(outbox.bind("session", { ...next, discoveryDirectory: join(next.discoveryDirectory, "other") }, () => true))
      .rejects.toThrow("another Todo scope");
    register(previous.serviceId);
    await expect(outbox.bind("session", next, () => true)).rejects.toThrow("another Todo scope");
    expect(outbox.get("session")).toEqual(previous);
  });
  it("keeps scheduled sessions and same-service owners isolated", async () => {
    const { outbox, previous, next, register } = fixture();
    register(next.serviceId);
    outbox.set("session", { ...previous, executionId: "scheduled" });
    await expect(outbox.bind("session", next, () => true)).rejects.toThrow("another Todo scope");
    outbox.set("interactive", previous);
    await expect(outbox.bind("interactive", { ...next, executionId: "scheduled" }, () => true)).rejects.toThrow("another Todo scope");
    await expect(outbox.bind("interactive", { ...next, serviceId: previous.serviceId }, () => true)).rejects.toThrow("another Todo scope");
    expect(outbox.get("interactive")).toEqual(previous);
  });
});
