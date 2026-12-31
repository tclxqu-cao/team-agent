import { type ToolPermissionMode } from "@agent/core";
import { type RpcId } from "../transport/codex-app-server-client.js";

export interface PendingApproval {
  requestId: RpcId;
  method: string;
  params: Record<string, unknown>;
  questionId: string;
}

export function codexTurnPermissionOptions(
  permissionMode: ToolPermissionMode,
  cwd: string,
): Record<string, unknown> {
  if (permissionMode === "request-approval") {
    return {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly" },
    };
  }
  if (permissionMode === "auto-approval") {
    return {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: cwd ? [cwd] : [], networkAccess: false },
    };
  }
  return {
    approvalPolicy: "never",
    sandboxPolicy: { type: "dangerFullAccess" },
  };
}

export function codexApprovalResponse(pending: PendingApproval, answer: string): Record<string, unknown> {
  const decision = answer === "本会话允许"
    ? "acceptForSession"
    : answer === "允许一次"
      ? "accept"
      : answer === "取消"
        ? "cancel"
        : "decline";
  if (pending.method !== "item/permissions/requestApproval") return { decision };
  const granted = decision === "accept" || decision === "acceptForSession";
  return {
    // The v2 request_permissions protocol does not accept legacy `decision`.
    // It grants only the requested subset and treats an empty subset as denial.
    permissions: granted
      ? requestedCodexPermissions(pending.params)
      : emptyCodexPermissions(pending.params),
    scope: decision === "acceptForSession" ? "session" : "turn",
  };
}

function requestedCodexPermissions(params: Record<string, unknown>): unknown {
  if ("permissions" in params) return params.permissions;
  if ("requestedPermissions" in params) return params.requestedPermissions;
  const request: Record<string, unknown> = {};
  for (const key of ["filesystem", "network", "filesystemPermissions", "networkPermissions"]) {
    if (key in params) request[key] = params[key];
  }
  return request;
}

function emptyCodexPermissions(params: Record<string, unknown>): unknown {
  const requested = requestedCodexPermissions(params);
  if (Array.isArray(requested)) return [];
  return {};
}

export function describeCodexPermissionRequest(params: Record<string, unknown>): string {
  const permissions = requestedCodexPermissions(params);
  const compact = JSON.stringify(permissions);
  return compact && compact !== "{}"
    ? `Codex requests permission: ${compact.slice(0, 500)}`
    : "Codex requests expanded filesystem or network permission";
}
