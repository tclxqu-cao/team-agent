import { NextResponse } from "next/server";
import { DEFAULT_WEB_CONSOLE_HOME, defaultPinnedCommands, isWebConsoleHome, readWebConsoleHome, validatePinnedCommands } from "@agent/core";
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
  defaultHome: DEFAULT_WEB_CONSOLE_HOME,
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
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: { message: "偏好格式不正确" } }, { status: 400 });
  }
  if (Object.hasOwn(body, "defaultHome") && !isWebConsoleHome(body.defaultHome)) {
    return NextResponse.json({ error: { message: "请选择有效的默认首页" } }, { status: 400 });
  }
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
    defaultHome: readWebConsoleHome(body.defaultHome ?? current.defaultHome),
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
