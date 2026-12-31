import type { getDatabase } from "@agent/core";
import type { PersonalAgentJob } from "@agent/shared/contracts/personal-agent";
import type { CloudDispatchJobs } from "../domain/dispatch-jobs";

export function createSqliteCloudDispatchJobs(getDb: () => ReturnType<typeof getDatabase>["db"]): CloudDispatchJobs {
  return {
    reserve(botId, sessionId, job) {
      return getDb().prepare(`INSERT OR IGNORE INTO personal_agent_jobs
        (id, payload, updated_at, bot_id, source_session_id) VALUES (?, ?, ?, ?, ?)`)
        .run(job.id, JSON.stringify(job), Date.now(), botId, sessionId).changes > 0;
    },
    read(botId, sessionId, id) {
      const row = getDb().prepare("SELECT payload FROM personal_agent_jobs WHERE id=? AND bot_id=? AND source_session_id=?")
        .get(id, botId, sessionId) as { payload: string } | undefined;
      return row && JSON.parse(row.payload) as PersonalAgentJob;
    },
    list(botId, sessionId) {
      const rows = getDb().prepare(`SELECT payload FROM personal_agent_jobs WHERE bot_id=?
        ${sessionId ? "AND source_session_id=?" : ""} ORDER BY updated_at DESC LIMIT 24`)
        .all(...(sessionId ? [botId, sessionId] : [botId])) as { payload: string }[];
      return rows.map(row => JSON.parse(row.payload) as PersonalAgentJob);
    },
    save(job, previous) {
      const payload = JSON.stringify(job);
      if (previous) {
        getDb().prepare("UPDATE personal_agent_jobs SET payload=?, updated_at=? WHERE id=? AND payload=?")
          .run(payload, Date.now(), job.id, JSON.stringify(previous));
      } else {
        getDb().prepare("UPDATE personal_agent_jobs SET payload=?, updated_at=? WHERE id=?").run(payload, Date.now(), job.id);
      }
    },
  };
}
