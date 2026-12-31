import { createServer } from "node:http";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { CollaborationGroup } from "@agent/core";
import type { CollaborationDiscussionState, CollaborationExecution, CollaborationRuntime } from "@agent/collaboration";

// 受控的 agent 运行时替身：记录调用、按测试注入执行结果，避免 e2e 触碰真实 CLI。
const runtimeState = vi.hoisted(() => ({
  calls: [] as Array<{ member: string; sessionId: string }>,
  executeImpl: null as null | ((input: {
    member: { id: string };
    sessionId: string;
  }) => Promise<{ text: string; usage?: { inputTokens: number; outputTokens: number; totalTokens: number } }>),
}));
vi.mock("./runtime", () => ({
  ServerCollaborationRuntime: class implements CollaborationRuntime {
    async prepareWorkspace(group: CollaborationGroup) {
      return { cwd: group.cwd, isolated: false };
    }
    async createSession(
      _group: CollaborationGroup,
      member: { id: string },
      cwd: string,
    ) {
      return `${member.id}:${cwd}`;
    }
    async execute(input: CollaborationExecution) {
      runtimeState.calls.push({
        member: input.member.id,
        sessionId: input.sessionId,
      });
      return runtimeState.executeImpl
        ? runtimeState.executeImpl(input)
        : { text: "已处理" };
    }
    async verify() {
      return { ok: true, output: "" };
    }
    async abort() {}
    async answer() {
      return true;
    }
  },
}));

// 数据目录与工作区白名单先就位，再加载路由模块，让单例服务落在临时目录里。
const dataDir = mkdtempSync(join(tmpdir(), "collab-e2e-data-"));
const workspaceDir = join(dataDir, "workspace");
mkdirSync(workspaceDir);
process.env.AGENT_DATA_DIR = dataDir;
process.env.AGENT_WEB_ROOTS = dataDir;
const { POST } = await import("../../app/api/collaboration/route");

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/collaboration", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const groupPayload = {
  name: "e2e 群",
  cwd: workspaceDir,
  ownerId: "owner",
  maxParallel: 3,
  members: [
    { id: "owner", name: "总控", agentType: "codex", role: "" },
    { id: "a", name: "开发", agentType: "codex", role: "实现" },
    { id: "b", name: "验证", agentType: "claude-code", role: "" },
  ],
};

async function waitForDiscussion(
  discussionId: string,
  predicate: (state: CollaborationDiscussionState) => boolean,
): Promise<CollaborationDiscussionState> {
  let latest: CollaborationDiscussionState | null = null;
  await vi.waitFor(async () => {
    const response = await post({ action: "discussion", discussionId });
    expect(response.status).toBe(200);
    latest = (await response.json()) as CollaborationDiscussionState;
    expect(predicate(latest)).toBe(true);
  });
  return latest!;
}

