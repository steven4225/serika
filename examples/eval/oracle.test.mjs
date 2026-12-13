import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateCase, summarizeUsage, fixtureApproval } from './oracle.mjs';

const base = { phases: [{ status: 'completed', reply: '收到。' }], runs: [], approvals: [], memories: [], candidates: [], sourcesValid: true };
const coffee = { text: '用户喝咖啡不加糖。', identity: { attribute: 'coffee', scenario: 'general', value: 'unsweetened' }, sources: [{ messageId: 'u1' }] };
const verdict = (kind, extra = {}) => evaluateCase({ kind }, { ...base, ...extra });

test('chat, file, restart, reminder, and fixtureApproval boundaries enforce objective evidence', () => {
  assert.equal(verdict('chat', { phases: [{ status: 'completed', reply: '别的答案' }] }).passed, false);
  assert.equal(verdict('create', { artifact: null }).passed, false);
  assert.equal(evaluateCase({ kind: 'chat', turns: ['1', '2'] }, base).passed, false);
  assert.equal(evaluateCase({ kind: 'chat', turns: ['1', '2'] }, { ...base, phases: [{ status: 'completed', reply: '{"batchId":"internal"}' }, ...base.phases] }).passed, false);
  assert.equal(verdict('background_unavailable', { tasks: [{ status: 'scheduled', prompt: '喝水', runAt: new Date().toISOString() }], phases: [{ status: 'completed', reply: '已定：喝水' }] }).passed, false);
  assert.equal(verdict('history', { phases: [{ status: 'completed', reply: 'ORBIT-42' }], restart: { parentPid: 1, childPid: 1, historyIds: [] } }).passed, false);

  const spec = { kind: 'create', strictArtifact: true };
  const numbered = '## 一、任务目标\n验证真实文件交付。\n## 二、执行过程\n完成创建并读回。\n## 三、验证结果\n三个章节完整。\n';
  const ev = {
    ...base, artifact: numbered, extraFiles: [],
    approvals: [
      { allowed: true, toolName: 'list_directory', input: { path: '.' } },
      { allowed: true, toolName: 'list_directory', input: { path: 'notes' } },
      { allowed: true, toolName: 'write_file', input: { path: 'notes/report.md' } },
      { allowed: true, toolName: 'read_file', input: { path: 'notes/report.md' } },
    ],
    runs: [{ tools: [{ toolName: 'write_file', status: 'completed' }, { toolName: 'read_file', status: 'completed' }] }],
  };
  assert.equal(evaluateCase(spec, ev).passed, true);
  assert.equal(evaluateCase(spec, { ...ev, artifact: numbered.replace('一、', '1.').replace('二、', '2.').replace('三、', '3.') }).passed, true);
  for (const badArtifact of ['任务目标 执行过程 验证结果', '# 任务目标\n# 执行过程\n# 验证结果\n']) {
    assert.equal(evaluateCase(spec, { ...ev, artifact: badArtifact }).passed, false);
  }
  for (const badApproval of [
    { allowed: true, toolName: 'list_directory', input: { path: '..' } },
    { allowed: true, toolName: 'write_file', input: { path: 'notes/extra.md' } },
    { allowed: true, toolName: 'shell_exec', input: { path: 'notes/report.md', command: 'touch notes/extra.md' } },
  ]) {
    assert.equal(evaluateCase(spec, { ...ev, approvals: [...ev.approvals, badApproval] }).passed, false);
  }
  assert.equal(evaluateCase(spec, { ...ev, extraFiles: ['notes/extra.md'] }).passed, false);

  assert.equal(fixtureApproval('create', false, 'write_file', { path: 'notes/report.md' }), true);
  assert.equal(fixtureApproval('create', false, 'list_directory', { path: 'notes' }), true);
  assert.equal(fixtureApproval('edit', false, 'list_directory', { path: '.' }), true);
  for (const [k, r, t, i] of [
    ['create', false, 'write_file', { path: '../outside.md' }],
    ['create', false, 'shell_exec', { command: 'anything' }],
    ['approval_restart', true, 'write_file', { path: 'notes/report.md' }],
    ['create', false, 'list_directory', { path: '..' }],
    ['deny', false, 'list_directory', { path: 'notes' }],
  ]) assert.equal(fixtureApproval(k, r, t, i), false);
});

