export interface CloudNodeCatalog {
  agents: string[];
  projects: { id: string; name: string; agentType?: string }[];
  sessions: { id: string; projectId: string; title: string; agentType: string; status: string; updated: string }[];
}

export interface CloudNode {
  id: string;
  name: string;
  origin: string | null;
  online: boolean;
  catalog: CloudNodeCatalog | null;
}

export interface CloudDeviceDirectory {
  read(userId: string, deviceId: string): { origin: string | null; catalog: CloudNodeCatalog | null } | null;
  issue(userId: string, deviceId: string, command: object): string;
  discard(grant: string): void;
}
