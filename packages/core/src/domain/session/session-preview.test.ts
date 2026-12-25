import { describe, expect, it } from "vitest";
import { separateMemoryReference, sessionPreviewText } from "./session-preview";

const reference = "- projects/customer-agent/setup.md [project]: Build from the workspace";
const prompt = `[AgentRoam historical reference]\n${reference}\n[/AgentRoam historical reference]\n\n列出当前项目的工作树`;

describe("AgentRoam recall in native history", () => {
  it("exposes the original request and keeps the recall as presentation metadata", () => {
    const original = { role: "user", content: prompt, presentation: { nativeMessageId: "one", rawContent: prompt } };
    const result = separateMemoryReference(original);
    expect(result).toMatchObject({
      content: "列出当前项目的工作树",
      presentation: { nativeMessageId: "one", rawContent: "列出当前项目的工作树", memoryReference: reference },
    });
    expect(separateMemoryReference(result)).toBe(result);
    expect(original.content).toBe(prompt);
  });

  it("leaves ordinary messages intact and suppresses legacy clipped previews", () => {
    expect(sessionPreviewText("继续")).toBe("继续");
    expect(sessionPreviewText(prompt)).toBe("列出当前项目的工作树");
    expect(sessionPreviewText("[AgentRoam historical reference…")).toBe("");
    expect(sessionPreviewText("[AgentRoam historical reference] - private…")).toBe("");
    const commentary = { role: "assistant", content: prompt };
    expect(separateMemoryReference(commentary)).toBe(commentary);
  });
});
