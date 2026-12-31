import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WelcomePortraitSettings } from "../../../console/WelcomePortraitDialog";
import ComputerPageDialog from "../../../web-console/computers/ComputerPageDialog";
import { SettingsNavigation, SettingsScopePicker, type SettingsTab, type SettingsTool } from "./SettingsDialog";
import NativeSettings, { SettingsListSearch, SyncButton } from "./NativeSettings";
import { SettingsScopeContext } from "./layout/SettingsScope";
import { useSettingsStore } from "../../stores/settingsStore";
import type { AgentApi } from "../../../contracts/agent-api";

const tools: SettingsTool[] = ["computers", "appearance", "welcome-portrait", "codex-check", "install"];

function navigation(tab: SettingsTab, mobile = true, deviceLabel?: string, cloud = false) {
  const html = renderToStaticMarkup(createElement(SettingsNavigation, {
    tab, mobile, availableTools: tools, deviceLabel, cloud,
    onSelect: () => {},
  }));
  const buttons = Array.from(html.matchAll(/<button([^>]*)>(.*?)<\/button>/g), ([, attrs, body]) => ({
    label: body.replace(/<[^>]+>/g, ""),
    current: attrs.includes('aria-current="page"'),
  }));
  return {
    html,
    labels: buttons.map(b => b.label),
    selected: buttons.filter(b => b.current).map(b => b.label),
  };
}

describe("settings navigation", () => {
  it("shows grouped settings with one selection and a search field", () => {
    const desktop = navigation("settings", false, "当前电脑");
    expect(desktop.labels).toEqual(["通用", "模型", "智能体", "Bot", "渠道接入", "MCP", "技能", "记忆", "LSP", "电脑管理", "检测 Codex", "安装应用", "皮肤", "首页形象"]);
    expect(desktop.selected).toEqual(["通用"]);
    expect(desktop.html).toContain('aria-label="搜索设置"');
    expect(desktop.html).toMatch(/<small class="settings-device-label" title="当前电脑">当前电脑<\/small><label class="settings-search/);
    expect(desktop.html).toContain("<h3>AI 设置</h3>");
    expect(desktop.html).toContain("<h3>外观设置</h3>");
    expect(desktop.html).not.toContain("aria-expanded");
  });

  it("groups phone settings under headings and keeps each entry one tap away", () => {
    const index = navigation("settings");
    expect(index.labels).toEqual(["模型", "智能体", "Bot", "渠道接入", "MCP", "技能", "记忆", "LSP", "电脑管理", "检测 Codex", "安装应用", "皮肤", "首页形象"]);
    expect(index.html).not.toContain("aria-expanded");
    const groups = Array.from(index.html.matchAll(/<section[^>]*><h3>(.*?)<\/h3>(.*?)<\/section>/g), ([, title, entries]) => ({
      title,
      labels: Array.from(entries.matchAll(/<span>(.*?)<\/span>/g), ([, label]) => label),
    }));
    expect(groups).toEqual([
      { title: "AI 设置", labels: ["模型", "智能体", "Bot", "渠道接入", "MCP", "技能", "记忆", "LSP"] },
      { title: "应用与设备", labels: ["电脑管理", "检测 Codex", "安装应用"] },
      { title: "外观设置", labels: ["皮肤", "首页形象"] },
    ]);
  });

  it("shows workspace configuration categories in cloud settings", () => {
    expect(navigation("model", false, undefined, true).labels).toEqual(["模型", "智能体", "Bot", "渠道接入", "MCP", "技能", "记忆", "LSP"]);
  });
});

describe("settings scope picker", () => {
  const render = (scope: "device" | "cloud", device?: { label: string; shortLabel?: string }) =>
    renderToStaticMarkup(createElement(SettingsScopePicker, {
      scope, targets: { device, cloud: { label: "云端工作区" } }, onChange: () => {},
    }));

  it("keeps the complete local hostname in the tooltip and native menu", () => {
    const label = "caoqudeMacBook-Pro.local";
    const html = render("device", { label, shortLabel: "本机" });
    expect(html).toContain('<span aria-hidden="true">本机</span>');
    expect(html).toContain(`title="${label}"`);
    expect(html).toContain(`>${label}</option>`);
  });

  it("shortens only the terminal .local suffix on a remote device", () => {
    const html = render("device", { label: "work.local-01.LOCAL" });
    expect(html).toContain('<span aria-hidden="true">work.local-01</span>');
    expect(html).toContain('title="work.local-01.LOCAL"');
    expect(html).toContain(">work.local-01.LOCAL</option>");
    expect(render("device", { label: "Studio" })).toContain('>Studio</span>');
  });

  it("shows the selected cloud scope and keeps an unavailable device disabled", () => {
    const html = render("cloud");
    expect(html).toContain('<span aria-hidden="true">云端工作区</span>');
    expect(html).toContain('title="云端工作区"');
    expect(html).toMatch(/<option value="device" disabled=""/);
  });
});

describe("native controls by settings scope", () => {
  const render = (cloud: boolean) => renderToStaticMarkup(createElement(SettingsScopeContext.Provider, {
    value: { api: {} as AgentApi, store: useSettingsStore, cloud },
  }, createElement(NativeSettings, { kind: "model" },
    createElement(SettingsListSearch, { label: "搜索模型" }),
    createElement(SyncButton, { id: "model", name: "测试模型", compact: true }))));

  it("keeps native model controls only on the device", () => {
    expect(render(false)).toContain(">原生</button>");
    expect(render(false)).toContain("同步 测试模型 到原生");
    expect(render(true)).toContain('aria-label="搜索模型"');
    expect(render(true)).not.toContain("native-toolbar");
    expect(render(true)).not.toContain("到原生");
  });
});

describe("welcome portrait settings", () => {
  it("shows the choices and controls directly in the settings pane", () => {
    const html = renderToStaticMarkup(createElement(WelcomePortraitSettings));
    expect(html).toContain('aria-label="选择首页形象"');
    expect(html).toContain('type="radio"');
    expect(html).toContain("上传图片");
    expect(html).toContain("应用");
    expect(html).not.toContain("<dialog");
  });
});


describe("inline settings forms", () => {
  it("keeps shortcut editing in the settings pane when embedded", () => {
    const html = renderToStaticMarkup(createElement(ComputerPageDialog, {
      embedded: true, computerName: "本机", onSave: async () => {}, onClose: () => {},
    }));
    expect(html).toContain("添加页面");
    expect(html).toContain("页面地址");
    expect(html).not.toContain("aria-modal");
    expect(html).not.toContain("computer-dialog-backdrop");
  });
});
