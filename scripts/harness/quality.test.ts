import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyze, type QualityRun } from './quality-analysis.js';
import { QualityStore, sourceVersion } from './quality-store.js';

function run(id: string, sessionId = id, runtimeVersion = 'v1'): QualityRun {
  return { id, sessionId, runtimeVersion, sourceVersion: 'source1', owner: 'test', startedAt: Date.now(), updatedAt: Date.now(),
    outcome: 'completed', endedAt: Date.now(), model: 'model1', task: 'test', observations: [], dropped: 0, findings: [],
    steps: 0, iterations: 1, compactions: 0, peakContextRatio: 0.1 };
}
function call(q: QualityRun, index: number, result: string, tool = 'read', isError = false) {
  q.observations.push({ at: index, type: 'tool_call', tool, callId: String(index), argumentsHash: tool },
    { at: index, type: 'tool_result', callId: String(index), resultHash: result, preview: result, ...(isError ? { isError: true } : {}) }); q.steps++;
}
describe('cross-session quality evidence', () => {
  it('versions the desktop AI Hub relay and Chrome bridge used by observed model runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quality-source-version-'));
    const write = (path: string, content: string) => {
      const target = join(dir, path);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, content);
    };
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      write('packages/core/src/index.ts', 'export const core = 1;\n');
      write('packages/desktop/main/ai-hub/manager.ts', 'export const relay = 1;\n');
      write('packages/desktop/chrome-extension/page-actions.js', 'const bridge = 1;\n');
      write('unrelated.txt', 'first\n');

      const initial = sourceVersion(dir);
      write('packages/desktop/main/ai-hub/manager.ts', 'export const relay = 2;\n');
      const afterDesktopRelay = sourceVersion(dir);
      write('packages/desktop/chrome-extension/page-actions.js', 'const bridge = 2;\n');
      const afterChromeBridge = sourceVersion(dir);
      write('unrelated.txt', 'second\n');

      expect(initial).not.toBe('unknown');
      expect(afterDesktopRelay).not.toBe(initial);
      expect(afterChromeBridge).not.toBe(afterDesktopRelay);
      expect(sourceVersion(dir)).toBe(afterChromeBridge);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags identical completed calls, but not polling whose result changes', () => {
    const a = run('a'), b = run('b');
    for (let i = 0; i < 3; i++) { call(a, i, 'same'); call(b, i, `progress-${i}`); }
    expect(analyze(a).some(f => f.kind === 'repeated-tool')).toBe(true);
    expect(analyze(b)).toEqual([]);
  });
  it('keeps the strongest repeat evidence when a burst outlives the observation window', () => {
    const q = run('rolling-bash');
    for (let i = 0; i < 5; i++) call(q, i, 'Bash job a: running', 'bash');
    q.findings = analyze(q);
    q.observations.splice(0, 4); // Two call/result pairs expired.
    q.dropped = 4;
    call(q, 5, 'Command exited with status 1', 'bash', true);
    call(q, 6, 'Invalid parameters', 'bash', true);
    call(q, 7, 'Command timed out', 'bash', true);

    q.findings = analyze(q);
    expect(q.findings).toContainEqual(expect.objectContaining({
      key: 'repeated-tool:9b40441ac1aa53b6cd7f', severe: false, detail: expect.stringContaining('5 times'),
    }));
    expect(q.findings).toContainEqual(expect.objectContaining({
      key: 'tool-error-burst:d4cd9053a12d5c8ed47e', severe: true,
    }));
    expect(analyze(q)).toEqual(q.findings);
  });
  it('keeps separate repeat peaks per tool without adding different results together', () => {
    const q = run('different-jobs');
    for (let i = 0; i < 5; i++) call(q, i, 'Bash job a: running', 'bash');
    for (let i = 5; i < 8; i++) call(q, i, 'Bash job b: running', 'bash');
    for (let i = 8; i < 11; i++) call(q, i, 'User answered', 'ask_user');

    expect(analyze(q)).toMatchObject([
      { kind: 'repeated-tool', detail: expect.stringContaining('5 times'), severe: false },
      { kind: 'repeated-tool', detail: expect.stringContaining('3 times'), severe: false },
    ]);
    q.findings = analyze(q);
    for (let i = 11; i < 14; i++) call(q, i, 'Bash job b: running', 'bash');
    expect(analyze(q)[0].detail).toContain('6 times');
  });
  it('does not combine different requests with the same failure into repeats or a burst', () => {
    const q = run('different-urls');
    for (let i = 0; i < 4; i++) {
      call(q, i, 'HTTP 404: Not Found', 'web_fetch', true);
      q.observations[i * 2].argumentsHash = String(i);
    }
    expect(analyze(q)).toMatchObject([{ kind: 'tool-error', severe: false }]);
  });
  it.each([
    ['a running bash job', 'bash', 'Bash job fixture-job: running'],
    ['an empty desktop observation', 'computer', '{"source":"accessibility","revision":"fixture","coverage":"complete","nodeCount":0}'],
  ])('reports repeated checks of %s as a single-tool finding', (_label, tool, result) => {
    const q = run('repeated-check');
    for (let index = 0; index < 12; index++) call(q, index, result, tool);

    expect(analyze(q)).toMatchObject([{ kind: 'repeated-tool', severe: false }]);
  });
  it.each([
    { tools: ['read', 'search'], repeats: 6, key: 'step-cycle:72053de24fe37a0a0cd8' },
    { tools: ['read', 'search', 'read'], repeats: 3, key: 'step-cycle:4e722ebd670a0802a2fe' },
    { tools: ['read', 'search', 'list', 'fetch'], repeats: 3, key: 'step-cycle:05fb0c8cb5519bd2c5ea' },
  ])('reports the shortest true cycle for $tools', ({ tools, repeats, key }) => {
    const q = run('multi-step-cycle');
    for (let index = 0; index < tools.length * repeats; index++) {
      call(q, index, 'unchanged', tools[index % tools.length]);
    }

    expect(analyze(q).filter(finding => finding.kind === 'step-cycle')).toMatchObject([{ key, severe: true }]);
  });
  it('ignores a bounded wait_agent timeout when a later poll completes', () => {
    const q = run('wait-timeout-then-complete');
    call(q, 1, 'Error: wait_agent timed out', 'wait_agent', true);
    call(q, 2, JSON.stringify({ status: 'completed', summary: 'done' }), 'wait_agent');

    expect(analyze(q)).toEqual([]);
  });
  it('does not treat repeated bounded wait_agent timeouts as wasted work or a step cycle', () => {
    const q = run('repeated-wait-timeouts');
    for (let i = 0; i < 6; i++) call(q, i, 'Error: wait_agent timed out', 'wait_agent', true);
    call(q, 7, JSON.stringify({ status: 'completed', summary: 'done' }), 'wait_agent');

    expect(analyze(q)).toEqual([]);
  });
  it('retains genuine wait_agent and non-wait timeout failures as counterexamples', () => {
    const childFailure = run('child-failure');
    call(childFailure, 1, JSON.stringify({
      status: 'failed', code: 'AGENT_TIMEOUT', error: 'Sub-agent exceeded its execution budget',
    }), 'wait_agent', true);
    const bashFailure = run('bash-timeout');
    call(bashFailure, 1, 'Error: wait_agent timed out', 'bash', true);

    expect(analyze(childFailure)).toMatchObject([{ kind: 'tool-error', severe: false }]);
    expect(analyze(bashFailure)).toMatchObject([{ kind: 'tool-error', severe: false }]);
  });
  it.each([
    ['one bounded wait', [
      { at: 1, type: 'tool_call', tool: 'wait_agent', callId: 'wait-a', argumentsHash: 'agent-a' },
      { at: 2, type: 'tool_result', callId: 'wait-a', resultHash: 'timeout', isError: true, preview: 'Error: wait_agent timed out' },
    ]],
    ['parallel bounded waits', [
      { at: 1, type: 'tool_call', tool: 'wait_agent', callId: 'wait-a', argumentsHash: 'agent-a' },
      { at: 1, type: 'tool_call', tool: 'wait_agent', callId: 'wait-b', argumentsHash: 'agent-b' },
      { at: 2, type: 'tool_result', callId: 'wait-a', resultHash: 'timeout', isError: true, preview: 'Error: wait_agent timed out' },
      { at: 2, type: 'tool_result', callId: 'wait-b', resultHash: 'timeout', isError: true, preview: 'Error: wait_agent timed out' },
    ]],
    ['a bounded wait followed by completion', [
      { at: 1, type: 'tool_call', tool: 'wait_agent', callId: 'wait-a-1', argumentsHash: 'agent-a' },
      { at: 2, type: 'tool_result', callId: 'wait-a-1', resultHash: 'timeout', isError: true, preview: 'Error: wait_agent timed out' },
      { at: 3, type: 'tool_call', tool: 'wait_agent', callId: 'wait-a-2', argumentsHash: 'agent-a' },
      { at: 4, type: 'tool_result', callId: 'wait-a-2', resultHash: 'completed', isError: false, preview: '{"status":"completed"}' },
    ]],
  ])('does not classify %s as a tool error', (_label, observations) => {
    const q = run('polling');
    q.observations.push(...observations);
    expect(analyze(q)).toEqual([]);
  });
  it('keeps genuine wait_agent and other tool failures as tool errors', () => {
    const missingAgent = run('missing-agent');
    missingAgent.observations.push(
      { at: 1, type: 'tool_call', tool: 'wait_agent', callId: 'wait', argumentsHash: 'missing' },
      { at: 2, type: 'tool_result', callId: 'wait', resultHash: 'missing', isError: true,
        preview: 'Error: No running sub-agent found' },
    );
    const bashTimeout = run('bash-timeout');
    bashTimeout.observations.push(
      { at: 1, type: 'tool_call', tool: 'bash', callId: 'bash', argumentsHash: 'sleep' },
      { at: 2, type: 'tool_result', callId: 'bash', resultHash: 'timeout', isError: true,
        preview: 'Error: wait_agent timed out' },
    );

    expect(analyze(missingAgent)).toMatchObject([{ kind: 'tool-error' }]);
    expect(analyze(bashTimeout)).toMatchObject([{ kind: 'tool-error' }]);
  });
  it('detects cycles while events continue, errors and compaction rereads', () => {
    const q = run('a');
    for (let i = 0; i < 6; i++) call(q, i, 'same', i % 2 ? 'search' : 'read');
    q.observations.push({ at: 7, type: 'compacted' }); call(q, 8, 'same', 'read');
    q.observations.push({ at: 9, type: 'error', code: 'context_limit', message: 'context exceeded' });
    expect(analyze(q).map(f => f.kind)).toEqual(expect.arrayContaining(['step-cycle', 'reread-after-compaction', 'agent-error']));
  });
  it('separates structured environment failures from repairable agent errors', () => {
    const offline = run('offline');
    offline.observations.push({ at: 1, type: 'error', code: 'desktop_offline', message: 'AI Hub desktop offline' });
    const timeout = run('timeout');
    timeout.observations.push({ at: 1, type: 'error', code: 'model_transport_timeout', message: 'The operation was aborted due to timeout' });
    const aiHubTimeout = run('aihub-timeout');
    aiHubTimeout.observations.push({ at: 1, type: 'error', code: 'model_request_timeout',
      message: 'AI Hub 抓取回复超过 240 秒（deepseek）：站点可能未登录、被限流或选择器漂移' });
    const apiProviderTimeout = run('api-provider-timeout');
    apiProviderTimeout.observations.push({ at: 1, type: 'error', code: 'model_request_timeout',
      message: 'OpenAI 单次请求超过 120 秒，已停止等待' });
    const openAiAuth = run('openai-auth');
    openAiAuth.observations.push({ at: 1, type: 'error', message: 'OpenAI API error 401: {"error":{"message":"Incorrect API key provided","type":"invalid_api_key"}}' });
    const anthropicAuth = run('anthropic-auth');
    anthropicAuth.observations.push({ at: 1, type: 'error', message: 'Anthropic API error 401: authentication_error: invalid x-api-key' });
    const openAiCapacity = run('openai-capacity');
    openAiCapacity.observations.push({ at: 1, type: 'error', message: 'OpenAI API error 429: {"error":{"message":"concurrency reached, current: 6, limit: 5","type":"rate_limited"}}' });
    const anthropicCapacity = run('anthropic-capacity');
    anthropicCapacity.observations.push({ at: 1, type: 'error', message: 'Anthropic API error 529: {"error":{"type":"overloaded_error","message":"Overloaded"}}' });
    const structuredCapacity = run('structured-capacity');
    structuredCapacity.observations.push({ at: 1, type: 'error', code: 'rate_limit_error', message: 'request throttled' });
    const contextLimit = run('context-limit');
    contextLimit.observations.push({ at: 1, type: 'error', code: 'context_limit', message: 'context exceeded' });
    const generic = run('generic');
    generic.observations.push({ at: 1, type: 'error', message: 'application invariant failed after HTTP 401' });
    const generic429 = run('generic-429');
    generic429.observations.push({ at: 1, type: 'error', message: 'application invariant failed after HTTP 429' });
    const internalConcurrency = run('internal-concurrency');
    internalConcurrency.observations.push({ at: 1, type: 'error', message: 'internal semaphore: concurrency reached unexpectedly' });

    expect(analyze(offline)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(timeout)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(aiHubTimeout)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(apiProviderTimeout)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(openAiAuth)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(anthropicAuth)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(openAiCapacity)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(anthropicCapacity)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(structuredCapacity)).toMatchObject([{ kind: 'environment-error', severe: false }]);
    expect(analyze(contextLimit)).toMatchObject([{ kind: 'agent-error', severe: false }]);
    expect(analyze(generic)).toMatchObject([{ kind: 'agent-error', severe: false }]);
    expect(analyze(generic429)).toMatchObject([{ kind: 'agent-error', severe: false }]);
    expect(analyze(internalConcurrency)).toMatchObject([{ kind: 'agent-error', severe: false }]);
  });
  it.each([
    ['bash', 'shell operators are denied by the selected policy'],
    ['bash', 'executable is not allowed by the selected policy'],
    ['glob', 'read path is outside the allowed roots'],
    ['read_file', 'requested read path does not exist'],
  ])('records %s policy enforcement separately from repairable tool failures', (tool, message) => {
    const q = run(`policy-${tool}-${message}`);
    call(q, 1, JSON.stringify({ code: 'TOOL_POLICY_DENIED', message }), tool, true);
    expect(analyze(q)).toMatchObject([{ kind: 'policy-denial', severe: false }]);
  });
  it('keeps genuine and unstructured tool failures repairable', () => {
    const structured = run('structured-tool-error');
    call(structured, 1, JSON.stringify({ code: 'EIO', message: 'disk read failed' }), 'read_file', true);
    const unstructured = run('unstructured-tool-error');
    call(unstructured, 1, 'Error: TOOL_POLICY_DENIED was mentioned by the command', 'bash', true);

    expect(analyze(structured)).toMatchObject([{ kind: 'tool-error', severe: false }]);
    expect(analyze(unstructured)).toMatchObject([{ kind: 'tool-error', severe: false }]);
  });
  it('escalates three distinct genuine tool failures from one run', () => {
    const q = run('tool-error-burst');
    call(q, 1, 'ENOENT: missing source file', 'read_file', true);
    call(q, 2, 'Command failed: rg missing symbol', 'bash', true);
    call(q, 3, 'No valid hunks found in patch', 'apply_patch', true);

    expect(analyze(q)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'tool-error', severe: false }),
      expect.objectContaining({ kind: 'tool-error-burst', severe: true }),
    ]));
  });
  it('counts a Bot version conflict but excludes denied delegation across observation rollover', () => {
    const q = run('bot-delegation');
    call(q, 1, JSON.stringify({ code: 'TOOL_POLICY_DENIED', message: '请先在 Bot 设置中允许其他 Agent 调用' }), 'bot_delegate', true);
    call(q, 2, 'Bot 已更新，请重新读取后再操作', 'bot_update', true);
    call(q, 3, "KeyError: 'id'", 'bash', true);
    q.findings = analyze(q);
    expect(q.findings.map(finding => finding.kind)).toEqual(['policy-denial', 'tool-error', 'tool-error']);

    q.dropped = q.observations.length;
    q.observations = [];
    call(q, 4, 'Patch hunk line counts do not match its @@ header.', 'apply_patch', true);
    expect(analyze(q)).toContainEqual(expect.objectContaining({
      key: 'tool-error-burst:d4cd9053a12d5c8ed47e', severe: true, detail: expect.stringContaining('3 distinct'),
    }));
  });
  it('retains earlier tool failures when the bounded observation window rolls over', () => {
    const q = run('tool-error-burst-after-rollover');
    q.findings = [
      { key: 'tool-error:first', kind: 'tool-error', detail: 'first failure', severe: false },
      { key: 'tool-error:second', kind: 'tool-error', detail: 'second failure', severe: false },
    ];
    call(q, 1, 'No valid hunks found in patch', 'apply_patch', true);

    expect(analyze(q)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'tool-error-burst', severe: true }),
    ]));
  });
  it('does not count policy denials, bounded waits, or fewer than three failures as a burst', () => {
    const q = run('not-a-tool-error-burst');
    call(q, 1, JSON.stringify({ code: 'TOOL_POLICY_DENIED', message: 'command denied' }), 'bash', true);
    call(q, 2, 'Error: wait_agent timed out', 'wait_agent', true);
    call(q, 3, 'ENOENT: missing source file', 'read_file', true);
    call(q, 4, 'No valid hunks found in patch', 'apply_patch', true);

    expect(analyze(q).some(finding => finding.kind === 'tool-error-burst')).toBe(false);
  });
  it.each(['tool-error-burst', 'step-cycle'])('keeps the %s trace when the cohort summary exceeds the repair budget', (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'quality-evidence-budget-'));
    try {
      const store = new QualityStore(dir);
      const representative = (id: string) => {
        const q = run(id);
        q.observations.push({ at: 0, type: 'request_context', iteration: 1, messageCount: 3,
          systemSections: { projectContext: { characters: 20, preview: 'Project instructions' } } });
        if (kind === 'tool-error-burst') {
          call(q, 1, 'Command exited with status 1', 'bash', true);
          call(q, 2, 'File not found', 'read_file', true);
          call(q, 3, 'Request timed out', 'web_fetch', true);
        } else {
          q.observations.push({ at: 1, type: 'compacted', summary: 'Retained the last verified checkpoint.' });
          q.compactions = 1;
          for (let index = 2; index < 8; index++) call(q, index, 'unchanged', index % 2 ? 'read' : 'search');
        }
        q.findings = analyze(q);
        return q;
      };
      const first = representative('first-affected');
      const second = representative('second-affected');
      const polling = run('polling-counterexample', 'polling-counterexample', 'v2');
      call(polling, 1, 'Error: wait_agent timed out', 'wait_agent', true);
      call(polling, 2, '{"status":"completed"}', 'wait_agent');
      polling.findings = analyze(polling);
      const hypothesis = first.findings.find(finding => finding.kind === kind)!.key;
      const background = Array.from({ length: 20 }, (_, index) => {
        const id = `background-${index}`;
        const q = run(id, id, `0123456789abcdef012345${String(index).padStart(2, '0')}`);
        q.model = 'openai/group/diagnostic-background-model';
        q.peakContextRatio = 0.12123456;
        q.findings = Array.from({ length: 26 }, (_, issue) => ({
          key: `tool-error:0123456789abcdef01${String(issue).padStart(2, '0')}`,
          kind: 'tool-error', detail: 'Background finding', severe: false,
        }));
        return q;
      });

      const evidence = store.evidence(hypothesis, [first, second, polling, ...background]);
      const original = JSON.stringify(evidence);
      expect(JSON.stringify(evidence.summary).length).toBeGreaterThan(96_000);
      const focusedIssue = evidence.summary.issues.find(issue => issue.key === hypothesis);
      expect(focusedIssue?.cohorts).toHaveLength(20);

      const serialized = store.serializeEvidence(evidence);
      expect(serialized.length).toBeLessThanOrEqual(96_000);
      const packet = JSON.parse(serialized);
      expect(packet.summary).toMatchObject({ runs: 23, sessions: 23, truncated: true });
      expect(packet.summary.issues.find((issue: { key: string }) => issue.key === hypothesis)).toEqual(focusedIssue);
      expect(packet.representatives.map((sample: QualityRun) => sample.observations))
        .toEqual([first.observations, second.observations]);
      expect(packet.counterexamples[0]).toMatchObject({ runtimeVersion: 'v2', observations: polling.observations });
      expect(JSON.stringify(evidence)).toBe(original);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps the triggering finding and trace when sample metadata alone is oversized', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quality-evidence-metadata-'));
    try {
      const store = new QualityStore(dir);
      const trigger = { key: 'agent-error:trigger', kind: 'agent-error', detail: 'Model request failed', severe: true };
      const representatives = ['first', 'second', 'third'].map(id => {
        const q = run(id);
        q.task = 'a'.repeat(8000);
        q.findings = [trigger, ...Array.from({ length: 99 }, (_, index) => ({
          key: `tool-error:${index}`, kind: 'tool-error', detail: 'x'.repeat(500), severe: false,
        }))];
        q.observations.push({ at: 1, type: 'error', message: trigger.detail });
        return q;
      });

      const serialized = store.serializeEvidence(store.evidence(trigger.key, representatives));
      expect(serialized.length).toBeLessThanOrEqual(96_000);
      expect(JSON.parse(serialized).representatives).toEqual(representatives.map(q => ({
        ...q, task: q.task.slice(0, 1600), findings: [trigger], evidenceTruncated: true,
      })));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps the triggering trace when even its own cohort table exceeds the repair budget', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quality-evidence-focus-budget-'));
    try {
      const store = new QualityStore(dir);
      const trigger = { key: 'agent-error:trigger', kind: 'agent-error', detail: 'Model request failed', severe: true };
      const affected = run('affected');
      affected.findings = [trigger];
      affected.observations = [{ at: 1, type: 'error', message: trigger.detail }];
      const otherCohorts = Array.from({ length: 19 }, (_, index) => {
        const q = run(`cohort-${index}`);
        q.model = `model-${index}-` + 'x'.repeat(6000);
        return q;
      });
      const evidence = store.evidence(trigger.key, [affected, ...otherCohorts]);
      expect(JSON.stringify(evidence.summary.issues[0]).length).toBeGreaterThan(96_000);

      const serialized = store.serializeEvidence(evidence);
      expect(serialized.length).toBeLessThanOrEqual(96_000);
      const packet = JSON.parse(serialized);
      expect(packet.summary).toMatchObject({
        sessions: 20, truncated: true, issues: [{ key: trigger.key, sessions: 1, cohorts: [] }],
      });
      expect(packet.representatives[0]).toMatchObject({
        findings: [trigger], observations: affected.observations,
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('serializes small evidence packets without dropping progressing poll results', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quality-evidence-small-'));
    try {
      const store = new QualityStore(dir);
      const affected = run('affected');
      const polling = run('progressing-poll');
      for (let index = 0; index < 3; index++) {
        call(affected, index, 'unchanged');
        call(polling, index, `progress-${index}`, 'wait_agent');
      }
      affected.findings = analyze(affected);
      polling.findings = analyze(polling);
      expect(polling.findings).toEqual([]);
      const evidence = store.evidence(affected.findings[0].key, [affected, polling]);
      expect(store.serializeEvidence(evidence)).toBe(JSON.stringify(evidence));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('samples the latest matching turn per session unless an affected turn triggered the review', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quality-evidence-representatives-'));
    try {
      const store = new QualityStore(dir);
      const previous = run('previous', 'shared-session', 'v1');
      const latest = run('latest', 'shared-session', 'v2');
      const other = run('other', 'other-session', 'v1');
      for (const affected of [previous, latest, other]) {
        for (let index = 0; index < 3; index++) call(affected, index, 'unchanged');
        affected.findings = analyze(affected);
      }
      const poll = run('poll', 'shared-session', 'v2');
      call(poll, 1, 'Error: wait_agent timed out', 'wait_agent', true);
      call(poll, 2, '{"status":"completed"}', 'wait_agent');
      poll.findings = analyze(poll);
      const key = latest.findings[0].key;
      const records = [poll, latest, other, previous];

      const ordinary = store.evidence(key, records);
      expect(ordinary.representatives.map(sample => sample.id)).toEqual(['latest', 'other']);
      expect(ordinary.counterexamples.map(sample => sample.id)).toEqual(['poll']);
      expect(store.evidence(key, records, previous.id).representatives.map(sample => sample.id))
        .toEqual(['previous', 'other']);
      expect(store.evidence(key, records, poll.id).representatives).toEqual(ordinary.representatives);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('persists across owners/restarts, counts sessions rather than turns, and separates runtime cohorts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quality-store-'));
    try {
      const first = new QualityStore(dir); const second = new QualityStore(dir);
      for (const [id, session] of [['a', 's1'], ['b', 's1'], ['c', 's2'], ['d', 's3']]) {
        const q = run(id, session); for (let i = 0; i < 3; i++) call(q, i, 'same'); q.findings = analyze(q); first.save(q);
      }
      second.save(run('new', 's4', 'v2'));
      const stats = new QualityStore(dir).summarize();
      expect(stats.sessions).toBe(4); expect(stats.issues[0].sessions).toBe(3);
      expect(stats.issues[0].cohorts.find(c => c.runtimeVersion === 'v2')?.rate).toBe(0);
      expect(first.claim('issue-v1')).toBe(true); expect(second.claim('issue-v1')).toBe(false);
      expect(second.claim('issue-v2')).toBe(true);
      const evidence = second.evidence(stats.issues[0].key);
      expect(evidence.representatives.length).toBe(3); expect(evidence.counterexamples.length).toBe(1);
      expect(JSON.parse(second.serializeEvidence(evidence)).limitations).toContain('No automatic');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

import { vi } from 'vitest';
import { HarnessCompanion } from './daemon-service.js';
import type { HarnessConfig, HarnessTask } from './supervisor.js';
it('dispatches across three distinct sessions, survives restart, and does not blame a clean new runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-companion-'));
  const repair = vi.fn(async () => ({ status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required' }));
  const config = { sourceRoot: process.cwd(), idleTimeoutMs: 10000 } as HarnessConfig;
  const store = new QualityStore(dir);
  let service = new HarnessCompanion(config, () => {}, repair, store);
  const finish = (id: string, sessionId: string, version = 'v1', repeat = true) => {
    service.receive({ type: 'begin', id, sessionId, input: 'test', workingDirectory: '/tmp', runtimeVersion: version });
    for (let i = 0; i < (repeat ? 3 : 1); i++) {
      service.receive({ type: 'progress', id, eventType: 'tool_call', data: { type: 'tool_call', tool: 'read', callId: String(i), argumentsHash: 'same' } });
      service.receive({ type: 'progress', id, eventType: 'tool_result', data: { type: 'tool_result', callId: String(i), resultHash: 'same' } });
    }
    service.receive({ type: 'progress', id, eventType: 'done', data: { type: 'done' } });
    service.receive({ type: 'end', id });
  };
  try {
    finish('1', 'session1'); finish('2', 'session1'); finish('3', 'session2');
    expect(repair).not.toHaveBeenCalled();
    finish('4', 'session3'); await new Promise(resolve => setTimeout(resolve, 0));
    expect(repair).toHaveBeenCalledTimes(1);
    const packet = JSON.parse(repair.mock.calls[0][1]); expect(packet.representatives.length).toBe(3);
    await service.close(); service = new HarnessCompanion(config, () => {}, repair, new QualityStore(dir));
    finish('5', 'session4'); finish('6', 'session5', 'v2', false);
    expect(repair).toHaveBeenCalledTimes(1);
    const state = store.summarize(); expect(state.repairs.length).toBe(1);
    expect(state.issues[0].cohorts.find(cohort => cohort.runtimeVersion === 'v2')?.rate).toBe(0);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it.each([
  { name: 'a context limit error', error: { code: 'context_limit', message: 'exceeded' } },
  { name: 'an unclassified Accio disconnect', error: { message: 'Accio（阿里）: connection lost mid-reply' } },
  { name: 'a gateway 502 without a DNS failure', error: { message: 'LongCat: invalid response (502: you can retry your request)' } },
  { name: 'a lookup failure for a different host', error: {
    message: 'Post "https://model.example/v1/chat/completions": dial tcp: lookup internal.example: no such host',
  } },
])('sends $name for immediate diagnosis without waiting for another session', async ({ error }) => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-error-'));
  const repair = vi.fn(async (_task: HarnessTask, _message: string) => ({
    status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required',
  }));
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, new QualityStore(dir));
  try {
    service.receive({ type: 'begin', id: 'one', sessionId: 's', input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v1' });
    service.receive({ type: 'progress', id: 'one', eventType: 'error', data: { type: 'error', ...error } });
    expect(repair).toHaveBeenCalledTimes(1);
    const evidence = JSON.parse(repair.mock.calls[0][1]);
    expect(evidence.hypothesis).toMatch(/^agent-error:/);
    expect(evidence.summary.sessions).toBe(1);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it('sends the triggering tool failure burst when an older turn from the same session also matched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-tool-error-burst-'));
  const repair = vi.fn(async (_task: HarnessTask, _message: string, _signal: AbortSignal) => ({
    status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required',
  }));
  const store = new QualityStore(dir);
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, store);
  const failure = (callId: string, tool: string, preview: string) => {
    service.receive({ type: 'progress', id: 'burst', eventType: 'tool_call', data: {
      type: 'tool_call', tool, callId, argumentsHash: callId,
    } });
    service.receive({ type: 'progress', id: 'burst', eventType: 'tool_result', data: {
      type: 'tool_result', callId, resultHash: preview, preview, isError: true,
    } });
  };
  try {
    const previous = run('previous', 'burst-session', 'v1');
    const independent = run('independent', 'independent-session', 'v1');
    for (const affected of [previous, independent]) {
      affected.startedAt = 1;
      affected.model = 'openai/fixture';
      call(affected, 1, 'Command failed: missing directory', 'bash', true);
      call(affected, 2, 'Command failed: missing file', 'bash', true);
      call(affected, 3, 'Command failed: malformed input', 'bash', true);
      affected.findings = analyze(affected);
      store.save(affected);
    }
    const polling = run('polling', 'polling-session', 'v2');
    polling.model = 'magpie/fixture';
    call(polling, 1, 'Error: wait_agent timed out', 'wait_agent', true);
    call(polling, 2, '{"status":"completed"}', 'wait_agent');
    polling.findings = analyze(polling);
    store.save(polling);

    service.receive({ type: 'begin', id: 'burst', sessionId: 'burst-session', input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v2' });
    service.receive({ type: 'observation', sessionId: 'burst-session', data: {
      type: 'request_context', iteration: 1, providerId: 'magpie', modelId: 'fixture',
    } });
    failure('read-1', 'read_file', 'ENOENT: missing source file');
    failure('bash-2', 'bash', 'Command failed: rg missing symbol');
    expect(repair).not.toHaveBeenCalled();
    failure('patch-3', 'apply_patch', 'No valid hunks found in patch');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(repair).toHaveBeenCalledTimes(1);
    const evidence = JSON.parse(repair.mock.calls[0][1]);
    expect(evidence.hypothesis).toMatch(/^tool-error-burst:/);
    expect(evidence.representatives.map((sample: QualityRun) => sample.id)).toEqual(['burst', 'independent']);
    expect(evidence.representatives[0]).toMatchObject({
      runtimeVersion: 'v2',
      model: 'magpie/fixture',
      observations: expect.arrayContaining([
        expect.objectContaining({ type: 'tool_result', callId: 'patch-3', isError: true }),
      ]),
    });
    expect(evidence.counterexamples).toMatchObject([{ id: 'polling', observations: polling.observations }]);
    expect(evidence.summary.issues).toContainEqual(expect.objectContaining({
      key: evidence.hypothesis, sessions: 2, totalSessions: 3,
    }));
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it.each([
  {
    name: 'OpenAI invalid API key', providerId: 'openai', modelId: 'test',
    message: 'OpenAI API error 401: {"error":{"message":"Incorrect API key provided","type":"invalid_api_key"}}',
  },
  {
    name: 'Accio wrapped 402 unauthorized', providerId: 'magpie', modelId: 'accio/minimax-m4',
    message: 'Accio（阿里）: connection lost mid-reply (accio 额度或认证失败（error_code=402 unauthorized）)',
  },
  {
    name: 'Accio direct 402 unauthorized', providerId: 'magpie', modelId: 'accio/minimax-m4',
    message: 'Accio 额度或认证失败(error_code=402 Unauthorized)',
  },
  {
    name: 'LongCat upstream DNS failure wrapped in a 502', providerId: 'magpie', modelId: 'longcat/LongCat-2.6-Flash-Preview',
    message: 'LongCat: Post "https://api.longcat.chat/openai/v1/chat/completions": dial tcp: lookup api.longcat.chat: no such host (502: you can retry your request)',
  },
  {
    name: 'a chat completion DNS failure without the gateway wrapper', providerId: 'magpie', modelId: 'fixture',
    message: 'Post "https://model.example/v1/chat/completions": dial tcp: lookup model.example: no such host',
  },
])('records $name without dispatching a source repair', async ({ providerId, modelId, message }) => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-model-error-'));
  const repair = vi.fn(async () => ({ status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required' }));
  const store = new QualityStore(dir);
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, store);
  try {
    for (let index = 0; index < 3; index++) {
      const id = `model-error-${index}`;
      service.receive({ type: 'begin', id, sessionId: id, input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v1' });
      service.receive({ type: 'observation', sessionId: id, data: { type: 'request_context', iteration: 1, providerId, modelId } });
      service.receive({ type: 'progress', id, eventType: 'error', data: { type: 'error', message } });
      service.receive({ type: 'end', id });
    }

    expect(repair).not.toHaveBeenCalled();
    const runs = store.runs();
    expect(runs.map(run => run.outcome)).toEqual(['error', 'error', 'error']);
    expect(store.summarize(runs).issues).toMatchObject([{
      kind: 'environment-error', sessions: 3,
      cohorts: [{ runtimeVersion: 'v1', model: `${providerId}/${modelId}`, sessions: 3 }],
    }]);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it('records provider capacity exhaustion without dispatching a source repair', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-model-capacity-error-'));
  const repair = vi.fn(async () => ({ status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required' }));
  const store = new QualityStore(dir);
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, store);
  try {
    service.receive({ type: 'begin', id: 'capacity', sessionId: 'capacity-session', input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v1' });
    service.receive({ type: 'progress', id: 'capacity', eventType: 'error', data: {
      type: 'error',
      message: 'OpenAI API error 429: {"error":{"message":"concurrency reached, current: 6, limit: 5","type":"rate_limited"}}',
    } });

    expect(repair).not.toHaveBeenCalled();
    expect(store.summarize().issues).toMatchObject([{ kind: 'environment-error', sessions: 1 }]);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it('does not dispatch a repair for bounded wait_agent polling across sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-wait-agent-polling-'));
  const repair = vi.fn(async () => ({ status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required' }));
  const store = new QualityStore(dir);
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, store);
  try {
    for (let index = 0; index < 3; index++) {
      const id = `poll-${index}`;
      service.receive({ type: 'begin', id, sessionId: id, input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v1' });
      service.receive({ type: 'progress', id, eventType: 'tool_call', data: {
        type: 'tool_call', tool: 'wait_agent', callId: `wait-${index}`, argumentsHash: `agent-${index}`,
      } });
      service.receive({ type: 'progress', id, eventType: 'tool_result', data: {
        type: 'tool_result', callId: `wait-${index}`, resultHash: 'timeout', isError: true,
        preview: 'Error: wait_agent timed out',
      } });
      service.receive({ type: 'progress', id, eventType: 'done', data: { type: 'done' } });
      service.receive({ type: 'end', id });
    }

    expect(repair).not.toHaveBeenCalled();
    expect(store.summarize().issues).toEqual([]);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it.each([
  ['desktop offline', 'desktop_offline', 'AI Hub desktop offline'],
  ['provider request timeout', 'model_request_timeout', 'AI Hub capture timed out'],
  ['model transport timeout', 'model_transport_timeout', 'The operation was aborted due to timeout'],
  ['model rate limit', 'rate_limited', 'request throttled'],
])('records repeated %s runs without dispatching a source repair', async (_label, code, message) => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-environment-error-'));
  const repair = vi.fn(async () => ({ status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required' }));
  const store = new QualityStore(dir);
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, store);
  try {
    for (let index = 0; index < 3; index++) {
      const id = `offline-${index}`;
      service.receive({ type: 'begin', id, sessionId: id, input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v1' });
      service.receive({ type: 'progress', id, eventType: 'error', data: {
        type: 'error', code, message,
      } });
      service.receive({ type: 'end', id });
    }

    expect(repair).not.toHaveBeenCalled();
    expect(store.summarize().issues.find(issue => issue.kind === 'environment-error')?.sessions).toBe(3);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it('does not dispatch recurring policy denials but still dispatches recurring genuine tool errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-policy-denial-'));
  const repair = vi.fn(async () => ({ status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'review required' }));
  const store = new QualityStore(dir);
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, store);
  const finish = (id: string, preview: string) => {
    service.receive({ type: 'begin', id, sessionId: id, input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v1' });
    service.receive({ type: 'progress', id, eventType: 'tool_call', data: {
      type: 'tool_call', tool: 'bash', callId: id, argumentsHash: 'same',
    } });
    service.receive({ type: 'progress', id, eventType: 'tool_result', data: {
      type: 'tool_result', callId: id, resultHash: preview, preview, isError: true,
    } });
    service.receive({ type: 'progress', id, eventType: 'done', data: { type: 'done' } });
    service.receive({ type: 'end', id });
  };
  try {
    const denial = JSON.stringify({ code: 'TOOL_POLICY_DENIED', message: 'shell operators are denied by the selected policy' });
    for (let index = 0; index < 3; index++) finish(`denial-${index}`, denial);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(repair).not.toHaveBeenCalled();
    expect(store.summarize().issues.find(issue => issue.kind === 'policy-denial')?.sessions).toBe(3);

    for (let index = 0; index < 3; index++) finish(`failure-${index}`, 'command exited with status 2');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(repair).toHaveBeenCalledTimes(1);
    expect(JSON.parse(repair.mock.calls[0][1]).hypothesis).toMatch(/^tool-error:/);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
it('reviews a batch of healthy sessions and defers when another Codex writer owns the checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-periodic-'));
  const store = new QualityStore(dir);
  for (let i = 0; i < 19; i++) store.save(run(`healthy-${i}`, `session-${i}`));
  const repair = vi.fn(async () => ({ status: 'blocked' as const, runDirectory: dir, attempts: [], detail: 'Another Codex repair owns the checkout' }));
  const service = new HarnessCompanion({ sourceRoot: process.cwd(), idleTimeoutMs: 1000 } as HarnessConfig, () => {}, repair, store);
  try {
    service.receive({ type: 'begin', id: 'last', sessionId: 'last', input: 'test', workingDirectory: '/tmp', runtimeVersion: 'v1' });
    service.receive({ type: 'observation', sessionId: 'last', data: { type: 'request_context', providerId: '', modelId: 'model1' } });
    // Match the existing cohort exactly.
    for (const q of store.runs().filter(q => q.id !== 'last')) { q.model = '/model1'; store.save(q); }
    service.receive({ type: 'progress', id: 'last', eventType: 'done', data: { type: 'done' } });
    service.receive({ type: 'end', id: 'last' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(repair).toHaveBeenCalledTimes(1);
    expect(JSON.parse(repair.mock.calls[0][1]).hypothesis).toBe('periodic-review:1');
    service.tick(Date.now() + 61_000);
    expect(repair).toHaveBeenCalledTimes(2);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
