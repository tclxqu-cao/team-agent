import type { CatalogSession } from "@agent/core/browser";
import type { SessionTreeNode } from "./session-tree";

const dateGroups = ["今天", "昨天", "更早"] as const;
type DateGroup = typeof dateGroups[number];
const pad = (value: number) => String(value).padStart(2, "0");

// Use local calendar boundaries, including 23/25-hour days.
export function sessionCalendar(now: Date) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  function group(date: Date): DateGroup {
    return date >= today ? "今天" : date >= yesterday ? "昨天" : "更早";
  }
  return {
    groupRows(rows: SessionTreeNode<CatalogSession>[]) {
      const buckets = new Map(dateGroups.map(label => [label, [] as typeof rows]));
      for (const row of rows) buckets.get(group(new Date(row.session.updated)))!.push(row);
      return [...buckets].filter(([, items]) => items.length);
    },
    time(updated: string, grouped: boolean) {
      const date = new Date(updated);
      if (!Number.isFinite(date.getTime())) return "";
      const label = group(date);
      if (label === "更早") {
        const year = date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}/`;
        return `${year}${date.getMonth() + 1}/${date.getDate()}`;
      }
      return `${label === "昨天" && !grouped ? "昨天 " : ""}${pad(date.getHours())}:${pad(date.getMinutes())}`;
    },
  };
}
