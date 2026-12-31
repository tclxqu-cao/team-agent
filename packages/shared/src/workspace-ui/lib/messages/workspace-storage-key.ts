let accountScope: string | undefined;

// WebApp sets this before mounting the renderer. Local desktop data keeps its existing keys.
export function setWorkspaceStorageScope(scope?: string): void {
  accountScope = scope;
}

export function workspaceStorageKey(key: string): string {
  return accountScope ? `agentroam:account:${accountScope}:${key}` : key;
}

export function desktopWorkspaceStorageKey(key: string): string {
  return accountScope?.startsWith("desktop:") ? workspaceStorageKey(key) : key;
}
