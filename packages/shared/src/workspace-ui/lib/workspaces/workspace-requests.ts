/** Each catalog owns one set of in-flight reads for the currently displayed agent. */
export class WorkspaceRequests {
  private readonly reads = new Map<string, symbol>();

  begin(key: "directories" | "scroll" | `sessions:${string}` | `children:${string}`) {
    // Never reuse a token, even when switching away and back to the same agent.
    const token = Symbol();
    this.reads.set(key, token);
    return () => this.reads.get(key) === token;
  }

  invalidateSessions(projectId: string) {
    this.reads.delete(`sessions:${projectId}`);
  }

  reset() {
    this.reads.clear();
  }
}
