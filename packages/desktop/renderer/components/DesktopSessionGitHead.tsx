import { useCallback, useEffect, useRef, useState } from "react";
import { Folder, GitBranch } from "lucide-react";
import type { WorkspaceGitHead } from "../../../shared/src/contracts/agent-api";

export default function DesktopSessionGitHead({ path, running }: { path: string; running: boolean }) {
  const [head, setHead] = useState<WorkspaceGitHead>(null);
  const requestId = useRef(0);
  const wasRunning = useRef(running);
  const readHead = useCallback((refresh = false) => {
    const id = ++requestId.current;
    const update = (next: WorkspaceGitHead) => {
      if (id === requestId.current) setHead(next);
    };
    void window.agentApi?.getWorkspaceGitHead?.(path, refresh).then(update, () => update(null));
  }, [path]);

  useEffect(() => {
    const onFocus = () => readHead(true);
    readHead();
    window.addEventListener("focus", onFocus);
    return () => {
      requestId.current++;
      window.removeEventListener("focus", onFocus);
    };
  }, [readHead]);

  useEffect(() => {
    if (wasRunning.current && !running) readHead(true);
    wasRunning.current = running;
  }, [readHead, running]);

  const label = head && ("branch" in head ? head.branch : `HEAD ${head.detachedCommit}`);
  const Icon = head ? GitBranch : Folder;
  return <span className="desktop-chat-title__workspace" title={label ? `${label}\n${path}` : path} onMouseEnter={() => readHead()}>
    <Icon size={13} aria-hidden="true" />
    {label && <span className="desktop-chat-title__git-label">{label}</span>}
  </span>;
}
