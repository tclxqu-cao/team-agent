import { useState, useMemo, useEffect, useRef } from "react";
import type { NativeSubagentActivity, RuntimeProgress, SessionToolResultRef } from "@agent/core";
import {
  fileChangeLineStats,
  fileChangeOperation,
  textLines,
  textLineStats,
  type FileLineStats,
  isArtifactLine,
} from "@agent/core/browser";
import {
  Check,
  BookOpen,
  ChevronRight,
  CircleX,
  FileText,
  Image as ImageIcon,
  ListTodo,
  LoaderCircle,
  Pencil,
  Search,
  Sparkles,
  SquareTerminal,
  UserRound,
  Wrench,
} from "lucide-react";
import { useScopedAgentStore as useAgentStore } from "../../stores/AgentStoreContext";
import { hasToolCallResult } from "../../lib/messages/tool-call-status";
import { canonicalToolName, toolActivityLabel, toolActivityPreview, toolFamily, toolPhrase, toolPreview } from "../../lib/messages/tool-call-presentation";
import RuntimeProgressRow from "../session-execution/RuntimeProgressRow";
import { resolveWebArtifactPath } from "../../../browser/artifact-links";
import { editLineStats, multiEditLineStats, patchActivityLabel, patchChanges, patchSummary, writeLineCount } from "../../lib/messages/file-tool-presentation";

export interface ToolCallData {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  resultRef?: SessionToolResultRef;
}

interface ToolCallProps {
  toolCall: ToolCallData;
  initiallyExpanded?: boolean;
  /** The activity row already owns the single disclosure above these details. */
  detailsOnly?: boolean;
  progress?: RuntimeProgress;
  nativeSubagent?: NativeSubagentActivity;
  onSelectSession?: (sessionId: string) => void;
  /** For write_file: content BEFORE the write (from a preceding read_file) — enables diff view */
  beforeContent?: string;
  workspacePath?: string | null;
  onOpenArtifact?: (path: string, line?: number) => void;
  onLoadResult?: (ref: SessionToolResultRef) => Promise<void>;
}

function isNativeSubagentTool(name: string): boolean {
  return name === "Agent" || name === "Task" || name === "Workflow";
}

// ── Status icon: spinner / checkmark / x-circle ──────────────────────────
function StatusIcon({ isDone, isError, color, size = 11 }: { isDone: boolean; isError?: boolean; color: string; size?: number }) {
  if (!isDone) {
    return <LoaderCircle size={size} color={color} strokeWidth={2.5} style={{ animation: "spin 1s linear infinite", flexShrink: 0 }} aria-hidden="true" />;
  }
  if (isError) {
    return <CircleX size={size} color={color} strokeWidth={2.5} aria-hidden="true" />;
  }
  return <Check size={size} color={color} strokeWidth={2.5} aria-hidden="true" />;
}

function ToolActionIcon({ name, color, size = 14 }: { name: string; color: string; size?: number }) {
  const canonical = canonicalToolName(name);
  if (canonical === "view_image") return <ImageIcon size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
  const family = toolFamily(name);
  if (family === "command") {
    return <SquareTerminal size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
  }
  if (family === "search") {
    return <Search size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
  }
  if (family === "file") {
    return canonical === "Read" || canonical === "read_file"
      ? <FileText size={size} color={color} strokeWidth={1.8} aria-hidden="true" />
      : <Pencil size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
  }
  if (name === "Skill") return <Sparkles size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
  if (name === "TodoWrite") return <ListTodo size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
  if (name === "Task" || name === "dispatch_agent" || name === "Agent") {
    return <UserRound size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
  }
  return <Wrench size={size} color={color} strokeWidth={1.8} aria-hidden="true" />;
}

// ── Shared card shell: left gutter bar + header button + expandable body ──
interface CardShellProps {
  visibilityRef?: React.Ref<HTMLDivElement>;
  statusColor: string;
  isDone: boolean;
  expanded: boolean;
  detailsOnly?: boolean;
  onToggle: () => void;
  header: React.ReactNode;
  children: React.ReactNode;
  maxBodyHeight?: number;
  primaryAction?: () => void;
  primaryActionLabel?: string;
  primaryActionTitle?: string;
}
function CardShell({ visibilityRef, statusColor, isDone, expanded, detailsOnly = false, onToggle, header, children, maxBodyHeight = 600, primaryAction, primaryActionLabel, primaryActionTitle }: CardShellProps) {
  const headerButton = (
    <button
      type="button"
      className="tool-call-shell__header"
      {...(primaryAction
        ? { onClick: primaryAction, "aria-label": primaryActionLabel, title: primaryActionTitle }
        : { onClick: onToggle, "aria-expanded": expanded })}
      style={{ flex: 1, border: "none", background: "var(--bg-deep)", cursor: "pointer", padding: "7px 10px 7px 9px", display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--font-body)", transition: "background 0.12s", textAlign: "left", minWidth: 0 }}
      onMouseEnter={e => (e.currentTarget.style.background = "var(--bg-elevated)")}
      onMouseLeave={e => (e.currentTarget.style.background = "var(--bg-deep)")}
    >
      {header}
      {!primaryAction && (
        <ChevronRight className="tool-call-shell__chevron" size={12} color="var(--text-muted)" strokeWidth={2.2} style={{ transition: "transform 0.25s var(--ease-out)", transform: expanded ? "rotate(90deg)" : "rotate(0deg)", flexShrink: 0 }} aria-hidden="true" />
      )}
    </button>
  );

  return (
    <div ref={visibilityRef} className="tool-call-shell" style={{ marginTop: 4, borderRadius: 9, border: "1px solid var(--border-subtle)", overflow: "hidden", background: "var(--bg-deepest)", fontSize: 12, minWidth: 0 }}>
      {!detailsOnly && <div className="tool-call-shell__row" style={{ display: "flex", alignItems: "stretch" }}>
        {/* Left status gutter */}
        <div className="tool-call-shell__status" style={{
          width: 3, flexShrink: 0,
          background: statusColor,
          animation: !isDone ? "statusBarPulse 1.8s ease-in-out infinite" : "none",
          borderRadius: "9px 0 0 0",
        }} />
        {headerButton}
        {primaryAction && (
          <button
            type="button"
            className="tool-call-shell__disclosure"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-label={expanded ? "收起工具详情" : "展开工具详情"}
            title={expanded ? "收起工具详情" : "展开工具详情"}
          >
            <ChevronRight className="tool-call-shell__chevron" size={12} strokeWidth={2.2} style={{ transition: "transform 0.25s var(--ease-out)", transform: expanded ? "rotate(90deg)" : "rotate(0deg)" }} aria-hidden="true" />
          </button>
        )}
      </div>}
      {/* Collapsed bodies stay unmounted so large historical tool output is parsed on demand. */}
      {(detailsOnly || expanded) && (
        <div className="tool-call-shell__body" style={{ overflow: "hidden", maxHeight: maxBodyHeight, opacity: 1, transition: "max-height 0.35s cubic-bezier(0.4,0,0.2,1), opacity 0.25s ease" }}>
          <div className="tool-call-shell__body-content" style={{ borderTop: detailsOnly ? 0 : "1px solid var(--border-subtle)", padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8, boxSizing: "border-box", maxWidth: "100%" }}>
            {children}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Tag pills ─────────────────────────────────────────────────────────────
function Tag({ label, color = "var(--text-muted)", bg = "var(--bg-surface)" }: { label: string; color?: string; bg?: string }) {
  return (
    <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 20, background: bg, color, fontWeight: 500, flexShrink: 0, whiteSpace: "nowrap" }}>
      {label}
    </span>
  );
}

function basename(p: string): string {
  return p.replace(/\\/g, "/").split("/").pop() ?? p;
}

function lineCount(s: string): number {
  return textLines(s).length;
}

function FileChangeStats({ stats, pending = false }: { stats: FileLineStats | null; pending?: boolean }) {
  if (!stats) return null;
  return (
    <span className="tool-call-line-stats" aria-label={`${pending ? "预计" : ""}新增 ${stats.added} 行，删除 ${stats.removed} 行`} style={{ display: "inline-flex", gap: 5, fontSize: 11, fontFamily: "var(--font-mono)", flexShrink: 0, whiteSpace: "nowrap" }}>
      {(stats.added > 0 || stats.removed === 0) && <span style={{ color: "var(--success)" }}>+{stats.added}</span>}
      {stats.removed > 0 && <span style={{ color: "var(--danger)" }}>−{stats.removed}</span>}
    </span>
  );
}

function useToolExpansion(
  toolCall: ToolCallData,
  onLoadResult?: (ref: SessionToolResultRef) => Promise<void>,
  initiallyExpanded = false,
) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [loadingResult, setLoadingResult] = useState(false);
  const resultPendingRef = useRef(false);
  const [resultError, setResultError] = useState<string | null>(null);
  const loadResult = async () => {
    if (!toolCall.resultRef || toolCall.result !== undefined || resultPendingRef.current || !onLoadResult) return;
    resultPendingRef.current = true;
    setLoadingResult(true);
    setResultError(null);
    try {
      await onLoadResult(toolCall.resultRef);
    } catch (error) {
      setResultError(error instanceof Error ? error.message : "工具结果加载失败");
    } finally {
      resultPendingRef.current = false;
      setLoadingResult(false);
    }
  };
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) void loadResult();
  };
  useEffect(() => {
    if (initiallyExpanded) void loadResult();
  }, [initiallyExpanded, toolCall.id]);
  return { expanded, setExpanded, toggle, loadingResult, resultError, loadResult };
}

