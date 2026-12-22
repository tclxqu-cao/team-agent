import type { ServerResponse } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import type { AgentEvent, ComposerPredictions, IAgentLoop, ITool } from "@agent/core";
import { withComposerPrediction } from "../../application/run/composer-prediction.js";
import { AgentBuilder } from "../../bootstrap/AgentBuilder.js";
import { CaAgentFault } from "../../domain/run/fault.js";
import type { CaSettings } from "../../infrastructure/persistence/settings.js";
import { hostFrame, type HostInvoke, type HostOperation, type HostPort, type HostRequest, type HostResponse } from "../protocol/host-run.js";

export async function serveHostRun(
  first: HostRequest | undefined, messages: AsyncIterable<HostRequest>, response: ServerResponse, settings: CaSettings,
  directory: string, predictions: ComposerPredictions,
): Promise<void> {
  if (!first || first.type !== "start" || !first.run?.sessionId || typeof first.run.input !== "string") {
    throw new CaAgentFault("INVALID_REQUEST", "A CA host run requires an input and session ID");
  }
  const options = first.run;
  predictions.clear(options.sessionId);
  const model = options.model ?? await settings.model();
  if (!model) throw new CaAgentFault("RUNTIME_UNAVAILABLE", "Configure a CA model with ca-agent configure");

  let agent: IAgentLoop | undefined;
  let sequence = 0;
  const cancelled = new AbortController();
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const stop = () => {
    if (cancelled.signal.aborted) return;
    cancelled.abort();
    agent?.abort();
    for (const call of pending.values()) call.reject(new Error("turn_aborted"));
    pending.clear();
  };
  response.once("close", stop);
  response.writeHead(200, { "Content-Type": "application/x-ndjson" });
  response.flushHeaders();
  const write = (frame: HostResponse) => response.write(hostFrame(frame));
  const call = <K extends HostOperation>(operation: K, input: HostPort[K]["input"]): Promise<HostPort[K]["output"]> => {
    if (cancelled.signal.aborted) return Promise.reject(new Error("turn_aborted"));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const frame = { type: "invoke", id, operation, input } as HostInvoke;
      write(frame);
      pending.set(id, { resolve: value => resolve(value as HostPort[K]["output"]), reject });
    });
  };
  // Keep reading the host's replies while the engine is blocked on a tool or approval.
  void (async () => {
    for await (const message of messages) {
      if (message.type === "cancel") { stop(); return; }
      if (message.type !== "reply") throw new Error("Invalid CA host RPC message");
      const handler = pending.get(message.id);
      if (!handler) continue;
      pending.delete(message.id);
      if (message.error !== undefined) handler.reject(new Error(message.error));
      else handler.resolve(message.value);
    }
    stop();
  })().catch(stop);
  try {
    const builder = new AgentBuilder()
      .withDataDirectory(directory)
      .withWorkingDirectory(options.cwd)
      .withModel(model.provider, {
        apiKey: model.apiKey ?? "", modelId: model.modelId, baseUrl: model.baseUrl,
        timeoutMs: options.model?.timeoutMs,
      })
      .withSystemPrompt(options.systemPrompt)
      .withMaxOutputTokens(options.maxOutputTokens)
      .withToolExecutionPolicy(options.toolExecutionPolicy);
    if (options.maxTokens !== undefined) builder.withMaxTokens(options.maxTokens);
    if (options.reasoningEffort !== undefined) builder.withReasoningEffort(options.reasoningEffort);
    if (options.skillsDirectory) builder.withSkillsDirectory(options.skillsDirectory);
    for (const file of options.skillFiles) builder.withSkillFile(file);
    if (options.enabledTools !== undefined) {
      if (options.exactTools) builder.withExactEnabledTools(options.enabledTools);
      else builder.withEnabledTools(options.enabledTools ?? []);
    }
    if (options.enabledSkills !== undefined) builder.withExactEnabledSkills(options.enabledSkills);
    if (options.activatedSkills) builder.withActivatedSkills(options.activatedSkills);
    if (options.semanticSkillMatching !== undefined) builder.withSemanticSkillMatching(options.semanticSkillMatching);

    if (options.readHistory) builder.withSessionStore({
      get: () => call("session", null),
      addMessage: async (_id, message) => { await call("append", message); },
    });
    if (options.readMemory) builder.withMemoryStore({
      generateContext: (query, maxTokens, queryOptions) =>
        call("memory", { query, maxTokens, scopes: queryOptions?.scopes }),
    });
    if (options.readMemory) {
      // Session scratch notes stay inside this conversation; the project scope is implied by the cwd.
      builder.withMemoryScope({ scope: "session", scopeId: options.sessionId });
      for (const scope of options.memoryScopes ?? []) builder.withMemoryScope(scope);
    }
    if (options.authorize) builder.withToolPermissionGate({
      authorize: (tool, args) => call("authorize", { tool, args }),
    });
    if (options.observe) builder.withDiagnosticObserver((_id, observation) => {
      void call("observe", observation).catch(() => undefined);
    });

    const schema = z.record(z.unknown());
    const lateTools: ITool[] = [];
    for (const { late, ...tool } of options.tools) {
      const proxy: ITool = {
        ...tool, schema,
        execute: args => call("tool", { name: tool.name, args }),
      };
      if (late) lateTools.push(proxy);
      else builder.withTool(proxy);
    }

    agent = await builder.build();
    for (const tool of lateTools) builder.getToolRegistry().register(tool);
    for (const skill of options.skills) builder.getSkillRegistry().register(skill);
    for (const skill of options.disabledSkills) builder.getSkillRegistry().unregister(skill);
    if (!cancelled.signal.aborted) {
      const attachments = options.attachments?.map(attachment => ({
        name: attachment.name,
        mimeType: attachment.mimeType,
        data: attachment.data ?? "",
        ...(attachment.localPath ? { localPath: attachment.localPath } : {}),
      }));
      for await (const event of agent.run(options.input, options.sessionId, options.images, { turnId: options.turnId, attachments })) {
        if (cancelled.signal.aborted) break;
        const outgoing = event.type === "done"
          ? withComposerPrediction(predictions, builder.getModelRegistry().get(model.provider), options.sessionId, options.input, event)
          : event;
        if (!write({ type: "event", event: outgoing })) await once(response, "drain", { signal: cancelled.signal });
        if (event.type === "done" || event.type === "error" || event.type === "turn_aborted") return;
      }
    }
    if (!response.destroyed) write({ type: "event", event: { type: "turn_aborted" } });
  } catch (error) {
    if (response.destroyed) return;
    const event: AgentEvent = cancelled.signal.aborted ? { type: "turn_aborted" } : {
      type: "error", message: error instanceof Error ? error.message : String(error),
    };
    write({ type: "event", event });
  } finally {
    response.removeListener("close", stop);
    stop();
    response.end();
  }
}
