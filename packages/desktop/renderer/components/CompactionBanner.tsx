import { Repeat } from "lucide-react";

export default function CompactionBanner() {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "20px 0" }}>
      <div style={{ flex: 1, height: 1, background: "var(--border-subtle)" }} />
      <div style={{
        display: "flex", alignItems: "center", gap: 6, padding: "4px 12px", borderRadius: 20,
        border: "1px solid var(--border-subtle)", background: "var(--bg-deep)",
        color: "var(--text-muted)", fontSize: 11, cursor: "default", userSelect: "none",
      }}>
        <Repeat size={12} aria-hidden="true" />
        上下文已压缩
      </div>
      <div style={{ flex: 1, height: 1, background: "var(--border-subtle)" }} />
    </div>
  );
}
