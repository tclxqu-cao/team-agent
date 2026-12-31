import { useEffect, useState, useSyncExternalStore } from "react";
import { resizePortraitImage } from "../browser/browser-image-normalization";
import { desktopWorkspaceStorageKey } from "../workspace-ui/lib/messages/workspace-storage-key";

export interface WelcomePortrait {
  id: string;
  name: string;
  src: string;
  speaking?: boolean;
}

export const BUILT_IN_WELCOME_PORTRAITS: readonly WelcomePortrait[] = [
  {
    id: "original", name: "蓝发形象", speaking: true,
    src: new URL("./assets/agentroam-welcome.webp", import.meta.url).href,
  },
  {
    id: "jade", name: "玉簪盘发",
    src: new URL("./assets/agentroam-welcome-jade.webp", import.meta.url).href,
  },
];

const DEFAULT_PORTRAIT = BUILT_IN_WELCOME_PORTRAITS[0];
const SELECTION_KEY = "agentroam-welcome-portrait";
const CHANGE_EVENT = "agentroam:welcome-portrait-changed";
const DATABASE = "agentroam-welcome-portraits";
const STORE = "portraits";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export interface UploadedWelcomePortrait {
  id: string;
  name: string;
  image: Blob;
  createdAt: number;
}

function getDefaultSelection(): string {
  return DEFAULT_PORTRAIT.id;
}

function readSelection(): string {
  try { return window.localStorage.getItem(desktopWorkspaceStorageKey(SELECTION_KEY)) || getDefaultSelection(); }
  catch { return getDefaultSelection(); }
}

function subscribeSelection(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === desktopWorkspaceStorageKey(SELECTION_KEY) || event.key === null) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

export function useWelcomePortraitSelection(): string {
  return useSyncExternalStore(subscribeSelection, readSelection, getDefaultSelection);
}

export function selectWelcomePortrait(id: string): void {
  window.localStorage.setItem(desktopWorkspaceStorageKey(SELECTION_KEY), id);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(desktopWorkspaceStorageKey(DATABASE), 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function listUploadedWelcomePortraits(): Promise<UploadedWelcomePortrait[]> {
  const database = await openDatabase();
  try {
    const entries = await requestResult<UploadedWelcomePortrait[]>(database.transaction(STORE).objectStore(STORE).getAll());
    return entries.sort((left, right) => right.createdAt - left.createdAt);
  } finally {
    database.close();
  }
}

async function readUploadedWelcomePortrait(id: string): Promise<UploadedWelcomePortrait | undefined> {
  const database = await openDatabase();
  try {
    return await requestResult<UploadedWelcomePortrait | undefined>(database.transaction(STORE).objectStore(STORE).get(id));
  } finally {
    database.close();
  }
}

export async function addWelcomePortrait(file: File): Promise<UploadedWelcomePortrait> {
  if (!file.size || file.size > MAX_IMAGE_BYTES) throw new Error("请选择一张 20 MB 以内的图片。");
  const image = await resizePortraitImage(file, 640).catch(() => {
    throw new Error("无法读取这张图片，请换一张 PNG、JPG 或 WebP。");
  });
  const unique = Array.from(crypto.getRandomValues(new Uint32Array(3)), value => value.toString(36)).join("-");
  const portrait = {
    id: `uploaded:${unique}`,
    name: file.name.replace(/\.[^.]+$/, "").trim() || "上传的形象",
    image,
    createdAt: Date.now(),
  };
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE, "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(STORE).put(portrait);
    });
    return portrait;
  } catch {
    throw new Error("图片保存失败，请检查设备的可用存储空间。");
  } finally {
    database.close();
  }
}

export function useWelcomePortrait(): WelcomePortrait {
  const id = useWelcomePortraitSelection();
  const [custom, setCustom] = useState<WelcomePortrait | null>(null);
  const builtIn = BUILT_IN_WELCOME_PORTRAITS.find(portrait => portrait.id === id);
  useEffect(() => {
    setCustom(null);
    if (!id.startsWith("uploaded:")) return;
    let active = true;
    let src: string | undefined;
    void readUploadedWelcomePortrait(id).then(portrait => {
      if (!active || !portrait) return;
      src = URL.createObjectURL(portrait.image);
      setCustom({ id, name: portrait.name, src });
    }).catch(() => undefined);
    return () => {
      active = false;
      if (src) URL.revokeObjectURL(src);
    };
  }, [id]);
  return builtIn ?? (custom?.id === id ? custom : DEFAULT_PORTRAIT);
}
