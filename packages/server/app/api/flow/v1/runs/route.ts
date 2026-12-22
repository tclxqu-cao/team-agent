import { startCustomerAgentRun } from "../../../../../lib/native-runtime/hosted-ca-runtime";
import { StartAgentRunUseCase } from "@agent/core";
import { agentHost, CustomerAgentRunConflictError } from "../../../agent-host";
import { businessCatalog } from "../../../../../lib/settings/business-catalog";
import {
  assertFlowAuthorized,
  flowErrorResponse,
  parseFlowRunRequest,
  registerFlowRun,
  validateFlowRunRequest,
} from "../../../../../lib/flows/flow-protocol";
import { sharedSettings } from "../../../../../lib/settings/shared-settings";
import { toolExecutionPolicies } from "../../../../../lib/tools/tool-execution-policies";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { hasPersonalAgentDevice, personalAgentAccessDenied } from "../../../../../lib/personal-agent/personal-agent-access";

export async function POST(request: Request) {
  try {
    assertFlowAuthorized(request);
    const body = parseFlowRunRequest(await request.json());
    if (isPersonalAgentSessionId(body.sessionId)) return personalAgentAccessDenied();
    await validateFlowRunRequest(body);
    const catalog = businessCatalog();
    const useCase = new StartAgentRunUseCase(agentHost.getSessionStore(), {
      getAgent: (id) => catalog.agents.get(id),
      getSkill: (name) => catalog.skills.get(name),
      hasModelProfile: (id) => sharedSettings().read().profiles.some((profile) => profile.id === id),
      getToolExecutionPolicy: (id) => toolExecutionPolicies().get(id),
    }, {
      assertAvailable: (sessionId) => {
        if (agentHost.isSessionRunning(sessionId)) throw new CustomerAgentRunConflictError(sessionId);
      },
      start: async (run) => {
        const admitted = await startCustomerAgentRun(run.sessionId, run.message, run.images, {
          allowBotTools: hasPersonalAgentDevice(request),
          ...(run.modelProfileId ? { profileId: run.modelProfileId } : {}),
          agentIds: run.agent ? [run.agent.id] : [],
          enabledTools: body.orchestration
            ? [...new Set([...(run.capabilities.enabledTools ?? []), "spawn_agent", "wait_agent"])]
            : run.capabilities.enabledTools,
          enabledSkills: run.capabilities.enabledSkills,
          activatedSkills: run.capabilities.activatedSkills,
          enabledMCPServers: run.capabilities.enabledMCPServers,
          memoryEnabled: run.capabilities.memoryEnabled,
          toolExecutionPolicy: run.toolExecutionPolicy,
          ...(body.orchestration ? { dynamicTeam: {
            maxWorkers: body.orchestration.maxWorkers,
            maxParallel: body.orchestration.maxParallel,
            workerTimeoutSeconds: body.orchestration.workerTimeoutSeconds,
          } } : {}),
          instructions: body.instructions,
          ...(Object.keys(run.context).length ? { context: run.context } : {}),
        });
        admitted.completion.catch(() => undefined);
        return {
          sessionId: run.sessionId,
          runId: admitted.runId,
          streamRef: `/api/flow/v1/runs/${admitted.runId}/events`,
        };
      },
    });
    const selection = body.selection;
    const started = await useCase.execute({
      message: body.input,
      ...(body.sessionId ? { sessionId: body.sessionId } : {}),
      ...(body.agentId ? { agentId: body.agentId } : {}),
      ...(selection.modelId ? { modelProfileId: selection.modelId } : {}),
      context: body.context,
      capabilities: {
        enabledTools: selection.toolIds,
        enabledSkills: selection.skillIds,
        activatedSkills: selection.activatedSkillIds,
        enabledMCPServers: selection.mcpServerIds,
        memoryEnabled: selection.memoryEnabled,
        toolPolicyId: selection.toolPolicyId,
      },
      session: {
        title: `Flow: ${body.input.slice(0, 48)}`,
        metadata: { flowProtocolVersion: "1" },
      },
      source: "flow-studio",
    });
    registerFlowRun(started.runId, started.sessionId);
    return Response.json({
      runId: started.runId,
      sessionId: started.sessionId,
      eventsUrl: started.streamRef,
    });
  } catch (error) {
    return flowErrorResponse(error);
  }
}
