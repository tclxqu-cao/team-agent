import "./AssistantMarkdown.css";
import { Fragment, createElement, type ReactNode } from "react";
import { Lexer, Tokenizer, type MarkedToken, type Token, type Tokens } from "marked";
import { parseInboxItemMarker } from "@agent/core/browser";
import type { AnnotationScope } from "../../lib/messages/codex-annotations";
import CodexAnnotationBadge from "./CodexAnnotationBadge";

// With no spaces between CJK text and a code/link span, CommonMark treats
// the surrounding stars as punctuation. Only relax this exact paired form.
class ChatTokenizer extends Tokenizer {
  override emStrong(src: string, masked: string, previous?: string) {
    const pair = /^\*\*[ \t]*(`[^`\n]+`|!?\[[^\]\n]+\]\([^\n)]*\))[ \t]*\*\*/.exec(src);
    if (!pair) return super.emStrong(src, masked, previous);
    return { type: "strong" as const, raw: pair[0], text: pair[1], tokens: this.lexer.inlineTokens(pair[1]) };
  }
}

const annotationMarker = /:codex-annotation\{[ \t]*index="([1-9]\d*)"(?:[ \t]+id="([^"\r\n]+)")?[ \t]*\}/g;

interface Renderers {
  inline: (text: string) => ReactNode;
  code: (language: string, code: string, complete: boolean) => ReactNode;
  annotations?: AnnotationScope;
}

function InboxItemCard({ title, summary }: { title: string; summary: string }) {
  return <aside className="chat-inbox-item" role="note">
    <strong className="chat-inbox-item-title">{title}</strong>
    {summary && <span className="chat-inbox-item-summary">{summary}</span>}
  </aside>;
}

function isComplete(code: Tokens.Code) {
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(code.raw)?.[1];
  if (!open) return true;
  const last = code.raw.trimEnd().split("\n");
  const close = last.at(-1)?.trim();
  return last.length > 1 && !!close && close.startsWith(open) && [...close].every(char => char === open[0]);
}

/** Only emit React elements. Chat-specific link and media policies also apply inside Markdown. */
export function renderAssistantMarkdown(text: string, { inline, code, annotations }: Renderers): ReactNode {
  function prose(value: string): ReactNode {
    if (!value.includes(":codex-annotation{")) return inline(value);
    const parts: ReactNode[] = [];
    let offset = 0;
    for (const match of value.matchAll(annotationMarker)) {
      const index = Number(match[1]);
      if (!Number.isSafeInteger(index)) continue;
      const id = match[2];
      const item = id ? annotations?.byId.get(id) : annotations?.items[index - 1];
      parts.push(<Fragment key={match.index}>{inline(value.slice(offset, match.index))}
        <CodexAnnotationBadge index={index} id={id} item={item} />
      </Fragment>);
      offset = match.index + match[0].length;
    }
    return <>{parts}{inline(value.slice(offset))}</>;
  }

  function render(tokens: Token[]): ReactNode {
    return tokens.map((token, i) => <Fragment key={i}>{node(token as MarkedToken)}</Fragment>);
  }
  function cell({ header, tokens, align }: Tokens.TableCell, i: number) {
    const Tag = header ? "th" : "td";
    return <Tag key={i} style={{ textAlign: align ?? "left" }}>{render(tokens)}</Tag>;
  }
  function node(token: MarkedToken): ReactNode {
    switch (token.type) {
      case "heading": return createElement("h" + token.depth, null, render(token.tokens));
      case "paragraph": {
        const marker = parseInboxItemMarker(token.raw);
        if (marker && token.raw.trim() === marker.raw.trim()) {
          return <InboxItemCard title={marker.title} summary={marker.summary} />;
        }
        return <div>{render(token.tokens)}</div>;
      }
      case "text": return token.tokens ? render(token.tokens) : prose(token.raw);
      case "strong": return <strong>{render(token.tokens)}</strong>;
      case "em": return <em>{render(token.tokens)}</em>;
      case "del": return <del>{render(token.tokens)}</del>;
      case "br": return <br />;
      case "hr": return <hr />;
      case "blockquote": return <blockquote>{render(token.tokens)}</blockquote>;
      case "list": {
        const items = token.items.map((item, i) => <li key={i}>
          {item.task && <input type="checkbox" checked={item.checked} disabled />}
          {render(item.tokens)}
        </li>);
        return token.ordered ? <ol start={token.start || 1}>{items}</ol> : <ul>{items}</ul>;
      }
      case "table": return <div className="chat-markdown-table"><table>
        <thead><tr>{token.header.map(cell)}</tr></thead>
        <tbody>{token.rows.map((row, i) => <tr key={i}>{row.map(cell)}</tr>)}</tbody>
      </table></div>;
      case "code": return code(token.lang?.split(/\s+/)[0] ?? "", token.text, isComplete(token));
      case "codespan": return token.raw.startsWith("``") ? <code>{token.text}</code> : inline(token.raw);
      case "image":
      case "link": return inline(token.raw);
      case "space": return token.raw.split("\n").slice(1, -1).map((_, i) =>
        <span key={i} className="chat-text-blank-line" />);
      case "escape": return token.text;
      default: return token.raw;
    }
  }
  const tokens = Lexer.lex(text, { gfm: true, tokenizer: new ChatTokenizer() });
  return <div className="chat-markdown">{render(tokens)}</div>;
}
