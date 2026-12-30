import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { MockLanguageModelV3 } from 'ai/test';
import { createRuntimeApp } from '@serika/assistant/internal/app.js';
import { resolveTuiModuleConfig } from '@serika/assistant/internal/tui-module-config.js';
import { resolveModelContextWindow } from '@serika/assistant/internal/model-config.js';
import { estimateMessageTokens, partitionMessagesForCompaction, keepRecentCompactionUnits } from '@serika/assistant/internal/context-budget.js';
import { fixtureConfig, fixtureRuntimeEnvironment, collectEvidence, collectMemorySnapshot, createFixtureApprover, beginTurnTiming, safeError } from './e2e.mjs';
import { reliabilityCases, reliabilitySpec } from './reliability-cases.mjs';
import { sourceBlocks } from './context-blocks.mjs';
import { dailyCompactionCases, dailyCompactionSpec, fixtureHistory } from './daily-compaction.mjs';
import { compactionFidelityCases, compactionFidelitySpec, effectiveCompactionFidelityCases, effectiveCompactionFidelitySpec } from './compaction-fidelity.mjs';
import { coreV7Spec } from './core-v7-cases.mjs';

test('daily-level fixtures cross 85% trigger, place keys in compressed prefixes across 32K chunks, and avoid ID collisions', () => {
  assert.equal(dailyCompactionCases.length, 16);
  for (const def of dailyCompactionCases) {
    const spec = dailyCompactionSpec(def.id), seed = fixtureHistory(spec), budget = spec.contextBudget;
    assert.equal(budget.inputBudgetTokens, def.contextMode === 'daily' ? 256000 : 400000);
    assert.deepEqual(fixtureConfig(spec, '/isolated/workspace').contextCompaction, budget);
    const messages = [...seed.messages, { id: 'live-question', role: 'user', parts: [{ type: 'text', text: spec.turns[0] }] }];
    const partition = partitionMessagesForCompaction(messages);
    const { kept, omitted } = keepRecentCompactionUnits([...partition.history, ...partition.current], budget.keepRecentTokens);
    assert.ok(omitted.every(u => u.completeToolCalls));
    assert.ok(seed.metadata.keyMessages.every(k => k.index < kept[0].startIndex));
    assert.equal(new Set(seed.messages.map(m => m.id)).size, seed.messages.length);
    assert.ok(estimateMessageTokens(seed.messages) >= budget.inputBudgetTokens * budget.triggerRatio);
    const chunks = sourceBlocks(omitted, budget.summaryInputChunkTokens);
    assert.ok(chunks.length > 1);
    if (spec.kind === 'compact_chunks') {
      const blocks = seed.metadata.keyMessages.map(k => chunks.findIndex(c => c.some(m => m.id === k.id)));
      assert.equal(new Set(blocks).size, 3);
    }
    if (spec.kind === 'compact_tool') {
      assert.ok(chunks.some(c => ['seed-call', 'seed-result'].every(id => c.some(m => m.id === id))));
    }
    if (spec.kind === 'compact_incremental') {
      const next = fixtureHistory(spec, 1);
      assert.equal(new Set([...seed.messages, ...next.messages].map(m => m.id)).size, seed.messages.length + next.messages.length);
    }
  }
});

