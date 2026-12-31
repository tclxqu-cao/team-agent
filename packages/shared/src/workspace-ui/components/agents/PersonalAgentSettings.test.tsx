import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_BOT_LOCAL_TOOLS, type PersonalAgentProfile } from "../../../contracts/personal-agent";
import BotSettingsFrame from "./BotSettingsFrame";
import { botSections, PersonalAgentSettings, type BotSection } from "./PersonalAgentSettings";

function render(mobile: boolean, overrides: Partial<PersonalAgentProfile> = {}, active: BotSection = "execution") {
  const draft: PersonalAgentProfile = {
    name: "小管家", instructions: "", memory: "", skills: [], projectIds: [], agentTypes: ["codex", "opencode"],
    ...overrides,
  };
  return renderToStaticMarkup(<PersonalAgentSettings mobile={mobile} active={active} draft={draft}
    creating={false} busy={false} isDefaultBot={false} setDraft={() => {}} onSelectAvatar={() => {}} />);
}

describe("PersonalAgentSettings", () => {
  it("submits the mobile new Bot form from a checkmark in the header", () => {
    const html = renderToStaticMarkup(<BotSettingsFrame titleId="title" title="新建 Bot" creating mobile ready busy={false}
      active="basic" sections={botSections} onSelect={() => {}} onDismiss={() => {}} onSave={() => {}} onRetry={() => {}}>
      <input name="name" />
    </BotSettingsFrame>);
    const header = html.split("</header>")[0];
    const formId = html.match(/<form id="([^"]+)"/)?.[1];
    expect(formId).toBeTruthy();
    expect(header).toMatch(/<header[^>]*tabindex="-1"/i);
    expect(header).toMatch(/<button type="button"[^>]*aria-label="关闭新建 Bot"[^>]*><svg/);
    expect(header).toContain(`type="submit" form="${formId}"`);
    expect(header).toMatch(/aria-label="创建 Bot"[^>]*><svg[^>]*lucide-check\b/);
    expect(html).not.toContain("<footer");
  });

  it("keeps the desktop permissions and delegation controls together", () => {
    expect(botSections.map(section => section.label)).toEqual(["基本信息", "能力与权限", "身份与记忆", "高级设置"]);
    const html = render(false);
    expect(html.match(/class="settings-row settings-tile"/g)).toHaveLength(4);
    expect(html).toContain('value="full-access" selected=""');
    expect(html).toContain("目录限制不适用于 Shell");
    expect(html).toContain("任务委派");
    expect(html).toContain("Codex");
    expect(html).toContain("OpenCode");
    expect(html).toContain("派发权限");
    expect(html).not.toContain("长期记忆");
  });

  it("puts all sections in the mobile list and reflects configured limits", () => {
    const html = render(true, {
      localTools: { ...DEFAULT_BOT_LOCAL_TOOLS, mode: "request-approval", shell: false, directories: ["~/work"] },
      delegationEnabled: false,
    });
    expect(html).toContain("小管家");
    expect(html.match(/<input[^>]*value="request-approval"[^>]*>/)?.[0]).toContain("checked");
    expect(html).toContain("1 个目录");
    expect(html).toContain("协作与控制");
    expect(html).toContain("其他 Agent 的权限");
    expect(html).toContain("长期记忆");
    expect(html).not.toContain("可调用 Agent");
    expect(html).not.toContain("Shell 不受");
    expect(html).not.toContain('class="settings-row settings-tile"');
  });

  it.each([true, false])("keeps engine-specific permissions separate (mobile=%s)", mobile => {
    const html = render(mobile, { conversationEngine: "grok" });
    expect(html).toContain("当前引擎使用自己的权限设置");
    expect(html).not.toContain("读取文件");
    expect(html).not.toContain("操作电脑");
    expect(html).not.toContain("可调用 Agent");
  });
});
