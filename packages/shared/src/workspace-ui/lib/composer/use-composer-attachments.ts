import type { AgentApi, AgentType, NativeRunOptions, RuntimeHealth } from "../../../contracts/agent-api";
import { useLayoutEffect, useRef, useState } from "react";
import { blobToDataUrl, normalizeComposerImage } from "../../../browser/browser-image-normalization";
import { createComposerSubmission, type ChatSubmission } from "../chat/chat-submission";
import { prepareComposerFiles } from "./composer-file-routing";
import { readQuoteImages } from "./message-quote";
import { type ComposerFile, encodePromptAttachments, promptAttachmentFiles } from "./prompt-attachments";

interface AttachmentOptions {
  conversationApi: AgentApi;
  composerScopeRef: React.MutableRefObject<string>;
  composerDraftRef: React.MutableRefObject<{ text: string; images: string[] }>;
  input: string;
  pendingImages: string[];
  pendingAgents: Array<{ id: string; name: string }>;
  setPendingImages: React.Dispatch<React.SetStateAction<string[]>>;
  canSubmitComposer: boolean;
  canPaste: boolean;
  canSwitchVisionProfile: boolean;
  selectedProfile?: { modelId: string; provider: string };
  profiles: readonly { id: string; modelId: string }[];
  switchActiveProfile(id: string): void;
  setError(error: string | null): void;
  personalAgentModel: boolean;
  goalMode: boolean;
  runtimeHealth?: RuntimeHealth[];
  targets: AgentType[];
  uploadTarget: string;
}

const VISION_MODEL_RE = /claude-3|gpt-4-vision|gpt-4o|gpt-4-turbo|gemini|deepseek-vl/i;
export const isVisionModel = (modelId: string) => VISION_MODEL_RE.test(modelId);

