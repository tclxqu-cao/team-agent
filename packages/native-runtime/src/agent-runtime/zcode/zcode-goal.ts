import type { AgentEvent } from "@agent/core";
import { nativeRecord, type NativeRpcConnection } from "../transport/native-rpc-client.js";
import type { NativeJsonPacket } from "../transport/native-stdio-channel.js";
import { RuntimeSessionError } from "../types.js";

function protocolError(message: string) {
  return new RuntimeSessionError(message, "NATIVE_PROTOCOL_ERROR");
}

/** One broker run covers the control turn, all iterations and the native verifier. */
export class ZCodeGoal {
  private targetId?: string;
  private readonly startedAt = Date.now();
  private checking = false;
  separateReply = false;

  constructor(
    private readonly rpc: NativeRpcConnection,
    private readonly sessionId: string,
    private readonly objective: string,
  ) {}

  async submit(commandId: string, draft: boolean, modelSelection?: NativeJsonPacket): Promise<void> {
    const { rpc, sessionId, objective } = this;
    if (!objective || objective.length > 4000) {
      throw new RuntimeSessionError("ZCode 目标需为 1 到 4000 个字符", "OPERATION_NOT_SUPPORTED");
    }
    if (draft) {
      // An immediate session/create can still be memory-only. v4 writes session_input
      // before its parent exists. Native session/goal persists the parent first.
      if (modelSelection) await rpc.request("session/setModel", {
        sessionId, model: modelSelection, persistAsWorkspaceLastUsed: false,
      });
      const result = await rpc.request("session/goal", { sessionId, inputId: commandId, action: "set", objective });
      if (result.startedTurn !== true) throw protocolError(String(result.response || "ZCode 未启动目标"));
      return;
    }

    const ack = await rpc.request("v4/command", {
      commandId, clientId: "agentroam", sessionId, type: "sendGoalCommand", issuedAt: Date.now(),
      payload: { text: objective, displayText: objective, planEnabled: false, ...(modelSelection ? { modelSelection } : {}) },
    });
    if (ack.commandId !== commandId || (ack.status !== "accepted" && ack.status !== "duplicate")) {
      throw protocolError(`ZCode 未接收目标：${String(ack.message ?? ack.reasonCode ?? ack.status ?? "无有效回执")}`);
    }
    if (ack.status === "duplicate" && !this.targetId) {
      throw protocolError("ZCode 已处理此目标指令，无法关联原执行，请刷新会话确认进度");
    }
  }

  observeTarget(payload: NativeJsonPacket): AgentEvent | undefined {
    const target = nativeRecord(payload.target);
    if (payload.action === "set" && target.objective === this.objective && typeof target.targetID === "string") {
      this.targetId ??= target.targetID;
    }
    if (!this.targetId || payload.targetId !== this.targetId || !payload.verificationId) return;
    const progressId = "zcode:goal-verification";
    if (payload.status === "started") {
      return { type: "runtime_progress", progressId, phase: "thinking", label: "ZCode 正在验收目标", status: "running" };
    }
    const verification = nativeRecord(payload.verification);
    if (payload.status === "completed" && typeof verification.passed === "boolean") {
      return { type: "runtime_progress", progressId, phase: "status", status: "completed",
        label: verification.passed ? "ZCode 目标验收通过" : "ZCode 目标尚未完成，继续执行",
        ...(!verification.passed && typeof verification.nextAction === "string" ? { detail: verification.nextAction } : {}) };
    }
  }

  async confirmCompletion(): Promise<number | undefined> {
    if (this.checking) return;
    this.checking = true;
    // goal_continuation_completed means the worker exited. It can also exit
    // paused or budget-limited. Only the persisted target can certify success.
    const snapshot = await this.rpc.request("session/read", { sessionId: this.sessionId, messageLimit: 1 });
    const session = nativeRecord(snapshot.session);
    const target = nativeRecord(session.target);
    if (session.sessionId !== this.sessionId || !this.targetId || target.targetId !== this.targetId
      || target.objective !== this.objective) throw protocolError("ZCode 目标已变更或无法确认，未标记完成");
    if (target.status === "paused") throw protocolError("ZCode 目标已暂停，尚未完成");
    if (target.status === "budget_limited") throw protocolError("ZCode 目标已达到用量上限，尚未完成");
    if (target.status !== "complete") throw protocolError("ZCode 本轮已结束，但目标尚未通过验收");
    return Math.max(0, Date.now() - this.startedAt);
  }
}
