export type ConversationTabId = string | null;
export type ConversationSide = "left" | "right";

interface ConversationPane {
  id: ConversationTabId;
  side: ConversationSide;
}

export interface ConversationTabLayout {
  activeId: ConversationTabId;
  companion: ConversationPane | null;
}

function opposite(side: ConversationSide): ConversationSide {
  return side === "left" ? "right" : "left";
}

export function selectConversationTab(layout: ConversationTabLayout, id: ConversationTabId): ConversationTabLayout {
  if (id === layout.activeId) return layout;
  const companion = layout.companion?.id === id
    ? { id: layout.activeId, side: opposite(layout.companion.side) }
    : layout.companion;
  return { activeId: id, companion };
}

export function splitConversationTabs(
  layout: ConversationTabLayout, id: ConversationTabId, side: ConversationSide, neighbor?: ConversationTabId,
): ConversationTabLayout {
  const companion = layout.companion;
  const otherSide = opposite(side);
  if (id === layout.activeId) {
    const otherId = companion ? companion.id : neighbor;
    return otherId === undefined || otherId === id ? layout : { activeId: id, companion: { id: otherId, side: otherSide } };
  }
  const otherId = companion?.side === otherSide && companion.id !== id ? companion.id : layout.activeId;
  return { activeId: id, companion: { id: otherId, side: otherSide } };
}

export function closeConversationTab(layout: ConversationTabLayout, id: string): ConversationTabLayout {
  if (layout.activeId === id) return { activeId: layout.companion?.id ?? null, companion: null };
  if (layout.companion?.id === id) return { ...layout, companion: null };
  return layout;
}
