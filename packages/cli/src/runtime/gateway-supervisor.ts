import type { ChildProcess } from "node:child_process";

type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Connect = (child: ChildProcess) => () => void;

/** Replace only the gateway, keeping the launcher and its external connections alive. */
export function superviseGateway(spawn: () => ChildProcess) {
  const connections = new Map<Connect, () => void>();
  let stopping = false;
  let resolveExit!: (result: Exit) => void;
  const exited = new Promise<Exit>(resolve => { resolveExit = resolve; });
  let current: ChildProcess;

  function start(): void {
    const child = spawn();
    current = child;
    let restartRequested = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    child.on("message", (message: { type?: string } | null) => {
      if (message?.type !== "agentroam:gateway-restart" || stopping || restartRequested) return;
      restartRequested = true;
      deadline = setTimeout(() => child.kill("SIGKILL"), 8_000);
      deadline.unref();
    });
    child.once("exit", (code, signal) => {
      if (deadline) clearTimeout(deadline);
      for (const [connect, detach] of connections) {
        detach();
        connections.set(connect, () => {});
      }
      if (restartRequested && !stopping) start();
      else resolveExit({ code, signal });
    });
    for (const connect of connections.keys()) connections.set(connect, connect(child));
  }

  start();
  return {
    get process() { return current; },
    exited,
    onProcess(connect: Connect) {
      connections.set(connect, connect(current));
      return () => {
        connections.get(connect)?.();
        connections.delete(connect);
      };
    },
    stopRestarting() { stopping = true; },
  };
}
