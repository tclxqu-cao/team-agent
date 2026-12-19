import { ComputerOperationError, type ComputerBounds, type ScreenshotObservation } from "@agent/computer-use";
import {
  captureDesktopFrame,
  type CaptureDesktopSources,
  type DesktopCapturedFrame,
  type DesktopDisplayInfo,
} from "../live-view/desktop-screen-screencast.js";

export type ScreenPermission = "granted" | "denied" | "not-determined" | "restricted" | "unknown";

export function displayForComputerCapture(
  window: ComputerBounds | null,
  displays: readonly DesktopDisplayInfo[],
  primary: DesktopDisplayInfo,
): DesktopDisplayInfo {
  if (!window) return primary;
  const overlap = (display: DesktopDisplayInfo) => {
    const x = Math.max(window.x, display.originX);
    const y = Math.max(window.y, display.originY);
    const right = Math.min(window.x + window.width, display.originX + display.width);
    const bottom = Math.min(window.y + window.height, display.originY + display.height);
    return Math.max(0, right - x) * Math.max(0, bottom - y);
  };
  let selected = primary;
  let area = overlap(primary);
  for (const display of displays) {
    const visibleArea = overlap(display);
    if (visibleArea > area) {
      selected = display;
      area = visibleArea;
    }
  }
  return selected;
}

export interface ElectronScreenCaptureOptions {
  displayInfo: () => DesktopDisplayInfo | Promise<DesktopDisplayInfo>;
  captureSources: CaptureDesktopSources;
  screenPermission: () => ScreenPermission;
  requestScreenPermission: () => Promise<void>;
  recognizeText?: (jpeg: string) => Promise<ScreenshotObservation["ocr"]>;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
}

export class ElectronScreenCaptureAdapter {
  private sequence = 0;
  private latest: DesktopCapturedFrame | null = null;

  constructor(private readonly options: ElectronScreenCaptureOptions) {}

  isAuthorized(): boolean {
    return this.options.screenPermission() === "granted";
  }

  latestFrame(): DesktopCapturedFrame | null {
    return this.latest;
  }

  async capture(reason: ScreenshotObservation["reason"]): Promise<ScreenshotObservation> {
    this.latest = null;
    if (!this.isAuthorized()) {
      await this.options.requestScreenPermission();
      throw new ComputerOperationError(
        "screen_recording_denied",
        "macOS Screen Recording permission is required",
        "Follow the macOS permission prompt if shown. Otherwise, enable AgentRoam in System Settings > Privacy & Security > Screen & System Audio Recording (Screen Recording on older macOS). Reopen AgentRoam if macOS asks, then try again.",
      );
    }
    const display = await this.options.displayInfo();
    const frame = await captureDesktopFrame({
      display,
      captureSources: this.options.captureSources,
      sourceId: display.id,
      allowSourceFallback: false,
      quality: this.options.quality ?? 90,
      maxWidth: this.options.maxWidth ?? 3840,
      maxHeight: this.options.maxHeight ?? 2160,
      maxBytes: this.options.maxBytes ?? 4 * 1024 * 1024,
    }).catch((error) => {
      throw new ComputerOperationError("screen_recording_denied", error instanceof Error ? error.message : String(error));
    });
    if (!frame) {
      throw new ComputerOperationError(
        "vision_unavailable",
        "The selected display did not return a usable screen capture frame",
        "Keep the target window on a connected display and capture a new screenshot.",
      );
    }
    const jpeg = frame.data.toString("base64");
    // An older helper, timeout or unreadable text must not discard the image.
    const ocr = await this.options.recognizeText?.(jpeg).catch(() => undefined);
    this.latest = frame;
    return {
      source: "screenshot",
      revision: `screen_${++this.sequence}`,
      coverage: "complete",
      reason,
      ...(ocr?.length ? { ocr } : {}),
      image: {
        mimeType: "image/jpeg",
        dataUrl: `data:image/jpeg;base64,${jpeg}`,
        width: frame.width,
        height: frame.height,
        logicalWidth: frame.logicalWidth,
        logicalHeight: frame.logicalHeight,
        originX: frame.originX,
        originY: frame.originY,
      },
    };
  }
}
