import type { IModelProvider, Message, StreamEvent, StreamOptions, ModelProviderConfig } from '@agent/core';
import { openAIEndpoint } from './openAIEndpoint.js';
import { isModelRequestTimeout, modelRequestTimeoutEvent } from './requestTimeout.js';
import { fetchWithUsageFallback, ProviderUsage } from './usage.js';

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_TIMEOUT_MS = 300_000;

export class DeepSeekProvider implements IModelProvider {
  readonly providerId = "deepseek";
  readonly modelId: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultMaxTokens: number | null;
  private readonly defaultTemperature: number;
  private readonly timeoutMs: number;

  constructor(config: ModelProviderConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = openAIEndpoint(config.baseUrl || DEFAULT_BASE_URL);
    this.modelId = config.modelId;
    this.defaultMaxTokens = config.maxTokens === undefined ? 16384 : config.maxTokens;
    this.defaultTemperature = config.temperature ?? 0.7;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async *streamChat(
    messages: Message[],
    options?: StreamOptions,
  ): AsyncIterable<StreamEvent> {
    if (messages.some((message) => message.images?.length)) {
      yield {
        type: "error",
        code: "vision_unavailable",
        message: "This model provider cannot inspect the screenshot. Continue with Accessibility data or use a vision-capable model.",
      };
      return;
    }
    const adaptedMessages = messages.map((m) => this.adaptMessage(m));
    const maxTokens = options?.maxTokens ?? this.defaultMaxTokens;

    const body: Record<string, unknown> = {
      model: this.modelId,
      messages: adaptedMessages,
      ...(maxTokens === null ? {} : { max_tokens: maxTokens }),
      temperature: options?.temperature ?? this.defaultTemperature,
      stream: true,
      stream_options: { include_usage: true },
    };

    if (options?.reasoningEffort && options.reasoningEffort !== "off") {
      body.reasoning_effort = options.reasoningEffort;
    }

    if (options?.tools && options.tools.length > 0) {
      body.tools = options.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const deadline = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    let response: Response;
    try {
      response = await fetchWithUsageFallback(this.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        signal: requestSignal,
      }, body);
    } catch (error) {
      if (isModelRequestTimeout(error, deadline) && !options?.signal?.aborted) {
        yield modelRequestTimeoutEvent("DeepSeek", this.timeoutMs);
        return;
      }
      throw error;
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "unknown error");
      yield { type: "error", code: `MODEL_HTTP_${response.status}`, message: `DeepSeek API error ${response.status}: ${errText}` };
      return;
    }

    if (!response.body) {
      yield { type: "error", message: "No response body" };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const usage = new ProviderUsage();
    let buffer = "";
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();

    // Chunk-level timeout: if no data arrives for 60s, abort the stream
    const CHUNK_TIMEOUT_MS = 60_000;
    const readWithTimeout = () => {
      let timer: ReturnType<typeof setTimeout>;
      return Promise.race([
        reader.read().finally(() => clearTimeout(timer)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Stream chunk timeout: no data received for 60s")), CHUNK_TIMEOUT_MS);
        }),
      ]);
    };

    try {
      while (true) {
        const { done, value } = await readWithTimeout();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          if (!data) continue;

          try {
            const parsed = JSON.parse(data);
            usage.recordOpenAI(parsed?.usage);
            if (parsed?.error) {
              const usageEvent = usage.take(false);
              if (usageEvent) yield usageEvent;
              yield { type: "error", message: parsed.error.message ?? "Stream error" };
              return;
            }
            const delta = parsed.choices?.[0]?.delta ?? {};

            if (delta.content) {
              yield { type: "text_chunk", text: delta.content };
            }

            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index as number;
                if (!toolCalls.has(idx)) {
                  toolCalls.set(idx, { id: tc.id ?? "", name: tc.function?.name ?? "", arguments: "" });
                }
                const entry = toolCalls.get(idx)!;
                if (tc.id) entry.id = tc.id;
                if (tc.function?.name) entry.name = tc.function.name;
                if (tc.function?.arguments) entry.arguments += tc.function.arguments;
              }
            }

            const finishReason = parsed.choices?.[0]?.finish_reason;
            if (finishReason === "length" && toolCalls.size === 0) {
              const usageEvent = usage.take(false);
              if (usageEvent) yield usageEvent;
              yield { type: "error", message: "输出被截断（max_tokens 限制），模型在生成完整回答前已用完输出 token。" };
              return;
            } else if (finishReason === "length") {
              // Output was truncated by the token limit — the tool call JSON is incomplete.
              // Report a clear error instead of a cryptic JSON parse failure.
              const names = [...toolCalls.values()].map((tc) => tc.name).join(", ");
              yield { type: "error", message: `输出被截断（max_tokens 限制），工具 ${names} 的参数 JSON 不完整。请拆分成更小的步骤，或在设置中提高模型输出 token 上限。` };
              toolCalls.clear();
            } else if (finishReason === "tool_calls" || (finishReason && toolCalls.size > 0)) {
              for (const [, tc] of toolCalls) {
                try {
                  yield {
                    type: "tool_call",
                    toolCall: {
                      id: tc.id,
                      name: tc.name,
                      arguments: JSON.parse(tc.arguments.trim()),
                    },
                  };
                } catch {
                  yield { type: "error", message: `Failed to parse tool arguments for ${tc.name}` };
                }
              }
              toolCalls.clear();
            }
          } catch {
            // skip malformed SSE lines
          }
        }
        if (done) break;
      }
      const usageEvent = usage.take(true);
      if (usageEvent) yield usageEvent;
      // Flush any tool calls not emitted due to missing/unexpected finish_reason
      for (const [, tc] of toolCalls) {
        try {
          yield {
            type: "tool_call",
            toolCall: { id: tc.id, name: tc.name, arguments: JSON.parse(tc.arguments.trim()) },
          };
        } catch {
          yield { type: "error", message: `Failed to parse tool arguments for ${tc.name}` };
        }
      }
      yield { type: "text_done" };
    } catch (err) {
      const usageEvent = usage.take(false);
      if (usageEvent) yield usageEvent;
      if (isModelRequestTimeout(err, deadline) && !options?.signal?.aborted) {
        yield modelRequestTimeoutEvent("DeepSeek", this.timeoutMs);
      } else if (err instanceof Error && err.name !== "AbortError") {
        yield { type: "error", message: err.message };
      }
    } finally {
      reader.releaseLock();
    }
  }

  async countTokens(messages: Message[]): Promise<number> {
    return messages.reduce((sum, m) => sum + Math.ceil(this.stringContent(m.content).length / 4), 0);
  }

  supportsModel(_modelId: string): boolean {
    return true; // OpenAI-compatible; accept any model ID
  }

  private stringContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (content === null || content === undefined) return "";
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }

  private adaptMessage(m: Message): Record<string, unknown> {
    const content = this.stringContent(m.content);
    const adapted: Record<string, unknown> = {
      role: m.role,
      // OpenAI-compatible APIs require content to be null (not "") when tool_calls is
      // present on an assistant message — sending "" causes some providers to reject
      // the message or fail to link tool results, causing the agent to loop.
      content: (m.toolCalls && m.toolCalls.length > 0) ? null : (content || null),
    };
    if (m.toolCalls) {
      adapted.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
      }));
    }
    if (m.toolCallId) {
      adapted.role = "tool";
      adapted.tool_call_id = m.toolCallId;
    }
    return adapted;
  }
}
