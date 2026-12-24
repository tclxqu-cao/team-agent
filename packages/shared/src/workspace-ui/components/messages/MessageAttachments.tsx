import { useState } from "react";
import type { MessageAttachment } from "@agent/core";
import MessageImageAttachment from "./MessageImageAttachment";
import type { MessageImagePreview } from "./MessageImageLightbox";

function unavailableImage(attachment: MessageAttachment, index: number) {
  const reason = attachment.omitted && !attachment.unavailable ? "图片未随页面加载" : "图片已失效";
  return <div key={`${attachment.name}-${index}`} className="chat-message-attachment-unavailable"
    aria-label={`${attachment.name}，${reason}`}>
    <span className="chat-message-attachment-name">{attachment.name}</span><span>{reason}</span>
  </div>;
}

export default function MessageAttachments({ attachments, gallery, onPreview }: {
  attachments: MessageAttachment[];
  gallery: boolean;
  onPreview(image: MessageImagePreview): void;
}) {
  const [selected, setSelected] = useState(0);
  const images = attachments.filter(attachment => attachment.imageId || attachment.dataUrl);
  const index = Math.min(selected, images.length - 1);
  if (gallery && images.length > 1) {
    const missing = attachments.filter(attachment => !attachment.imageId && !attachment.dataUrl);
    return <div className="chat-image-gallery" role="group" aria-label="生成图片">
      <div className="chat-image-gallery__main">
        <MessageImageAttachment attachment={images[index]} onPreview={onPreview} />
      </div>
      <div className="chat-image-gallery__strip" role="group" aria-label="切换图片">
        {images.map((attachment, i) => (
          <MessageImageAttachment key={`${attachment.name}-${i}`} attachment={attachment} onPreview={onPreview}
            thumbnail={{ index: i, selected: i === index, select: () => setSelected(i) }} />
        ))}
      </div>
      {missing.length > 0 && <div className="chat-message-attachments">{missing.map(unavailableImage)}</div>}
    </div>;
  }
  return <div className="chat-message-attachments">
    {attachments.map((attachment, index) => attachment.imageId || attachment.dataUrl
      ? <MessageImageAttachment key={`${attachment.name}-${index}`} attachment={attachment} onPreview={onPreview} />
      : unavailableImage(attachment, index))}
  </div>;
}
