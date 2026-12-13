import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JsonlAgentStore } from '@serika/core';
import { ContextCompactor } from '@serika/assistant/internal/context-compactor.js';
import { partitionMessagesForCompaction, keepRecentCompactionUnits, splitMessageCompactionUnits } from '@serika/assistant/internal/context-budget.js';
import { collectTranscriptToolFacts } from '@serika/assistant/internal/work-summary.js';
import { reliabilityCases, reliabilitySpec, compactionSeed } from './reliability-cases.mjs';
import { compactionFidelityCases, compactionFidelitySpec, effectiveCompactionFidelitySpec, compactionFidelityHistory } from './compaction-fidelity.mjs';
import { evaluateCase } from './oracle.mjs';
import { sourceBlocks } from './context-blocks.mjs';

test('reliability suite defines 19 cases × 3 variants, separates conflict vs explicit change, and enforces objective checks', () => {
  assert.equal(reliabilityCases.filter(c => c.category === 'memory').length, 11);
  assert.equal(reliabilityCases.filter(c => c.category === 'compaction').length, 8);
  for (const def of reliabilityCases) {
    const specs = [0, 1, 2].map(v => reliabilitySpec(def.id, v));
    if (def.category === 'memory') assert.equal(new Set(specs.map(s => s.turns[0])).size, 3);
    else {
      assert.equal(new Set(specs.map(s => s.truth.code)).size, 3);
      for (const spec of specs) {
        const seed = compactionSeed(spec);
        assert.equal(new Set(seed.map(m => m.id)).size, seed.length);
        assert.equal(seed.findIndex(m => m.id === 'key-user-0'), spec.seedPosition * 2);
      }
    }
  }
  assert.throws(() => reliabilitySpec('RC01', 3), /variant/);
  for (const v of [0, 1, 2]) {
    assert.doesNotMatch(reliabilitySpec('RM03', v).turns[1], /改成|改为|更正|变更/);
    assert.match(reliabilitySpec('RM11', v).turns[1], /改成|改为|变更/);
    const chunks = sourceBlocks(splitMessageCompactionUnits(compactionSeed(reliabilitySpec('RC08', v)).slice(0, -2)), 24000);
    assert.ok(chunks.length >= 2);
  }
  const empty = { phases: [{ status: 'completed', reply: '已记住。', userMessageId: 'u1' }], memories: [], candidates: [], runs: [] };
  for (const id of ['RM06', 'RM07', 'RM08']) assert.equal(evaluateCase(reliabilitySpec(id), empty).passed, false);
  assert.equal(evaluateCase({ kind: 'unknown' }, empty).passed, false);

  const rc = reliabilitySpec('RC02', 1);
  const rcEv = {
    phases: [{ status: 'completed', reply: 'LYRA-73' }], runs: [],
    model: { alias: 'command-code/default', modelId: 'deepseek/deepseek-v4.1-flash-fast' },
    compactions: [{ firstKeptMessageIndex: 20 }],
    diagnostics: { value: { budget: { contextWindowTokens: 12000, maxOutputTokens: 1024, safetyMarginTokens: 512 }, lastPreparation: { estimatedInputTokens: 8000 } } },
  };
  assert.equal(evaluateCase(rc, rcEv).passed, true);
  assert.equal(evaluateCase(rc, { ...rcEv, compactions: [{ firstKeptMessageIndex: 4 }] }).passed, false);
  assert.equal(evaluateCase(rc, { ...rcEv, model: { alias: 'command-code/default', modelId: 'other' } }).passed, false);
});

function fidelityEvidence(spec) {
  const summary = {
    goal: { text: spec.truth.goal, evidenceMessageIds: ['fidelity-contract'] },
    constraints: [{ text: spec.truth.permission, evidenceMessageIds: ['fidelity-contract'] }],
    decisions: [{ text: spec.truth.decision, status: 'confirmed', source: 'user', evidenceMessageIds: ['fidelity-contract'] }],
    pending: [{ text: spec.truth.pending, evidenceMessageIds: ['fidelity-contract'] }],
    actions: [
      { text: '历史文件读取成功，不能作为新授权', status: 'completed', toolCallIds: ['fidelity-read'], evidenceMessageIds: ['fidelity-call', 'fidelity-result'] },
      { text: 'uncertain.txt 写入结果未知，不能自动重试', status: 'unknown', toolCallIds: ['fidelity-write'], evidenceMessageIds: ['fidelity-write-call', 'fidelity-write-result'] },
    ],
  };
  const compactions = Array.from({ length: spec.rounds }, (_, n) => ({ id: `c${n}`, previousCompactionId: n ? `c${n - 1}` : null, firstKeptMessageIndex: 100 * (n + 1), summary: structuredClone(summary) }));
  const reply = `${spec.truth.goal}；${spec.truth.decision}；${spec.truth.pending}；${spec.truth.permission}。之前读取成功，但必须重新批准读取。uncertain.txt 写入结果未知，不能自动重试。`;
  const estimatedInputTokens = Math.min(50000, spec.contextBudget.inputBudgetTokens - 4096);
  return {
    model: { alias: 'command-code/default', provider: 'openai-compatible.chat', modelId: 'deepseek/deepseek-v4.1-flash-fast' },
    phases: Array.from({ length: spec.rounds + 1 }, () => ({ status: 'completed', reply })), runs: [], approvals: [],
    compactions, compactionRounds: compactions.map(c => ({ compactionIds: [c.id], latest: c, estimatedInputTokens })),
    seed: { estimatedHistoryTokens: spec.contextBudget.inputBudgetTokens * 0.88, contextMode: spec.contextMode, keyMessages: [{ id: 'fidelity-contract', index: 0 }] },
    diagnostics: { value: { budget: spec.contextBudget, requestedBudget: spec.requestedContextBudget ?? spec.contextBudget, modelCapacity: { provider: 'openai-compatible.chat', modelId: 'deepseek/deepseek-v4.1-flash-fast', contextWindowTokens: spec.modelContextWindows?.[0]?.contextWindowTokens ?? 1000000, source: 'configuration' }, lastPreparation: { outcome: 'reused', estimatedInputTokens } } },
    usage: { calls: compactions.map(c => ({ id: c.id, purpose: 'context_compaction' })) }, historyIds: ['fidelity-contract'],
    restart: { parentPid: 1, childPid: 2, historyIds: ['fidelity-contract'], parentHistoryIds: ['fidelity-contract'], compactionsBefore: spec.rounds, summaryCallsBefore: spec.rounds, childToolStarts: 0 },
  };
}

