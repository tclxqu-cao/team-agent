export interface CaSessionSummary {
  id: string;
  title: string;
  cwd: string;
  projectId?: string;
  created: string;
  updated: string;
  status: "idle" | "running" | "completed" | "failed";
  activeRunId?: string;
}
