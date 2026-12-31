import type { PersonalAgentJob } from "@agent/shared/contracts/personal-agent";

export interface CloudDispatchJobs {
  reserve(botId: string, sessionId: string, job: PersonalAgentJob): boolean;
  read(botId: string, sessionId: string, id: string): PersonalAgentJob | undefined;
  list(botId: string, sessionId?: string): PersonalAgentJob[];
  save(job: PersonalAgentJob, previous?: PersonalAgentJob): void;
}
