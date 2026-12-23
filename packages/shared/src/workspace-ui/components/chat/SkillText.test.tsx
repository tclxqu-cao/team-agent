import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { composerReferenceLabel, projectComposerSkills, SKILL_ICON_SPACE } from "../../lib/composer/composer-skill-labels";
import { hasMessageSkillCommand, indexComposerSkills, messageSkillLabels } from "../../lib/composer/message-skills";
import { SkillText, UserMessageText } from "./SkillText";

const plugin = `app-${"a".repeat(32)}:parallel-deep-research`;
const native = [
  { name: plugin, displayName: "Research", description: "" },
  { name: "wiki-query", displayName: "Search", description: "" },
];
const skills = {
  slash: indexComposerSkills([...native,
    { name: "wiki-query", displayName: "查询知识库", description: "" },
    { name: "local-skill", description: "" },
    { name: "review", description: "" },
  ]),
  dollar: indexComposerSkills(native),
};

function render(text: string, limit?: number) {
  return renderToStaticMarkup(createElement(UserMessageText, { text, skills, limit }));
}
const visible = (html: string) => html.replace(/<[^>]*>/g, "");

describe("inline user message skills", () => {
  it("uses the same icon and label as the editor and keeps the complete source command", () => {
    const text = `/${plugin} 深度调研下携程 飞猪 去哪儿\n火车票 的赔付策略是啥`;
    const projection = projectComposerSkills(text, messageSkillLabels(text, skills));
    const mirror = renderToStaticMarkup(createElement(SkillText, { projection, mirror: true }));
    const html = render(text);
    expect(html).toContain(`title="/${plugin}"`);
    expect(html).toContain("lucide-box");
    expect(mirror).toContain("lucide-box");
    expect(visible(html)).toBe("Research 深度调研下携程 飞猪 去哪儿\n火车票 的赔付策略是啥");
    expect(visible(mirror)).toBe(SKILL_ICON_SPACE + visible(html));
    expect(projection.text).toBe(text);
  });

  it("resolves complete multiple tokens with the same catalog and Chinese preference as the picker", () => {
    const text = "先 /wiki-query  然后\n$wiki-query /local-skill $local-skill";
    expect(visible(render(text))).toBe("先 查询知识库  然后\nSearch Local Skill $local-skill");
    expect(hasMessageSkillCommand(text)).toBe(true);
  });

  it("preserves built-ins, paths, shell variables, code examples, and unknown or partial commands", () => {
    const plain = "/review /tmp/a $HOME /missing wiki-query /wiki-query后缀 /wiki-query. /local-skill/a";
    const code = "\n`use /wiki-query here`\n```sh\n/wiki-query\n```";
    expect(hasMessageSkillCommand("/review /tmp/a" + code)).toBe(false);
    expect(render(plain + code)).toBe(plain + code);
    expect(render("<b> /wiki-query </b>")).toContain("&lt;b&gt;");
  });

  it("avoids leaking opaque identifiers when a plugin is no longer in the catalog", () => {
    expect(visible(render(`/app-${"b".repeat(32)}:old-tool 继续`))).toBe("Old Tool 继续");
    expect(render("/app-unknown:old-tool 继续")).toBe("/app-unknown:old-tool 继续");
  });

  it("truncates queue previews after shortening the command without splitting the label", () => {
    expect(visible(render(`/${plugin} 后面的内容`, 13))).toBe("Research 后面…");
    expect(visible(render(`/${plugin} 后面的内容`, 5))).toBe("Research…");
    expect(render("123456", 5)).toBe("12345…");
  });
});

it("renders selectable reference chips with type-specific icons and remove buttons", () => {
  const paths = ["AGENTS.md", "packages/shared/", "icon-240.png"];
  let source = "";
  const labels = paths.map(path => {
    const label = composerReferenceLabel(path, source.length);
    source += label.command + " ";
    return label;
  });
  const html = renderToStaticMarkup(createElement(SkillText, {
    projection: projectComposerSkills(source, labels), mirror: true, onRemoveReference: () => {},
  }));
  expect(html).toContain('data-reference-kind="file"');
  expect(html).toContain('data-reference-kind="folder"');
  expect(html).toContain('data-reference-kind="image"');
  for (const icon of ["lucide-file-text", "lucide-folder", "lucide-image"]) expect(html).toContain(icon);
  expect(html).toContain('aria-label="移除图片 icon-240.png"');
  expect(html).toContain('aria-label="移除文件夹 packages/shared/"');
});
