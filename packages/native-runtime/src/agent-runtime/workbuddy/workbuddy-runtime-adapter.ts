import { WorkBuddyClient } from "./workbuddy-client.js";
import { StdioNativeRuntimeAdapter, type NativeSessionProtocol } from "../transport/stdio-native-runtime-adapter.js";
import { filePromptParts, stagePromptFiles } from "../attachments/prompt-file-attachments.js";
import type { RuntimeRunOptions } from "../types.js";

export class WorkBuddyRuntimeAdapter extends StdioNativeRuntimeAdapter {
  constructor(client: NativeSessionProtocol = new WorkBuddyClient()) { super("workbuddy", "WorkBuddy", client); }

  async getCapabilities() {
    return { promptFileAttachments: true };
  }

  override async *run(
    id: string,
    input: string,
    images?: string[],
    agentIds?: string[],
    agentName?: string,
    options?: RuntimeRunOptions,
  ) {
    const stagedFiles = await stagePromptFiles(options?.attachments, "workbuddy");
    const prompt = stagedFiles ? filePromptParts(input, stagedFiles).map(part => part.text).join("\n\n") : input;
    yield* super.run(id, prompt, images, agentIds, agentName, { ...options, attachments: undefined });
  }
}
