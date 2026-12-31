import { formatJsonCode } from "../../lib/messages/json-format";
import { useEffect, useState } from "react";
import { Check, Copy, FileText, ListTree } from "lucide-react";
import MessageLink from "./MessageLink";
import MessageArtifactLink from "./MessageArtifactLink";
import { resolveWebArtifactPath } from "../../../browser/artifact-links";
import MessageMedia from "./MessageMedia";
import { messageMediaKind } from "../../lib/messages/message-media";
import { renderAssistantMarkdown } from "./AssistantMarkdown";
import { type AnnotationScope } from "../../lib/messages/codex-annotations";
import MermaidBlock from "./MermaidBlock";
import { copyTextToClipboard } from "../../../browser/clipboard";
import { extractMemoryCitations } from "../../lib/messages/memory-citations";
import { normalizeMessageLinks, parseRichInlineTokens } from "../../lib/messages/markdown-links";

function renderEmphasis(text: string, keyPrefix: string): React.ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g);
  return tokens.map((token, index) => {
    const key = `${keyPrefix}-${index}`;
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      return <strong key={key} style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{token.slice(2, -2)}</strong>;
    }
    if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      return <em key={key}>{token.slice(1, -1)}</em>;
    }
    return <span key={key}>{token}</span>;
  });
}

function renderInlineLabel(text: string, keyPrefix: string): React.ReactNode {
  const codeParts = text.split(/(`[^`\n]+`)/g);
  return codeParts.map((part, index) => {
    if (index % 2 === 1) {
      return (
        <code key={`${keyPrefix}-${index}`} style={{ fontFamily: 'var(--font-mono)', fontSize: '0.84em', background: 'var(--chat-inline-code-bg, rgba(17,24,39,0.06))', padding: '1px 5px', borderRadius: 4, color: 'var(--accent)', border: '1px solid var(--border-subtle)' }}>
          {part.slice(1, -1)}
        </code>
      );
    }
    return renderEmphasis(part, `${keyPrefix}-${index}`);
  });
}

/** Render inline markdown: links, `code`, **bold**, *italic* within a single line. */
function renderRichInline(
  text: string, onOpenArtifact?: (path: string, line?: number) => void, workspacePath?: string | null,
): React.ReactNode {
  return parseRichInlineTokens(text).map((token, index) => {
    if (token.type === "code") {
      const code = (
        <code key={index} style={{ fontFamily: 'var(--font-mono)', fontSize: '0.84em', background: 'var(--chat-inline-code-bg, rgba(17,24,39,0.06))', padding: '1px 5px', borderRadius: 4, color: 'var(--accent)', border: '1px solid var(--border-subtle)' }}>
          {token.value}
        </code>
      );
      return /^https?:\/\/\S+$/i.test(token.value)
        ? <MessageLink key={index} href={token.value} code>{code}</MessageLink>
        : code;
    }
    if (token.type === "link") {
      return (
        <MessageLink
          key={index}
          href={token.href}
        >
          {renderInlineLabel(token.label, `${index}-label`)}
        </MessageLink>
      );
    }
    if (token.type === "inline-image") {
      return <MessageMedia key={index} path={token.src} label={token.label} kind="image" />;
    }
    if (token.type === "artifact") {
      const mediaKind = !token.line && messageMediaKind(token.path);
      if (mediaKind) return <MessageMedia key={index} path={token.path} label={token.label} kind={mediaKind} onOpenArtifact={onOpenArtifact} />;
      if (!onOpenArtifact) return <span key={index}>{token.purpose === "source" ? token.label : token.raw}</span>;
      const path = resolveWebArtifactPath(token.path, workspacePath);
      if (!path) return <span key={index}>{token.raw}</span>;
      const accessibleLabel = token.label.replace(/^`([^`\n]+)`$/, "$1");
      return (
        <MessageArtifactLink
          key={index}
          path={path}
          line={token.line}
          purpose={token.purpose}
          label={accessibleLabel}
          onOpen={onOpenArtifact}
        >
          <FileText size={16} strokeWidth={1.8} aria-hidden="true" />
          <span>{renderInlineLabel(token.label, `${index}-label`)}</span>
        </MessageArtifactLink>
      );
    }
    return token.value;
  });
}

