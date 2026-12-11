import { expect, it, vi } from "vitest";
import type { MessageAttachment } from "@agent/core";
import type { AgentHttpGateway } from "./agent-http-gateway";
import { withCodexHistoryImageFallback } from "./codex-history-image-fallback";

const sessionId = "runtime:codex:dGhyZWFk";
const historyId = "history-message.v1.9.1lf9g8d";
const originals = ["one.png", "two.png", "three.png"].map((name, index): MessageAttachment => ({
  type: "image", name, imageId: `registered-${index}`,
}));
const omitted = originals.map(({ imageId: _id, ...image }) => ({ ...image, omitted: true }));

function page(attachments: MessageAttachment[], delivery = "core") {
  return { history: { delivery }, messages: [{ historyId, presentation: { attachments } }] };
}

it("resolves three omitted images with one lazy trace request, then requests each image variant individually", async () => {
  const getSession = vi.fn<AgentHttpGateway["getSession"]>(async (_id, query) => (
    query?.view === "trace" ? page(originals, "trace") : page(omitted)
  ));
  const getSessionImage = vi.fn<AgentHttpGateway["getSessionImage"]>(async (id, variant) => `${variant}:${id}`);
  const gateway = withCodexHistoryImageFallback({ getSession, getSessionImage });
  const core = await gateway.getSession(sessionId, { view: "core" }) as ReturnType<typeof page>;
  const images = core.messages[0].presentation.attachments;
  expect(images.every(image => image.imageId && !image.omitted)).toBe(true);
  expect(getSession).toHaveBeenCalledTimes(1);
  expect(getSessionImage).not.toHaveBeenCalled();

  expect(await Promise.all(images.map(image => gateway.getSessionImage(image.imageId!, "preview")))).toEqual(
    ["preview:registered-0", "preview:registered-1", "preview:registered-2"],
  );
  expect(getSession).toHaveBeenCalledTimes(2);
  expect(getSession).toHaveBeenLastCalledWith(sessionId, { view: "trace", before: "history.v1.10", limit: 1 });
  expect(await gateway.getSessionImage(images[1].imageId!, "original")).toBe("original:registered-1");
  expect(getSession).toHaveBeenCalledTimes(2);
});

it("uses existing image IDs directly and retries a failed trace without mixing messages", async () => {
  let ready = false;
  const getSession = vi.fn<AgentHttpGateway["getSession"]>(async (_id, query) => {
    if (query?.view !== "trace") return page([originals[0], omitted[1]]);
    const result = page(originals, "trace");
    if (!ready) result.messages[0].historyId = "history-message.v1.9.different";
    return result;
  });
  const getSessionImage = vi.fn<AgentHttpGateway["getSessionImage"]>(async id => id);
  const gateway = withCodexHistoryImageFallback({ getSession, getSessionImage });
  const core = await gateway.getSession(sessionId, { view: "core" }) as ReturnType<typeof page>;
  const [available, deferred] = core.messages[0].presentation.attachments;
  expect(await gateway.getSessionImage(available.imageId!, "preview")).toBe("registered-0");
  expect(getSession).toHaveBeenCalledTimes(1);
  await expect(gateway.getSessionImage(deferred.imageId!, "preview")).rejects.toThrow("图片暂不可用");
  ready = true;
  expect(await gateway.getSessionImage(deferred.imageId!, "preview")).toBe("registered-1");
});
