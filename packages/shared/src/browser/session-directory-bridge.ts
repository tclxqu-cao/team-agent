export const SESSION_DIRECTORY_CHANGED = "agent-webapp:session-directory:v1";

export interface SessionDirectory {
  id: string;
  cwd: string | null;
}

export function readSessionDirectoryChanged(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  origin: string,
  frame: Window | null,
): { session: SessionDirectory | null } | null {
  if (!frame || event.source !== frame || event.origin !== origin) return null;
  if (event.data?.type !== SESSION_DIRECTORY_CHANGED) return null;
  const session = event.data.session;
  if (session === null) return { session: null };
  if (!session || typeof session.id !== "string" || !session.id) return null;

  const cwd = typeof session.cwd === "string" && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(session.cwd)
    && !/[\0\r\n]/.test(session.cwd) ? session.cwd : null;
  return { session: { id: session.id, cwd } };
}
