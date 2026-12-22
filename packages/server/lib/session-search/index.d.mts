export function sessionSearchPath(baseDir: string): string;
export function readSessionPreviews(path: string, sessionIds: string[]): Map<string, string>;
export function searchIndexedSessions(path: string, query: string): Set<string>;
