import { describe, expect, it } from "vitest";
import { parseSkillMarkdown } from "./parseSkillMarkdown";

describe("parseSkillMarkdown", () => {
  it("imports skill metadata separately from the prompt body", () => {
    const markdown = "\uFEFF---\r\nname: 'meeting-notes'\r\ndisplay_name: 会议纪要\r\ndescription: >\r\n  整理会议纪要\r\n  并提取待办事项\r\ntriggers: 纪要, minutes\r\ntools: read_file\r\n---\r\n提取行动项。";
    expect(parseSkillMarkdown(markdown, "SKILL")).toEqual({
      name: "meeting-notes",
      displayName: "会议纪要",
      description: "整理会议纪要 并提取待办事项",
      triggers: ["纪要", "minutes"],
      prompt: "提取行动项。",
      tools: ["read_file"],
    });
  });

  it("preserves plain Markdown and uses the file name when metadata is absent", () => {
    expect(parseSkillMarkdown("# 会议纪要\n按主题整理。", "Meeting-notes")).toMatchObject({
      name: "Meeting-notes",
      triggers: ["meeting-notes"],
      prompt: "# 会议纪要\n按主题整理。",
    });
  });
});
