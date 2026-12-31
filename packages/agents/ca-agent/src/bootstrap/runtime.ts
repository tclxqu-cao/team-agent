import { AgentBuilder } from "./AgentBuilder.js";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { recallSwitchedHistory } from "../infrastructure/tools/switched-history.js";
import { AskUserTool } from "../infrastructure/tools/builtin/agents/AskUserTool.js";
import {
  EngineThreadHistoryTool, MCPManager,
  TOOL_APPROVAL_OPTIONS, toolApprovalDecisionFromAnswer,
} from "@agent/core";
import { ToolPermissionGate } from "../domain/tool/ToolPermissionGate.js";
import { CaAgentService } from "../application/run/service.js";
import { CaSessionStore } from "../infrastructure/persistence/sqlite.js";
import { importLegacySessions } from "../infrastructure/persistence/import-legacy.js";
import { CaSettings } from "../infrastructure/persistence/settings.js";

export async function buildRuntime(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new CaSessionStore(directory);
  const settings = new CaSettings(directory);
  const service = new CaAgentService(store, () => settings.model(), async (session, model, request, ask) => {
    const workingDirectory = String(session.metadata.cwd);
    const gate = new ToolPermissionGate({
      resolveMode: () => request.permissionMode ?? "request-approval",
      requestApproval: async approval => {
        const response = await ask({
          type: "ask_user",
          questionId: randomUUID(),
          question: approval.summary + "\n" + approval.reason,
          options: [...TOOL_APPROVAL_OPTIONS],
          cancellable: true,
          allowFreeText: false,
        });
        return toolApprovalDecisionFromAnswer(response.answer) ?? "deny";
      },
    });
    const builder = new AgentBuilder()
      .withDataDirectory(directory)
      .withWorkingDirectory(workingDirectory)
      .withSessionStore(store)
      .withModel(model.provider, { apiKey: model.apiKey ?? "", modelId: model.modelId, baseUrl: model.baseUrl })
      .withSkillsDirectory(join(directory, "skills"))
      .withToolPermissionGate(gate)
      .withTool(new AskUserTool(input => ask({ ...input, type: "ask_user", questionId: randomUUID() })));
    if (request.historyRecall) {
      const scope = request.historyRecall;
      builder.withTool(new EngineThreadHistoryTool({
        lookup: (_id, input) => recallSwitchedHistory(scope, session.id, input),
      }, session.id));
    }
    const agent = await builder.build();
    const manager = new MCPManager(builder.getToolRegistry());
    const connected: string[] = [];
    const dispose = async () => {
      await Promise.allSettled(connected.map(id => manager.disconnectServer(id)));
    };
    try {
      for (const config of await settings.mcpServers()) {
        await manager.connectServer(config);
        connected.push(config.id);
      }
    } catch (error) {
      await dispose();
      throw error;
    }
    return {
      modelProvider: builder.getModelRegistry().get(model.provider),
      run: agent.run.bind(agent),
      abort: agent.abort.bind(agent),
      dispose,
    };
  });
  return {
    service, settings,
    importSessions: (source: string, kind: "sqlite" | "tui", cwd: string) => importLegacySessions(store.db, source, kind, cwd),
  };
}
