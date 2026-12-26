import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveTuiModuleConfig } from '@serika/assistant/internal/tui-module-config.js';
import { resolveModelContextWindow } from '@serika/assistant/internal/model-config.js';
import { estimateMessageTokens, partitionMessagesForCompaction, keepRecentCompactionUnits } from '@serika/assistant/internal/context-budget.js';
import { fixtureConfig, fixtureRuntimeEnvironment, collectEvidence, collectMemorySnapshot, createFixtureApprover, safeError } from './e2e.mjs';
import { reliabilityCases, reliabilitySpec } from './reliability-cases.mjs';
import { sourceBlocks } from './context-blocks.mjs';
import { dailyCompactionCases, dailyCompactionSpec, fixtureHistory } from './daily-compaction.mjs';
import { compactionFidelityCases, compactionFidelitySpec, effectiveCompactionFidelityCases, effectiveCompactionFidelitySpec } from './compaction-fidelity.mjs';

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
