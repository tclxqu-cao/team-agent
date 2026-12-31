import type { CollaborationGroup } from "../collaboration.js";

export const groupFixture = (): CollaborationGroup => ({
  id: "g",
  name: "协作群",
  cwd: "/project",
  ownerId: "owner",
  maxParallel: 3,
  createdAt: "2026-10-14",
  members: [
    { id: "owner", name: "总控", agentType: "codex", role: "" },
    { id: "a", name: "开发", agentType: "codex", role: "只负责实现" },
    { id: "b", name: "验证", agentType: "claude-code", role: "" },
  ],
});
