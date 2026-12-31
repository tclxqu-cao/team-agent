import { checkSharedWrite } from "../../../lib/settings/shared-write-request";
import { createPersonalAgentBot, personalAgentDirectory, personalAgentOverview, savePersonalAgentProfile } from "../../../lib/personal-agent/personal-agent";
import { hasPersonalAgentDevice, personalAgentAccessDenied } from "../../../lib/personal-agent/personal-agent-access";
import { deletePersonalAgentBot, deletePersonalAgentConversation, openPersonalAgentSession, pagePersonalAgentConversations, personalAgentBotForSession, personalAgentProfileSchema } from "../../../lib/personal-agent/personal-agent-store";
import { z } from "zod";
import { cloudAccountUserId } from "../../../lib/cloud-device-access";

export const dynamic = "force-dynamic";
const id = z.string().min(1).max(200);
const operation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("open"), botId: id.optional(), sessionId: id.optional() }),
  z.object({ action: z.literal("new-conversation"), botId: id, title: z.string().trim().min(1).max(120) }),
  z.object({ action: z.literal("delete-conversation"), botId: id, sessionId: id }),
  z.object({ action: z.literal("create-bot"), profile: personalAgentProfileSchema }),
  z.object({ action: z.literal("delete-bot"), botId: id }),
  z.object({ action: z.literal("configure"), botId: id.optional(), profile: personalAgentProfileSchema, previous: personalAgentProfileSchema }),
]);

export async function GET(request: Request) {
  if (!hasPersonalAgentDevice(request)) return personalAgentAccessDenied();
  const query = new URL(request.url).searchParams;
  try {
    if (query.get("view") === "directory") return Response.json(await personalAgentDirectory(request));
    if (query.get("view") === "conversations") {
      const botId = id.parse(query.get("botId"));
      const cursor = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional().parse(query.get("cursor") ?? undefined);
      return Response.json(pagePersonalAgentConversations(botId, cursor));
    }
    const sessionId = id.optional().parse(query.get("sessionId") ?? undefined);
    const botId = id.optional().parse(query.get("botId") ?? undefined) ?? (sessionId ? personalAgentBotForSession(sessionId) : undefined);
    return Response.json(await personalAgentOverview(botId, sessionId, request));
  } catch (error) {
    return Response.json({ error: error instanceof Error && !(error instanceof z.ZodError) ? error.message : "Bot 查询参数格式有误" }, { status: 400 });
  }
}

export async function POST(request: Request) {
  if (!hasPersonalAgentDevice(request)) return personalAgentAccessDenied();
  const rejected = checkSharedWrite(request);
  if (rejected) return rejected;
  const parsed = operation.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Bot 操作参数格式有误" }, { status: 400 });
  const body = parsed.data;
  try {
    if (body.action === "create-bot") return Response.json({ bot: await createPersonalAgentBot(body.profile) }, { status: 201 });
    if (body.action === "delete-bot") {
      deletePersonalAgentBot(body.botId);
      return Response.json({ deleted: true });
    }
    if (body.action === "delete-conversation") {
      const { agentHost } = await import("../agent-host");
      if (agentHost.isSessionRunning(body.sessionId)) {
        return Response.json({ error: "会话正在执行，请结束后再删除。" }, { status: 409 });
      }
      if (!deletePersonalAgentConversation(body.botId, body.sessionId)) {
        return Response.json({ error: "找不到此 Bot 的会话。" }, { status: 404 });
      }
      return Response.json({ deleted: true });
    }
    if (body.action === "open" || body.action === "new-conversation") {
      const sourceDeviceId = cloudAccountUserId(request)
        ? request.headers.get("x-agentroam-device-id")?.slice(0, 128)
        : undefined;
      const session = body.action === "open"
        ? await openPersonalAgentSession(body.botId, body.sessionId, undefined, sourceDeviceId)
        : await openPersonalAgentSession(body.botId, undefined, body.title, sourceDeviceId);
      return Response.json({ id: session.id, title: session.title, agentType: "customer-agent", cwd: "", projectId: session.projectId });
    }
    if (!await savePersonalAgentProfile(body.profile, body.previous, body.botId)) {
      return Response.json({ error: "Bot 设置或记忆已在其他会话更新，请重新加载。" }, { status: 409 });
    }
    return Response.json({ profile: body.profile });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Bot 操作失败" }, { status: 400 });
  }
}