export function withoutStandaloneDeliverableLinks(text: string): string {
  let fenced = false;
  return text.split("\n").filter(line => {
    if (/^[ \t]*```/.test(line)) {
      fenced = !fenced;
      return true;
    }
    if (fenced) return true;
    const [token, ...rest] = parseRichInlineTokens(normalizeMessageLinks(line.trim().replace(/^[-*]\s+/, "")));
    return token?.type !== "artifact" || Boolean(rest.length) || token.purpose === "source"
      || token.line !== undefined || token.label === token.path || !token.raw.startsWith("[");
  }).join("\n").trimEnd();
}

/** Render a fenced code block (```lang ... ```) as a labeled code panel. */
function CodeFence({ lang, code, complete }: { lang: string; code: string; complete: boolean }) {
  const [formatAttempt, setFormatAttempt] = useState<{ source: string; text: string | null } | null>(null);
  const language = lang.toLowerCase();
  if (language === "mermaid") {
    return <MermaidBlock code={code} complete={complete} />;
  }
  const attempt = complete && language === "json" && formatAttempt?.source === code ? formatAttempt : null;
  const formatted = attempt?.text ?? null;
  const formatLabel = formatted === null ? "格式化 JSON" : "恢复原始 JSON";
  const displayedCode = formatted ?? code;
  return (
    <div style={{ margin: '8px 0', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)', overflow: 'hidden', background: 'var(--chat-code-bg, var(--bg-surface))' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 10px', background: 'var(--bg-deep)', borderBottom: '1px solid var(--border-subtle)', fontSize: 10, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.07em' }}>
        {lang || 'code'}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {attempt?.text === null && <span role="status">JSON 无效，无法格式化</span>}
          {language === "json" && complete && (
            <button type="button" className={`ui-icon-button${formatted === null ? "" : " is-active"}`} title={formatLabel} aria-label={formatLabel}
              aria-pressed={formatted !== null}
              onClick={() => setFormatAttempt(formatted === null ? { source: code, text: formatJsonCode(code) } : null)}>
              <ListTree size={14} aria-hidden="true" />
            </button>
          )}
          <CodeFenceCopyButton code={displayedCode} />
        </div>
      </div>
      <pre style={{ margin: 0, padding: '10px 12px', fontSize: 12, lineHeight: 1.6, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflow: 'auto', maxHeight: 420 }}>{displayedCode}</pre>
    </div>
  );
}

function CodeFenceCopyButton({ code }: { code: string }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = window.setTimeout(() => setCopyState('idle'), 2000);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const label = copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败，请重试' : '复制代码';
  return (
    <button type="button" className="ui-icon-button" aria-label={label} title={label}
      onClick={async () => setCopyState(await copyTextToClipboard(code) ? 'copied' : 'failed')}>
      {copyState === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </button>
  );
}

export function renderAssistantText(
  text: string, onOpenArtifact?: (path: string, line?: number) => void, annotations?: AnnotationScope,
  workspacePath?: string | null,
): React.ReactNode {
  const memory = extractMemoryCitations(text);
  const visibleText = memory.text.replace(
    /(^|\n)(?:[a-z][\w+#.-]{0,20}\n)?(?:复制|copy)\n(?:下载|download)(?:\n|$)/gi,
    "$1",
  );
  const markdown = renderAssistantMarkdown(normalizeMessageLinks(visibleText), {
    inline: value => renderRichInline(value, onOpenArtifact, workspacePath),
    code: (lang, code, complete) => <CodeFence lang={lang} code={code} complete={complete} />,
    annotations,
  });
  return <>{markdown}{memory.citations.length > 0 && (
    <details className="memory-citations">
      <summary>历史记忆引用 · {memory.citations.length}</summary>
      <ul>{memory.citations.map((citation, index) => (
        <li key={index}><span>{citation.source}</span>{citation.note && <span> — {citation.note}</span>}</li>
      ))}</ul>
    </details>
  )}</>;
}
