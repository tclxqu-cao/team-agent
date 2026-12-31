export interface AskUserField {
  name: string;
  label: string;
  description?: string;
  type?: "text" | "secret";
}

export interface AskUserRequest {
  question: string;
  options?: Array<{ label: string; description: string }>;
  fields?: AskUserField[];
  multiSelect?: boolean;
  toolCallId: string;
}

export interface AskUserResponse {
  /** The selected option label(s), or the free-text answer */
  answer: string;
  /** Indices of selected options (for multiSelect) */
  selectedIndices?: number[];
}

/**
 * Callback type: emits the question to the UI, then blocks until the user responds.
 * Implemented by the desktop host via IPC events.
 */
export type AskUserCallback = (request: AskUserRequest) => Promise<AskUserResponse>;
