import { ZCodeClient } from "./zcode-client.js";
import { StdioNativeRuntimeAdapter, type NativeSessionProtocol } from "./stdio-native-runtime-adapter.js";
import { filePromptParts, stagePromptFiles } from "./prompt-file-attachments.js";
import type { RuntimeRunOptions } from "./types.js";

export class ZCodeRuntimeAdapter extends StdioNativeRuntimeAdapter {
  constructor(private readonly zcode: NativeSessionProtocol = new ZCodeClient()) { super("zcode", "ZCode", zcode); }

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
    const stagedFiles = await stagePromptFiles(options?.attachments, "zcode");
    const prompt = stagedFiles ? filePromptParts(input, stagedFiles).map(part => part.text).join("\n\n") : input;
    yield* super.run(id, prompt, images, agentIds, agentName, { ...options, attachments: undefined });
  }

  async getSessionSummary(id: string) {
    const session = (await this.zcode.list()).find(session => session.id === id);
    return session ? this.summary(session) : this.getSession(id);
  }

  steer(id: string, input: string, messageId?: string): Promise<boolean> {
    return this.zcode.steer?.(id, input, messageId) ?? Promise.resolve(false);
  }
}
