import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { MESSAGE_FIND_EVENT } from "../../lib/workspaces/search-shortcuts";
import { messageFindRanges } from "./message-find-ranges";
import "./message-find.css";

interface MessageFindProps {
  history: RefObject<HTMLElement | null>;
  older?: () => Promise<void>;
  newer?: () => Promise<void>;
  loading: boolean;
  error?: string | null;
}

export default function MessageFind(props: MessageFindProps) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const { history } = props;
  useEffect(() => {
    function show(event: Event) {
      const target = (event as CustomEvent<Element | null>).detail;
      if (!target || !target.contains(history.current)) { setOpen(false); return; }
      if (!input.current) previous.current = document.activeElement as HTMLElement | null;
      setOpen(true);
      input.current?.select();
    }
    document.addEventListener(MESSAGE_FIND_EVENT, show);
    return () => document.removeEventListener(MESSAGE_FIND_EVENT, show);
  }, [history]);

  return open ? <FindBar {...props} input={input} close={() => {
    setOpen(false);
    previous.current?.focus({ preventScroll: true });
  }} /> : null;
}

function FindBar({ history, older, newer, loading, error, input, close }: MessageFindProps & {
  input: RefObject<HTMLInputElement>;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ hits: Range[]; current: number }>({ hits: [], current: 0 });
  const { hits, current } = results;
  const term = query.trim();

  useEffect(() => {
    const root = history.current;
    if (!root || !term) { setResults({ hits: [], current: 0 }); return; }
    let timer = 0;
    const update = (initial: boolean) => {
      timer = 0;
      const ranges = messageFindRanges(root, term);
      setResults(previous => {
        const active = previous.hits[previous.current];
        const kept = !initial && active ? ranges.findIndex(range =>
          range.startContainer === active.startContainer && range.startOffset === active.startOffset,
        ) : -1;
        return { hits: ranges, current: Math.max(0, kept) };
      });
    };
    const observer = new MutationObserver(() => {
      if (!timer) timer = window.setTimeout(() => update(false), 150);
    });
    timer = window.setTimeout(() => update(true), 80);
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  }, [history, term]);

  useLayoutEffect(() => {
    if (!hits.length || !CSS.highlights) return;
    const highlight = new Highlight();
    for (const range of hits) highlight.add(range);
    CSS.highlights.set("message-match", highlight);
    return () => { CSS.highlights.delete("message-match"); };
  }, [hits]);

  const last = useRef<Range | undefined>(undefined);
  useLayoutEffect(() => {
    const active = hits[current];
    const root = history.current;
    const prev = last.current;
    last.current = active;
    if (!active || !root) return;
    if (prev?.startContainer !== active.startContainer || prev.startOffset !== active.startOffset) {
      const rect = active.getBoundingClientRect();
      root.scrollTop += rect.top - root.getBoundingClientRect().top + (rect.height - root.clientHeight) / 2;
    }
    if (!CSS.highlights) {
      const parent = active.startContainer.parentElement;
      parent?.classList.add("message-find-fallback");
      return () => parent?.classList.remove("message-find-fallback");
    }
    const highlight = new Highlight(active);
    highlight.priority = 1;
    CSS.highlights.set("message-current", highlight);
    return () => { CSS.highlights.delete("message-current"); };
  }, [hits, current, history]);

  function move(step: number) {
    setResults(state => state.hits.length ? {
      hits: state.hits, current: (state.current + step + state.hits.length) % state.hits.length,
    } : state);
  }

  return <div role="search" aria-label="在当前会话中查找" className="message-find"
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") close();
      else if (event.key === "Enter" && event.target === input.current) move(event.shiftKey ? -1 : 1);
      else return;
      event.stopPropagation();
      event.preventDefault();
    }}>
    <div className="message-find__row">
      <Search size={15} />
      <input ref={input} autoFocus aria-label="搜索消息内容" placeholder="搜索当前会话" value={query}
        onChange={event => setQuery(event.target.value)} />
      <span role="status">{!term ? "" : hits.length ? (current + 1) + " / " + hits.length : "无结果"}</span>
      <button type="button" className="ui-icon-button" aria-label="上一个" title="上一个 (Shift+Enter)"
        disabled={!hits.length} onClick={() => move(-1)}><ChevronUp size={16} /></button>
      <button type="button" className="ui-icon-button" aria-label="下一个" title="下一个 (Enter)"
        disabled={!hits.length} onClick={() => move(1)}><ChevronDown size={16} /></button>
      <button type="button" className="ui-icon-button" aria-label="关闭查找" title="关闭 (Esc)"
        onClick={close}><X size={16} /></button>
    </div>
    {term && (older || newer) && <div className="message-find__pages">
      {loading ? "正在加载…" : error ? "加载失败，请重试" : "仅搜索已加载部分"}
      {older && <button type="button" disabled={loading} onClick={older}>查找更早消息</button>}
      {newer && <button type="button" disabled={loading} onClick={newer}>查找更新消息</button>}
    </div>}
  </div>;
}
