# AgentRoam 我的 Bot 页面 — UI 设计规范

> 用途：让 AI Agent 优化「我的 Bot」页面（PersonalAgentWorkspace / PersonalAgentPanel）时读取本文件，保证布局、字体、颜色既有 Linear 级的克制质感，又符合 Agent 产品的语义表达，并自动适配全部皮肤。
>
> 来源：视觉基调取自 `linear.DESIGN.source.md`（VoltAgent/awesome-design-md），按本项目实际 CSS token 与 Agent 场景改写。**本文件是规范，不是代码，不作为样式直接加载。**

---

## 0. 最高优先级约束：不要写死颜色

本项目有 7 套皮肤：`pearl`（珍珠白，默认）、`glass`（毛玻璃）、`scifi`（科幻霓虹）、`noir`（暗夜黑）、`mist`（雾白靛蓝）、`pine`（暖灰松绿）、`graphite`（石墨夜色）。皮肤通过 `document.documentElement[data-skin]` 切换，定义在 `packages/desktop/renderer/styles/global.css`。

**所有颜色必须使用现有 CSS 变量，禁止硬编码 hex/rgba**（唯一例外：确实需要透明度时用 `color-mix(in srgb, var(--x) N%, transparent)`）。这样任何皮肤下都能正确显示。

### 必须使用的颜色 token

| 用途 | Token | 说明 |
| --- | --- | --- |
| 页面最底层背景 | `--bg-deepest` | 画布底色 |
| 工作区背景 | `--bg-workspace` | 会话列表区 |
| 卡片/面板表面 | `--bg-surface` | Bot 卡片、弹层 |
| 抬升表面 | `--bg-elevated` | 悬停、选中态 |
| 半透明表面 | `--bg-glass` | 毛玻璃面板 |
| 主强调色 | `--accent` | 选中态、主按钮、聚焦（**唯一彩色强调**） |
| 强调光晕 | `--accent-glow` / `--accent-dim` | 发光、弱背景 |
| 主文字 | `--text-primary` | 标题、正文 |
| 次文字 | `--text-secondary` | 说明、副标题 |
| 弱文字 | `--text-muted` | 时间戳、禁用态 |
| 描边 | `--border-subtle` / `--border-default` | 分割线、边框 |
| 成功/危险/警告 | `--success` / `--danger` / `--warning` | 状态语义，勿用于装饰 |
| 阴影 | `--shadow-sm` / `--shadow-md` | 层级 |
| 聚焦环 | `--focus-ring` | 键盘可达性 |

**规则**：强调色只留一个（`--accent`）。状态色只表达真实状态。不要让每个 Bot 头像用高饱和撞色——头像用 `color-mix(in srgb, var(--bot-tint) 34%, var(--bg-surface))` 的低饱和处理（现有实现已符合）。

---

## 1. 字体（Typography）

### Token
- `--font-display`：标题、Bot 名称
- `--font-body`：正文、列表项
- `--font-mono`：ID、耗时、参数摘要

当前默认 `Inter / system-ui`；`scifi` 皮肤 display 用 `IBM Plex Mono`。**中文必须保留系统字体回退**：`PingFang SC, Microsoft YaHei`，避免出现豆腐块或西文字体硬撑中文。

### Bot 页面字号阶梯（Layout 已按 compact 收紧，勿再叠加密集）

| 层级 | 字号 / 字重 | 用途 |
| --- | --- | --- |
| 面板标题 | 15px / 600 | `personal-agent-header h2`、workspace header |
| Bot 名称 | 14px / 600 | 列表项主文本 |
| 正文 / 输入 | 14px / 400 | 表单、prompt 输入 |
| 副信息 | 13px / 400 | 列表项 `small`、dispatch 状态 |
| 说明文字 | 12px / 400 | notice、setting 行的 `small` |
| 数字/参数 | `--font-mono` 12px | 耗时、token 数 |

**行高**：正文 1.5；列表项用 flex 垂直居中而非靠 line-height 撑高。中文段落行高可放宽到 1.6~1.7。

**Do / Don't**
- Do：字重靠 600/400 两级区分层级，不靠颜色深浅。
- Don't：不要全大写 + 大字号堆标题；不要超过 3 种字号出现在同一屏。

---

## 2. 布局（Layout）

### 整体结构（来自 Linear 的克制密度）
Bot 页面是**两层容器**：外层弹层 `PersonalAgentPanel`（设置/会话列表），内层 `PersonalAgentWorkspace`（侧栏 + 聊天 + 文件区）。

