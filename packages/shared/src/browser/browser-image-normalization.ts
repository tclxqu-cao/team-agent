export const COMPOSER_IMAGE_MAX_EDGE = 2048;
export const COMPOSER_IMAGE_SIZE_THRESHOLD = 384 * 1024;
export const COMPOSER_IMAGE_QUALITY = 0.85;

interface DecodedBrowserImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose(): void;
}

export interface BrowserImageNormalizer {
  decode(blob: Blob): Promise<DecodedBrowserImage>;
  encode(
    image: DecodedBrowserImage,
    width: number,
    height: number,
    mimeType: "image/jpeg" | "image/webp" | "image/png",
    quality?: number,
  ): Promise<Blob | null>;
}

export function constrainedImageSize(
  width: number,
  height: number,
  maxEdge = COMPOSER_IMAGE_MAX_EDGE,
): { width: number; height: number } {
  const longestEdge = Math.max(width, height);
  if (longestEdge <= maxEdge) return { width, height };
  const scale = maxEdge / longestEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export async function normalizeComposerImage(
  file: Blob,
  normalizer: BrowserImageNormalizer = browserImageNormalizer,
): Promise<Blob> {
  if (file.type.toLowerCase() === "image/gif") return file;

  let image: DecodedBrowserImage | null = null;
  try {
    image = await normalizer.decode(file);
    const target = constrainedImageSize(image.width, image.height);
    const needsResize = target.width !== image.width || target.height !== image.height;
    if (!needsResize && file.size <= COMPOSER_IMAGE_SIZE_THRESHOLD) return file;

    const outputType = file.type.toLowerCase() === "image/jpeg" ? "image/jpeg" : "image/webp";
    const compressed = await normalizer.encode(
      image,
      target.width,
      target.height,
      outputType,
      COMPOSER_IMAGE_QUALITY,
    );
    return compressed && compressed.size < file.size ? compressed : file;
  } catch {
    return file;
  } finally {
    image?.dispose();
  }
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export async function resizePortraitImage(file: Blob, maxEdge: number): Promise<Blob> {
  const image = await browserImageNormalizer.decode(file);
  try {
    const { width, height } = constrainedImageSize(image.width, image.height, maxEdge);
    const portrait = await browserImageNormalizer.encode(image, width, height, "image/webp", 0.88);
    if (!portrait) throw new Error("无法处理图片");
    return portrait;
  } finally {
    image.dispose();
  }
}

export async function cropSquareImage(file: Blob, size: number): Promise<Blob> {
  const image = await browserImageNormalizer.decode(file);
  try {
    const side = Math.min(image.width, image.height);
    if (!side) throw new Error("无法解码图片");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法处理图片");
    context.drawImage(image.source, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, size, size);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法生成头像")), "image/png");
    });
  } finally {
    image.dispose();
  }
}

export async function normalizeOutgoingComposerImages(
  images: string[],
  normalizer: BrowserImageNormalizer = browserImageNormalizer,
): Promise<string[]> {
  const prepared: string[] = [];
  for (const image of images) {
    const header = /^data:(image\/(?:png|jpe?g|webp));base64,/i.exec(image);
    const base64Length = header ? image.length - header[0].length : 0;
    if (!header || base64Length * 3 / 4 <= COMPOSER_IMAGE_SIZE_THRESHOLD) {
      prepared.push(image);
      continue;
    }
    try {
      const bytes = Uint8Array.from(atob(image.slice(header[0].length)), (byte) => byte.charCodeAt(0));
      const original = new Blob([bytes], { type: header[1].toLowerCase() });
      const compressed = await normalizeComposerImage(original, normalizer);
      prepared.push(compressed === original ? image : await blobToDataUrl(compressed));
    } catch {
      prepared.push(image);
    }
  }
  return prepared;
}

const browserImageNormalizer: BrowserImageNormalizer = {
  decode(blob) {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(blob);
      const image = new Image();
      let settled = false;
      const dispose = () => URL.revokeObjectURL(objectUrl);
      image.onload = () => {
        settled = true;
        resolve({
          source: image,
          width: image.naturalWidth,
          height: image.naturalHeight,
          dispose,
        });
      };
      image.onerror = () => {
        if (!settled) dispose();
        reject(new Error("无法解码图片"));
      };
      image.src = objectUrl;
    });
  },
  encode(image, width, height, mimeType, quality) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return Promise.resolve(null);
    context.drawImage(image.source, 0, 0, width, height);
    return new Promise((resolve) => canvas.toBlob(resolve, mimeType, quality));
  },
};