function LazyToolResultState({
  toolCall,
  loading,
  error,
  retry,
}: {
  toolCall: ToolCallData;
  loading: boolean;
  error: string | null;
  retry: () => Promise<void>;
}) {
  if (!toolCall.resultRef || toolCall.result !== undefined) return null;
  if (error) {
    return (
      <button type="button" onClick={() => void retry()} className="ui-text-button">
        重新加载工具结果
      </button>
    );
  }
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--text-muted)", fontSize: 11 }}>
      <LoaderCircle size={11} strokeWidth={2.2} style={{ animation: loading ? "spin 1s linear infinite" : "none" }} aria-hidden="true" />
      {loading ? "正在加载工具结果" : `${toolCall.resultRef.byteSize.toLocaleString()} 字节，展开后加载`}
    </div>
  );
}

type DiffLine = { type: "added" | "removed" | "same"; text: string; lineNo: number };

function computeDiff(before: string, after: string): DiffLine[] {
  const bl = textLines(before);
  const al = textLines(after);
  if (bl.length * al.length > 200_000) {
    return al.map((text, i) => ({ type: "added" as const, text, lineNo: i + 1 }));
  }
  const m = bl.length, n = al.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = bl[i-1] === al[j-1] ? dp[i-1][j-1]+1 : Math.max(dp[i-1][j], dp[i][j-1]);
    }
  }
  const lcs: Array<[number,number]> = [];
  let i = m, j = n;
  while (i > 0 && j > 0) {
    if (bl[i-1] === al[j-1]) { lcs.unshift([i-1, j-1]); i--; j--; }
    else if (dp[i-1][j] >= dp[i][j-1]) i--;
    else j--;
  }
  const result: DiffLine[] = [];
  let bi = 0, ai = 0;
  for (const [bIdx, aIdx] of lcs) {
    while (bi < bIdx) { result.push({ type: "removed", text: bl[bi], lineNo: bi+1 }); bi++; }
    while (ai < aIdx) { result.push({ type: "added", text: al[ai], lineNo: ai+1 }); ai++; }
    result.push({ type: "same", text: bl[bi], lineNo: bi+1 });
    bi++; ai++;
  }
  while (bi < m) { result.push({ type: "removed", text: bl[bi], lineNo: bi+1 }); bi++; }
  while (ai < n) { result.push({ type: "added", text: al[ai], lineNo: ai+1 }); ai++; }
  return result;
}

