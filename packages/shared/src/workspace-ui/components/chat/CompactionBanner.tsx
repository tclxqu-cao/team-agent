import { ArrowUpRight, ChevronDown, Repeat } from "lucide-react";
import { isUsableCompactionSummary } from "@agent/core/browser";
import type { SessionQueryIndexEntry } from "../../../contracts/agent-api";

interface CompactionBannerProps {
  summary?: string;
  sourceOrdinals?: number[];
  entries?: SessionQueryIndexEntry[];
  onSelect?: (entry: SessionQueryIndexEntry) => void;
}

export default function CompactionBanner(props: CompactionBannerProps) {
  const { summary } = props;
  const label = <span className="compaction-banner__label">
    <Repeat size={12} aria-hidden="true" />上下文已压缩
    {summary !== undefined && <ChevronDown size={12} aria-hidden="true" />}
  </span>;
  if (summary === undefined) return <div className="compaction-banner__line">{label}</div>;

  return (
    <details className="compaction-banner">
      <summary className="compaction-banner__line">{label}</summary>
      <CompactionDetails {...props} summary={summary} />
    </details>
  );
}

export function CompactionDetails({ summary, sourceOrdinals, entries, onSelect }: CompactionBannerProps & { summary: string }) {
  // Older checkpoints have no references. The first request is still addressable in the same chat.
  const sources = entries?.filter(entry => (sourceOrdinals ?? [1]).includes(entry.ordinal)) ?? [];
  return <div className="compaction-banner__panel">
    <div className="compaction-banner__summary">
      {isUsableCompactionSummary(summary) ? summary : "这次摘要不可用，原始消息仍保留在会话中。"}
    </div>
    {sources.length > 0 && onSelect && <nav aria-label="原始消息">
      <strong>查看原文</strong>
      {sources.map(entry => <button type="button" key={entry.messageId} onClick={() => onSelect(entry)}>
        <span>Q{entry.ordinal}</span><span>{entry.preview}</span><ArrowUpRight size={14} aria-hidden="true" />
      </button>)}
    </nav>}
  </div>;
}
