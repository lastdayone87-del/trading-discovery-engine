import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('semantic claim gate and provider circuit are wired', () => {
  const queue = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const resilience = readFileSync(new URL('./providerResilience.ts', import.meta.url), 'utf8');
  const groqProvider = readFileSync(new URL('./evidenceEngine/providers/GroqSemanticProvider.ts', import.meta.url), 'utf8');
  assert.match(queue, /getSemanticCapacityStatus/);
  assert.match(queue, /await semanticCapacity\(\)/);
  assert.match(queue, /getSemanticCapacityStatus\(semanticCapacityAccounts\)/);
  // Fix #1: admission claims are NOT gated on semantic health (local
  // stages run regardless; semantic stages precheck capacity inside the
  // admission job). The durable circuit still gates classification/process.
  assert.match(queue, /claimableTypes\.push\('VERIFY_CHANNEL_ADMISSION'\)/);
  const verifyLine = queue.split('\n').find(line => line.includes("claimableTypes.push('VERIFY_CHANNEL_ADMISSION')")) || '';
  assert.doesNotMatch(verifyLine, /semanticRoutesCooling|semanticCapacity/, 'VERIFY claim condition must not consult semantic health');
  assert.match(queue, /claimableOverride\.includes\('ENRICH_CHANNEL'\)/);
  assert.match(queue, /releaseUnusedCapacityProbe\(\)/);
  assert.match(queue, /claimableOverride\?\.includes\('PROCESS_DISCOVERED_CHANNEL'\) && !\(await semanticRoutesCooling\(\)\) && await semanticCapacity\(\)/);
  assert.match(queue, /scopeKey: geminiRouteOrg\(route\)/);
  assert.match(queue, /scopeKey: groqRouteOrg\(route\)/);
  assert.match(dbCore, /providerCapacityExhausted/);
  assert.match(dbCore, /RETRYING_WITHOUT_ATTEMPT/);
  assert.match(resilience, /recordProviderCapacityExhausted/);
  assert.match(resilience, /recordProviderCapacitySuccess/);
  assert.match(resilience, /typed\.quotaScope==='DAILY'/);
  assert.match(resilience, /nextPacificMidnightMs/);
  assert.match(resilience, /providerCapacityExhausted:true/);
  assert.match(groqProvider, /persistGroqCapacityEvent/);
  assert.match(groqProvider, /recordProviderCapacityExhausted/);
  assert.match(groqProvider, /recordProviderCapacitySuccess/);
  assert.match(groqProvider, /groqCooldownDeferral/);
});

test('peekSemanticCapacityAvailable never mutates circuit state (no PROBING lease)', async () => {
  const { peekSemanticCapacityAvailable } = await import('./providerCapacityState.ts');
  const accounts = [{ provider: 'gemini' as const, scopeKey: 'org1' }];
  const now = Date.parse('2026-12-17T10:00:00Z');
  const makeDb = (rows: any[]) => {
    const queries: string[] = [];
    return {
      queries,
      query: async (text: string) => {
        queries.push(text);
        return { rows, rowCount: rows.length };
      },
    };
  };
  const exhausted = (resumeAt: string) => ([{
    provider: 'gemini', scope_key: 'org1', operation: '*', state: 'EXHAUSTED',
    resume_at: resumeAt, probe_lease_until: null, reason_code: 'DAILY_QUOTA',
  }]);

  // Future resume: unavailable, and the read issued no UPDATE (no lease granted).
  const futureDb = makeDb(exhausted('2026-12-18T08:00:00Z'));
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, futureDb as any), false);
  assert.ok(futureDb.queries.length >= 1);
  assert.ok(futureDb.queries.every(q => !/UPDATE/i.test(q)), 'peek must never write PROBING');

  // Past resume (quota reset): probe-eligible counts available — still read-only.
  const pastDb = makeDb(exhausted('2026-12-17T08:00:00Z'));
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, pastDb as any), true);
  assert.ok(pastDb.queries.every(q => !/UPDATE/i.test(q)), 'peek must never write PROBING');

  // Missing rows = healthy; a healthy row stays available.
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, makeDb([]) as any), true);
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, makeDb([{ ...exhausted('2026-12-18T08:00:00Z')[0], state: 'HEALTHY', resume_at: null }]) as any), true);

  // Read errors propagate so the admission precheck can fail closed.
  await assert.rejects(
    peekSemanticCapacityAvailable(accounts, now, { query: async () => { throw new Error('db down'); } } as any),
    /db down/,
  );
});

test('peekSemanticCapacityAvailable mirrors probe eligibility: BLOCKED and active leases are unavailable', async () => {
  const { peekSemanticCapacityAvailable } = await import('./providerCapacityState.ts');
  const accounts = [{ provider: 'gemini' as const, scopeKey: 'org1' }];
  const now = Date.parse('2026-12-17T10:00:00Z');
  const dbWith = (row: any) => ({ query: async () => ({ rows: [row], rowCount: 1 }) }) as any;
  const base = { provider: 'gemini', scope_key: 'org1', operation: '*', reason_code: 'X' };
  // BLOCKED never counts available, even past any resume time.
  // BLOCKED with a future or null resume_at stays unavailable; past resume_at allows a controlled recovery probe.
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, dbWith({ ...base, state: 'BLOCKED', resume_at: '2026-12-17T12:00:00Z', probe_lease_until: null })), false);
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, dbWith({ ...base, state: 'BLOCKED', resume_at: null, probe_lease_until: null })), false);
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, dbWith({ ...base, state: 'BLOCKED', resume_at: '2026-12-17T08:00:00Z', probe_lease_until: null })), true);
  // PROBING with an ACTIVE lease belongs to another worker's recovery probe.
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, dbWith({ ...base, state: 'PROBING', resume_at: '2026-12-17T08:00:00Z', probe_lease_until: '2026-12-17T10:01:00Z' })), false);
  // PROBING with an EXPIRED lease and past resume is probe-eligible: available.
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, dbWith({ ...base, state: 'PROBING', resume_at: '2026-12-17T08:00:00Z', probe_lease_until: '2026-12-17T09:59:00Z' })), true);
});
