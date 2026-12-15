import { HostPathError, HostPathPolicy } from "@agent/core";
import { homedir } from "node:os";
import { NextResponse } from "next/server";
import { readWorkspaceGitHead } from "../../../../lib/file-workspace/workspace-changes";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const path = new URL(request.url).searchParams.get("path");
  if (!path?.trim() || path.length > 4_096) {
    return NextResponse.json({ error: "请选择工作目录" }, { status: 400 });
  }
  try {
    const policy = HostPathPolicy.fromEnvironment(process.env.AGENT_WEB_ROOTS, homedir());
    const head = await readWorkspaceGitHead(path, policy);
    return NextResponse.json(head, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof HostPathError) {
      return NextResponse.json({ error: "无法访问工作目录", code: error.code }, { status: 400 });
    }
    return NextResponse.json({ error: "读取 Git 分支失败" }, { status: 500 });
  }
}
