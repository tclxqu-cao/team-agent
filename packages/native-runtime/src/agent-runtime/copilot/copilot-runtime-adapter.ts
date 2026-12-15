import { isCopilotQuestionId } from "./copilot-approvals.js";
import { CopilotClient } from "./copilot-client.js";
import { StdioNativeRuntimeAdapter, type NativeProtocolSession, type NativeSessionProtocol } from "../transport/stdio-native-runtime-adapter.js";
import { filePromptParts, stagePromptFiles } from "../attachments/prompt-file-attachments.js";
import type { RuntimeHealth, RuntimeRunOptions } from "../types.js";

export interface CopilotRuntimeProtocol extends NativeSessionProtocol {
  health(): Promise<RuntimeHealth>;
  getSessionWatchPath(id: string): Promise<string | null>;
  sessionSummary(id: string): Promise<NativeProtocolSession>;
  steer(id: string, input: string, messageId?: string): Promise<boolean>;
}

export class CopilotRuntimeAdapter extends StdioNativeRuntimeAdapter {
  questionRoute(questionId: string) {
    return isCopilotQuestionId(questionId) ? "native-with-receipt" as const : undefined;
  }

  constructor(private readonly copilot: CopilotRuntimeProtocol = new CopilotClient()) { super("copilot", "VS Code Copilot", copilot); }

  protected override summary(session: NativeProtocolSession) {
    const summary = super.summary(session);
    // VS Code arbitrates shared clients on the same host; a live turn is not a foreign process lock.
    return { ...summary, occupancy: summary.occupancy === "owned-externally" ? "available" as const : summary.occupancy,
      canResume: !session.readOnly, nativeGoalSupported: false, nativeModelSelectionSupported: true };
  }

  override health() { return this.copilot.health(); }

  async getCapabilities() {
    return { promptFileAttachments: true };
  }

  async getSessionSummary(id: string) { return this.summary(await this.copilot.sessionSummary(id)); }

  steer(id: string, input: string, messageId?: string) { return this.copilot.steer(id, input, messageId); }

  override async *run(
    id: string,
    input: string,
    images?: string[],
    agentIds?: string[],
    agentName?: string,
    options?: RuntimeRunOptions,
  ) {
    const stagedFiles = await stagePromptFiles(options?.attachments, "copilot");
    const prompt = stagedFiles ? filePromptParts(input, stagedFiles).map(part => part.text).join("\n\n") : input;
    yield* super.run(id, prompt, images, agentIds, agentName, { ...options, attachments: undefined });
  }

  getSessionWatchPath(id: string): Promise<string | null> { return this.copilot.getSessionWatchPath(id); }
}
