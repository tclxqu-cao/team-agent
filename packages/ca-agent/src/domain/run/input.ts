export interface CaModelSettings {
  provider: string;
  modelId: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface CaRunRequest {
  id: string;
  input: string;
  images?: string[];
  attachments?: Array<{
    name: string;
    mimeType: string;
    data?: string;
    localPath?: string;
  }>;
  permissionMode?: "full-access" | "auto-approval" | "request-approval";
  modelId?: string;
  historyRecall?: { socketPath: string; threadKey: string; recordId: string };
}