export function useComposerAttachments({
  conversationApi, composerScopeRef, composerDraftRef, input, pendingImages, pendingAgents, setPendingImages,
  canSubmitComposer, canPaste, canSwitchVisionProfile, selectedProfile, profiles, switchActiveProfile,
  setError, personalAgentModel, goalMode, runtimeHealth, targets, uploadTarget,
}: AttachmentOptions) {
  const [attachedFiles, setAttachedFiles] = useState<ComposerFile[]>([]);
  const sendingAttachmentsRef = useRef<AbortController | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);

  const [pendingImageReads, setPendingImageReads] = useState(0);
  const [pendingQuoteReads, setPendingQuoteReads] = useState(0);
  const quoteOwner = useRef(0);
  useLayoutEffect(() => {
    setPendingQuoteReads(0);
    return () => { quoteOwner.current++; };
  }, [uploadTarget]);

  const addQuotedImages = async (images: Parameters<typeof readQuoteImages>[0]) => {
    if (!images.length) return;
    const owner = quoteOwner.current;
    setPendingQuoteReads(count => count + 1);
    try {
      const { available, missing } = await readQuoteImages(images, async id => {
        if (!conversationApi.getSessionImage) throw new Error("原图不可用");
        return conversationApi.getSessionImage(id, "original");
      });
      if (owner !== quoteOwner.current) return;
      if (available.length) setPendingImages(current => [...new Set([...current, ...available])]);
      if (missing) setError(`引用中有 ${missing} 张图片无法加载，未添加到附件。`);
    } finally {
      if (owner === quoteOwner.current) setPendingQuoteReads(count => count - 1);
    }
  };

  useLayoutEffect(() => () => {
    sendingAttachmentsRef.current?.abort();
  }, [uploadTarget, attachedFiles, pendingImages, pendingAgents]);

  const handleFiles = async (files: readonly File[]) => {
    if (files.length === 0) return;

    const targetScope = composerScopeRef.current;
    const imageCount = files.filter((file) => file.type.toLowerCase().startsWith("image/")).length;
    if (imageCount > 0) setPendingImageReads((count) => count + 1);
    try {
      const prepared = await prepareComposerFiles(files, async (file) => (
        blobToDataUrl(await normalizeComposerImage(file))
      ));
      if (composerScopeRef.current !== targetScope) return;
      if (prepared.attachments.length > 0) {
        setAttachedFiles((previous) => [...previous, ...prepared.attachments]);
      }
      if (prepared.images.length > 0) {
        setPendingImages((previous) => [...previous, ...prepared.images]);
        if (canSwitchVisionProfile) autoSwitchVisionProfile();
      }
      const failed = [...prepared.unsupportedImages, ...prepared.failedImages];
      if (failed.length > 0) {
        setError(`无法添加图片：${failed.map((file) => file.name).join("、")}。仅支持 JPG、PNG、GIF 和 WebP。`);
      }
    } finally {
      if (imageCount > 0) setPendingImageReads((count) => Math.max(0, count - 1));
    }
  };

  const handleFileAttach = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    await handleFiles(files);
  };

  const hasFileDragPayload = (event: React.DragEvent<HTMLDivElement>) => {
    const types = Array.from(event.dataTransfer.types);
    return types.includes("Files") || types.includes("text/uri-list") || types.includes("public.file-url");
  };

  const handleComposerDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileDragPayload(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canSubmitComposer ? "copy" : "none";
  };

  const handleComposerDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileDragPayload(event) && event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (!canSubmitComposer) return;
    void handleFiles(Array.from(event.dataTransfer.files));
  };

  function restorePromptAttachments(attachments: NativeRunOptions["attachments"]) {
    if (attachments?.length) setAttachedFiles(files => [...promptAttachmentFiles(attachments), ...files]);
  }

  const removeAttachedFile = (index: number) => {
    setAttachedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  /** Preserve the web composer's existing model selection behavior. */
  const autoSwitchVisionProfile = () => {
    if (selectedProfile && isVisionModel(selectedProfile.modelId)) return;
    const visionProfile = profiles.find((p) => isVisionModel(p.modelId));
    if (visionProfile) switchActiveProfile(visionProfile.id);
  };

  const removePendingImage = (index: number) => {
    setPendingImages((prev) => prev.filter((_, i) => i !== index));
  };

  const handleChatPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || !canPaste || !canSubmitComposer) return;
    const file = Array.from(event.clipboardData.items)
      .find(item => item.type.startsWith("image/"))?.getAsFile();
    if (!file) return;
    event.preventDefault();
    void handleFiles([file]);
  };

  const handleSend = async (submitLatest: React.MutableRefObject<(submission: ChatSubmission) => Promise<void>>) => {
    if (sendingAttachmentsRef.current) return;
    const scope = composerScopeRef.current;
    let attachments: NativeRunOptions["attachments"];
    if (attachedFiles.length) {
      const controller = new AbortController();
      sendingAttachmentsRef.current = controller;
      setError(null);
      const api = conversationApi;
      try {

        const capable = (health: readonly RuntimeHealth[]) => targets.length > 0 && targets.every(type =>
          health.some(runtime => runtime.agentType === type && runtime.available && runtime.capabilities?.promptFileAttachments));
        if (personalAgentModel || goalMode || /^\/(?:loop|goal)(?:\s|$)/i.test(input.trim())
          || !(capable(runtimeHealth ?? []) || await api.getRuntimeHealth().then(capable).catch(() => false))) {
          throw new Error("所选 Agent 或当前发送方式不支持普通文件附件");
        }
        controller.signal.throwIfAborted();
        attachments = await encodePromptAttachments(attachedFiles, blobToDataUrl, api?.uploadPromptFile ? {
          signal: controller.signal,
          upload: api.uploadPromptFile.bind(api),
          progress: (sent, total) => setUploadPercent(Math.floor(100 * sent / total)),
        } : undefined);
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "读取文件附件失败");
        return;
      } finally {
        sendingAttachmentsRef.current = null;
        setUploadPercent(null);
      }
      if (controller.signal.aborted || composerScopeRef.current !== scope) return;
      if (composerDraftRef.current.text !== input) {
        setError("消息内容已更改，请确认后重新发送");
        return;
      }
    }
    return submitLatest.current(createComposerSubmission({
      text: input,
      agentIds: pendingAgents.map((agent) => agent.id),
      agentName: pendingAgents.length > 0
        ? pendingAgents.map((agent) => agent.name).join(", ")
        : undefined,
      images: pendingImages,
      attachments,
    }));
  };

  return {
    attachedFiles, pendingImageReads: pendingImageReads + pendingQuoteReads,
    sendingAttachmentsRef, restorePromptAttachments, addQuotedImages,
    setAttachedFiles, handleChatPaste, uploadPercent, removeAttachedFile, removePendingImage,
    handleComposerDragOver, handleComposerDrop, handleFileAttach, handleSend,
  };
}
