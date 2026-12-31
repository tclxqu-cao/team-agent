export const COLLABORATION_IMAGE_LIMIT = 10;
export const COLLABORATION_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export function validateImages(images: unknown, Invalid: new (message: string) => Error): asserts images is string[] | undefined {
  if (images === undefined) return;
  if (!Array.isArray(images) || images.length > COLLABORATION_IMAGE_LIMIT)
    throw new Invalid(`每条消息最多添加 ${COLLABORATION_IMAGE_LIMIT} 张图片`);
  let size = 0;
  for (const image of images) {
    if (typeof image !== "string" || !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image))
      throw new Invalid("图片格式无效，仅支持 JPG、PNG、GIF 和 WebP");
    size += image.length;
  }
  if (size > COLLABORATION_IMAGE_MAX_BYTES)
    throw new Invalid("图片总大小超过限制，请减少图片或压缩后重试");
}
