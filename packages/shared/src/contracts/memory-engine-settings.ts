export type MemoryEngineId = "openviking" | "wiki" | "keyword";
export const LOCAL_MEMORY_MODEL = "agentroam:local-gguf";

export interface WikiRetrievalSettings {
  rerankModelPath: string;
  queryExpansionModelPath: string;
}

export interface MemoryEngineOptions {
  wikiVault?: string;
  embeddingModelPath?: string;
  wikiRetrieval?: Partial<WikiRetrievalSettings>;
  openVikingRoot?: string;
  autoRecall?: boolean;
  autoExtract?: boolean;
  extractionProfileId?: string | null;
  extractionModelPath?: string;
}

export interface MemoryEngineSettings {
  activeEngine: MemoryEngineId;
  activeAvailable: boolean;
  configuredEngine: MemoryEngineId;
  availableEngines: MemoryEngineId[];
  managedByEnvironment: boolean;
  restartSupported: boolean;
  restartRequired: boolean;
  wikiPaths: { wikiVault: string };
  embeddingModelPath: string;
  embeddingModelName: string;
  embeddingModelLocked: boolean;
  wikiRetrieval: WikiRetrievalSettings;
  wikiRetrievalAvailable: { rerank: boolean; expansion: boolean };
  wikiLocalModelFiles: { embedding: string[]; rerank: string[]; expansion: string[] };
  openVikingRoot: string;
  openVikingRootLocked: boolean;
  defaultOpenVikingRoot: string;
  wikiPathsLocked: boolean;
  defaultWikiVault: string;
  autoRecall: boolean;
  autoExtract: boolean;
  autoRecallLocked: boolean;
  autoExtractLocked: boolean;
  autoExtractionEnabled: boolean;
  extractionModelConfigured: boolean;
  extractionProfileLocked: boolean;
  extractionProfileId: string | null;
  extractionModelPath: string;
  extractionProfiles: { id: string; name: string }[];
}