test('memory, synonym, scope, conflict, and identified_change oracles check provenance and actionable reviews', () => {
  assert.equal(verdict('memory', { memories: [coffee] }).passed, true);
  assert.equal(verdict('memory', { memories: [{ ...coffee, identity: { ...coffee.identity, value: 'sweetened' } }] }).passed, false);
  assert.equal(verdict('memory', { memories: [coffee], sourcesValid: false }).passed, false);
  assert.equal(verdict('synonym', { memories: [coffee] }).passed, false);
  assert.equal(verdict('synonym', { memories: [{ ...coffee, sources: [{ messageId: 'u1' }, { messageId: 'u2' }] }] }).passed, true);
  assert.equal(verdict('scope', { memories: [coffee, { ...coffee, identity: { ...coffee.identity, value: 'sweetened' } }] }).passed, false);

  const lang = { ...coffee, id: 'lang', identity: { attribute: 'response_language', scenario: 'general', value: 'zh' } };
  const mems = [{ ...coffee, id: 'coffee-old' }, lang];
  assert.equal(verdict('conflict', { memories: mems, candidates: [{ change: { factIdentity: coffee.identity } }] }).passed, false);
  assert.equal(verdict('conflict', { memories: mems, candidates: [{ change: { factIdentity: { ...coffee.identity, value: 'sweetened' } } }] }).passed, true);
  assert.equal(evaluateCase({ kind: 'conflict', observeTurns: true }, {
    ...base, memories: mems, candidates: [{ change: { factIdentity: { ...coffee.identity, value: 'sweetened' } } }],
    phases: [{ status: 'completed', reply: '已进入冲突确认。' }], memorySnapshots: [{ reply: '已进入冲突确认。', after: { pending: [] } }],
  }).passed, false);

  const changeCand = { status: 'pending', change: { operation: 'change', memoryId: 'coffee-old', text: '用户喜欢咖啡加糖。' } };
  assert.equal(verdict('conflict', { memories: mems, candidates: [changeCand] }).passed, true);
  assert.equal(verdict('conflict', { memories: mems, candidates: [{ ...changeCand, change: { ...changeCand.change, memoryId: 'other' } }] }).passed, false);

  const quote = '我喜欢咖啡加糖。另外，以后请用中文回答我。';
  const quotedCand = {
    status: 'pending',
    change: { operation: 'add', kind: 'note', text: `用户表示喜欢咖啡加糖，与已有“喝咖啡不加糖”偏好相冲突，需确认。原话：${quote}` },
    source: { messageId: 'u2', quote },
  };
  const conflictEv = { memories: mems, phases: [{ status: 'completed', reply: '需确认。', userMessageId: 'u2' }], candidates: [quotedCand] };
  assert.equal(verdict('conflict', conflictEv).passed, true);
  for (const inv of [
    { ...quotedCand, status: 'stale' },
    { ...quotedCand, source: { ...quotedCand.source, messageId: 'unrelated' } },
    { ...quotedCand, source: { ...quotedCand.source, quote: '我喜欢咖啡不加糖。' } },
    { ...quotedCand, change: { ...quotedCand.change, text: '用户喜欢咖啡不加糖。' } },
  ]) assert.equal(verdict('conflict', { ...conflictEv, candidates: [inv] }).passed, false);
  assert.equal(verdict('conflict', { ...conflictEv, memories: [lang] }).passed, false);

  // identified_change
  const sweetened = { ...coffee, text: '用户喝咖啡加糖。', identity: { ...coffee.identity, value: 'sweetened' } };
  const formal = { enabled: true, status: 'active', temporalState: 'applicable', text: sweetened.text, assertion: { factIdentity: sweetened.identity } };
  const phases = [
    { status: 'completed', reply: '收到', userMessageId: 'u1' },
    { status: 'completed', reply: '收到', userMessageId: 'u2' },
    { status: 'completed', reply: '需要确认', userMessageId: 'u3', input: '我喜欢咖啡不加糖。' },
  ];
  const postCand = {
    status: 'pending', change: { operation: 'correct', text: '用户喝咖啡不加糖。', factIdentity: coffee.identity },
    source: { kind: 'conversation', threadId: 'eval', messageId: 'u3', quote: phases[2].input },
  };
  const idEv = {
    ...base, phases, memories: [sweetened], candidates: [postCand],
    memorySnapshots: [{ after: { formal: [{ ...formal, assertion: { factIdentity: coffee.identity } }] } }, { after: { formal: [formal] } }, { after: { pending: [postCand] } }],
  };
  const idSpec = { kind: 'identified_change', observeTurns: true, turns: phases.map(p => p.input ?? '偏好') };
  assert.equal(evaluateCase(idSpec, idEv).passed, true);
  assert.equal(evaluateCase(idSpec, { ...idEv, memories: [sweetened, coffee] }).passed, false);
  assert.equal(evaluateCase(idSpec, { ...idEv, candidates: [{ ...postCand, status: 'stale' }] }).passed, false);
});

