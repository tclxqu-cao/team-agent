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
  permissionMode?: "full-access" | "auto-approval" | "request-approval";
  modelId?: string;
}