test('memory snapshots isolate clones, errors redact secrets, approver waits for preview, and all configs resolve cleanly', async () => {
  assert.equal(
    safeError(new Error('user_fakeEvaluationSecret123 sk-fakeEvaluationSecret456 Bearer fakeEvaluationSecret789 api_key=anotherFakeSecret')).message,
    '[REDACTED] [REDACTED] [REDACTED] api_key=[REDACTED]',
  );

  const seedCases = JSON.parse(await readFile(new URL('./e2e-cases.json', import.meta.url), 'utf8'));
  const r02 = seedCases.find(c => c.id === 'R02');
  assert.match(r02.afterRestart, /edit_file/);
  assert.doesNotMatch(r02.afterRestart, /write_file/);

  const approvals = [], decisions = [];
  let accepting = false;
  const approve = createFixtureApprover({ kind: 'create' }, false, i => { decisions.push(i); return accepting; }, approvals);
  const ev = { type: 'approval', approval: { approvalId: 'a1', toolName: 'write_file', input: { path: 'notes/report.md' }, preview: '' } };
  approve(ev);
  assert.equal(decisions.length, 0);
  ev.approval.preview = 'Create notes/report.md?';
  approve(ev);
  assert.equal(approvals.length, 0);
  accepting = true;
  approve(ev);
  approve(ev);
  assert.equal(approvals.length, 1);

  const root = await realpath(await mkdtemp(join(tmpdir(), 'serika-eval-e2e-test-')));
  try {
    const workspace = join(root, 'workspace');
    await mkdir(join(workspace, '.runloom'), { recursive: true });
    await mkdir(join(workspace, 'notes'), { recursive: true });
    let pending = [];
    const mockApp = { memoryStore: { list: async () => ({ ok: true, entries: [] }), listCandidates: async () => ({ ok: true, value: { candidates: pending } }) } };
    const before = await collectMemorySnapshot(workspace, mockApp, 'eval');
    await writeFile(join(workspace, '.runloom/memory.json'), '{"version":4,"entries":[]}');
    pending = [{ id: 'p1' }];
    const after = await collectMemorySnapshot(workspace, mockApp, 'eval');
    pending[0].id = 'mutated';
    assert.equal(before.raw.present, false);
    assert.equal(after.pending[0].id, 'p1');

    const allSpecs = [
      ...seedCases,
      ...reliabilityCases.flatMap(c => [0, 1, 2].map(v => reliabilitySpec(c.id, v))),
      ...dailyCompactionCases.map(c => dailyCompactionSpec(c.id)),
      ...compactionFidelityCases.map(c => compactionFidelitySpec(c.id)),
      ...effectiveCompactionFidelityCases.map(c => effectiveCompactionFidelitySpec(c.id)),
    ];
    for (const spec of allSpecs) {
      const cfg = join(root, 'config.json');
      await writeFile(cfg, JSON.stringify(fixtureConfig(spec, workspace)));
      const resolved = await resolveTuiModuleConfig({ configPath: cfg }, { cwd: root });
      assert.equal(resolved.enabled.memory, spec.category === 'memory');
      assert.equal(resolved.enabled.shell, false);
      assert.equal(resolved.enabled.web, false);
      if (spec.suite === 'compaction-fidelity-effective') {
        const callerEnv = { RUNLOOM_MODEL: 'command-code', COMMAND_CODE_MODEL_ID: 'deepseek/deepseek-v4.1-flash-fast', COMMAND_CODE_CONTEXT_WINDOW_TOKENS: '1000000' };
        const actual = resolveModelContextWindow({ provider: 'openai-compatible.chat', modelId: callerEnv.COMMAND_CODE_MODEL_ID }, fixtureRuntimeEnvironment(spec, callerEnv), resolved.modelContextWindows);
        assert.equal(actual.contextWindowTokens, 32768);
        assert.equal(callerEnv.COMMAND_CODE_CONTEXT_WINDOW_TOKENS, '1000000');
      }
    }

    await writeFile(join(workspace, 'notes/report.md'), 'partial artifact');
    const fail = async () => { throw new Error('unreadable'); };
    const failedEv = await collectEvidence(
      root, {},
      { store: { getContextCompactions: fail }, executionRecords: { listModelUsage: fail }, memoryStore: { list: fail, listConsolidationMaterial: fail, listCandidates: fail, getConsolidationReceipt: fail, getConsolidationCursor: fail } },
      { getHistory: fail, runs: { list: fail }, memory: { getReferences: () => null }, getContextDiagnostics: fail },
      { threadId: 'eval', phases: [], error: { code: 'RUN_FAILED', message: 'failed' } },
    );
    assert.equal(failedEv.artifact, 'partial artifact');
    assert.equal(failedEv.memories, undefined);
    assert.ok(failedEv.readErrors.some(e => e.field === 'memories'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SERIKA_EVAL_DAILY_MODULES enables all 8 daily modules, preserves default minimal set, and validates V7C01 32K budget with real createRuntimeApp', async () => {
  const prev = process.env.SERIKA_EVAL_DAILY_MODULES;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'serika-eval-daily-modules-')));
  let app;
  try {
    const workspace = join(root, 'workspace');
    const home = join(root, 'home');
    await mkdir(join(workspace, '.runloom'), { recursive: true });
    await mkdir(home, { recursive: true });

    delete process.env.SERIKA_EVAL_DAILY_MODULES;
    const minimalNonMem = fixtureConfig({ category: 'chat_tools' }, workspace);
    assert.deepEqual(minimalNonMem.modules, {
      'read-file': { enabled: true },
      memory: { enabled: false, autoConsolidate: false },
      task: { enabled: false },
    });
    const minimalMem = fixtureConfig({ category: 'memory' }, workspace);
    assert.deepEqual(minimalMem.modules.memory, { enabled: true, autoConsolidate: true });

    process.env.SERIKA_EVAL_DAILY_MODULES = '1';
    const v7c01 = coreV7Spec('V7C01');
    const dailyCfg = fixtureConfig(v7c01, workspace);
    assert.deepEqual(dailyCfg.modules, {
      pomodoro: { enabled: true },
      'read-file': { enabled: true },
      memory: { enabled: true, autoConsolidate: false },
      task: { enabled: true },
      todoist: { enabled: true },
      shell: { enabled: true },
      web: { enabled: true, search: { enabled: true }, feed: { enabled: true } },
      terminal: { enabled: true },
    });
    assert.equal(fixtureConfig({ category: 'memory' }, workspace).modules.memory.autoConsolidate, true);

    const cfgPath = join(root, 'config.json');
    await writeFile(cfgPath, JSON.stringify(dailyCfg));
    const resolved = await resolveTuiModuleConfig({ configPath: cfgPath }, { cwd: root });
    for (const id of ['pomodoro', 'read-file', 'memory', 'task', 'todoist', 'shell', 'web', 'terminal']) {
      assert.equal(resolved.enabled[id], true, `expected ${id} enabled`);
    }
    assert.equal(resolved.webSearchEnabled, true);
    assert.equal(resolved.webFeedEnabled, true);
    assert.equal(resolved.autoConsolidate, false);

    app = await createRuntimeApp({
      directory: join(root, 'transcripts'),
      assistant: { dataDirectory: join(workspace, '.runloom'), threadId: 'eval', configPath: cfgPath },
      modelAlias: 'mock/v7c01',
      model: new MockLanguageModelV3({}),
      output: new PassThrough(),
      cwd: root,
      env: fixtureRuntimeEnvironment(v7c01, {}),
      allowWorkspaceTaskReads: true,
      desktopAutonomyHost: { home },
      threadNavigation: {
        canNavigate: () => false,
        list: async () => ({ ok: true, value: { currentTitle: 'eval', threads: [] } }),
        requestSwitch: async () => ({ ok: false, error: { code: 'THREAD_NAVIGATION_FORBIDDEN', message: 'eval stub' } }),
      },
    });
    assert.equal(app.moduleConfig.contextCompaction.inputBudgetTokens, 26624);
    assert.equal(app.moduleConfig.enabled.terminal, true);
    assert.equal(app.moduleConfig.enabled.todoist, true);
    assert.equal(Boolean(app.toolMetadata?.('terminal_exec')), true);
    assert.equal(Boolean(app.toolMetadata?.('herdr_pi_discover')), true);
    assert.equal(Boolean(app.toolMetadata?.('herdr_pi_read')), true);
    assert.equal(Boolean(app.toolMetadata?.('herdr_pi_control')), true);
    assert.equal(Boolean(app.toolMetadata?.('thread_list')), true);
    assert.equal(Boolean(app.toolMetadata?.('thread_switch')), true);
    assert.equal(Boolean(app.toolMetadata?.('todoist_list_tasks')), true);
    assert.equal(fixtureRuntimeEnvironment(v7c01, { TODOIST_API_TOKEN: 'keep-me' }).TODOIST_API_TOKEN, 'keep-me');
    delete process.env.SERIKA_EVAL_DAILY_MODULES;
    assert.equal(fixtureRuntimeEnvironment(v7c01, {}).TODOIST_API_TOKEN, undefined);
    const diagnostics = await app.getContextDiagnostics();
    assert.equal(diagnostics.ok, true);
  } finally {
    app?.dispose();
    if (prev === undefined) delete process.env.SERIKA_EVAL_DAILY_MODULES;
    else process.env.SERIKA_EVAL_DAILY_MODULES = prev;
    await rm(root, { recursive: true, force: true });
  }
});

