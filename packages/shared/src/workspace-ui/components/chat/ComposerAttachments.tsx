import { isVisionModel, type useComposerAttachments } from "../../lib/composer/use-composer-attachments";
import { FileText } from "lucide-react";
import { type MessageImagePreview } from "../messages/MessageImageLightbox";

interface ComposerAttachmentsProps {
  attachments: ReturnType<typeof useComposerAttachments>;
  pendingImages: string[];
  isNativeRuntime: boolean;
  webShell: boolean;
  selectedProfile?: { modelId: string; provider: string };
  setPreviewedMessageImage(image: MessageImagePreview): void;
}

export default function ComposerAttachments({
  attachments, pendingImages, isNativeRuntime, webShell, selectedProfile, setPreviewedMessageImage,
}: ComposerAttachmentsProps) {
  const { attachedFiles, removeAttachedFile, removePendingImage, uploadPercent, sendingAttachmentsRef } = attachments;
  if (!attachedFiles.length && !pendingImages.length) return null;
  // Desktop uses the selected provider's image support. OpenAI-compatible
  // model names do not reliably reveal their input capabilities.
  const noVision = !isNativeRuntime && (webShell
    ? !selectedProfile || !isVisionModel(selectedProfile.modelId)
    : selectedProfile?.provider === "deepseek");
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
      {pendingImages.length > 0 && noVision && (
        <div style={{
          display: "flex", alignItems: "center", gap: 6,
          padding: "6px 10px", borderRadius: 8,
          background: "rgba(234,179,8,0.1)", border: "1px solid rgba(234,179,8,0.4)",
          color: "rgba(202,138,4,1)", fontSize: 12,
        }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/>
            <line x1="12" y1="17" x2="12.01" y2="17"/>
          </svg>
          当前模型（{selectedProfile?.modelId ?? "未配置"}）不支持图片，发送前请切换到支持视觉的模型（如 claude-3、gpt-4o）
        </div>
      )}
      {uploadPercent !== null && (
        <div className="composer-upload-progress" role="status">
          <span>正在上传 {uploadPercent}%</span>
          <progress aria-label="文件上传进度" max={100} value={uploadPercent} />
          <button type="button" onClick={() => sendingAttachmentsRef.current?.abort()}>取消上传</button>
        </div>
      )}
      <div className="composer-attachment-grid">
        {attachedFiles.map((file, i) => (
          <div key={`file-${i}`} className="composer-attachment-tile">
            <div className="composer-attachment-file" title={file.name}>
              <FileText size={22} aria-hidden="true" />
              <span>{file.name}</span>
            </div>
            <button
              type="button"
              className="composer-attachment-remove"
              aria-label={`删除待发送文件 ${file.name}`}
              onClick={() => removeAttachedFile(i)}
            >✕</button>
          </div>
        ))}
        {pendingImages.map((src, i) => (
          <div key={`image-${i}`} className="composer-attachment-tile">
            <button
              type="button"
              className="chat-message-image-button pending-image-preview-button"
              aria-label={`预览待发送图片 ${i + 1}`}
              onClick={() => setPreviewedMessageImage({ src, alt: `待发送图片 ${i + 1}` })}
            >
              <img src={src} alt={`待发送图片 ${i + 1}`} />
            </button>
            <button
              type="button"
              className="composer-attachment-remove"
              aria-label={`删除待发送图片 ${i + 1}`}
              onClick={() => removePendingImage(i)}
            >✕</button>
          </div>
        ))}
      </div>
    </div>
  );
}
