import { NextResponse } from "next/server";
import { z } from "zod";
import {
  COLLABORATION_AGENTS,
  AGENT_TYPES,
  CollaborationError,
  HostPathError,
  HostPathPolicy,
} from "@agent/core";
import { COLLABORATION_IMAGE_LIMIT, COLLABORATION_IMAGE_MAX_BYTES, type CollaborationCommand } from "@agent/collaboration";
import { homedir } from "node:os";
import { agentHost, ProjectWorkingDirectoryError } from "../agent-host";
import { channelBridge, collaborationService, sharingWorker } from "../../../lib/collaboration/service";
import { supervisionService } from "../../../lib/supervision/service";
import { querySessionCatalog, querySessionContentMatches } from "../../../lib/sessions/session-catalog";
import { hasPersonalAgentDevice } from "../../../lib/personal-agent/personal-agent-access";
import { personalAgentMainPreviews } from "../../../lib/personal-agent/personal-agent-store";
import { sessionActivity } from "../../../lib/sessions/session-activity";
import { sessionViewRequest } from "../../../lib/sessions/session-view-request";
import { syncSessionViews } from "../../../lib/sessions/session-views";

const id = z.string().min(1).max(200);
const groupSchema = z.object({
  name: z.string().min(1).max(100),
  cwd: z.string().min(1).max(4000),
  projectId: id.optional(),
  ownerId: z.string().max(200).default(""),
  maxParallel: z.number().int().min(1).max(20),
  scheduledTasks: z.array(z.discriminatedUnion("agentType", [
    z.object({ agentType: z.literal("customer-agent"), taskId: id }),
    z.object({ agentType: z.literal("deepseek-harness"), taskId: id, sessionId: id }),
  ])).max(50).optional(),
  monitoring: z.object({
    supervisorId: id.optional(),
    targets: z.array(z.object({
      id: z.string().min(1).max(400), agentType: z.enum(AGENT_TYPES),
      title: z.string().min(1).max(1000), cwd: z.string().min(1).max(4000), projectId: id.optional(),
    })).max(200),
  }).optional(),
  members: z
    .array(
      z.object({
        id,
        name: z.string().min(1).max(100),
        agentType: z.enum(COLLABORATION_AGENTS),
        role: z.string().max(8000),
        profileId: id.optional(),
        model: z
          .object({
            id: z.string().min(1).max(300),
            providerID: z.string().max(200).optional(),
          })
          .optional(),
      }),
    )
    .max(20),
});
const mode = z.enum(["task-graph", "chat"]);
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("sessionCatalog"), query: z.string().max(1000).optional(), cursor: z.string().max(300).optional(), limit: z.number().int().min(1).max(100).optional(), backgroundRefresh: z.boolean().optional(), searchContent: z.boolean().optional(), includePreview: z.boolean().optional() }),
  z.object({ action: z.literal("sessionContentMatches"), query: z.string().max(1000), agentType: z.enum(AGENT_TYPES) }),
  z.object({ action: z.literal("sessionActivity") }),
  sessionViewRequest.extend({ action: z.literal("sessionViews") }),
  z.object({ action: z.literal("supervisionAlerts") }),
  z.object({ action: z.literal("supervision"), groupId: id }),
  z.object({ action: z.literal("supervisionMessages"), groupId: id, afterSequence: z.number().int().nonnegative().optional(), beforeSequence: z.number().int().positive().optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ action: z.literal("applySupervision"), groupId: id }),
  z.object({ action: z.literal("pauseSupervision"), groupId: id, paused: z.boolean() }),
  z.object({ action: z.literal("answerSupervision"), groupId: id, incidentId: id, answer: z.string().min(1).max(10000), selectedIndices: z.array(z.number().int().nonnegative()).max(50).optional() }),
  z.object({ action: z.literal("groups") }),
  z.object({ action: z.literal("group"), groupId: id }),
  z.object({
    action: z.literal("updateGroup"),
    groupId: id,
    group: groupSchema,
  }),
  z.object({ action: z.literal("deleteGroup"), groupId: id }),
  z.object({
    action: z.literal("updateRole"),
    groupId: id,
    memberId: id,
    role: z.string().max(8000),
  }),
  z.object({ action: z.literal("discussions"), groupId: id }),
  z.object({
    action: z.literal("createDiscussion"),
    groupId: id,
    mode: mode.optional(),
  }),
  z.object({ action: z.literal("setMode"), discussionId: id, mode }),
  z.object({ action: z.literal("answerDecision"), discussionId: id, expectedRevision: z.number().int().nonnegative(), answer: z.string().min(1).max(10000), messageId: id }),
  z.object({
    action: z.literal("discussion"),
    discussionId: id,
    afterRevision: z.number().int().nonnegative().optional(),
  }),
  z.object({
    action: z.literal("send"),
    discussionId: id,
    text: z.string().max(100000),
    messageId: id,
    images: z.array(z.string().max(COLLABORATION_IMAGE_MAX_BYTES)).max(COLLABORATION_IMAGE_LIMIT).optional(),
  }),
  z.object({ action: z.literal("stop"), discussionId: id }),
  z.object({ action: z.literal("resume"), discussionId: id }),
  z.object({
    action: z.literal("answer"),
    discussionId: id,
    questionId: id,
    answer: z.string().min(1).max(10000),
    selectedIndices: z.array(z.number().int().nonnegative()).max(50).optional(),
  }),
  z.object({
    action: z.literal("createGroup"),
    group: groupSchema,
  }),
]);