test('collectEvidence awaits settleModelUsage before reading listModelUsage', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'serika-eval-settle-usage-')));
  try {
    await mkdir(join(root, 'workspace', '.runloom'), { recursive: true });
    let settled = false;
    const order = [];
    const mockApp = {
      settleModelUsage: async () => {
        order.push('settle:start');
        await new Promise(resolve => setTimeout(resolve, 15));
        settled = true;
        order.push('settle:end');
      },
      store: { getContextCompactions: async () => [] },
      executionRecords: {
        listModelUsage: async () => {
          order.push('listModelUsage');
          return {
            calls: settled ? [{ id: 'c1', cacheReadTokens: 120, cacheWriteTokens: 40 }] : [],
            droppedCount: 0,
          };
        },
      },
    };
    const mockController = {
      getHistory: async () => [],
      runs: { list: async () => [] },
      memory: { getReferences: () => null },
      getContextDiagnostics: async () => ({ ok: true, value: {} }),
    };
    const ev = await collectEvidence(root, {}, mockApp, mockController, { threadId: 'eval', phases: [], error: null });
    assert.deepEqual(order, ['settle:start', 'settle:end', 'listModelUsage']);
    assert.equal(ev.usage.calls.length, 1);
    assert.equal(ev.usage.calls[0].cacheReadTokens, 120);
    assert.equal(ev.usage.calls[0].cacheWriteTokens, 40);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('beginTurnTiming records ttftMs from first primary content/tool event, ignores empty/skill events, and unsubscribes idempotently', () => {
  let clock = 100;
  let listener = null;
  let unsubCount = 0;
  const controller = {
    subscribe(fn) {
      listener = fn;
      return () => {
        unsubCount += 1;
        listener = null;
      };
    },
  };

  // Case 1: ignores state, skill run-event, empty message.delta; locks on first non-empty message.delta
  const t1 = beginTurnTiming(controller, () => clock);
  clock = 120;
  listener({ type: 'state', state: { kind: 'running' } });
  clock = 140;
  listener({ type: 'run-event', phase: 'skill', event: { type: 'message.delta', data: { text: 'skill' } } });
  clock = 160;
  listener({ type: 'run-event', phase: 'primary', event: { type: 'message.delta', data: { text: '' } } });
  clock = 175;
  listener({ type: 'run-event', phase: 'primary', event: { type: 'message.delta', data: { text: 'hi' } } });
  clock = 250;
  listener({ type: 'run-event', phase: 'primary', event: { type: 'tool.call.requested', data: { toolName: 'read_file' } } });
  clock = 320;
  assert.deepEqual(t1.finish(), { ttftMs: 75, turnDurationMs: 220 });
  assert.equal(unsubCount, 1);
  assert.equal(listener, null);
  t1.finish();
  assert.equal(unsubCount, 1);

  // Case 2: locks on tool.call.requested
  clock = 500;
  const t2 = beginTurnTiming(controller, () => clock);
  clock = 542;
  listener({ type: 'run-event', phase: 'primary', event: { type: 'tool.call.requested', data: { toolName: 'shell_exec' } } });
  clock = 690;
  assert.deepEqual(t2.finish(), { ttftMs: 42, turnDurationMs: 190 });
  assert.equal(unsubCount, 2);

  // Case 3: no matching event leaves ttftMs null
  clock = 800;
  const t3 = beginTurnTiming(controller, () => clock);
  clock = 830;
  assert.deepEqual(t3.finish(), { ttftMs: null, turnDurationMs: 30 });
  assert.equal(unsubCount, 3);
});
