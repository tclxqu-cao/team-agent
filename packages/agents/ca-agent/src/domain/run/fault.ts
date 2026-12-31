export class CaAgentFault extends Error {
  constructor(
    readonly code: "SESSION_NOT_FOUND" | "SESSION_ALREADY_RUNNING" | "RUNTIME_UNAVAILABLE" | "INVALID_REQUEST" | "RUN_NOT_FOUND",
    message: string,
  ) {
    super(message);
    this.name = "CaAgentFault";
  }
}
