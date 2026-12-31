import { NativeRpcError } from "../transport/native-rpc-client.js";

export function isZCodeMissingSession(error: unknown, id: string): boolean {
  return error instanceof NativeRpcError && error.nativeCode === -32004
    && (error.message === `Session not found: ${id}` || error.message === `Session is not available: ${id}`);
}