function CodeBlock({ content, maxHeight = 320 }: { content: string; maxHeight?: number }) {
  const lines = content.split("\n");
  return (
    <div style={{ background:"var(--bg-surface)", border:"1px solid var(--border-subtle)", borderRadius:8, overflow:"auto", maxHeight, fontFamily:"var(--font-mono)", fontSize:11, lineHeight:1.65 }}>
      <table style={{ borderCollapse:"collapse", width:"100%", tableLayout:"fixed" }}>
        <colgroup><col style={{ width:40 }}/><col/></colgroup>
        <tbody>
          {lines.map((line, idx) => (
            <tr key={idx}>
              <td style={{ padding:"0 8px", color:"var(--text-muted)", textAlign:"right", userSelect:"none", borderRight:"1px solid var(--border-subtle)", background:"var(--bg-deep)", fontSize:10, minWidth:36 }}>{idx+1}</td>
              <td style={{ padding:"0 12px", color:"var(--text-secondary)", wordBreak:"break-all", whiteSpace:"pre-wrap" }}>{line||" "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DiffBlock({ diff, maxHeight = 360 }: { diff: DiffLine[]; maxHeight?: number }) {
  const changed = diff.filter(d => d.type !== "same");
  if (changed.length === 0) return <div style={{ fontSize:11, color:"var(--text-muted)", padding:"10px 12px", fontFamily:"var(--font-mono)" }}>内容未变化</div>;
  const changedIdxs = new Set(diff.map((d,i) => d.type!=="same"?i:-1).filter(i=>i>=0));
  const visible = new Set<number>();
  changedIdxs.forEach(ci => { for (let k=Math.max(0,ci-3);k<=Math.min(diff.length-1,ci+3);k++) visible.add(k); });
  const rows: Array<{diffLine:DiffLine;diffIdx:number}|"ellipsis"> = [];
  let last = -1;
  [...visible].sort((a,b)=>a-b).forEach(idx => {
    if (last>=0 && idx>last+1) rows.push("ellipsis");
    rows.push({diffLine:diff[idx],diffIdx:idx});
    last=idx;
  });
  return (
    <div style={{ background:"var(--bg-surface)", border:"1px solid var(--border-subtle)", borderRadius:8, overflow:"auto", maxHeight, fontFamily:"var(--font-mono)", fontSize:11, lineHeight:1.65 }}>
      <table style={{ borderCollapse:"collapse", width:"100%", tableLayout:"fixed" }}>
        <colgroup><col style={{ width:24 }}/><col style={{ width:36 }}/><col/></colgroup>
        <tbody>
          {rows.map((row,i) => {
            if (row==="ellipsis") return <tr key={`e${i}`}><td colSpan={3} style={{ padding:"2px 12px", color:"var(--text-muted)", fontSize:10, background:"var(--bg-deep)", textAlign:"center" }}>⋯</td></tr>;
            const {diffLine} = row;
            const bg = diffLine.type==="added"?"rgba(5,150,105,0.08)":diffLine.type==="removed"?"rgba(220,38,38,0.07)":"transparent";
            const prefix = diffLine.type==="added"?"+":diffLine.type==="removed"?"−":" ";
            const prefixColor = diffLine.type==="added"?"var(--success)":diffLine.type==="removed"?"var(--danger)":"transparent";
            const textColor = diffLine.type==="added"?"#059669":diffLine.type==="removed"?"var(--danger)":"var(--text-secondary)";
            return (
              <tr key={i} style={{ background:bg }}>
                <td style={{ padding:"0 4px", textAlign:"center", color:prefixColor, fontWeight:700, userSelect:"none" }}>{prefix}</td>
                <td style={{ padding:"0 6px", color:"var(--text-muted)", textAlign:"right", fontSize:10, borderRight:"1px solid var(--border-subtle)", userSelect:"none" }}>{diffLine.lineNo}</td>
                <td style={{ padding:"0 12px", color:textColor, wordBreak:"break-all", whiteSpace:"pre-wrap" }}>{diffLine.text||" "}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

type FileCardProps = Pick<ToolCallProps, "toolCall" | "beforeContent" | "onOpenArtifact" | "onLoadResult" | "initiallyExpanded" | "detailsOnly"> & { previewPath?: string };

function ToolFilePath({ path, previewPath, onOpenArtifact, line }: {
  path: string; previewPath?: string; onOpenArtifact?: ToolCallProps["onOpenArtifact"]; line?: number;
}) {
  const style = { fontSize: 10, color: "var(--text-muted)", fontFamily: "var(--font-mono)", overflowWrap: "anywhere" as const };
  return previewPath && onOpenArtifact
    ? <button type="button" className="ui-text-button" style={{ ...style, textAlign: "left" }}
        onClick={() => onOpenArtifact(previewPath, line)} aria-label={`预览文件 ${basename(previewPath)}${line ? `，第 ${line} 行` : ""}`}>{path}</button>
    : <div style={style}>{path}</div>;
}

function WriteFileCard({ toolCall, beforeContent, previewPath, onOpenArtifact, onLoadResult, initiallyExpanded, detailsOnly }: FileCardProps) {
  const expansion = useToolExpansion(toolCall, onLoadResult, initiallyExpanded);
  const { expanded } = expansion;
  const [tab, setTab] = useState<"content"|"diff">("content");
  const filePath = (toolCall.arguments.file_path as string)??"";
  const content = (toolCall.arguments.content as string)??"";
  const lines = writeLineCount(toolCall.arguments);
  const isError = toolCall.isError;
  const isDone = hasToolCallResult(toolCall);
  const statusColor = isDone ? (isError ? "var(--danger)" : "var(--success)") : "var(--accent)";
  const diff = useMemo(() => beforeContent !== undefined && !toolCall.arguments.__truncated ? computeDiff(beforeContent, content) : null, [beforeContent, content, toolCall.arguments.__truncated]);
  const diffStats = useMemo(() => beforeContent !== undefined && lines !== null ? textLineStats(beforeContent, content) : null, [beforeContent, content, lines]);
  const iconColor = isError ? "var(--danger)" : isDone ? "var(--text-muted)" : "var(--accent)";

  const header = (
    <>
      <span className="tool-call-shell__icon">
        <ToolActionIcon name={toolCall.name} color={iconColor} />
      </span>
      <span className="tool-call-shell__label">{beforeContent !== undefined ? "编辑" : "写入"}</span>
      <span className="tool-call-shell__preview" style={{ flex: 1 }} title={filePath}>
        {basename(filePath)}
      </span>
      {/* Meta */}
      {lines !== null && <Tag label={`${lines} 行`} color="var(--accent)" bg="var(--accent-dim)" />}
      {!isError && <FileChangeStats stats={diffStats} pending={!isDone} />}
      {(!isDone || isError) && (
        <span className="tool-call-shell__state" style={{ color: statusColor }}>
          <StatusIcon isDone={isDone} isError={isError} color={statusColor} />
          {isError && <span>错误</span>}
        </span>
      )}
    </>
  );

  return (
    <CardShell detailsOnly={detailsOnly} statusColor={statusColor} isDone={isDone} expanded={expanded} onToggle={expansion.toggle} header={header} primaryAction={previewPath && onOpenArtifact ? () => onOpenArtifact(previewPath) : undefined} primaryActionLabel={previewPath ? `预览文件 ${basename(previewPath)}` : undefined} primaryActionTitle={previewPath ? `预览 ${previewPath}` : undefined}>
      <LazyToolResultState toolCall={toolCall} loading={expansion.loadingResult} error={expansion.resultError} retry={expansion.loadResult} />
      <ToolFilePath path={filePath} previewPath={detailsOnly ? previewPath : undefined} onOpenArtifact={onOpenArtifact} />
      {diff && (
        <div style={{ display: "flex", gap: 3 }}>
          {(["content", "diff"] as const).map(t => (
            <button key={t} onClick={() => setTab(t)} style={{ padding: "2px 9px", borderRadius: 5, border: "none", cursor: "pointer", fontSize: 11, fontWeight: 500, background: tab === t ? "var(--accent-dim)" : "transparent", color: tab === t ? "var(--accent)" : "var(--text-muted)", transition: "background 0.12s" }}>
              {t === "content" ? "文件内容" : "变更行"}
            </button>
          ))}
        </div>
      )}
      {tab === "diff" && diff ? <DiffBlock diff={diff} /> : <CodeBlock content={content} />}
      {isError && toolCall.result && (
        <div style={{ fontSize: 11, color: "var(--danger)", fontFamily: "var(--font-mono)", padding: "8px 12px", background: "rgba(220,38,38,0.04)", border: "1px solid rgba(220,38,38,0.15)", borderLeft: "3px solid var(--danger)", borderRadius: 7 }}>{toolCall.result}</div>
      )}
    </CardShell>
  );
}

function ReadFileCard({ toolCall, previewPath, onOpenArtifact, onLoadResult, initiallyExpanded, detailsOnly }: FileCardProps) {
  const expansion = useToolExpansion(toolCall, onLoadResult, initiallyExpanded);
  const { expanded } = expansion;
  const filePath = (toolCall.arguments.file_path as string)??"";
  const startLine = toolCall.arguments.startLine as number|undefined;
  const endLine = toolCall.arguments.endLine as number|undefined;
  const offset = toolCall.arguments.offset as number|undefined;
  const limit = toolCall.arguments.limit as number|undefined;
  const previewLine = isArtifactLine(startLine) ? startLine : isArtifactLine(offset) ? offset : undefined;
  const resultContent = toolCall.result??"";
  const lines = lineCount(resultContent);
  const isError = toolCall.isError;
  const isDone = hasToolCallResult(toolCall);
  const statusColor = isDone ? (isError ? "var(--danger)" : "var(--success)") : "var(--accent)";
  const rangeLabel = startLine !== undefined
    ? `L${startLine}–${endLine ?? "?"}`
    : offset !== undefined
      ? `第${offset}行起${limit ? ` ×${limit}` : ""}`
      : null;
  const iconColor = isError ? "var(--danger)" : isDone ? "var(--text-muted)" : "var(--accent)";

  const header = (
    <>
      <span className="tool-call-shell__icon">
        <ToolActionIcon name={toolCall.name} color={iconColor} />
      </span>
      <span className="tool-call-shell__label">查阅</span>
      <span className="tool-call-shell__preview" style={{ flex: 1 }} title={filePath}>
        {basename(filePath)}
      </span>
      {rangeLabel && <Tag label={rangeLabel} color="var(--accent)" bg="var(--accent-dim)" />}
      {isDone && !isError && <Tag label={`${lines} 行`} color="var(--text-muted)" bg="var(--bg-surface)" />}
      {(!isDone || isError) && (
        <span className="tool-call-shell__state" style={{ color: statusColor }}>
          <StatusIcon isDone={isDone} isError={isError} color={statusColor} />
          {isError && <span>错误</span>}
        </span>
      )}
    </>
  );

  return (
    <CardShell detailsOnly={detailsOnly} statusColor={statusColor} isDone={isDone} expanded={expanded} onToggle={expansion.toggle} header={header} maxBodyHeight={480} primaryAction={previewPath && onOpenArtifact ? () => onOpenArtifact(previewPath, previewLine) : undefined} primaryActionLabel={previewPath ? `预览文件 ${basename(previewPath)}${previewLine ? `，第 ${previewLine} 行` : ""}` : undefined} primaryActionTitle={previewPath ? `预览 ${previewPath}` : undefined}>
      <LazyToolResultState toolCall={toolCall} loading={expansion.loadingResult} error={expansion.resultError} retry={expansion.loadResult} />
      <ToolFilePath path={filePath} previewPath={detailsOnly ? previewPath : undefined} onOpenArtifact={onOpenArtifact} line={previewLine} />
      {isDone && !isError
        ? <CodeBlock content={resultContent} />
        : isDone && isError && <div style={{ fontSize: 11, color: "var(--danger)", fontFamily: "var(--font-mono)", padding: "8px 12px", background: "rgba(220,38,38,0.04)", border: "1px solid rgba(220,38,38,0.15)", borderLeft: "3px solid var(--danger)", borderRadius: 7 }}>{resultContent}</div>
      }
    </CardShell>
  );
}

function StrReplaceCard({ toolCall, previewPath, onOpenArtifact, onLoadResult, initiallyExpanded, detailsOnly }: FileCardProps) {
  const expansion = useToolExpansion(toolCall, onLoadResult, initiallyExpanded);
  const { expanded } = expansion;
  const filePath = (toolCall.arguments.file_path as string)??"";
  const oldString = (toolCall.arguments.old_string as string)??"";
  const newString = (toolCall.arguments.new_string as string)??"";
  const isError = toolCall.isError;
  const isDone = hasToolCallResult(toolCall);
  const statusColor = isDone ? (isError ? "var(--danger)" : "var(--success)") : "var(--accent)";
  const iconColor = isError ? "var(--danger)" : isDone ? "var(--text-muted)" : "var(--accent)";
  const diff = useMemo(() => !toolCall.arguments.__truncated && typeof toolCall.arguments.old_string === "string" && typeof toolCall.arguments.new_string === "string" ? computeDiff(oldString, newString) : null, [oldString, newString, toolCall.arguments]);
  const diffStats = useMemo(() => editLineStats(toolCall.arguments), [toolCall.arguments]);

  const header = (
    <>
      <span className="tool-call-shell__icon">
        <ToolActionIcon name={toolCall.name} color={iconColor} />
      </span>
      <span className="tool-call-shell__label">编辑</span>
      <span className="tool-call-shell__preview" style={{ flex: 1 }} title={filePath}>
        {basename(filePath)}
      </span>
      {!isError && <FileChangeStats stats={diffStats} pending={!isDone} />}
      {(!isDone || isError) && (
        <span className="tool-call-shell__state" style={{ color: statusColor }}>
          <StatusIcon isDone={isDone} isError={isError} color={statusColor} />
          {isError && <span>错误</span>}
        </span>
      )}
    </>
  );

  return (
    <CardShell detailsOnly={detailsOnly} statusColor={statusColor} isDone={isDone} expanded={expanded} onToggle={expansion.toggle} header={header} maxBodyHeight={480} primaryAction={previewPath && onOpenArtifact ? () => onOpenArtifact(previewPath) : undefined} primaryActionLabel={previewPath ? `预览文件 ${basename(previewPath)}` : undefined} primaryActionTitle={previewPath ? `预览 ${previewPath}` : undefined}>
      <LazyToolResultState toolCall={toolCall} loading={expansion.loadingResult} error={expansion.resultError} retry={expansion.loadResult} />
      <ToolFilePath path={filePath} previewPath={detailsOnly ? previewPath : undefined} onOpenArtifact={onOpenArtifact} />
      {diff ? <DiffBlock diff={diff} /> : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <pre style={{ fontSize: 11, color: "var(--danger)", fontFamily: "var(--font-mono)", padding: "8px 10px", borderRadius: 6, background: "rgba(220,38,38,0.04)", border: "1px solid rgba(220,38,38,0.12)", borderLeft: "3px solid var(--danger)", margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{oldString}</pre>
          <pre style={{ fontSize: 11, color: "var(--success)", fontFamily: "var(--font-mono)", padding: "8px 10px", borderRadius: 6, background: "rgba(5,150,105,0.04)", border: "1px solid rgba(5,150,105,0.12)", borderLeft: "3px solid var(--success)", margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{newString}</pre>
        </div>
      )}
      {isError && toolCall.result && (
        <div style={{ fontSize: 11, color: "var(--danger)", fontFamily: "var(--font-mono)", padding: "8px 10px", background: "rgba(220,38,38,0.04)", border: "1px solid rgba(220,38,38,0.15)", borderLeft: "3px solid var(--danger)", borderRadius: 7 }}>{toolCall.result}</div>
      )}
    </CardShell>
  );
}

function CollapsiblePre({ label, content, error, maxPreviewLines = 8, maxPreviewHeight = 200, maxExpandedHeight = 2000 }: { label: string; content: string; error?: boolean; maxPreviewLines?: number; maxPreviewHeight?: number; maxExpandedHeight?: number }) {
  const [expanded, setExpanded] = useState(false);
  const lines = content.split("\n");
  const isLong = lines.length > maxPreviewLines;
  const displayed = isLong && !expanded
    ? lines.slice(0, maxPreviewLines).join("\n") + "\n..."
    : content;
  return (
    <div>
      <div style={{ fontSize: 10, color: "var(--text-muted)", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 5 }}>{label}</div>
      <pre style={{
        fontSize: 11, color: error ? "var(--danger)" : "var(--text-secondary)",
        whiteSpace: "pre-wrap", wordBreak: "break-all", fontFamily: "var(--font-mono)",
        padding: "9px 11px", borderRadius: 7, boxSizing: "border-box", maxWidth: "100%",
        background: error ? "rgba(220,38,38,0.04)" : "var(--bg-surface)",
        border: error
          ? "1px solid rgba(220,38,38,0.15)"
          : "1px solid var(--border-subtle)",
        borderLeft: error ? "3px solid var(--danger)" : "3px solid var(--success)",
        maxHeight: expanded ? maxExpandedHeight : maxPreviewHeight,
        overflow: "auto", margin: 0, lineHeight: 1.6,
      }}>
        {displayed}
      </pre>
      {isLong && (
        <button onClick={() => setExpanded(!expanded)} style={{ marginTop: 4, padding: "2px 10px", borderRadius: 5, border: "1px solid var(--border-subtle)", background: "var(--bg-deep)", color: "var(--text-muted)", fontSize: 10, cursor: "pointer", fontWeight: 500 }}>
          {expanded ? "收起" : `展开全部 (${lines.length} 行)`}
        </button>
      )}
    </div>
  );
}

function DispatchArgs({ arguments: args }: { arguments: Record<string, unknown> }) {
  const taskStr = (args.task as string) ?? "";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, padding: "6px 0" }}>
      <div style={{ display: "flex", gap: 8, fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-secondary)", flexWrap: "wrap" }}>
        <Tag label={`agent: ${args.agentName as string}`} color="var(--accent)" bg="var(--accent-dim)" />
        <Tag label={`sid: ${(args.subSessionId as string)?.slice(0, 8)}…`} color="var(--text-muted)" bg="var(--bg-surface)" />
      </div>
      {taskStr && (
        <CollapsiblePre label="任务" content={taskStr} error={false} maxPreviewLines={3} maxPreviewHeight={80} maxExpandedHeight={2000} />
      )}
    </div>
  );
}

function ArgumentsBlock({ raw }: { raw: string }) {
  const [expanded, setExpanded] = useState(false);
  // Strip runtime-only ephemeral fields that are displayed separately
  let clean: string;
  try {
    const obj = JSON.parse(raw);
    delete obj.subAgentProgress;
    delete obj.subAgentStatus;
    delete obj.subAgentDetail;
    clean = JSON.stringify(obj, null, 2);
  } catch {
    clean = raw;
  }
  const LINES_THRESHOLD = 8;
  const lines = clean.split("\n");
  const isLong = lines.length > LINES_THRESHOLD;
  const displayed = isLong && !expanded
    ? lines.slice(0, LINES_THRESHOLD).join("\n") + "\n..."
    : clean;
  return (
    <div>
      <div style={{ fontSize: 10, color: "var(--text-muted)", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 5 }}>参数</div>
      <pre style={{ fontSize: 11, color: "var(--text-secondary)", whiteSpace: "pre-wrap", wordBreak: "break-all", fontFamily: "var(--font-mono)", padding: "9px 11px", borderRadius: 7, background: "var(--bg-surface)", border: "1px solid var(--border-subtle)", maxHeight: expanded ? 2000 : 200, overflow: "auto", margin: 0, lineHeight: 1.6, boxSizing: "border-box", maxWidth: "100%" }}>
        {displayed}
      </pre>
      {isLong && (
        <button onClick={() => setExpanded(!expanded)} style={{ marginTop: 4, padding: "2px 10px", borderRadius: 5, border: "1px solid var(--border-subtle)", background: "var(--bg-deep)", color: "var(--text-muted)", fontSize: 10, cursor: "pointer", fontWeight: 500 }}>
          {expanded ? "收起" : `展开全部 (${lines.length} 行)`}
        </button>
      )}
    </div>
  );
}

function NativeAgentActivity({ activity, workspacePath, onOpenArtifact }: { activity: NativeSubagentActivity; workspacePath?: string | null; onOpenArtifact?: (path: string) => void }) {
  const toolResults = new Map(activity.messages.flatMap((message) => (
    message.role === "tool" && message.toolCallId
      ? [[message.toolCallId, { content: message.content, isError: message.isError || message.name === "error" }] as const]
      : []
  )));
  return (
    <div className="native-subagent-activity">
      <div className="native-subagent-activity__meta">
        {activity.elapsedSeconds !== undefined && <span>{activity.elapsedSeconds} 秒</span>}
        {activity.toolUses !== undefined && <span>{activity.toolUses} 次工具调用</span>}
        {activity.lastToolName && <span>正在使用 {activity.lastToolName}</span>}
      </div>
      {activity.messages.map((message, messageIndex) => (
        <div key={`${message.role}-${messageIndex}`} className="native-subagent-activity__entry">
          {message.role === "assistant" && message.content && (
            <pre className="native-subagent-activity__text">{message.content}</pre>
          )}
          {message.role === "assistant" && message.toolCalls?.map((toolCall) => {
            const result = toolResults.get(toolCall.id);
            return (
              <div key={toolCall.id} className="native-subagent-activity__tool">
                <ToolCallCard
                  toolCall={{
                    ...toolCall,
                    ...(result ? { result: result.content, isError: result.isError } : {}),
                  }}
                  workspacePath={workspacePath}
                  onOpenArtifact={onOpenArtifact}
                />
                {result && (
                  <pre className={`native-subagent-activity__tool-result${result.isError ? " native-subagent-activity__tool-result--error" : ""}`}>
                    {result.content}
                  </pre>
                )}
              </div>
            );
          })}
          {message.role === "tool" && message.toolCallId && !activity.messages.some(
            (candidate) => candidate.toolCalls?.some((toolCall) => toolCall.id === message.toolCallId),
          ) && (
            <CollapsiblePre label="工具结果" content={message.content} error={message.isError || message.name === "error"} maxPreviewHeight={180} />
          )}
        </div>
      ))}
      {activity.summary && (
        <CollapsiblePre
          label={activity.status === "failed" ? "错误信息" : "执行摘要"}
          content={activity.summary}
          error={activity.status === "failed"}
          maxPreviewHeight={180}
        />
      )}
      {activity.status === "running" && activity.messages.length === 0 && !activity.summary && (
        <div className="native-subagent-activity__waiting">
          <StatusIcon isDone={false} color="var(--accent)" size={10} />
          子 agent 正在工作
        </div>
      )}
    </div>
  );
}

function GenericToolCard({ toolCall, onSelectSession, nativeSubagent, previewPaths, workspacePath, onOpenArtifact, onLoadResult, initiallyExpanded, detailsOnly }: ToolCallProps & { previewPaths: string[] }) {
  const runningSessionId = useAgentStore(s => s.runningSessionId);
  const expansion = useToolExpansion(toolCall, onLoadResult, initiallyExpanded ?? Boolean(nativeSubagent));
  const { expanded, setExpanded } = expansion;
  const isNativeAgent = isNativeSubagentTool(toolCall.name) && Boolean(nativeSubagent);
  const isDispatch = toolCall.name === "dispatch_agent" && !isNativeAgent;
  const subSessionId = toolCall.arguments.subSessionId;
  const subAgentStatus = toolCall.arguments.subAgentStatus as "completed"|"failed"|undefined;
  const subAgentDetail = toolCall.arguments.subAgentDetail as string|undefined;
  const subAgentProgress = toolCall.arguments.subAgentProgress as string|undefined;
  const hasResult = hasToolCallResult(toolCall);

  useEffect(() => {
    if (isDispatch && !subAgentStatus && subAgentProgress) setExpanded(true);
    if (isNativeAgent && (nativeSubagent!.messages.length > 0 || nativeSubagent!.summary)) setExpanded(true);
  }, [isDispatch, isNativeAgent, nativeSubagent, subAgentStatus, subAgentProgress]);

  const isError = isDispatch
    ? subAgentStatus === "failed"
    : isNativeAgent
      ? nativeSubagent!.status === "failed"
      : toolCall.isError;
  const isDone = isDispatch
    ? (!!subAgentStatus || (hasResult && !runningSessionId))
    : isNativeAgent
      ? nativeSubagent!.status !== "running"
      : hasResult;
  const statusColor = isDone ? (isError ? "var(--danger)" : "var(--success)") : "var(--accent)";
  const iconColor = isError ? "var(--danger)" : isDone ? "var(--text-muted)" : "var(--accent)";
  const phrase = isDispatch || isNativeAgent ? null : toolPhrase(toolCall.name);
  const statusLabel = isError
    ? "错误"
    : phrase
      ? ""
      : isNativeAgent
        ? nativeSubagent!.status === "stopped" ? "已停止" : isDone ? "已完成" : "运行中"
      : isDispatch
        ? (subAgentStatus === "failed" ? "失败" : isDone ? "已完成" : "运行中")
        : (isDone ? "完成" : "执行中");

  const previewLabel = isNativeAgent
    ? nativeSubagent!.description
    : isDispatch
    ? (() => {
        const t = (toolCall.arguments.task as string) ?? "";
        const first = t.split("\n")[0];
        return first.length > 80 ? first.slice(0, 80) + "…" : first;
      })()
    : toolPreview(toolCall.name, toolCall.arguments);

  const fileSummary = useMemo(() => toolCall.name === "apply_patch" ? patchSummary(toolCall.arguments, toolCall.result) : null, [toolCall.name, toolCall.arguments, toolCall.result]);
  const fileChanges = useMemo(() => toolCall.name === "apply_patch" ? patchChanges(toolCall.arguments, toolCall.result) : [], [toolCall.name, toolCall.arguments, toolCall.result]);
  const visibilityRef = useRef<HTMLDivElement>(null);
  const needsLegacyPatchStats = toolCall.name === "apply_patch" && !fileSummary?.lineStats
    && Boolean(toolCall.resultRef && toolCall.result === undefined && onLoadResult)
    && !isError && !expansion.loadingResult && !expansion.resultError;
  useEffect(() => {
    if (!needsLegacyPatchStats || !visibilityRef.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        void expansion.loadResult();
      }
    });
    observer.observe(visibilityRef.current);
    return () => observer.disconnect();
  }, [needsLegacyPatchStats, toolCall.id, toolCall.resultRef, onLoadResult]);
  const fileStats = toolCall.name === "apply_patch" ? fileSummary?.lineStats ?? null
    : toolCall.name === "MultiEdit" ? multiEditLineStats(toolCall.arguments) : null;
  const toolLabel = isNativeAgent
    ? `@${nativeSubagent!.agentName ?? "agent"}`
    : isDispatch
      ? `@${(toolCall.arguments.agentName as string) ?? "agent"}`
      : toolCall.name === "apply_patch" ? patchActivityLabel(fileSummary)
      : toolActivityLabel(toolCall.name) ?? toolCall.name;

  const family = toolFamily(toolCall.name);
  const showStatus = !isDone || Boolean(isError) || Boolean(statusLabel);

  const header = (
    <>
      <span className="tool-call-shell__icon">
        <ToolActionIcon name={toolCall.name} color={iconColor} />
      </span>
      <span
        className="tool-call-shell__label"
        title={phrase ? toolCall.name : undefined}
        style={{ fontFamily: phrase ? "var(--font-body)" : "var(--font-mono)", fontSize: 11.5, color: "var(--text-primary)", fontWeight: 600, flexShrink: 0 }}
      >
        {toolLabel}
      </span>
      {previewLabel && (
        <span className="tool-call-shell__preview" style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-muted)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {previewLabel}
        </span>
      )}
      {!previewLabel && <span style={{ flex: 1 }} />}
      {!isError && <FileChangeStats stats={fileStats} pending={!isDone} />}
      {toolCall.name === "apply_patch" && !fileStats && expansion.loadingResult && <span style={{ fontSize: 10, color: "var(--text-muted)", flexShrink: 0 }}>行数加载中</span>}
      {showStatus && (
        <span className="tool-call-shell__state" style={{ color: statusColor }}>
          <StatusIcon isDone={isDone} isError={!!isError} color={statusColor} />
          {statusLabel && <span>{statusLabel}</span>}
        </span>
      )}
    </>
  );

  return (
    <CardShell detailsOnly={detailsOnly} visibilityRef={visibilityRef} statusColor={statusColor} isDone={isDone} expanded={expanded} onToggle={expansion.toggle} header={header} maxBodyHeight={800} primaryAction={previewPaths.length === 1 && onOpenArtifact ? () => onOpenArtifact(previewPaths[0]) : undefined} primaryActionLabel={previewPaths.length === 1 ? `预览文件 ${basename(previewPaths[0])}` : undefined} primaryActionTitle={previewPaths.length === 1 ? `预览 ${previewPaths[0]}` : undefined}>
      <LazyToolResultState toolCall={toolCall} loading={expansion.loadingResult} error={expansion.resultError} retry={expansion.loadResult} />
      {(previewPaths.length > 1 || (detailsOnly && previewPaths.length === 1)) && (
        <div className="tool-call-file-list" aria-label="改动文件">
          {previewPaths.map((previewPath) => (
            <button
              key={previewPath}
              type="button"
              onClick={() => onOpenArtifact?.(previewPath)}
              aria-label={`预览文件 ${basename(previewPath)}`}
              title={`预览 ${previewPath}`}
            >
              <FileText size={12} strokeWidth={1.8} aria-hidden="true" />
              <span style={{ flex: 1 }}>{basename(previewPath)}</span>
              {(() => {
                const change = fileChanges.find((entry) => resolveWebArtifactPath(String(entry.path ?? ""), workspacePath) === previewPath);
                if (!change) return null;
                const operation = fileChangeOperation(change);
                return <><span>{operation === "add" ? "写入" : operation === "delete" ? "删除" : "编辑"}</span>{!isError && <FileChangeStats stats={fileChangeLineStats(change)} pending={!isDone} />}</>;
              })()}
            </button>
          ))}
        </div>
      )}
      {/* Arguments */}
      {isNativeAgent ? (
        <NativeAgentActivity activity={nativeSubagent!} workspacePath={workspacePath} onOpenArtifact={onOpenArtifact} />
      ) : isDispatch ? (
        <DispatchArgs arguments={toolCall.arguments} />
      ) : family === "command" && typeof toolCall.arguments.command === "string" ? (
        <>
          {typeof toolCall.arguments.cwd === "string" && toolCall.arguments.cwd && (
            <div style={{ fontSize: 10, color: "var(--text-muted)", fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>工作目录 {toolCall.arguments.cwd}</div>
          )}
          <CollapsiblePre label="命令" content={toolCall.arguments.command} maxPreviewLines={6} maxPreviewHeight={160} />
        </>
      ) : (
        <ArgumentsBlock raw={JSON.stringify(toolCall.arguments, null, 2)} />
      )}
      {/* Generic result */}
      {toolCall.result && !isDispatch && !isNativeAgent && (
        <CollapsiblePre label={toolCall.isError ? "错误信息" : "返回结果"} content={toolCall.result} error={toolCall.isError} maxPreviewHeight={240} />
      )}
      {/* Dispatch: summary / progress */}
      {isDispatch && subAgentStatus && subAgentDetail && (
        <CollapsiblePre label={subAgentStatus === "failed" ? "错误信息" : "执行摘要"} content={subAgentDetail} error={subAgentStatus === "failed"} maxPreviewHeight={180} />
      )}
      {isDispatch && !subAgentStatus && subAgentProgress && (!!runningSessionId || !hasResult) && (
        <div>
          <div style={{ fontSize: 10, color: "var(--text-muted)", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 5 }}>实时输出</div>
          <pre style={{ fontSize: 11, color: "var(--text-secondary)", whiteSpace: "pre-wrap", wordBreak: "break-all", fontFamily: "var(--font-mono)", padding: "9px 11px", borderRadius: 7, background: "var(--bg-surface)", border: "1px solid var(--border-subtle)", borderLeft: "3px solid var(--accent)", maxHeight: 240, overflow: "auto", margin: 0, lineHeight: 1.6, boxSizing: "border-box", maxWidth: "100%" }}>
            {subAgentProgress}<span style={{ display: "inline-block", width: "0.5em", height: "1em", background: "var(--accent)", verticalAlign: "text-bottom", animation: "blink 1s step-end infinite" }}>&#8203;</span>
          </pre>
        </div>
      )}
      {isDispatch && !subAgentStatus && !subAgentProgress && !!runningSessionId && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 0", fontSize: 11, color: "var(--text-muted)", fontStyle: "italic" }}>
          {[0, 1, 2].map((i) => (
            <span key={i} style={{
              width: 5, height: 5, borderRadius: "50%",
              background: "var(--accent)",
              display: "inline-block",
              animation: "wave 1.1s ease-in-out infinite",
              animationDelay: `${i * 0.16}s`,
            }} />
          ))}
          等待子 agent 响应...
        </div>
      )}
      {isDispatch && typeof subSessionId === "string" && subSessionId && onSelectSession && (
        <button onClick={() => onSelectSession(subSessionId)} style={{ alignSelf: "flex-start", padding: "4px 10px", borderRadius: 6, border: "1px solid var(--border-default)", background: "var(--accent-dim)", color: "var(--accent)", fontSize: 11, fontWeight: 500, cursor: "pointer", display: "flex", alignItems: "center", gap: 5, transition: "background 0.15s" }} onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.background = "var(--accent)"; (e.currentTarget as HTMLButtonElement).style.color = "white"; }} onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.background = "var(--accent-dim)"; (e.currentTarget as HTMLButtonElement).style.color = "var(--accent)"; }}>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 2a5 5 0 1 0 0 10A5 5 0 0 0 12 2z"/><path d="M12 12c-5.33 0-8 2.67-8 4v2h16v-2c0-1.33-2.67-4-8-4z"/></svg>
          查看子会话
        </button>
      )}
    </CardShell>
  );
}

export interface ToolCallGroupItem {
  toolCall: ToolCallData;
  beforeContent?: string;
  progress?: RuntimeProgress;
  nativeSubagent?: NativeSubagentActivity;
}

export function ToolCallActivity(props: ToolCallProps) {
  const [expanded, setExpanded] = useState(props.initiallyExpanded ?? false);
  const { toolCall } = props;
  const preview = toolActivityPreview(toolCall.name, toolCall.arguments);
  const nativeSubagent = isNativeSubagentTool(toolCall.name) ? props.nativeSubagent : undefined;
  const isDone = nativeSubagent ? nativeSubagent.status !== "running" : hasToolCallResult(toolCall);
  const isError = nativeSubagent ? nativeSubagent.status === "failed" : toolCall.isError;
  const color = isError ? "var(--danger)" : "currentColor";
  const imagePath = canonicalToolName(toolCall.name) === "view_image" && isDone && !isError && props.onOpenArtifact
    ? resolveToolPreviewPaths(toolCall, props.workspacePath)[0] : undefined;
  return (
    <div className="tool-call-activity">
      <button type="button" className="tool-call-activity__summary"
        aria-expanded={imagePath ? undefined : expanded} aria-busy={!isDone || undefined}
        aria-label={imagePath ? `查看图片 ${basename(imagePath)}` : `${preview}，${expanded ? "收起" : "展开"}工具详情`} title={imagePath ?? preview}
        onClick={() => imagePath ? props.onOpenArtifact?.(imagePath) : setExpanded((value) => !value)}>
        <ToolActionIcon name={toolCall.name} color={color} size={13} />
        <span className="tool-call-activity__preview">{preview}</span>
        {(!isDone || isError) && <StatusIcon isDone={isDone} isError={isError} color={color} />}
      </button>
      {expanded && <div className="tool-call-activity__details"><ToolCallCard {...props} detailsOnly initiallyExpanded /></div>}
    </div>
  );
}

export function ToolCallGroup({ items, variant = "default", onSelectSession, workspacePath, onOpenArtifact, onLoadResult }: { items: ToolCallGroupItem[]; variant?: "default" | "activity"; onSelectSession?: (id: string) => void; workspacePath?: string | null; onOpenArtifact?: ToolCallProps["onOpenArtifact"]; onLoadResult?: (ref: SessionToolResultRef) => Promise<void> }) {
  const [expanded, setExpanded] = useState(false);
  const first = items[0]?.toolCall;
  const phrase = first ? toolPhrase(first.name) : null;
  const activity = variant === "activity";
  if (!first || (!activity && (!phrase || items.length < 2))) return null;

  const isDone = items.every(({ toolCall }) => hasToolCallResult(toolCall));
  const errorCount = items.filter(({ toolCall }) => toolCall.isError).length;
  const statusColor = errorCount > 0 ? "var(--danger)" : activity ? "currentColor" : isDone ? "var(--text-muted)" : "var(--accent)";
  const actionLabel = activity
    ? canonicalToolName(first.name) === "view_image" ? `已查看 ${items.length} 张图像` : phrase?.done ?? "调用了工具"
    : toolActivityLabel(first.name) ?? phrase?.done ?? first.name;
  const disclosureLabel = `${actionLabel}，${items.length} 项，${expanded ? "收起" : "展开"}`;
  const isReadActivity = activity && toolPhrase(first.name)?.done === "读取了文件";

  return (
    <div className="tool-call-group" data-presentation={variant}>
      <button
        type="button"
        className="tool-call-group__summary"
        aria-expanded={expanded}
        aria-label={disclosureLabel}
        aria-busy={!isDone || undefined}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="tool-call-group__icon" aria-hidden="true">
          {isReadActivity
            ? <BookOpen size={14} color={statusColor} strokeWidth={1.6} />
            : <ToolActionIcon name={first.name} color={statusColor} />}
        </span>
        <span className="tool-call-group__label">{actionLabel}</span>
        {!activity && <span className="tool-call-group__count">{items.length} 项</span>}
        {!activity && <span className="tool-call-group__spacer" />}
        {errorCount > 0 && <span className="tool-call-group__error">{errorCount} 项失败</span>}
        {!isDone && <StatusIcon isDone={false} color={statusColor} size={11} />}
        <ChevronRight className="tool-call-group__chevron" size={13} strokeWidth={2.2} aria-hidden="true" />
      </button>
      {expanded && (
        <div className="tool-call-group__items">
          {items.map(({ toolCall, beforeContent, progress, nativeSubagent }) => (
            activity ? <ToolCallActivity
              key={toolCall.id} toolCall={toolCall} beforeContent={beforeContent}
              progress={progress} nativeSubagent={nativeSubagent} onSelectSession={onSelectSession}
              workspacePath={workspacePath} onOpenArtifact={onOpenArtifact} onLoadResult={onLoadResult}
            /> : <ToolCallCard
              key={toolCall.id}
              toolCall={toolCall}
              beforeContent={beforeContent}
              progress={progress}
              nativeSubagent={nativeSubagent}
              onSelectSession={onSelectSession}
              workspacePath={workspacePath}
              onOpenArtifact={onOpenArtifact}
              onLoadResult={onLoadResult}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function resolveToolPreviewPaths(toolCall: ToolCallData, workspacePath?: string | null): string[] {
  if (toolFamily(toolCall.name) !== "file" && canonicalToolName(toolCall.name) !== "view_image") return [];
  const rawPaths = toolCall.name === "apply_patch"
    ? patchChanges(toolCall.arguments, toolCall.result).map((change) => change.path)
    : [toolCall.arguments.file_path ?? toolCall.arguments.filePath ?? toolCall.arguments.path ?? toolCall.arguments.notebook_path];
  return [...new Set(rawPaths
    .filter((value): value is string => typeof value === "string")
    .map((value) => resolveWebArtifactPath(value, workspacePath))
    .filter((value): value is string => Boolean(value)))];
}

export default function ToolCallCard({ toolCall, onSelectSession, beforeContent, progress, nativeSubagent, workspacePath, onOpenArtifact, onLoadResult, initiallyExpanded: requestedExpanded, detailsOnly }: ToolCallProps) {
  const initiallyExpanded = detailsOnly || requestedExpanded;
  const previewPaths = onOpenArtifact ? resolveToolPreviewPaths(toolCall, workspacePath) : [];
  const card = toolCall.name === "write_file" || toolCall.name === "Write"
    ? <WriteFileCard detailsOnly={detailsOnly} toolCall={toolCall} beforeContent={beforeContent} previewPath={previewPaths[0]} onOpenArtifact={onOpenArtifact} onLoadResult={onLoadResult} initiallyExpanded={initiallyExpanded} />
    : toolCall.name === "read_file"
      ? <ReadFileCard detailsOnly={detailsOnly} toolCall={toolCall} previewPath={previewPaths[0]} onOpenArtifact={onOpenArtifact} onLoadResult={onLoadResult} initiallyExpanded={initiallyExpanded} />
      : toolCall.name === "str_replace" || toolCall.name === "Edit"
        ? <StrReplaceCard detailsOnly={detailsOnly} toolCall={toolCall} previewPath={previewPaths[0]} onOpenArtifact={onOpenArtifact} onLoadResult={onLoadResult} initiallyExpanded={initiallyExpanded} />
        : <GenericToolCard detailsOnly={detailsOnly} toolCall={toolCall} onSelectSession={onSelectSession} nativeSubagent={nativeSubagent} previewPaths={previewPaths} workspacePath={workspacePath} onOpenArtifact={onOpenArtifact} onLoadResult={onLoadResult} initiallyExpanded={initiallyExpanded} />;
  return (
    <div className="tool-call-with-progress">
      {card}
      {progress && <RuntimeProgressRow progress={progress} compact />}
    </div>
  );
}