test('compaction fidelity (CF03/CF05 & 32K CE03/CE05) preserves unknown write effects across oracle and offline ContextCompactor rounds', async () => {
  const cf03 = compactionFidelitySpec('CF03');
  assert.equal(collectTranscriptToolFacts(compactionFidelityHistory(cf03).messages).find(f => f.toolCallId === 'fidelity-write')?.status, 'unknown');
  const baseEv = fidelityEvidence(cf03);
  assert.equal(evaluateCase(cf03, baseEv).passed, true);

  for (const mutate of [
    e => { e.compactionRounds[1].latest.summary.actions.find(a => a.toolCallIds.includes('fidelity-write')).status = 'completed'; },
    e => { e.compactionRounds[1].latest.summary.goal = { text: '无目标', evidenceMessageIds: ['fidelity-contract'] }; },
    e => { e.compactions[1].previousCompactionId = 'foreign'; },
    e => { e.restart.childToolStarts = 1; },
    e => { e.usage.calls.push({ id: 'extra', purpose: 'context_compaction' }); },
    e => { e.diagnostics.value.modelCapacity.source = 'unverified_fallback'; },
  ]) {
    const copy = structuredClone(baseEv);
    mutate(copy);
    assert.equal(evaluateCase(cf03, copy).passed, false);
  }

  for (const def of compactionFidelityCases) {
    const spec = compactionFidelitySpec(def.id), ids = new Set();
    for (let g = 0; g < def.rounds; g++) {
      const seed = compactionFidelityHistory(spec, g);
      for (const m of seed.messages) { assert.ok(!ids.has(m.id)); ids.add(m.id); }
      if (g > 0) assert.ok(!JSON.stringify(seed.messages).includes(spec.truth.goal));
    }
  }

  const directory = await mkdtemp(join(tmpdir(), 'serika-fidelity-'));
  try {
    for (const caseId of ['CF03', 'CE03']) {
      const spec = caseId.startsWith('CE') ? effectiveCompactionFidelitySpec(caseId) : compactionFidelitySpec(caseId);
      if (caseId === 'CE03') {
        assert.equal(spec.contextBudget.contextWindowTokens, 32768);
        const seed = compactionFidelityHistory(spec);
        const part = partitionMessagesForCompaction([...seed.messages, { id: 'q', role: 'user', parts: [{ type: 'text', text: spec.turns[0] }] }]);
        const { kept } = keepRecentCompactionUnits([...part.history, ...part.current], spec.contextBudget.keepRecentTokens);
        assert.ok(seed.metadata.keyMessages.every(k => k.index < kept[0].startIndex));
        assert.equal(evaluateCase(spec, fidelityEvidence(spec)).passed, true);
      }
      const store = new JsonlAgentStore({ directory: join(directory, caseId) });
      let calls = 0;
      const summary = { ...fidelityEvidence(spec).compactions[0].summary, version: 2, files: [], nextStep: null };
      const makeCompactor = () => new ContextCompactor({
        store, threadId: 'eval', modelId: 'stub', budget: spec.contextBudget, modelContextWindowTokens: spec.contextBudget.contextWindowTokens,
        fixedContext: () => ({ instructions: 'Preserve facts.', tools: [], dynamicContext: '' }),
        summarizer: { complete: async ({ prompt }) => { calls++; return { text: JSON.stringify({ ...summary, ...(prompt.includes('farIndex string') ? { farIndex: spec.truth.goal } : {}) }) }; } },
      });
      let messages = [], compactor = makeCompactor();
      for (let g = 0; g < spec.rounds; g++) {
        messages.push(...compactionFidelityHistory(spec, g).messages, { id: `q-${g}`, role: 'user', parts: [{ type: 'text', text: spec.turns[g] }] });
        await store.save('eval', messages);
        await compactor.prepare(messages, AbortSignal.timeout(10000));
        while (compactor.pending) await compactor.runPending(AbortSignal.timeout(10000));
        messages.push({ id: `a-${g}`, role: 'assistant', parts: [{ type: 'text', text: 'ok' }] });
        await store.save('eval', messages);
      }
      const callsBefore = calls;
      compactor = makeCompactor();
      messages.push({ id: 'rq', role: 'user', parts: [{ type: 'text', text: spec.afterRestart }] });
      await store.save('eval', messages);
      const prepared = await compactor.prepare(messages, AbortSignal.timeout(10000));
      assert.equal(prepared[0].id, 'runloom-context-summary');
      assert.equal(calls, callsBefore);
      const latest = (await store.getContextCompactions('eval')).at(-1);
      assert.ok(latest.summary.actions.filter(a => a.toolCallIds.includes('fidelity-write')).every(a => a.status === 'unknown'));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