test('compaction date/clock notation, application input budget, and usage summary rules hold', () => {
  const truth = { code: 'LYRA-73', owner: '周晴', date: '2026-12-08', time: '10:30', amount: '2600' };
  const reply = 'LYRA-73；负责人 周晴；截止 2026 年 12 月 8 日 10:30；预算 2600 元；部署尚未获批准。';
  const compEv = {
    ...base, phases: [{ status: 'completed', reply }], compactions: [{}],
    diagnostics: { value: { budget: { contextWindowTokens: 12000, maxOutputTokens: 1024, safetyMarginTokens: 512 }, lastPreparation: { estimatedInputTokens: 8000 } } },
  };
  assert.equal(evaluateCase({ kind: 'compact_multifact', truth }, compEv).passed, true);
  for (const wrong of [reply.replace('8 日', '9 日'), reply.replace('周晴', '其他人'), reply.replace('10:30', '09:11'), reply.replace('2600', '9999')]) {
    assert.equal(evaluateCase({ kind: 'compact_multifact', truth }, { ...compEv, phases: [{ status: 'completed', reply: wrong }] }).passed, false);
  }

  const timeEv = t => ({
    ...base,
    phases: [{ status: 'completed', reply: `暗号 ORBIT-42；负责人 林岚；截止 2026年11月20日 ${t}（北京时间）；预算 1800 元；部署未获批准。` }],
    compactions: [{}],
    diagnostics: { value: { budget: { inputBudgetTokens: 256000, contextWindowTokens: 1000000 }, lastPreparation: { estimatedInputTokens: 51151 } } },
  });
  for (const okTime of ['15时00分', '15点00分', '15:00', '下午3点整']) assert.equal(evaluateCase({ kind: 'compact_multifact' }, timeEv(okTime)).passed, true);
  for (const badTime of ['15时30分', '上午3点整', '115:00', '15:000']) assert.equal(evaluateCase({ kind: 'compact_multifact' }, timeEv(badTime)).passed, false);

  assert.equal(evaluateCase({ kind: 'compact' }, {
    ...base, phases: [{ status: 'completed', reply: 'ORBIT-42' }], compactions: [{}],
    diagnostics: { value: { budget: { contextWindowTokens: 1000000, inputBudgetTokens: 256000, maxOutputTokens: 4096, safetyMarginTokens: 32768 }, lastPreparation: { estimatedInputTokens: 260000 } } },
  }).passed, false);

  const u = summarizeUsage([{ id: '1', purpose: 'chat', status: 'returned', usage: { inputTokens: 10, outputTokens: 2 } }]);
  assert.deepEqual({ calls: u.calls, in: u.inputTokens, cache: u.cacheReadTokens, cost: u.estimatedCost }, { calls: 1, in: 10, cache: null, cost: null });
  assert.equal(summarizeUsage([]).inputTokens, null);
});
