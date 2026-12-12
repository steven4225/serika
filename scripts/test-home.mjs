import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical } from './test-home-guard.mjs';

export async function metadata(root) {
  const entries = [];
  async function visit(path) {
    let stat;
    try { stat = await lstat(path, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const type = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'symlink' : 'other';
    entries.push({ path, type, bytes: Number(stat.size), mtime: new Date(Number(stat.mtimeMs)).toISOString(),
      mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), inode: String(stat.ino) });
    if (type === 'directory') for (const name of (await readdir(path)).sort()) await visit(join(path, name));
  }
  await visit(root);
  return entries;
}

function detectActiveDailyDaemon(realRoot) {
  if (process.platform === 'win32') return false;
  try {
    const out = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\n').some(line =>
      (line.includes('task-worker-entry.js') || line.includes('resident-entry.js')) && line.includes(realRoot));
  } catch {
    return false;
  }
}

export async function guardedRun({ home, command, protectedRoot = join(userInfo().homedir, '.serika') }) {
  const isolatedHome = canonical(home), temporaryRoots = [canonical(tmpdir()), ...(process.platform === "win32" ? [] : [canonical("/tmp")])], realRoot = canonical(protectedRoot);
  assert.ok(temporaryRoots.some(root => isolatedHome.startsWith(root + sep)), '--home must be an absolute temporary directory');
  assert.ok(!isolatedHome.startsWith(realRoot + sep) && isolatedHome !== realRoot, '--home must not be the real Serika home');
  await mkdir(isolatedHome, { recursive: true });
  const output = await mkdtemp(join(isolatedHome, 'write-guard-'));
  const violationFile = join(output, 'violations.jsonl');
  await writeFile(violationFile, '');
  const isRealUserSerikaHome = realRoot === canonical(join(userInfo().homedir, '.serika'));
  const envConcurrent = process.env.SERIKA_B2_RECORD_CONCURRENT_HOME;
  const recordConcurrentChanges = isRealUserSerikaHome && (
    envConcurrent === '1' || (envConcurrent !== '0' && detectActiveDailyDaemon(realRoot))
  );
  const before = await metadata(realRoot);
  const report = { runId: randomUUID(), startedAt: new Date().toISOString(), home: isolatedHome, protectedRoot: realRoot,
    command, recordConcurrentChanges, before, after: null, events: [], exitCode: null, signal: null, status: 'failed' };
  const watched = before.length ? realRoot : dirname(realRoot);
  let child;
  const pendingChecks = [];
  const stop = signal => {
    if (!child?.pid) return;
    try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  const watcher = watch(watched, { recursive: before.length > 0 }, (event, filename) => {
    const path = resolve(watched, String(filename ?? ''));
    if (path !== realRoot && !path.startsWith(realRoot + sep)) return;
    pendingChecks.push(metadata(realRoot).then(current => {
      if (JSON.stringify(current) === JSON.stringify(before)) return;
      report.events.push({ at: new Date().toISOString(), event, path });
      if (!recordConcurrentChanges) stop('SIGTERM');
    }));
  });
  const preload = new URL('./test-home-guard.mjs', import.meta.url).href;
  const preloadFlag = `--import=${preload}`;
  const existingNodeOptions = process.env.NODE_OPTIONS ?? '';
  const nodeOptions = existingNodeOptions.includes(preloadFlag)
    ? existingNodeOptions.trim()
    : `${existingNodeOptions} ${preloadFlag}`.trim();
  const env = { ...process.env, TMPDIR: canonical(tmpdir()), HOME: isolatedHome, SERIKA_HOME: isolatedHome, RUNLOOM_HOME: isolatedHome,
    SERIKA_TEST_HOME: isolatedHome, SERIKA_TEST_PROTECTED_ROOT: realRoot, SERIKA_TEST_VIOLATIONS: violationFile,
    NODE_OPTIONS: nodeOptions };
  const forward = stop;
  const interrupt = () => forward('SIGINT'), terminate = () => forward('SIGTERM');
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  try {
    child = spawn(command[0], command.slice(1), { env, stdio: 'inherit', detached: true });
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    report.exitCode = result.code; report.signal = result.signal;
  } finally {
    watcher.close(); await Promise.all(pendingChecks); process.off('SIGINT', interrupt); process.off('SIGTERM', terminate);
    report.after = await metadata(realRoot);
    report.violations = (await readFile(violationFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    report.metadataUnchanged = JSON.stringify(report.before) === JSON.stringify(report.after);
    report.status = report.exitCode === 0 && (recordConcurrentChanges || (report.metadataUnchanged && !report.events.length)) && !report.violations.length ? 'passed' : 'failed';
    report.finishedAt = new Date().toISOString();
    await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ testHomeGuard: report.status, evidence: join(output, 'result.json'),
      violations: report.violations.length, changes: report.events.length, metadataUnchanged: report.metadataUnchanged }));
    if (isRealUserSerikaHome && report.status === 'failed' && report.exitCode === 0 && !report.violations.length && (!report.metadataUnchanged || report.events.length > 0)) {
      console.error('[test-home] 未检测到测试子进程直接写入受保护目录（violations=0），但测试期间 ~/.serika 发生了并发变更。若本机日用常驻进程正在运行，请设置 SERIKA_B2_RECORD_CONCURRENT_HOME=1 重跑。');
    }
  }
  return report.status === 'passed' ? 0 : report.exitCode || 1;
}

export async function runWithManagedHome({ home, command, protectedRoot }) {
  const explicitHome = typeof home === 'string' ? home.trim() : '';
  if (explicitHome) {
    assert.ok(explicitHome.startsWith('/'), 'Pass an explicit absolute temporary --home (or omit --home for automatic temporary isolation)');
    return guardedRun({ home: explicitHome, command, protectedRoot });
  }
  const autoHome = await mkdtemp(join(tmpdir(), 'serika-test-home-'));
  const code = await guardedRun({ home: autoHome, command, protectedRoot });
  if (code === 0) {
    await rm(autoHome, { recursive: true, force: true });
  } else {
    console.error(`[test-home] 测试失败，临时隔离目录已保留供排查：${autoHome}`);
  }
  return code;
}

function parseCliArgs(argv) {
  if (argv[0] === '--') {
    const command = argv.slice(1);
    assert.ok(command.length > 0, 'Pass a command after --');
    return { home: '', command };
  }
  const [flag, home, separator, ...command] = argv;
  assert.equal(flag, '--home');
  assert.equal(separator, '--');
  assert.ok(command.length > 0, 'Pass a command after --');
  return { home: home ?? '', command };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { home, command } = parseCliArgs(process.argv.slice(2));
  process.exitCode = await runWithManagedHome({ home, command });
}
