import type { CollaborationDiscussionState } from "../types.js";
import { groupFixture } from "../../../../../core/src/shared-kernel/__tests__/group.js";
export { groupFixture };
export const stateFixture = (): CollaborationDiscussionState => ({
  id: "d",
  groupId: "g",
  title: "新讨论",
  status: "running",
  revision: 0,
  createdAt: "2026-10-14",
  updatedAt: "2026-10-14",
  generation: 0,
  messages: [],
  tasks: [],
  roles: {},
  sessions: {},
  ownerPending: false,
  planning: false,
  protocolFailures: 0,
});
