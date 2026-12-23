import { describe, expect, it } from "vitest";
import {
  composerDisplayOffset,
  composerReferenceKind,
  composerReferenceLabel,
  composerSkillName,
  composerSourceOffset,
  preferComposerSkillName,
  projectComposerSkills,
  SKILL_ICON_SPACE,
  updateComposerSkillText,
} from "./composer-skill-labels";

const skill = { start: 0, command: "/create-branch", label: "创建分支" };
const displayName = SKILL_ICON_SPACE + skill.label;

describe("composer skill labels", () => {
  it("prefers an explicit Chinese name and falls back to a readable name", () => {
    const option = { name: "create-branch", description: "" };
    expect(composerSkillName(option)).toBe("Create Branch");
    expect(composerSkillName({ ...option, displayName: "创建分支" })).toBe("创建分支");
    expect(preferComposerSkillName("Create Branch", "创建分支")).toBe("创建分支");
    expect(preferComposerSkillName("创建分支", "Create Branch")).toBe("创建分支");
  });

  it("shows the name and maps typing and copying back to the original command", () => {
    const projection = projectComposerSkills("/create-branch ", [skill]);
    expect(projection.value).toBe(displayName + " ");
    expect(composerDisplayOffset(projection, projection.text.length)).toBe(projection.value.length);
    expect(composerSourceOffset(projection, 3)).toBe(0);
    expect(composerSourceOffset(projection, 3, true)).toBe(skill.command.length);
    const next = projection.value + "说明";
    expect(updateComposerSkillText(projection, next, next.length)).toEqual({
      text: "/create-branch 说明", labels: [skill], caret: 17, selectionEnd: 17,
    });
  });

  it("shifts a label when typing before it and deletes it as a unit", () => {
    const projection = projectComposerSkills("/create-branch 继续", [skill]);
    const leading = updateComposerSkillText(projection, "然后 " + projection.value, 3);
    expect(leading.text).toBe("然后 /create-branch 继续");
    expect(leading.labels).toEqual([{ ...skill, start: 3 }]);
    const partial = projection.value.slice(0, displayName.length - 1) + " 继续";
    expect(updateComposerSkillText(projection, partial, displayName.length - 1)).toEqual({
      text: " 继续", labels: [], caret: 0, selectionEnd: 0,
    });
  });

  it("keeps a later selected skill after deleting the first and its separator", () => {
    const labels = [skill, { start: skill.command.length + 1, command: "/wiki-query", label: "查询知识库" }];
    const projection = projectComposerSkills("/create-branch /wiki-query 下一步", labels);
    const edited = updateComposerSkillText(projection, projection.value.slice(displayName.length + 1), 0);
    expect(edited.text).toBe("/wiki-query 下一步");
    expect(edited.labels).toEqual([{ ...labels[1], start: 0 }]);
  });

  it("leaves plain drafts alone and stops styling commands joined to ordinary text", () => {
    expect(projectComposerSkills("/create-branch 草稿", []).value).toBe("/create-branch 草稿");
    const projection = projectComposerSkills("/create-branch 草稿", [skill]);
    const edited = updateComposerSkillText(projection, displayName + "草稿", displayName.length);
    expect(edited).toEqual({ text: "/create-branch草稿", labels: [], caret: skill.command.length, selectionEnd: skill.command.length });
  });
});

describe("composer file references", () => {
  it("distinguishes folders, pictures and files and retains the source path", () => {
    expect(composerReferenceKind("packages/shared/")).toBe("folder");
    expect(composerReferenceKind("artwork.PNG")).toBe("image");
    expect(composerReferenceKind("AGENTS.md")).toBe("file");
    const label = composerReferenceLabel("packages/shared/src/workspace-ui/components/chat/ChatView.tsx", 0);
    expect(label.label).toBe("…/ChatView.tsx");
    expect(label.command).toBe("`packages/shared/src/workspace-ui/components/chat/ChatView.tsx`");
    expect(composerReferenceLabel("my file`name.png", 0)).toMatchObject({ command: "``my file`name.png``", referenceKind: "image" });
  });

  it("keeps reference kinds after typing, copying, and deleting one token", () => {
    const file = composerReferenceLabel("AGENTS.md", 0);
    const folder = composerReferenceLabel("packages/shared/", file.command.length + 1);
    const picture = composerReferenceLabel("icon-240.png", folder.start + folder.command.length + 1);
    const labels = [file, folder, picture];
    const source = labels.map(item => item.command).join(" ") + " ";
    const projection = projectComposerSkills(source, labels);
    expect(projection.tokens.map(token => token.referenceKind)).toEqual(["file", "folder", "image"]);
    const typed = updateComposerSkillText(projection, projection.value + "查看", projection.value.length + 2);
    expect(typed.text).toBe(source + "查看");
    expect(typed.labels).toEqual(labels);
    expect(composerSourceOffset(projection, projection.tokens[1].displayStart + 2, true)).toBe(folder.start + folder.command.length);
    const last = projection.tokens[1];
    const removed = updateComposerSkillText(projection,
      projection.value.slice(0, last.displayStart) + projection.value.slice(last.displayEnd + 1),
      last.displayStart);
    expect(removed.text).toBe(file.command + " " + picture.command + " ");
    expect(removed.labels).toEqual([file, { ...picture, start: file.command.length + 1 }]);
  });
});