describe("协作群路由层端到端（真实 route → zod → service → SQLite，替身 agent 运行时）", () => {
  it("accepts an image-only first message and retains its images after reopening the discussion", async () => {
    const group = await (await post({ action: "createGroup", group: groupPayload })).json() as CollaborationGroup;
    const discussion = await (await post({ action: "createDiscussion", groupId: group.id, mode: "chat" })).json() as CollaborationDiscussionState;
    const images = ["data:image/png;base64,YQ=="];
    const command = { action: "send", discussionId: discussion.id, text: "", images, messageId: "image-only-first" };
    expect((await post(command)).status).toBe(200);
    expect((await post(command)).status).toBe(200);
    const reopened = await (await post({ action: "discussion", discussionId: discussion.id })).json() as CollaborationDiscussionState;
    expect(reopened.title).toBe("图片消息");
    expect(reopened.messages).toHaveLength(1);
    expect(reopened.messages[0]).toMatchObject({ content: "", images, id: "image-only-first" });
    expect((await post({ ...command, images: [], messageId: "empty" })).status).toBe(409);
    expect((await post({ ...command, images: ["file:///tmp/image.png"], messageId: "invalid" })).status).toBe(409);
  });
  it("chat 模式 @提及经路由直达成员，群主不被唤醒，完成回到待命并累计用量", async () => {
    runtimeState.calls.length = 0;
    runtimeState.executeImpl = async (input) =>
      input.member.id === "owner"
        ? {
            text: JSON.stringify({ action: "finish", message: "完成" }),
            usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
          }
        : {
            text: "已处理",
            usage: { inputTokens: 20, outputTokens: 2, totalTokens: 22 },
          };
    const group = (await (
      await post({ action: "createGroup", group: groupPayload })
    ).json()) as CollaborationGroup;
    const created = (await (
      await post({ action: "createDiscussion", groupId: group.id, mode: "chat" })
    ).json()) as CollaborationDiscussionState;
    expect(created.mode).toBe("chat");

    const sendResponse = await post({
      action: "send",
      discussionId: created.id,
      text: "@开发 修一下登录超时",
      messageId: "m1",
    });
    expect(sendResponse.status).toBe(200);
    const afterSend = (await sendResponse.json()) as CollaborationDiscussionState;
    expect(afterSend.tasks).toHaveLength(1);
    expect(afterSend.tasks[0]).toMatchObject({
      memberId: "a",
      implicit: true,
    });

    const state = await waitForDiscussion(
      created.id,
      (s) => s.status === "idle",
    );
    expect(runtimeState.calls.map((call) => call.member)).toEqual(["a"]);
    expect(state.tasks[0]).toMatchObject({ status: "completed", result: "已处理" });
    expect(state.usage).toEqual({ inputTokens: 20, outputTokens: 2 });

    const before = runtimeState.calls.length;
    await post({
      action: "send",
      discussionId: created.id,
      text: "谢谢",
      messageId: "m2",
    });
    const quiet = await waitForDiscussion(created.id, (s) =>
      s.messages.some((message) => message.content === "谢谢"),
    );
    expect(quiet.status).toBe("idle");
    expect(runtimeState.calls.length).toBe(before);
  });

  it("默认编排模式下 @成员 同样直达，不触发群主规划", async () => {
    runtimeState.calls.length = 0;
    runtimeState.executeImpl = async () => ({ text: "已处理" });
    const group = (await (
      await post({ action: "createGroup", group: groupPayload })
    ).json()) as CollaborationGroup;
    const created = (await (
      await post({ action: "createDiscussion", groupId: group.id })
    ).json()) as CollaborationDiscussionState;
    expect(created.mode ?? "task-graph").toBe("task-graph");
    await post({
      action: "send",
      discussionId: created.id,
      text: "@开发 修一下登录超时",
      messageId: "m1",
    });
    const state = await waitForDiscussion(created.id, (s) => s.status === "idle");
    expect(runtimeState.calls.map((call) => call.member)).toEqual(["a"]);
    expect(state.tasks[0]).toMatchObject({ memberId: "a", implicit: true, status: "completed" });
  });

  it("task-graph 讨论仍走群主规划并完成交付", async () => {
    runtimeState.calls.length = 0;
    runtimeState.executeImpl = async (input) =>
      input.member.id === "owner"
        ? {
            text: JSON.stringify({ action: "finish", message: "完成" }),
            usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
          }
        : { text: "已处理" };
    const group = (await (
      await post({ action: "createGroup", group: groupPayload })
    ).json()) as CollaborationGroup;
    const created = (await (
      await post({ action: "createDiscussion", groupId: group.id })
    ).json()) as CollaborationDiscussionState;
    expect(created.mode ?? "task-graph").toBe("task-graph");
    await post({
      action: "send",
      discussionId: created.id,
      text: "帮我收尾",
      messageId: "m1",
    });
    const state = await waitForDiscussion(created.id, (s) => s.status === "completed");
    expect(runtimeState.calls.map((call) => call.member)).toEqual(["owner"]);
    expect(state.messages.some((m) => m.kind === "owner" && m.content === "完成")).toBe(true);
  });

  it("setMode 可切换讨论模式", async () => {
    const group = (await (
      await post({ action: "createGroup", group: groupPayload })
    ).json()) as CollaborationGroup;
    const created = (await (
      await post({ action: "createDiscussion", groupId: group.id })
    ).json()) as CollaborationDiscussionState;
    const switched = (await (
      await post({ action: "setMode", discussionId: created.id, mode: "chat" })
    ).json()) as CollaborationDiscussionState;
    expect(switched.mode).toBe("chat");
    const back = (await (
      await post({ action: "setMode", discussionId: created.id, mode: "task-graph" })
    ).json()) as CollaborationDiscussionState;
    expect(back.mode).toBe("task-graph");
  });

  it("结构非法返回 400，业务校验拒绝返回 409", async () => {
    const badMode = await post({
      action: "setMode",
      discussionId: "whatever",
      mode: "bogus",
    });
    expect(badMode.status).toBe(400);
    const missingGroup = await post({ action: "createDiscussion" });
    expect(missingGroup.status).toBe(400);
    // 空白文本通过路由 schema（min(1) 按长度），由服务层业务校验拒绝。
    const emptyText = await post({
      action: "send",
      discussionId: "whatever",
      text: "   ",
      messageId: "m1",
    });
    expect(emptyText.status).toBe(409);
  });
});

