import type { RunAdmissionMode, UnifiedSessionSummary } from "../types.js";

export function canGuideExternalSession(session: UnifiedSessionSummary): boolean {
  return session.externalGuideSupported === true && session.status === "running" && !session.readOnly;
}

export function canStartSessionRun(session: UnifiedSessionSummary, mode?: RunAdmissionMode): boolean {
  return mode === "adapter-writer-lock"
    || (mode === "external-guidance" && canGuideExternalSession(session))
    || (session.canResume && session.occupancy !== "owned-externally");
}
