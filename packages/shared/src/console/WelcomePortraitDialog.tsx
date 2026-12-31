"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, ImagePlus, X } from "lucide-react";
import {
  addWelcomePortrait,
  BUILT_IN_WELCOME_PORTRAITS,
  listUploadedWelcomePortraits,
  selectWelcomePortrait,
  useWelcomePortraitSelection,
  type UploadedWelcomePortrait,
} from "./welcome-portraits";
import "./welcome-portrait-dialog.css";
import "./home-settings-dialog.css";

function UploadedPortraitImage({ image }: { image: Blob }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(image);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);
  return src ? <img src={src} alt="" /> : null;
}

export default function WelcomePortraitDialog({ onClose, bottomSheet = false }: { onClose(): void; bottomSheet?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [uploading, setUploading] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);

  return <dialog className={`home-settings-dialog welcome-portrait-dialog${bottomSheet ? " is-bottom-sheet" : ""}`} ref={dialog}
    aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!uploading) onClose(); }}
    onClick={event => {
      if (uploading || event.currentTarget !== event.target) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}>
    <WelcomePortraitSettings onClose={onClose} titleId={titleId} onUploadingChange={setUploading} />
  </dialog>;
}

export function WelcomePortraitSettings({ onClose, titleId, onUploadingChange }: {
  onClose?: () => void;
  titleId?: string;
  onUploadingChange?: (uploading: boolean) => void;
} = {}) {
  const picker = useRef<HTMLInputElement>(null);
  const selectionId = useWelcomePortraitSelection();
  const [choice, setChoice] = useState(selectionId);
  const [uploads, setUploads] = useState<UploadedWelcomePortrait[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void listUploadedWelcomePortraits().then(items => {
      if (active) setUploads(current => [...current, ...items.filter(item => !current.some(saved => saved.id === item.id))]);
    }).catch(() => {
      if (active) setError("无法读取此设备的上传图片。");
    });
    return () => { active = false; };
  }, []);

  const items = [
    ...BUILT_IN_WELCOME_PORTRAITS.map(item => ({ id: item.id, name: item.name, thumbnail: <img src={item.src} alt="" /> })),
    ...uploads.map(item => ({ id: item.id, name: item.name, thumbnail: <UploadedPortraitImage image={item.image} /> })),
  ];
  const selected = items.some(item => item.id === choice) ? choice : BUILT_IN_WELCOME_PORTRAITS[0].id;

  async function upload(file: File) {
    setUploading(true);
    onUploadingChange?.(true);
    setError("");
    try {
      const portrait = await addWelcomePortrait(file);
      setUploads(items => [portrait, ...items]);
      setChoice(portrait.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "图片保存失败，请重试。");
    } finally {
      setUploading(false);
      onUploadingChange?.(false);
    }
  }

  function applySelection() {
    try {
      selectWelcomePortrait(selected);
      setError("");
      onClose?.();
    } catch {
      setError("此设备无法保存形象选择，请检查浏览器的存储设置。");
    }
  }

  return (
    <form className={onClose ? "welcome-portrait-form" : "welcome-portrait-form welcome-portrait-form--inline"}
      onSubmit={event => { event.preventDefault(); if (!uploading) applySelection(); }}>
      <header className="welcome-portrait-header">
        <div>
          {titleId && <h2 id={titleId}>首页形象</h2>}
          <p>用于新会话的欢迎页，选择保存在此设备。</p>
        </div>
        {onClose && <button className="welcome-portrait-close" type="button" aria-label="关闭首页形象" disabled={uploading} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>}
      </header>
      <div className="welcome-portrait-grid" role="radiogroup" aria-label="选择首页形象">
        {items.map(({ id, name, thumbnail }) => (
          <label className="welcome-portrait-option" key={id} title={name}>
            <input type="radio" name="welcome-portrait" value={id} checked={selected === id}
              disabled={uploading} onChange={() => setChoice(id)} />
            <span className="welcome-portrait-thumbnail">{thumbnail}</span>
            <span className="welcome-portrait-label">{name}</span>
            {selected === id && <span className="welcome-portrait-check"><Check size={14} aria-hidden="true" /></span>}
          </label>
        ))}
      </div>
      <input ref={picker} type="file" hidden accept="image/*" aria-label="选择上传的形象图片" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void upload(file);
      }} />
      {error && <p className="welcome-portrait-error" role="alert">{error}</p>}
      <footer className="welcome-portrait-footer">
        <button className="welcome-portrait-upload" type="button" disabled={uploading} onClick={() => picker.current?.click()}>
          <ImagePlus size={17} aria-hidden="true" />{uploading ? "正在处理…" : "上传图片"}
        </button>
        <button className="welcome-portrait-apply" type="submit" disabled={uploading || (!onClose && (choice === selectionId || selected !== choice))}>应用</button>
      </footer>
    </form>
  );
}
