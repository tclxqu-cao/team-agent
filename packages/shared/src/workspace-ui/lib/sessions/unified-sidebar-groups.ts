export type SidebarContentFilter = "all" | "bot" | "group" | "session";
export const DEFAULT_SIDEBAR_SECTION_ORDER = ["session", "bot", "group"] as const;
export type SidebarSectionKind = typeof DEFAULT_SIDEBAR_SECTION_ORDER[number];

export const CONTENT_FILTER_LABELS: Record<SidebarContentFilter, string> = {
  all: "全部",
  bot: "Bot",
  group: "群聊",
  session: "会话",
};

export interface ContentFilterSection {
  kind: "bot" | "group" | "session";
  key: string;
  label: string;
  count: number;
  /** 新增入口挂在对应分组标题行右侧 */
  createLabel?: "新增 Bot" | "新增群聊" | "新增会话";
}

/**
 * 筛「全部」时按 会话 / Bot / 群聊 分组，会话在最上面。数量为 0 也保留标题，右侧 + 才能新增。
 * 筛单项时只保留对应分组。
 */
export function planContentFilterSections(input: {
  filter: SidebarContentFilter;
  botCount: number;
  groupCount: number;
  sessionCount: number;
}): ContentFilterSection[] {
  const sections: ContentFilterSection[] = [
    { kind: "session", key: "type:session", label: "会话", count: input.sessionCount, createLabel: "新增会话" },
    { kind: "bot", key: "type:bot", label: "Bot", count: input.botCount, createLabel: "新增 Bot" },
    { kind: "group", key: "type:group", label: "群聊", count: input.groupCount, createLabel: "新增群聊" },
  ];
  return sections.filter(section => input.filter === "all" || section.kind === input.filter);
}

export function normalizeSidebarSectionOrder(value: unknown): SidebarSectionKind[] | null {
  if (!Array.isArray(value) || value.length !== DEFAULT_SIDEBAR_SECTION_ORDER.length) return null;
  const allowed = new Set<string>(DEFAULT_SIDEBAR_SECTION_ORDER);
  if (value.some(item => typeof item !== "string" || !allowed.has(item))) return null;
  if (new Set(value).size !== value.length) return null;
  return [...value] as SidebarSectionKind[];
}

/** Keep the user's dragged order. Unknown kinds stay after the saved ones. */
export function orderContentFilterSections<T extends { kind: SidebarSectionKind }>(
  sections: readonly T[],
  order: readonly SidebarSectionKind[],
): T[] {
  const rank = new Map(order.map((kind, index) => [kind, index]));
  return [...sections].sort((left, right) => (rank.get(left.kind) ?? 99) - (rank.get(right.kind) ?? 99));
}

export function moveSectionOrder(
  order: readonly SidebarSectionKind[],
  source: SidebarSectionKind,
  target: SidebarSectionKind,
): SidebarSectionKind[] {
  if (source === target) return [...order];
  const from = order.indexOf(source);
  const to = order.indexOf(target);
  if (from < 0 || to < 0) return [...order];
  const next = [...order];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Pick the section whose box contains the pointer, including a small overshoot at the ends. */
export function sectionDropTarget(
  rows: readonly { id: string; top: number; bottom: number }[],
  y: number,
): string | undefined {
  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last || y < first.top - 24 || y > last.bottom + 24) return;
  return (rows.find(row => y < row.bottom) ?? last).id;
}

/** Pixel shifts that preview moving `source` into `target`'s slot. Layout boxes stay put, so hit testing does not flicker. */
export function sectionDragShift(
  rows: readonly { id: string; top: number; bottom: number }[],
  source: string,
  target: string,
): Record<string, number> {
  const from = rows.findIndex(row => row.id === source);
  const to = rows.findIndex(row => row.id === target);
  if (from < 0 || to < 0 || from === to) return {};
  const sourceRow = rows[from];
  const height = sourceRow.bottom - sourceRow.top;
  const shift: Record<string, number> = {};
  if (from < to) {
    for (let index = from + 1; index <= to; index += 1) shift[rows[index].id] = -height;
    shift[source] = rows[to].bottom - height - sourceRow.top;
  } else {
    for (let index = to; index < from; index += 1) shift[rows[index].id] = height;
    shift[source] = rows[to].top - sourceRow.top;
  }
  return shift;
}

export interface DatedItemBucket<T> {
  key: string;
  /** 无有效时间戳的行返回空标签，直接排在分组顶部，不强行归入某个日期 */
  label: string;
  items: T[];
}

/** 与 session-list-display 相同的本地日历边界（今天 / 昨天 / 更早）。 */
export function groupItemsByDate<T>(
  items: readonly T[],
  getUpdated: (item: T) => string | undefined,
  now = new Date(),
): DatedItemBucket<T>[] {
  if (!items.length) return [];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  const buckets = [
    { key: "undated", label: "", items: [] as T[] },
    { key: "today", label: "今天", items: [] as T[] },
    { key: "yesterday", label: "昨天", items: [] as T[] },
    { key: "earlier", label: "更早", items: [] as T[] },
  ];
  for (const item of items) {
    const raw = getUpdated(item);
    const ts = raw ? new Date(raw).getTime() : Number.NaN;
    const index = !Number.isFinite(ts) ? 0 : ts >= today ? 1 : ts >= yesterday ? 2 : 3;
    buckets[index].items.push(item);
  }
  return buckets.filter(bucket => bucket.items.length > 0);
}
