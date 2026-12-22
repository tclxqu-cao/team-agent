import { createHash } from 'node:crypto';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
export interface Finding { key: string; kind: string; detail: string; severe: boolean; peakRepeats?: number }
export interface Observation { at: number; type: string; [key: string]: unknown }
export interface QualityRun {
  daemonPid?: number; id: string; sessionId: string; owner: string; startedAt: number; updatedAt: number;
  endedAt?: number; outcome: 'running' | 'completed' | 'error' | 'aborted' | 'interrupted';
  runtimeVersion: string; sourceVersion: string; model: string; task: string;
  observations: Observation[]; dropped: number; findings: Finding[];
  steps: number; iterations: number; compactions: number; peakContextRatio: number;
}
export function normalizeError(text: string): string {
  return text.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<id>').replace(/:\d+:\d+/g, ':line:column')
    .replace(/\b\d{3,}\b/g, '<n>').slice(0, 500);
}

const ENVIRONMENT_ERROR_CODES = new Set([
  'desktop_offline',
  // Providers emit model_request_timeout as a terminal StreamEvent, while
  // AgentLoop uses model_transport_timeout for retry-exhausted exceptions.
  'model_request_timeout',
  'model_transport_timeout',
  'rate_limit',
  'rate_limited',
  'rate_limit_error',
  'overloaded_error',
  'insufficient_quota',
  'quota_exceeded',
]);
const ENVIRONMENT_ERROR_PATTERNS = [
  /\binvalid_api_key\b/i,
  /\bauthentication_error\b/i,
  /\bincorrect api key\b/i,
  /\binvalid (?:api key|x-api-key)\b/i,
  /\baccio 额度或认证失败[（(]error_code=402 unauthorized[）)]/i,
  // A gateway can relay a DNS failure without a code. Require the lookup to match the model endpoint.
  /\bPost "https?:\/\/([a-z0-9.-]+)(?::\d+)?\/(?:[^"\s]+\/)?chat\/completions": dial tcp: lookup \1: no such host\b/i,
  /\b(?:rate_limited|rate_limit_error|overloaded_error|insufficient_quota|quota_exceeded)\b/i,
  /\b(?:OpenAI|Anthropic|DeepSeek) API error (?:429|529)\b/i,
];
const TOOL_ERROR_BURST_THRESHOLD = 3;

function isEnvironmentError(event: Observation): boolean {
  if (ENVIRONMENT_ERROR_CODES.has(String(event.code ?? ''))) return true;
  const detail = String(event.message ?? event.code ?? '');
  return ENVIRONMENT_ERROR_PATTERNS.some(pattern => pattern.test(detail));
}

function isPolicyDenial(event: Observation): boolean {
  try {
    const payload = JSON.parse(String(event.preview ?? '')) as { code?: unknown };
    return payload?.code === 'TOOL_POLICY_DENIED';
  } catch {
    return false;
  }
}

function isExpectedWaitTimeout(call: Observation, result: Observation): boolean {
  return call.tool === 'wait_agent'
    && result.isError === true
    && /^Error: wait_agent timed out$/i.test(String(result.preview ?? '').trim());
}

