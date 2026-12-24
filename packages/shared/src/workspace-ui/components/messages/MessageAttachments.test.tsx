import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import MessageAttachments from "./MessageAttachments";

const images = ["方案 A.png", "方案 B.png", "方案 C.png"].map((name, index) => ({
  type: "image" as const, name, imageId: String(index),
}));

it("presents assistant images in one preview and three selectable thumbnails", () => {
  const html = renderToStaticMarkup(<MessageAttachments attachments={images} gallery onPreview={() => {}} />);
  expect(html).toContain('aria-label="放大查看图片：方案 A.png"');
  expect(html.match(/aria-label="显示第 \d 张图片/g)).toHaveLength(3);
  expect(html).toContain('aria-pressed="true" aria-label="显示第 1 张图片');
});

it("keeps user images and unavailable attachments in the existing layout", () => {
  const html = renderToStaticMarkup(<MessageAttachments gallery={false} onPreview={() => {}}
    attachments={[images[0], { type: "image", name: "已删除.png", unavailable: true }]} />);
  expect(html).not.toContain("chat-image-gallery");
  expect(html).toContain('aria-label="已删除.png，图片已失效"');
});
