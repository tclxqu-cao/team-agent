import { SQLiteSupervisionRepository } from "@agent/core";
import { collaborationRepository } from "./storage";
import { personalAgentRuntimeIds } from "../personal-agent/personal-agent-store";
import { getServerBaseDir } from "../host/server-data-dir";

/** Internal member sessions remain accessible in the group, not duplicated in ordinary chat lists. */
export function collaborationSessionIds(): Set<string> {
  const ids = collaborationRepository().memberSessionIds();
  for (const id of new SQLiteSupervisionRepository(getServerBaseDir()).internalSessionIds()) ids.add(id);
  for (const id of personalAgentRuntimeIds()) ids.add(id);
  return ids;
}
