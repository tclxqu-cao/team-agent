export interface ModelQuotaMetric {
  label: string;
  value: string;
  resetsAt?: string;
  remainingPercent?: number;
}

export interface ModelQuotaSource {
  name: string;
  status: "ready" | "stale" | "unsupported" | "unavailable";
  metrics: ModelQuotaMetric[];
  readAt?: string;
}

export interface ModelQuota {
  status: "ready" | "restricted" | "routing" | "unsupported" | "unavailable";
  sources: ModelQuotaSource[];
}

export interface ModelQuotaReading extends ModelQuota {
  profileId: string;
}

export interface ModelQuotaRequest {
  profileIds: string[];
  refresh?: boolean;
  includeCodex?: boolean;
}

export interface ModelQuotaResponse {
  readings: ModelQuotaReading[];
  codex?: ModelQuota;
}