it("round trips a device discussion through the account server and admits a shared task once", async () => {
  const {getDatabase,SQLiteAuthStore,WebAuthService} = await import("@agent/core");
  const {createCloudAuthGateway} = await import("@agent/cloud");
  const { SharedRooms, SQLiteSharedRoomRepository } = await import("@agent/collaboration");
  const {sharingWorker,collaborationService} = await import("./service");
  const serverDir = join(dataDir,"account-service");
  mkdirSync(serverDir);
  const service = new WebAuthService(new SQLiteAuthStore(serverDir));
  const {user} = await service.setup("host-user","fixture-login-123",{ip:"127.0.0.1",userAgent:"fixture"});
  const {device,token} = service.registerDevice(user.id,{name:"QA",installationId:"demo-fixture-device",platform:"macOS"});
  const sharing = new SharedRooms(new SQLiteSharedRoomRepository(getDatabase(serverDir).db));
  const gateway = createCloudAuthGateway({service,sharing,consoleStore:{},canAccessWorkspace:()=>false});
  const server = createServer((req,res)=>{ void gateway.handle(req,res); });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  const cloud = join(dataDir,"cloud");
  mkdirSync(cloud);
  const serverUrl = "http://127.0.0.1:"+address.port;
  writeFileSync(join(cloud,"account.json"),JSON.stringify({version:1,accountId:user.id,nodeId:device.id,serverUrl}));
  writeFileSync(join(cloud,"device-token"),token,{mode:0o600});
  vi.stubEnv("AGENTROAM_DEV_ACCOUNT_DATA_DIR",dataDir);
  vi.stubEnv("AGENTROAM_CLOUD_MODE","0");
  try {
    runtimeState.calls.length=0;
    runtimeState.executeImpl=async()=>({text:"已核验"});
    const group=await (await post({action:"createGroup",group:{...groupPayload,ownerId:"",members:[groupPayload.members[1]],maxParallel:1}})).json();
    const {id}=await (await post({action:"createDiscussion",groupId:group.id})).json();
    const cmd=async(op:string,extra={})=>(await post({action:"sharing",input:{op,kind:"discussion",id,...extra}})).json();
    await post({action:"send",discussionId:id,messageId:"local",text:"公开的上下文"});
    collaborationService().receive(id,{id:"untrusted",content:"外部私有内容",kind:"user",createdAt:new Date().toISOString(),
      source:{kind:"channel",label:"外部群",author:"成员",authorId:"x"}});
    const preview=await cmd("preview");
    expect(preview.messages.map(m=>m.text)).toEqual(["公开的上下文"]);
    expect((await cmd("publish",{digest:"stale"})).error).toContain("重新预览");
    const shared=await cmd("publish",{digest:preview.digest});
    expect(shared.origin).toBe(serverUrl);
    const visitor = {id:"member",name:"成员"};
    sharing.write(shared.token,visitor,{op:"join"});
    sharing.write(shared.token,visitor,{op:"send",id:"request",text:"@开发 请核验",target:"a:a"});
    await sharingWorker().tick();
    expect(collaborationService().discussion(id).messages.some(m=>m.source?.kind==="shared")).toBe(true);
    expect(runtimeState.calls).toHaveLength(0);
    const seq=sharing.read(shared.token).messages.at(-1)!.seq;
    sharing.write(shared.token,{id:user.id,name:"owner"},{op:"decide",seq,allow:true});
    await sharingWorker().tick();
    await waitForDiscussion(id,state=>state.tasks.some(t=>t.status==="completed"));
    await sharingWorker().tick();
    expect(runtimeState.calls.map(c=>c.member)).toEqual(["a"]);
    const messages = sharing.read(shared.token).messages;
    expect(messages.map(m=>m.text)).toEqual(["公开的上下文","@开发 请核验","已核验"]);
    expect(sharing.tasks(shared.token,visitor.id,0).tasks).toMatchObject([
      {seq,from:visitor.id,status:"completed",resultSeq:messages.at(-1)!.seq},
    ]);
    await cmd("revoke");
    expect(()=>sharing.read(shared.token)).toThrow("失效");
  } finally {
    vi.unstubAllEnvs();
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections()});
  }
},15000);