/** Rules generate hypotheses, never correctness judgments. Only completed calls count as repeats. */
export function analyze(run: QualityRun): Finding[] {
  const findings = new Map<string, Finding>();
  const add = (kind: string, identity: string, detail: string, severe = false) => {
    const key = `${kind}:${digest(identity)}`; findings.set(key, { key, kind, detail, severe }); return key;
  };
  const calls = new Map<string, Observation>();
  const counts = new Map<string, number>();
  const priorFindings = new Map(run.findings.map(finding => [finding.key, finding]));
  const repairableToolErrors = new Set(run.findings
    .filter(finding => finding.kind === 'tool-error')
    .map(finding => finding.key));
  const completed: string[] = [];
  const beforeCompact = new Set<string>();
  let compacted = false;
  for (const event of run.observations) {
    if (event.type === 'tool_call') calls.set(String(event.callId), event);
    if (event.type === 'compacted') { compacted = true; for (const key of counts.keys()) beforeCompact.add(key); }
    if (event.type === 'tool_result') {
      const call = calls.get(String(event.callId)); if (!call) continue;
      // wait_agent uses a bounded wait as polling. Expiry leaves the child running,
      // so it is neither a failed tool call nor evidence of a repeated work cycle.
      if (isExpectedWaitTimeout(call, event)) continue;
      const signature = digest([call.tool, call.argumentsHash, event.resultHash, event.isError]);
      const count = (counts.get(signature) ?? 0) + 1; counts.set(signature, count);
      completed.push(signature);
      if (count >= 3) {
        // One finding per tool. Keep the largest single-signature count across
        // overlapping windows without summing different jobs or recounting calls.
        const key = `repeated-tool:${digest(String(call.tool))}`;
        const previous = findings.get(key) ?? priorFindings.get(key);
        const peakRepeats = Math.max(count, previous?.peakRepeats ?? 0);
        findings.set(key, {
          key, kind: 'repeated-tool', severe: false, peakRepeats,
          detail: `${call.tool}: identical arguments AND result observed at least ${peakRepeats} times. Verify whether polling or revalidation was necessary.`,
        });
      }
      if (compacted && beforeCompact.has(signature)) add('reread-after-compaction', String(call.tool), `${call.tool}: same request and result before/after compaction; investigate lost context`);
      if (event.isError && !isExpectedWaitTimeout(call, event)) {
        const kind = isPolicyDenial(event) ? 'policy-denial' : 'tool-error';
        const identity = `${call.tool}:${normalizeError(String(event.preview))}`;
        const key = add(kind, identity, `${call.tool}: ${String(event.preview).slice(0, 500)}`);
        if (kind === 'tool-error') repairableToolErrors.add(key);
      }
    }
    if (event.type === 'error' || event.type === 'fault') {
      const message = normalizeError(String(event.message ?? event.code ?? 'unknown'));
      const environmentError = event.type === 'error' && isEnvironmentError(event);
      const kind = event.type === 'fault' ? 'exception' : environmentError ? 'environment-error' : 'agent-error';
      add(kind, String(event.code ?? '') + message, message, event.type === 'fault');
    }
    if (event.type === 'watchdog') add('no-progress', 'idle', 'No observable progress outside user waits', true);
    if (event.type === 'request_context') {
      const sections = Object.values((event.systemSections ?? {}) as Record<string, { preview?: string }>);
      const previews = sections.map(section => section.preview).filter(value => value && value.length > 100);
      if (new Set(previews).size < previews.length) add('duplicate-context', 'sections', 'Identical long previews in different system sections; inspect full construction');
    }
  }
  if (repairableToolErrors.size >= TOOL_ERROR_BURST_THRESHOLD) {
    add('tool-error-burst', 'session',
      `${repairableToolErrors.size} distinct repairable tool failures in one run; inspect shared validation, feedback, retry and termination causes`, true);
  }
  for (const width of [2, 3, 4]) {
    for (let end = width * 3; end <= completed.length; end++) {
      const block = completed.slice(end - width * 3, end - width * 2);
      const signature = block.join();
      if (signature !== completed.slice(end - width * 2, end - width).join() ||
          signature !== completed.slice(end - width, end).join()) continue;
      // A single repeated signature is already reported as repeated-tool.
      if (block.every(step => step === block[0])) continue;
      // A two-call cycle can also match the four-call window.
      if (width === 4 && block[0] === block[2] && block[1] === block[3]) continue;
      add('step-cycle', `width-${width}`, `A ${width}-step completed-call/result sequence repeated at least three times; suspected cycle`, true);
      break;
    }
  }
  if (run.compactions >= 3) add('compaction-churn', 'churn', `${run.compactions} compactions during this run; inspect summary retention and input growth`);
  if (run.peakContextRatio >= 0.9) add('context-pressure', 'pressure', `Peak estimated context utilization ${Math.round(run.peakContextRatio * 100)}%; not by itself a defect`);
  return [...findings.values()];
}
