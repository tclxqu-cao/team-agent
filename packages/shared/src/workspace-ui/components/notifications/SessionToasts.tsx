import { useCallback, useState } from "react";
import { createPortal } from "react-dom";

interface Toast {
  id: string;
  type: 'info' | 'success' | 'error';
  title: string;
  body: string;
  sessionId?: string;
}

export function useSessionToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);
  const addToast = useCallback((t: Omit<Toast, 'id'>) => {
    const id = crypto.randomUUID();
    setToasts((prev) => [...prev, { ...t, id }]);
    setTimeout(() => dismissToast(id), 12000);
  }, [dismissToast]);

  return { toasts, addToast, dismissToast };
}

export function SessionToasts({ toasts, dismissToast, onSelect }: {
  toasts: Toast[];
  dismissToast(id: string): void;
  onSelect(sessionId: string): void;
}) {
  if (!toasts.length) return null;
  return createPortal(
    <div style={{
      position: "fixed",
      bottom: 24,
      right: 24,
      zIndex: 20000,
      display: "flex",
      flexDirection: "column",
      gap: 10,
      alignItems: "flex-end",
      pointerEvents: "none",
    }}>
      {toasts.map((toast) => (
        <div
          key={toast.id}
          style={{
            pointerEvents: "auto",
            width: 320,
            background: "var(--bg-surface)",
            border: `1px solid ${toast.type === 'error' ? 'rgba(220,38,38,0.25)' : toast.type === 'success' ? 'rgba(5,150,105,0.25)' : 'var(--border-default)'}`,
            borderLeft: `3px solid ${toast.type === 'error' ? 'var(--danger)' : toast.type === 'success' ? 'var(--success)' : 'var(--accent)'}`,
            borderRadius: "var(--radius-md)",
            boxShadow: "var(--shadow-md)",
            padding: "12px 14px",
            animation: "fadeInUp 0.22s var(--ease-out)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
          }}
        >
          {/* Header row */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
            <span style={{
              fontSize: 12,
              fontWeight: 600,
              color: toast.type === 'error' ? 'var(--danger)' : toast.type === 'success' ? 'var(--success)' : 'var(--accent)',
              display: "flex",
              alignItems: "center",
              gap: 5,
            }}>
              {toast.type === 'error' ? '✕' : toast.type === 'success' ? '✓' : '◎'} {toast.title}
            </span>
            <button
              onClick={() => dismissToast(toast.id)}
              title="关闭"
              style={{
                background: "none",
                border: "none",
                cursor: "pointer",
                color: "var(--text-muted)",
                fontSize: 14,
                lineHeight: 1,
                padding: "2px 4px",
                borderRadius: 4,
                transition: "color 0.15s",
              }}
              onMouseEnter={e => (e.currentTarget.style.color = "var(--text-primary)")}
              onMouseLeave={e => (e.currentTarget.style.color = "var(--text-muted)")}
            >×</button>
          </div>
          {/* Body */}
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5, wordBreak: "break-all" }}>
            {toast.body}
          </p>
          {/* Jump-to-session button */}
          {toast.sessionId && (
            <button
              onClick={() => { onSelect(toast.sessionId!); dismissToast(toast.id); }}
              style={{
                marginTop: 8,
                padding: "4px 10px",
                fontSize: 11,
                fontWeight: 500,
                background: "var(--accent-dim)",
                color: "var(--accent)",
                border: "1px solid var(--border-glow)",
                borderRadius: 6,
                cursor: "pointer",
                transition: "background 0.15s",
                WebkitAppRegion: "no-drag",
              } as React.CSSProperties}
              onMouseEnter={e => (e.currentTarget.style.background = "var(--accent-glow)")}
              onMouseLeave={e => (e.currentTarget.style.background = "var(--accent-dim)")}
            >
              进入会话 →
            </button>
          )}
        </div>
      ))}
    </div>,
    document.body,
  );
}
