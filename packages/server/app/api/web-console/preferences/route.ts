import { NextResponse } from "next/server";
import { defaultPinnedCommands, validatePinnedCommands } from "@agent/core";
import { requestPrincipal, webConsoleStore } from "../../../../lib/web-auth/anonymous";

const defaults = (userId: string) => ({
  userId,
  revision: 1,
  theme: "black",
  terminalFontSize: 11,
  fileButtonPosition: { xRatio: .94, yRatio: .65, anchor: "right" },
  keybarPosition: { xRatio: .5, yRatio: .95, anchor: "bottom" },
  keybarHidden: false,
  keyOrder: [],
  pinnedCommands: defaultPinnedCommands(),
  updatedAt: new Date().toISOString(),
});

export async function GET(request: Request) {
  const { userId } = requestPrincipal(request);
  return NextResponse.json({
    preferences: webConsoleStore.getPreferences(userId) ?? defaults(userId),
  });
}

export async function PATCH(request: Request) {
  const { userId } = requestPrincipal(request);
  const current = webConsoleStore.getPreferences(userId) ?? defaults(userId);
  const body = await request.json();
  let pinnedCommands = current.pinnedCommands;
  if (Object.prototype.hasOwnProperty.call(body, "pinnedCommands")) {
    try {
      pinnedCommands = validatePinnedCommands(body.pinnedCommands);
    } catch (error) {
      return NextResponse.json(
        { error: { code: "INVALID_PINNED_COMMANDS", message: error instanceof Error ? error.message : "置顶命令无效" } },
        { status: 400 },
      );
    }
  }
  const next = {
    ...current,
    ...body,
    pinnedCommands,
    userId,
    revision: current.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  const stored = webConsoleStore.getPreferences(userId);
  if (!webConsoleStore.savePreferences(next, stored ? current.revision : null)) {
    return NextResponse.json(
      { error: { code: "REVISION_CONFLICT", message: "偏好已在其他设备更新" } },
      { status: 409 },
    );
  }
  return NextResponse.json({ preferences: next });
}