// Emit invalidations only. Discussion contents and delivery state still use the authenticated POST.
export async function GET(request: Request) {
  const parsed = id.safeParse(new URL(request.url).searchParams.get("discussionId"));
  if (!parsed.success) return new Response(null, { status: 400 });
  const encoder = new TextEncoder();
  let cleanup: () => void = () => {};
  try {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const send = (text: string) => {
          if (!closed && (controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(text));
        };
        const unsubscribe = channelBridge().observe(parsed.data, () => {
          if (timer) return;
          timer = setTimeout(() => {
            timer = undefined;
            send("data: changed\n\n");
          }, 40);
        });
        const heartbeat = setInterval(() => send(": keep-alive\n\n"), 15000);
        heartbeat.unref();
        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          clearTimeout(timer);
          unsubscribe();
          request.signal.removeEventListener("abort", cleanup);
        };
        request.signal.addEventListener("abort", cleanup, { once: true });
        if (request.signal.aborted) { cleanup(); controller.close(); }
        else send(": connected\n\n");
      },
      cancel() { cleanup(); },
    });
    return new Response(body, { headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    } });
  } catch (error) {
    cleanup();
    return new Response(null, { status: error instanceof CollaborationError ? 404 : 500 });
  }
}

export async function POST(request: Request) {
  try {
    const raw = await request.json();
    if (raw?.action === "sharing") return NextResponse.json(await sharingWorker().command(raw.input));
    if (raw?.action === "channel") return NextResponse.json(await channelBridge().command(raw.input));
    const parsed = schema.parse(raw);
    if (parsed.action === "sessionViews") return NextResponse.json(syncSessionViews(parsed.afterRevision, parsed.views));
    const body: CollaborationCommand = parsed;
    if (body.action === "sessionActivity") {
      const botPreviews = hasPersonalAgentDevice(request) ? personalAgentMainPreviews() : undefined;
      return NextResponse.json(await sessionActivity({ botPreviews }));
    }
    const supervision = supervisionService();
    switch (body.action) {
      case "sessionCatalog": return NextResponse.json(await querySessionCatalog(body));
      case "sessionContentMatches": return NextResponse.json(await querySessionContentMatches(body.query, body.agentType));
      case "supervisionAlerts": return NextResponse.json(collaborationService().repository.listGroups().flatMap(group => {
        const scope = supervision.repository.get(group.id);
        return (scope?.incidents ?? []).filter(incident => incident.status === "waiting" || incident.status === "resolved" && incident.notifiedAt && ["recovery", "handoff", "delivery"].includes(incident.kind)).slice(-30).map(incident => ({ groupName: group.name, incident, target: scope?.group.monitoring?.targets.find(target => target.id === incident.sessionId) }));
      }));
      case "supervision": return NextResponse.json(supervision.repository.get(body.groupId));
      case "supervisionMessages": {
        if (body.afterSequence !== undefined && body.beforeSequence !== undefined) throw new CollaborationError("不能同时请求更新与更早消息");
        const group = collaborationService().repository.getGroup(body.groupId);
        if (!group || group.deletedAt) throw new CollaborationError("协作群不存在", "NOT_FOUND");
        return NextResponse.json(supervision.repository.listMessages(body.groupId, body));
      }
      case "applySupervision": return NextResponse.json(supervision.apply(body.groupId));
      case "pauseSupervision": return NextResponse.json(supervision.pause(body.groupId, body.paused));
      case "answerSupervision": return NextResponse.json(await supervision.answer(body.groupId, body.incidentId, body.answer, body.selectedIndices));
    }
    if (body.action === "createGroup" || body.action === "updateGroup") {
      body.group.cwd = body.group.projectId
        ? await agentHost.resolveProjectWorkingDirectory(
            body.group.projectId,
            true,
          )
        : HostPathPolicy.fromEnvironment(
            process.env.AGENT_WEB_ROOTS,
            homedir(),
          ).assertDirectory(body.group.cwd);
    }
    const service = collaborationService();
    if (body.action === "deleteGroup") {
      const rooms = service.repository.listDiscussions(body.groupId).map(d => d.id);
      const result = await service.command(body);
      channelBridge().removeRooms(rooms);
      return NextResponse.json(result);
    }
    return NextResponse.json(await service.command(body));
  } catch (error) {
    const status =
      error instanceof z.ZodError ||
      error instanceof SyntaxError ||
      error instanceof HostPathError
        ? 400
        : error instanceof ProjectWorkingDirectoryError
          ? error.status
          : error instanceof CollaborationError
            ? error.code === "NOT_FOUND"
              ? 404
              : 409
            : 500;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "群协作请求失败" },
      { status },
    );
  }
}
