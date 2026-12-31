import { useConversationApi } from "../../lib/connection/ConversationApiContext";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Maximize } from "lucide-react";
import { isInlineImageDataUrl, resolveMessageMediaPath } from "../../lib/messages/message-media";
import {
  type FileWorkspacePreviewTicket,
  isWebMediaUrl,
} from "@agent/core/browser";
import MessageImageLightbox from "./MessageImageLightbox";

export const MessageMediaWorkspace = createContext<string | null>(null);

const fileErrorHints: Record<string, string> = {
  PATH_OUTSIDE_ROOT: "文件在可预览目录之外。请将它保存到当前工作区，再发送图片或视频链接。",
  PATH_NOT_FOUND: "找不到这份媒体文件，请重新发送。",
};

interface MessageMediaProps {
  path: string;
  label: string;
  kind: "image" | "video";
  onOpenArtifact?: (path: string) => void;
}

export default function MessageMedia({ path, label, kind, onOpenArtifact }: MessageMediaProps) {
  const conversationApi = useConversationApi();
  const workspacePath = useContext(MessageMediaWorkspace);
  const inlineImage = kind === "image" && isInlineImageDataUrl(path);
  const remote = !inlineImage && isWebMediaUrl(path);
  const directSource = remote || inlineImage;
  const resolvedPath = directSource ? null : resolveMessageMediaPath(path, workspacePath);
  const [source, setSource] = useState<{ path: string; url: string } | null>(null);
  const [failure, setFailure] = useState<{ path: string; hint?: string } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [openingVideo, setOpeningVideo] = useState(false);
  const [videoWindowError, setVideoWindowError] = useState<string | null>(null);
  const container = useRef<HTMLSpanElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const canPopOutVideo = kind === "video" && typeof window !== "undefined"
    && Boolean(conversationApi?.openVideoWindow);
  const src = directSource ? path : source?.path === path ? source.url : null;
  const name = label && label !== path ? label.replace(/^`|`$/g, "") : inlineImage ? "图片" : path.split(/[\\/]/).pop() || "媒体";

  useEffect(() => {
    setExpanded(false);
    setFailure(null);
    setVideoWindowError(null);
    if (directSource) return;
    const api = conversationApi;
    let disposed = false;
    let started = false;
    let ticketId: string | null = null;
    const close = (ticket: string) => { void api.fileWorkspaceRequest("fs:preview-close", { ticketId: ticket }).catch(() => {}); };
    const load = () => {
      if (started || disposed) return;
      started = true;
      if (!api?.fileWorkspaceRequest || !resolvedPath) { setFailure({ path }); return; }
      void api.fileWorkspaceRequest<FileWorkspacePreviewTicket>("fs:preview-open", { path: resolvedPath }).then((ticket) => {
        if (disposed) { close(ticket.ticketId); return; }
        ticketId = ticket.ticketId;
        setSource({ path, url: ticket.url });
      }).catch(error => { if (!disposed) setFailure({ path, hint: fileErrorHints[error?.code] }); });
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer?.disconnect(); load(); }
    }, { rootMargin: "300px" });
    if (observer && container.current) observer.observe(container.current);
    else load();
    return () => { disposed = true; observer?.disconnect(); if (ticketId) close(ticketId); };
  }, [path, directSource, resolvedPath]);

  const popOutVideo = async () => {
    const player = video.current;
    const sourcePath = remote ? path : resolvedPath;
    if (!player || !sourcePath || openingVideo) return;
    setOpeningVideo(true);
    setVideoWindowError(null);
    const playing = !player.paused && !player.ended;
    player.pause();
    try {
      await conversationApi.openVideoWindow!({
        source: sourcePath,
        remote,
        title: name,
        currentTime: player.currentTime,
        playing,
      });
    } catch {
      setVideoWindowError(path);
      if (playing && video.current === player) void player.play().catch(() => {});
    } finally {
      setOpeningVideo(false);
    }
  };

  return <span ref={container} className="chat-message-media" data-tab-swipe-ignore>
    {failure?.path === path ? <span role="status">{failure.hint ?? "媒体加载失败"} {!failure.hint && onOpenArtifact && resolvedPath && <button type="button" className="chat-message-artifact-link" onClick={() => onOpenArtifact(resolvedPath)}>打开预览</button>}</span>
      : !src ? <span role="status">正在加载{name}…</span>
        : kind === "video" ? <span className="chat-message-media__video">
            <video ref={video} src={src} controls controlsList={canPopOutVideo ? "nofullscreen" : undefined} playsInline preload="metadata" aria-label={name} onError={() => setFailure({ path })} />
            {canPopOutVideo && <button type="button" className="chat-message-media__popout" aria-label="在独立窗口播放" title="在独立窗口播放" disabled={openingVideo} onClick={() => { void popOutVideo(); }}>
              <Maximize size={16} aria-hidden="true" />
            </button>}
            {videoWindowError === path && <span role="status">无法打开独立播放器，请重试</span>}
          </span>
          : <button type="button" className="chat-message-media__image" aria-label={`放大图片 ${name}`} onClick={() => setExpanded(true)}>
            <img src={src} alt={name} loading="lazy" onError={() => setFailure({ path })} />
          </button>}
    <MessageImageLightbox image={expanded && src ? { src, alt: name } : null} onClose={() => setExpanded(false)} />
  </span>;
}
