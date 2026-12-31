import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { type MessageAttachment } from "@agent/core";

export const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;
/**
 * Core pages inline user-image data URLs so the renderer can show them
 * directly. Sessions with many pasted screenshots otherwise ship tens of MB
 * per fetch, and the webapp refreshes that page on every rollout change —
 * measured at 30 MB / 14 s on a real session, which stalled streaming
 * updates and status convergence. Inline newest-first within this byte
 * budget; older images degrade to an "omitted" attachment the renderer
 * keeps from prior loads when possible.
 */
export const CODEX_CORE_INLINE_IMAGE_BUDGET_BYTES = 1_500_000;
export const CODEX_CORE_INLINE_IMAGE_MAX_SINGLE_BYTES = 4_000_000;
export const IMAGE_MIME_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export async function loadCodexImageAttachment(path: string): Promise<MessageAttachment> {
  const name = basename(path) || "image";
  const mimeType = IMAGE_MIME_TYPES[extname(path).toLowerCase()];
  if (!mimeType) return { type: "image", name, unavailable: true };

  try {
    const fileStat = await stat(path);
    if (!fileStat.isFile() || fileStat.size > MAX_LOCAL_IMAGE_BYTES) {
      return { type: "image", name, unavailable: true };
    }
    const bytes = await readFile(path);
    if (bytes.byteLength > MAX_LOCAL_IMAGE_BYTES) {
      return { type: "image", name, unavailable: true };
    }
    return {
      type: "image",
      name,
      dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
    };
  } catch {
    return { type: "image", name, unavailable: true };
  }
}
