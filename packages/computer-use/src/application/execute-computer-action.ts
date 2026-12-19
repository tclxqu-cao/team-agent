import { computerArgumentHint, computerToolInputSchema, type ComputerAction } from "../domain/computer-action.js";
import { ComputerOperationError, type ComputerObservation } from "../domain/computer-observation.js";
import type { ComputerRuntimePort } from "../ports/computer-runtime-port.js";

export class ExecuteComputerActionUseCase {
  constructor(private readonly runtime: ComputerRuntimePort) {}

  async execute(action: ComputerAction | Record<string, unknown>, signal?: AbortSignal): Promise<ComputerObservation> {
    if (signal?.aborted) throw new ComputerOperationError("aborted", "Computer action was aborted");
    const parsed = computerToolInputSchema.safeParse(action);
    if (!parsed.success) {
      throw new ComputerOperationError(
        "invalid_request",
        "Invalid computer action arguments",
        computerArgumentHint(action),
      );
    }
    return this.runtime.execute(parsed.data, signal);
  }
}
