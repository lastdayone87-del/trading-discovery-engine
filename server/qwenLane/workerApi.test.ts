import test from 'node:test';
import assert from 'node:assert/strict';
import { claimQwenJob, heartbeatQwenJob, submitQwenWorkerResult, computeRemoteRouteAction } from './workerApi';
import { qwenEvidenceChecksum } from './policy';

function fakeDb(initialJobs: any[]) {
  const jobs = new Map<string, any>(initialJobs.map(job => [job.id, { ...job }]));
  const results: any[] = [];
  const client = {
    async query(sql: string, params: any[] = []) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('FROM jobs') && sql.includes('attempts>=max_attempts')) {
        const exhausted = [...jobs.values()].filter(job => job.status === 'PENDING' && job.attempts >= (job.max_attempts ?? Number.POSITIVE_INFINITY));
        return { rows: exhausted.slice(0, 1).map(job => ({ id: job.id })), rowCount: Math.min(1, exhausted.length) };
      }
      if (sql.includes("UPDATE jobs SET status='FAILED'")) {
        const job = jobs.get(params[0]);
        const ok = job && job.status === 'PENDING';
        if (ok) job.status = 'FAILED';
        return { rows: [], rowCount: ok ? 1 : 0 };
      }
      if (sql.includes('FROM jobs') && sql.includes('FOR UPDATE SKIP LOCKED')) {
        const pending = [...jobs.values()]
          .filter(job => job.status === 'PENDING' && (!sql.includes('attempts < max_attempts') || job.attempts < (job.max_attempts ?? Number.POSITIVE_INFINITY)))
          .sort((a: any, b: any) => (Number(b.priority || 0) - Number(a.priority || 0)) || String(a.created_at || '').localeCompare(String(b.created_at || '')));
        return { rows: pending.slice(0, 1).map(job => ({ id: job.id, payload: job.payload, attempts: job.attempts })), rowCount: Math.min(1, pending.length) };
      }
      if (sql.includes("UPDATE jobs SET status='PROCESSING'")) {
        const job = jobs.get(params[1]);
        job.status = 'PROCESSING';
        job.locked_by = params[0];
        job.attempts += 1;
        return { rows: [{ attempts: job.attempts, reopen_generation: 0 }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO job_attempts')) return { rows: [], rowCount: 1 };
      if (sql.includes('SELECT id, status, locked_by')) {
        const job = jobs.get(params[0]);
        return { rows: job ? [{ id: job.id, status: job.status, locked_by: job.locked_by, payload: job.payload }] : [], rowCount: job ? 1 : 0 };
      }
      if (sql.includes('SELECT payload FROM jobs')) {
        const job = jobs.get(params[0]);
        return { rows: job ? [{ payload: job.payload }] : [], rowCount: job ? 1 : 0 };
      }
      if (sql.includes('FROM qwen_classification_results') && sql.includes('SELECT route_action')) {
        const found = results.filter(row => row.job_id === params[0] && row.evidence_checksum === params[1]);
        return { rows: found.map(row => ({ route_action: row.route_action, stratum_key: row.stratum_key })), rowCount: found.length };
      }
      if (sql.includes('INSERT INTO qwen_classification_results')) {
        results.push({
          channel_id: params[0], job_id: params[1], evidence_checksum: params[2],
          route_action: params[15], stratum_key: params[14],
        });
        return { rows: [{ id: `res-${results.length}` }], rowCount: 1 };
      }
      if (sql.includes("SET locked_at=now()")) {
        const job = jobs.get(params[0]);
        const ok = job && job.status === 'PROCESSING' && job.locked_by === params[1];
        return { rows: [], rowCount: ok ? 1 : 0 };
      }
      if (sql.includes("SET status='COMPLETED'")) {
        const job = jobs.get(params[0]);
        const ok = job && job.status === 'PROCESSING' && job.locked_by === params[1];
        if (ok) job.status = 'COMPLETED';
        return { rows: [], rowCount: ok ? 1 : 0 };
      }
      if (sql.includes('UPDATE job_attempts')) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected SQL: ${sql.slice(0, 120)}`);
    },
    release() {},
  };
  return {
    db: { connect: async () => client },
    jobs,
    results,
  };
}

const pendingJob = () => ({
  id: 'job-1', status: 'PENDING', locked_by: null, attempts: 0, max_attempts: 2,
  payload: { channelId: 'UC1' },
});

const evidence = {
  channelName: 'Desk',
  description: 'I am a stock trader sharing day trading futures setups every morning.',
  titles: ['Futures trading live'],
  descriptions: [],
  languages: ['en'],
};

test('claim leases the highest-priority oldest pending qwen job with evidence attached', async () => {
  const multi = fakeDb([
    { id: 'job-low', status: 'PENDING', locked_by: null, attempts: 0, priority: 1, created_at: '2026-01-01T00:00:00Z', payload: { channelId: 'UC-low' } },
    { id: 'job-high-new', status: 'PENDING', locked_by: null, attempts: 0, priority: 8, created_at: '2026-01-03T00:00:00Z', payload: { channelId: 'UC-high-new' } },
    { id: 'job-high-old', status: 'PENDING', locked_by: null, attempts: 0, priority: 8, created_at: '2026-01-02T00:00:00Z', payload: { channelId: 'UC-high-old' } },
  ]);
  const first = await claimQwenJob(multi.db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  assert.equal(first?.jobId, 'job-high-old');
  const second = await claimQwenJob(multi.db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  assert.equal(second?.jobId, 'job-high-new');
});

test('claim leases the oldest pending qwen job with evidence attached', async () => {
  const { db, jobs } = fakeDb([pendingJob()]);
  const claim = await claimQwenJob(db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  assert.equal(claim?.jobId, 'job-1');
  assert.equal(claim?.channelId, 'UC1');
  assert.equal(claim?.evidence.channelName, 'Desk');
  assert.equal(jobs.get('job-1').status, 'PROCESSING');
  const second = await claimQwenJob(db as any, 'worker-2', { loadEvidence: async () => evidence as any });
  assert.equal(second, null);
});

test('heartbeat only extends a lease owned by the caller', async () => {
  const { db } = fakeDb([pendingJob()]);
  await claimQwenJob(db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  assert.equal(await heartbeatQwenJob(db as any, 'job-1', 'worker-1'), true);
  assert.equal(await heartbeatQwenJob(db as any, 'job-1', 'worker-2'), false);
});

const resultInput: any = {
  jobId: 'job-1',
  workerId: 'worker-1',
  evidenceText: 'Channel: Desk Bio: I am a stock trader sharing day trading futures setups.',
  evidence: evidence,
  evidenceChecksum: 'placeholder-computed-in-test',
  status: 'TRADING_CONFIRMED',
  tierReached: 'L0',
  financeSignals: ['stocks', 'day trading'],
  counterSignals: [],
  citedRefs: [0],
  languageGroup: 'en',
  promptVersion: 'qwen-ladder-v1',
  modelVersion: 'qwen3-4b',
};

test('result submission recomputes route, is idempotent, and completes via handoff', async () => {
  resultInput.evidenceChecksum = qwenEvidenceChecksum({ ...evidence, titles: [], descriptions: [], playlists: [] });
  const { db, jobs, results } = fakeDb([pendingJob()]);
  await claimQwenJob(db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  let handoffs = 0;
  const previousLadderFlag = process.env.QWEN_EVIDENCE_LADDER_ENABLED;
  process.env.QWEN_EVIDENCE_LADDER_ENABLED = 'true';
  const matrices = { ladder: { 'ladder:L0|en|sparse': { tcPrecision: 0.99, tcSample: 200 } }, full: {} };
  const first = await submitQwenWorkerResult(db as any, { ...resultInput }, {
    matrices,
    handoff: async () => { handoffs++; return 'handoff-1'; },
  });
  assert.equal(first.routeAction, 'DIRECT_TRADING');
  assert.equal(first.handoffJobId, 'handoff-1');
  assert.equal(jobs.get('job-1').status, 'COMPLETED');
  assert.equal(results.length, 1);
  // Retry after a lost first response: dedupe returns the stored outcome
  // without re-running the handoff or inserting a second row.
  const retry = await submitQwenWorkerResult(db as any, { ...resultInput }, { matrices, handoff: async () => { handoffs++; return 'x'; } });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.routeAction, 'DIRECT_TRADING');
  assert.equal(results.length, 1);
  assert.equal(handoffs, 1);
  if (previousLadderFlag === undefined) delete process.env.QWEN_EVIDENCE_LADDER_ENABLED;
  else process.env.QWEN_EVIDENCE_LADDER_ENABLED = previousLadderFlag;
});

test('result submission by a non-owner worker is rejected', async () => {
  const { db } = fakeDb([pendingJob()]);
  await claimQwenJob(db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  await assert.rejects(
    submitQwenWorkerResult(db as any, { ...resultInput, workerId: 'worker-2' }, { matrices: { ladder: {}, full: {} }, handoff: async () => 'x' }),
    /lease not owned/,
  );
});

test('remote route computation never directs L1 trading or bio-only non-trading', () => {
  const l1Checksum = qwenEvidenceChecksum({ ...evidence, descriptions: [], playlists: [] });
  const l0Checksum = qwenEvidenceChecksum({ ...evidence, titles: [], descriptions: [], playlists: [] });
  const previousLadderFlag = process.env.QWEN_EVIDENCE_LADDER_ENABLED;
  process.env.QWEN_EVIDENCE_LADDER_ENABLED = 'true';
  const matrices = {
    ladder: {
      'ladder:L1|en|medium': { tcPrecision: 1, tcSample: 500 },
      'ladder:L0|en|sparse': { tcPrecision: 1, tcSample: 500, ntPrecision: 1, ntSample: 500 },
    },
    full: {},
  };
  const l1 = computeRemoteRouteAction({ ...resultInput, tierReached: 'L1', evidenceChecksum: l1Checksum }, matrices);
  assert.equal(l1.routeAction, 'CLOUD');
  const l0nt = computeRemoteRouteAction({
    ...resultInput, tierReached: 'L0', evidenceChecksum: l0Checksum, status: 'NON_TRADING',
    financeSignals: [], counterSignals: ['cooking'],
  }, matrices);
  assert.equal(l0nt.routeAction, 'CLOUD');
  const l0tc = computeRemoteRouteAction({ ...resultInput, tierReached: 'L0', evidenceChecksum: l0Checksum }, matrices);
  assert.equal(l0tc.routeAction, 'DIRECT_TRADING');
  if (previousLadderFlag === undefined) delete process.env.QWEN_EVIDENCE_LADDER_ENABLED;
  else process.env.QWEN_EVIDENCE_LADDER_ENABLED = previousLadderFlag;
});

test('claim query respects the job attempt budget (poison jobs cannot loop forever)', async () => {
  const exhausted = { ...pendingJob(), id: 'job-exhausted', attempts: 2, max_attempts: 2, payload: { channelId: 'UC-poison' } };
  const { db, jobs } = fakeDb([exhausted, pendingJob()]);
  const client: any = await (db as any).connect();
  const sqls: string[] = [];
  const original = client.query.bind(client);
  client.query = async (sql: string, params: any[] = []) => { sqls.push(sql); return original(sql, params); };
  const claim = await claimQwenJob(db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  assert.ok(sqls.some(sql => sql.includes('FROM jobs') && sql.includes('attempts < max_attempts')), sqls.join('\n'));
  assert.equal(claim?.jobId, 'job-1', 'exhausted job must not be claimed');
  assert.equal(jobs.get('job-exhausted').status, 'FAILED', 'exhausted PENDING job must transition terminally so projection unblocks');
});

test('claim returns null (and fails the exhausted row) when only an exhausted job exists', async () => {
  const exhausted = { ...pendingJob(), attempts: 5, max_attempts: 2 };
  const { db, jobs } = fakeDb([exhausted]);
  const claim = await claimQwenJob(db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  assert.equal(claim, null);
  assert.equal(jobs.get('job-1').status, 'FAILED');
});

test('result submission defers an unavailable handoff instead of failing the job', async () => {
  resultInput.evidenceChecksum = qwenEvidenceChecksum({ ...evidence, titles: [], descriptions: [], playlists: [] });
  const { db, jobs, results } = fakeDb([pendingJob()]);
  await claimQwenJob(db as any, 'worker-1', { loadEvidence: async () => evidence as any });
  const previousLadderFlag = process.env.QWEN_EVIDENCE_LADDER_ENABLED;
  process.env.QWEN_EVIDENCE_LADDER_ENABLED = 'true';
  try {
    const outcome = await submitQwenWorkerResult(db as any, { ...resultInput }, {
      matrices: { ladder: {}, full: {} },
      handoff: async () => { throw new Error('QWEN_HANDOFF_UNAVAILABLE: no recorded target country for UC1'); },
    });
    assert.equal(outcome.handoffDeferred, true);
    assert.equal(outcome.handoffJobId, null);
    assert.equal(outcome.routeAction, 'CLOUD');
    assert.equal(jobs.get('job-1').status, 'COMPLETED');
    assert.equal(results.length, 1);
  } finally {
    if (previousLadderFlag === undefined) delete process.env.QWEN_EVIDENCE_LADDER_ENABLED;
    else process.env.QWEN_EVIDENCE_LADDER_ENABLED = previousLadderFlag;
  }
});