- 侧栏固定 `280px`（现有），聊天区 `flex: 1`，文件区 `min(320px, 35%)`。
- 间距只用 4 的倍数：4 / 8 / 12 / 16 / 24。现有 `padding: 16px 18px`、`gap: 6px` 略碎，建议统一到 4 的倍数（18→16，6→8）。
- 圆角沿用 token：`--radius-sm`(7) 用于小控件，`--radius-md`(12) 用于卡片/弹层，胶囊状用 `999px`（bot-pill 现为 24px，可接受）。

### 对齐与视觉节奏
- 左对齐统一：列表项图标 → 名称 → 副信息，图标flex-none，文本 `min-width:0` + `overflow-wrap:anywhere`（现有正确）。
- 分割线用 `--border-subtle` 1px，不要同时用阴影 + 边框表达同一层级。
- 主按钮（保存/新建）靠 `--accent` 实心；次按钮透明 + border。
- 留白哲学（Linear 核心）：宁可少放控件，也不要塞满。设置项用分组 legend 分隔，不要每项都画框。

### 响应式
- 移动端（<640px）：弹层贴底、圆角只留上方、触控目标 ≥44px（现有已符合）。
- 中屏（<899px）：侧栏变抽屉 + scrim（现有已符合）。
- 不要在小屏把三栏硬挤，优先隐藏文件区。

---

## 3. Agent 专属语义（本文件相对 Linear DESIGN.md 的核心增量）

> Linear 那份是营销官网规范，缺少 Agent 产品特有元素。优化 Bot 页面时，这些元素**不得退化成普通列表**。

- **Bot 状态**：用运行状态点 + 文案表达「空闲 / 思考中 / 调用工具中 / 等待审批 / 完成 / 失败」，颜色用 `--accent`（运行中）与 `--danger`（失败），不要静态 spinner。
- **派发通知**（dispatch notice）：显示目标 Bot 头像 + 状态，运行中 `--accent`，失败 `--danger`（现有 `data-status` 已符合）。
- **工具调用 / 执行轨迹**：每步折叠卡片，含工具名、参数摘要（mono）、耗时（mono）、状态、结果摘要；错误可重试。多步用时间线或 waterfall，主/子 Bot 用缩进层级。
- **审批**：action 卡片列出即将执行的操作与目标对象，approve/reject 分离，禁止后台静默执行。
- **上下文占用**：用 ring 或进度条显示 system prompt / 工具 / 历史 / 文件占比，配色只用 `--accent` 深浅，不引入彩虹色。
- **思考过程**：可折叠 reasoning 区，不与最终回答混排。
- **交付物**：artifact 链接卡片用 `--bg-surface` + `--border-subtle`，hover 抬升到 `--bg-elevated`（现有 deliverables 结构符合）。

---

## 4. 动效（Motion）

沿用 token：`--ease-out`(cubic-bezier(.16,1,.3,1))、`--duration-fast`(150ms)/`--duration-normal`(300ms)。
- 只动「有意义的变化」：状态切换、面板开合、选中态。
- 禁止装饰性持续动画。折叠/展开用 height 或 transform，不用 display 突变。
- 尊重 `prefers-reduced-motion`。

---

## 5. 验收清单（Agent 交付前逐条核对）

- [ ] 未引入任何硬编码颜色（grep `#[0-9a-fA-F]{3,}` 与 `rgba?(` 于改动 diff）。
- [ ] 新增中文文案在中文字体回退下正常显示。
- [ ] 在 pearl / noir / scifi 三套皮肤下分别检查对比度。
- [ ] 状态色只用于真实状态，强调色唯一。
- [ ] Agent 专属元素（状态、工具调用、审批、上下文）语义化，未退化成普通列表。
- [ ] 触控目标 ≥44px，键盘可达（focus-visible 用 `--focus-ring`）。
- [ ] 间距为 4 的倍数，层级靠字重而非颜色。

---

## 附：原始视觉参考

`linear.DESIGN.source.md` 为 Linear 官网的完整 DESIGN.md 分析（颜色/字体/布局/组件/Do's and Don'ts），供需要更细视觉参数时查阅。其具体 hex 值**不适用于本项目**（本项目用 token 适配多皮肤），只借鉴其"近黑冷静、单一强调色、高密度技术感、克制留白"的设计哲学。
