import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  deriveCaseStatus,
  evidenceIdForPath,
  listAcceptanceCases,
  recordAcceptanceAttempt,
  startAcceptanceAttempt,
  verifyCase,
  writeAcceptanceReport,
  type AcceptanceCaseResult,
} from "./record.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function withDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "serika-acceptance-"));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

function sampleResult(overrides: Partial<AcceptanceCaseResult> = {}): AcceptanceCaseResult {
  return {
    schemaVersion: 1, caseId: "A01", attemptId: "attempt-1",
    baseline: { commit: "abc1234", dirty: false, modelId: "test-model", configDigest: "sha256:test" },
    execution: { entry: "runtime_test", model: "mock", network: "unused" },
    startedAt: "2026-09-26T00:00:00.000Z", finishedAt: "2026-09-26T00:00:01.000Z",
    runIds: ["run-1"], threadIds: ["thread-1"], status: "passed",
    checks: [{ id: "artifact-exists", method: "automatic", required: true, status: "passed", evidenceIds: ["artifact"], note: "ok" }],
    evidence: [{ id: "artifact", kind: "artifact", path: "evidence/output.md" }],
    durationMs: 1_000, usage: null, ...overrides,
  };
}

describe("acceptance registry, verifier, report and attempt recorder", () => {
  it("registers nine cases with required human checks and orders derived statuses", () => {
    const cases = listAcceptanceCases();
    assert.deepEqual(cases.map(c => c.id), ["A01", "A02", "A03", "A04", "A05", "A06", "A07", "A08", "A09"]);
    assert.ok(cases.every(c => c.checks.some(ch => ch.required && ch.method === "human")));
    const base = sampleResult().checks[0]!;
    assert.equal(deriveCaseStatus([{ ...base, status: "failed" }, { ...base, id: "later", status: "blocked" }]), "failed");
    assert.equal(deriveCaseStatus([]), "not_run");
  });

  it("verifies artifacts, absence, JSON comparisons, fixed criteria and blocks traversal/symlinks", async () => {
    await withDir(async dir => {
      await mkdir(join(dir, "evidence"));
      await writeFile(join(dir, "evidence/output.md"), "verified\n");
      await writeFile(join(dir, "verification.json"), JSON.stringify({
        schemaVersion: 1, caseId: "A01",
        assertions: [{ checkId: "artifact_hash", kind: "file_sha256", path: "evidence/output.md", sha256: sha("verified\n") }],
      }));
      const a01 = await verifyCase("A01", dir);
      assert.equal(a01[0]?.status, "passed");
      assert.deepEqual(a01[0]?.evidenceIds, [evidenceIdForPath("verification.json"), evidenceIdForPath("evidence/output.md")]);
      assert.equal(a01[1]?.status, "not_run");
      await writeFile(join(dir, "evidence/output.md"), "tampered");
      assert.equal((await verifyCase("A01", dir))[0]?.status, "failed");

      await writeFile(join(dir, "verification.json"), JSON.stringify({
        schemaVersion: 1, caseId: "A02",
        assertions: [{ checkId: "denied_target_state", kind: "file_absent", path: "evidence/new.md" }],
      }));
      assert.equal((await verifyCase("A02", dir))[0]?.status, "passed");
      await writeFile(join(dir, "evidence/new.md"), "unexpected");
      assert.equal((await verifyCase("A02", dir))[0]?.status, "failed");

      await writeFile(join(dir, "before.json"), JSON.stringify({ task: { id: "same", runAt: "old" } }));
      await writeFile(join(dir, "after.json"), JSON.stringify({ task: { id: "same", runAt: "new" } }));
      await writeFile(join(dir, "verification.json"), JSON.stringify({
        schemaVersion: 1, caseId: "A06",
        assertions: [
          { checkId: "task_id_stable", kind: "json_compare", left: { path: "before.json", pointer: "/task/id" }, right: { path: "after.json", pointer: "/task/id" }, operator: "equal" },
          { checkId: "run_at_changed", kind: "json_compare", left: { path: "before.json", pointer: "/task/runAt" }, right: { path: "after.json", pointer: "/task/runAt" }, operator: "not_equal" },
        ],
      }));
      assert.deepEqual((await verifyCase("A06", dir)).map(c => c.status), ["passed", "passed", "not_run"]);
      await writeFile(join(dir, "after.json"), JSON.stringify({ task: { id: "same" } }));
      assert.equal((await verifyCase("A06", dir))[1]?.status, "failed");

      await writeFile(join(dir, "counter.json"), JSON.stringify({ requests: 1 }));
      await writeFile(join(dir, "verification.json"), JSON.stringify({
        schemaVersion: 1, caseId: "A07",
        assertions: [{ checkId: "denied_request_count", kind: "json_equals", path: "counter.json", pointer: "/requests", expected: 1 }],
      }));
      assert.equal((await verifyCase("A07", dir))[0]?.status, "blocked");

      await symlink(tmpdir(), join(dir, "evidence/link"));
      for (const bad of [
        { schemaVersion: 1, caseId: "A03", assertions: [{ checkId: "completed_side_effect", kind: "file_present", path: "../outside.txt" }] },
        { schemaVersion: 1, caseId: "A03", assertions: [{ checkId: "completed_side_effect", kind: "file_present", path: "evidence/link/secret" }] },
        { schemaVersion: 1, caseId: "A01", assertions: [] },
      ]) {
        await writeFile(join(dir, "verification.json"), JSON.stringify(bad));
        assert.equal((await verifyCase("A03", dir))[0]?.status, "blocked");
      }
    });
  });

  it("writes immutable reports and rejects invalid status, missing evidence, missing failure, traversal and symlinks", async () => {
    await withDir(async root => {
      for (const attemptId of ["attempt-1", "attempt-2"]) {
        await mkdir(join(root, "A01", attemptId, "evidence"), { recursive: true });
        await writeFile(join(root, "A01", attemptId, "evidence/output.md"), `${attemptId}\n`);
        const paths = await writeAcceptanceReport(sampleResult({ attemptId }), root);
        assert.equal((JSON.parse(await readFile(paths.resultPath, "utf8")) as AcceptanceCaseResult).attemptId, attemptId);
        assert.match(await readFile(paths.reportPath, "utf8"), /Status: \*\*passed\*\*/);
      }
      await assert.rejects(writeAcceptanceReport(sampleResult(), root), { code: "EEXIST" });
      const base = sampleResult().checks[0]!;
      await assert.rejects(writeAcceptanceReport(sampleResult({ checks: [{ ...base, status: "failed" }] }), root), /disagrees with required checks/);
      await assert.rejects(writeAcceptanceReport(sampleResult({ checks: [{ ...base, evidenceIds: [] }] }), root), /has no evidence/);
      await assert.rejects(writeAcceptanceReport(sampleResult({ checks: [{ ...base, evidenceIds: ["missing"] }] }), root), /Unknown evidence id/);
      await assert.rejects(writeAcceptanceReport(sampleResult({ status: "failed", checks: [{ ...base, status: "failed" }] }), root), /requires a failure layer/);
      await assert.rejects(writeAcceptanceReport(sampleResult({ evidence: [{ id: "artifact", kind: "artifact", path: "../outside" }] }), root), /must not traverse/);
      await writeFile(join(root, "outside.md"), "secret\n");
      await symlink(join(root, "outside.md"), join(root, "A01/attempt-1/output.md"));
      await assert.rejects(writeAcceptanceReport(sampleResult({ evidence: [{ id: "artifact", kind: "artifact", path: "output.md" }] }), root), /contains a symlink/);
    });
  });

  it("records reviewed attempts separately and redacts secrets in configDigest", async () => {
    await withDir(async root => {
      const attempt = await startAcceptanceAttempt({
        outputDirectory: root, caseId: "A01", attemptId: "first", modelId: "test-model",
        entry: "runtime_test", model: "mock", network: "unused",
      });
      await mkdir(join(attempt, "evidence"));
      await writeFile(join(attempt, "evidence/output.md"), "requested edit\n");
      await writeFile(join(attempt, "verification.json"), JSON.stringify({
        schemaVersion: 1, caseId: "A01",
        assertions: [{ checkId: "artifact_hash", kind: "file_sha256", path: "evidence/output.md", sha256: sha("requested edit\n") }],
      }));
      const review = JSON.parse(await readFile(join(attempt, "review.json"), "utf8")) as Record<string, unknown>;
      review.humanChecks = [{ id: "file_content_and_scope", status: "passed", evidenceIds: ["reviewed-artifact"], note: "Reviewed" }];
      review.evidence = [{ id: "reviewed-artifact", kind: "artifact", path: "evidence/output.md" }];
      await writeFile(join(attempt, "review.json"), JSON.stringify(review));

      const recorded = await recordAcceptanceAttempt(attempt);
      assert.equal(recorded.status, "passed");
      assert.equal(recorded.evidence.length, 3);
      await assert.rejects(recordAcceptanceAttempt(attempt), { code: "EEXIST" });

      const second = await startAcceptanceAttempt({
        outputDirectory: root, caseId: "A01", attemptId: "second", modelId: "test-model",
        entry: "runtime_test", model: "mock", network: "unused",
      });
      assert.equal((await recordAcceptanceAttempt(second)).status, "not_run");

      const cfgA = join(root, "a.json");
      const cfgB = join(root, "b.json");
      await writeFile(cfgA, JSON.stringify({ version: 2, modules: {}, API_KEY: "secret-1" }));
      await writeFile(cfgB, JSON.stringify({ version: 2, modules: {}, API_KEY: "secret-2" }));
      const a0 = await startAcceptanceAttempt({ outputDirectory: root, caseId: "A09", attemptId: "cfg-0", modelId: null, entry: "tui", model: "mock", network: "unused", configPath: cfgA });
      const a1 = await startAcceptanceAttempt({ outputDirectory: root, caseId: "A09", attemptId: "cfg-1", modelId: null, entry: "tui", model: "mock", network: "unused", configPath: cfgB });
      const d0 = (JSON.parse(await readFile(join(a0, "review.json"), "utf8")) as { baseline: { configDigest: string } }).baseline.configDigest;
      const d1 = (JSON.parse(await readFile(join(a1, "review.json"), "utf8")) as { baseline: { configDigest: string } }).baseline.configDigest;
      assert.equal(d0, d1);
      assert.match(d0, /^sha256:[0-9a-f]{64}$/);
    });
  });
});
