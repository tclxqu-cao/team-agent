import type { MessageAttachment } from "@agent/core";
import type { AgentHttpGateway } from "./agent-http-gateway";

type ImageGateway = Pick<AgentHttpGateway, "getSession" | "getSessionImage">;

interface HistoryResponse {
  history?: { delivery?: string };
  messages?: Array<{ historyId?: string; presentation?: { attachments?: MessageAttachment[] } }>;
}

const imagePrefix = "codex-history-image:";
const patched = new WeakSet<ImageGateway>();

/** Resolve old broker placeholders when the existing image preview requests them. */
export function withCodexHistoryImageFallback<T extends ImageGateway>(gateway: T): T {
  if (patched.has(gateway)) return gateway;
  patched.add(gateway);
  const getSession = gateway.getSession.bind(gateway);
  const getImage = gateway.getSessionImage.bind(gateway);
  const loaded = new Map<string, Promise<readonly MessageAttachment[]>>();

  gateway.getSession = async (sessionId, query, options) => {
    const result = await getSession(sessionId, query, options);
    if (!sessionId.startsWith("runtime:codex:") || query?.view !== "core" || options?.lifecycleOnly) return result;
    const page = result as HistoryResponse | null;
    if (page?.history?.delivery !== "core" || !page.messages) return result;
    return {
      ...page,
      messages: page.messages.map(message => {
        const { historyId, presentation } = message;
        if (!historyId || !/^history-message\.v1\.[0-9a-z]+\.[0-9a-z]+$/.test(historyId)
          || !presentation?.attachments?.some(image => image.omitted && !image.unavailable && !image.imageId && !image.dataUrl)) {
          return message;
        }
        return {
          ...message,
          presentation: {
            ...presentation,
            attachments: presentation.attachments.map((image, index) => (
              image.omitted && !image.unavailable && !image.imageId && !image.dataUrl
                ? { ...image, imageId: imagePrefix + JSON.stringify([sessionId, historyId, index, image.name]), omitted: undefined }
                : image
            )),
          },
        };
      }),
    };
  };

  gateway.getSessionImage = async (imageId, variant) => {
    if (!imageId.startsWith(imagePrefix)) return getImage(imageId, variant);
    const [sessionId, historyId, index, name] = JSON.parse(imageId.slice(imagePrefix.length)) as [string, string, number, string];
    const key = JSON.stringify([sessionId, historyId]);
    let pending = loaded.get(key);
    if (!pending) {
      const ordinal = Number.parseInt(historyId.split(".")[2], 36);
      pending = getSession(sessionId, { view: "trace", before: `history.v1.${ordinal + 1}`, limit: 1 })
        .then(result => {
          const page = result as HistoryResponse | null;
          const attachments = page?.messages?.find(message => message.historyId === historyId)?.presentation?.attachments;
          if (!attachments?.length) throw new Error("图片暂不可用");
          return attachments;
        });
      loaded.set(key, pending);
      if (loaded.size > 128) loaded.delete(loaded.keys().next().value!);
      void pending.catch(() => { if (loaded.get(key) === pending) loaded.delete(key); });
    }
    const image = (await pending)[index];
    if (image?.name !== name || !image.imageId) {
      if (loaded.get(key) === pending) loaded.delete(key);
      throw new Error("图片暂不可用");
    }
    return getImage(image.imageId, variant);
  };
  return gateway;
}
