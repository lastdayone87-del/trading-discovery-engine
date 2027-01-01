export type ProviderCapacityName = 'HEALTHY' | 'EXHAUSTED' | 'PROBING' | 'BLOCKED';

export interface ProviderCapacityProbe {
  provider: 'gemini';
  scopeKey: string;
  operation: string;
  /** Exact lease timestamp; prevents an expired worker releasing a newer probe. */
  leaseUntil: string;
}

export interface ProviderCapacityStatus {
  available: boolean;
  probe: boolean;
  resumeAt: number | null;
  reason: string | null;
  /** The exact row leased when `probe` is true. */
  probeAccount?: ProviderCapacityProbe;
}

export interface ProviderCapacityAccount {
  provider: 'gemini';
  scopeKey: string;
}

type CapacityDb = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
const CACHE_TTL_MS = 2_000;
const PROBE_LEASE_MS = 2 * 60_000;
let cached: { at: number; signature: string; value: ProviderCapacityStatus } | null = null;
let inFlight: { signature: string; promise: Promise<ProviderCapacityStatus> } | null = null;
const peekCached = new Map<string, { at: number; value: boolean }>();
const peekInFlight = new Map<string, Promise<boolean>>();
let lastProbeDeliveredAt = 0;
let lastProbeSignature = '';

export function resetProviderCapacityCacheForTests(): void {
  cached = null;
  inFlight = null;
  peekCached.clear();
  peekInFlight.clear();
  lastProbeDeliveredAt = 0;
  lastProbeSignature = '';
}

function invalidate(): void {
  cached = null;
  inFlight = null;
  peekCached.clear();
  peekInFlight.clear();
}

async function db(override?: CapacityDb): Promise<CapacityDb> {
  if (override) return override;
  const { getDb } = await import('./db');
  return getDb();
}

function expiryMs(value: unknown): number | null {
  if (value == null || value === '') return null;
  const ms = new Date(String(value)).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function accountKey(provider: string, scopeKey: string): string {
  return `${provider}\u0000${scopeKey}`;
}

/**
 * Cache key for a route set. The same process serves callers with different
 * eligible-route sets (for example a single-account probe and a worker checking
 * all configured Gemini accounts), so a status computed for one set must never
 * be reused for another.
 */
function accountsSignature(accounts: ProviderCapacityAccount[]): string {
  return [...new Set(accounts.map(account => accountKey(account.provider, account.scopeKey)))].sort().join('\u0001');
}

/**
 * Persist an upstream provider quota/credential failure. This is deliberately
 * separate from local capacity deferrals: those never reached the provider and
 * must not open or extend a provider circuit.
 */
export async function recordProviderCapacityExhausted(input: {
  provider: 'gemini';
  scopeKey: string;
  operation: string;
  state: 'EXHAUSTED' | 'BLOCKED';
  reasonCode: string;
  resumeAt: number;
  sourceEventId?: string | null;
}, dbOverride?: CapacityDb): Promise<number> {
  const resumeAt = Number.isFinite(input.resumeAt) && input.resumeAt > Date.now()
    ? new Date(input.resumeAt).toISOString()
    : null;
  const client = await db(dbOverride);
  const result = await client.query(
    `INSERT INTO provider_capacity_state
       (provider, scope_key, operation, state, reason_code, resume_at, observed_at, updated_at, source_event_id, generation, probe_lease_until)
     VALUES ($1,$2,$3,$4,$5,$6,now(),now(),$7,1,NULL)
     ON CONFLICT (provider, scope_key, operation) DO UPDATE SET
       state=CASE
         WHEN provider_capacity_state.state='BLOCKED'
           OR (provider_capacity_state.state='PROBING' AND provider_capacity_state.reason_code='PROVIDER_ROUTE_UNAUTHORIZED')
         THEN 'BLOCKED'
         ELSE excluded.state
       END,
       reason_code=CASE
         WHEN provider_capacity_state.state='BLOCKED'
          AND excluded.state<>'BLOCKED'
         THEN provider_capacity_state.reason_code
         WHEN provider_capacity_state.state='PROBING'
          AND provider_capacity_state.reason_code='PROVIDER_ROUTE_UNAUTHORIZED'
          AND excluded.state<>'BLOCKED'
         THEN provider_capacity_state.reason_code
         ELSE excluded.reason_code
       END,
       resume_at=CASE
         WHEN provider_capacity_state.state='BLOCKED'
          AND provider_capacity_state.resume_at IS NULL
         THEN NULL
         WHEN (
           provider_capacity_state.state='BLOCKED'
           OR (provider_capacity_state.state='PROBING' AND provider_capacity_state.reason_code='PROVIDER_ROUTE_UNAUTHORIZED')
         )
          AND excluded.state<>'BLOCKED'
          AND (
            excluded.resume_at IS NULL
            OR (provider_capacity_state.resume_at IS NOT NULL AND provider_capacity_state.resume_at > excluded.resume_at)
          )
         THEN provider_capacity_state.resume_at
         WHEN provider_capacity_state.state='EXHAUSTED'
          AND provider_capacity_state.resume_at IS NOT NULL
          AND excluded.resume_at IS NOT NULL
          AND provider_capacity_state.resume_at > excluded.resume_at
         THEN provider_capacity_state.resume_at
         ELSE excluded.resume_at
       END,
       observed_at=now(),
       updated_at=now(),
       source_event_id=excluded.source_event_id,
       generation=provider_capacity_state.generation+1,
       probe_lease_until=NULL
     RETURNING resume_at`,
    [input.provider, input.scopeKey, input.operation, input.state, input.reasonCode, resumeAt, input.sourceEventId || null],
  );
  invalidate();
  return expiryMs(result.rows[0]?.resume_at) ?? input.resumeAt;
}

/** A successful upstream call closes the circuit for that account/operation. */
export async function recordProviderCapacitySuccess(input: {
  provider: 'gemini';
  scopeKey: string;
  operation: string;
  /** When the successful call started. A later failure must not be cleared. */
  observedAt: number | string;
  /** Exact lease timestamp when settling an acquired probe; protects active replacement probes. */
  probeLeaseUntil?: string | null;
  /** Exact operation leased by the probe so a wildcard/op lease only clears its own active row. */
  probeOperation?: string | null;
}, dbOverride?: CapacityDb): Promise<void> {
  const observedAtMs = new Date(input.observedAt).getTime();
  const observedAt = Number.isFinite(observedAtMs) ? new Date(observedAtMs).toISOString() : null;
  const leaseMs = input.probeLeaseUntil ? new Date(input.probeLeaseUntil).getTime() : NaN;
  const probeLeaseUntil = input.probeLeaseUntil && Number.isFinite(leaseMs) ? String(input.probeLeaseUntil) : null;
  const probeOperation = input.probeOperation ? String(input.probeOperation) : null;
  const client = await db(dbOverride);
  // Active PROBING leases may only be closed by the holder of that exact lease
  // so a slow probe whose lease expired cannot clear a replacement worker's
  // active probe. Expired/non-PROBING rows fall back to the resume_at and
  // observed_at ordering guards.
  const result = await client.query(
    `UPDATE provider_capacity_state
        SET state='HEALTHY', resume_at=NULL, probe_lease_until=NULL,
            last_success_at=now(), updated_at=now(), generation=generation+1
      WHERE provider=$1 AND scope_key=$2 AND (operation=$3 OR operation='*')
        AND state <> 'HEALTHY'
        AND (
          (
            state = 'PROBING'
            AND probe_lease_until IS NOT NULL
            AND probe_lease_until > now()
            AND $5::timestamptz IS NOT NULL
            AND probe_lease_until = $5::timestamptz
            AND ($6::text IS NULL OR operation = $6)
          )
          OR (
            NOT (state = 'PROBING' AND probe_lease_until IS NOT NULL AND probe_lease_until > now())
            AND (
              resume_at IS NULL OR resume_at <= now()
              OR ($4::timestamptz IS NOT NULL AND observed_at <= $4::timestamptz - interval '30 seconds')
            )
          )
        )`,
    [input.provider, input.scopeKey, input.operation, observedAt, probeLeaseUntil, probeOperation],
  );
  // A no-op update (already healthy, or an older success racing a newer
  // failure) must not churn the shared capacity cache.
  if (result.rowCount) invalidate();
}

/**
 * Return an unused probe lease to the parked state. Called when a worker wins
 * the reset probe but claims no semantic job (or a non-semantic one), so an
 * idle lane cannot block recovery for the rest of the lease.
 */
export async function releaseProviderCapacityProbe(
  probe: ProviderCapacityProbe,
  dbOverride?: CapacityDb,
): Promise<void> {
  const client = await db(dbOverride);
  const result = await client.query(
    `UPDATE provider_capacity_state
        SET state=CASE WHEN reason_code='PROVIDER_ROUTE_UNAUTHORIZED' THEN 'BLOCKED' ELSE 'EXHAUSTED' END,
            probe_lease_until=NULL, updated_at=now()
      WHERE provider=$1 AND scope_key=$2 AND operation=$3
        AND state='PROBING'
        AND probe_lease_until IS NOT NULL
        AND probe_lease_until = $4::timestamptz
        AND probe_lease_until > now()`,
    [probe.provider, probe.scopeKey, probe.operation, probe.leaseUntil],
  );
  if (result.rowCount) invalidate();
}

/**
 * Lease-ownership-checked failure settlement for an active recovery probe.
 * Returns true only when this exact lease holder updated the row; expired or
 * replaced leases are left untouched and never trigger an INSERT.
 */
export async function settleProviderCapacityProbeExhausted(
  probe: ProviderCapacityProbe,
  input: { reasonCode: string; resumeAt: number },
  dbOverride?: CapacityDb,
): Promise<boolean> {
  const resumeAt = Number.isFinite(input.resumeAt) && input.resumeAt > Date.now()
    ? new Date(input.resumeAt).toISOString()
    : null;
  const client = await db(dbOverride);
  const result = await client.query(
    `UPDATE provider_capacity_state
        SET state=CASE WHEN reason_code='PROVIDER_ROUTE_UNAUTHORIZED' THEN 'BLOCKED' ELSE 'EXHAUSTED' END,
            reason_code=CASE
              WHEN reason_code='PROVIDER_ROUTE_UNAUTHORIZED' THEN reason_code
              ELSE $5
            END,
            resume_at=CASE
              WHEN reason_code='PROVIDER_ROUTE_UNAUTHORIZED'
               AND ($6::timestamptz IS NULL OR (resume_at IS NOT NULL AND resume_at > $6::timestamptz))
              THEN resume_at
              WHEN resume_at IS NOT NULL AND $6::timestamptz IS NOT NULL AND resume_at > $6::timestamptz
              THEN resume_at
              ELSE $6::timestamptz
            END,
            observed_at=now(),
            updated_at=now(),
            generation=generation+1,
            probe_lease_until=NULL
      WHERE provider=$1 AND scope_key=$2 AND operation=$3
        AND state='PROBING'
        AND probe_lease_until IS NOT NULL
        AND probe_lease_until = $4::timestamptz
        AND probe_lease_until > now()`,
    [probe.provider, probe.scopeKey, probe.operation, probe.leaseUntil, input.reasonCode, resumeAt],
  );
  if (result.rowCount) invalidate();
  return Boolean(result.rowCount);
}

interface CapacityRow {
  provider: string;
  scope_key: string;
  operation: string;
  state: ProviderCapacityName;
  resume_at: unknown;
  probe_lease_until: unknown;
  reason_code: string | null;
}

const CAPACITY_ROWS_SQL = `SELECT provider, scope_key, operation, state, resume_at, probe_lease_until, reason_code
       FROM provider_capacity_state
      WHERE provider = 'gemini' AND operation IN ('*','multilingual-semantic-classification')`;

const DEFAULT_CAPACITY_OPERATION = 'multilingual-semantic-classification';

async function readCapacityRows(client: CapacityDb, operation: string = DEFAULT_CAPACITY_OPERATION): Promise<CapacityRow[]> {
  return (await client.query(
    `SELECT provider, scope_key, operation, state, resume_at, probe_lease_until, reason_code
       FROM provider_capacity_state
      WHERE provider = 'gemini' AND operation IN ('*',$1)`,
    [operation],
  )).rows as CapacityRow[];
}

interface EffectiveCapacity {
  healthy: boolean;
  blockers: CapacityRow[];
}

/**
 * Shared effective-row selection: a daily ('*') non-healthy row overrides
 * stale per-operation health for the same account. Used by both the
 * lease-granting status read and the non-mutating peek so the two can
 * never disagree about which rows block a route set.
 */
function effectiveCapacity(rows: CapacityRow[], accounts: ProviderCapacityAccount[], operation: string = DEFAULT_CAPACITY_OPERATION): EffectiveCapacity {
  const configured = new Map<string, ProviderCapacityAccount>();
  for (const account of accounts) configured.set(accountKey(account.provider, account.scopeKey), account);
  // With no explicit account list, derive the universe from persisted rows.
  if (!configured.size) {
    for (const row of rows) configured.set(accountKey(row.provider, row.scope_key), { provider: row.provider as 'gemini', scopeKey: row.scope_key });
  }
  const rowsByAccount = new Map<string, CapacityRow[]>();
  for (const row of rows) {
    const key = accountKey(row.provider, row.scope_key);
    rowsByAccount.set(key, [...(rowsByAccount.get(key) || []), row]);
  }
  let healthy = configured.size === 0;
  const blockers: CapacityRow[] = [];
  for (const [key] of configured) {
    const accountRows = rowsByAccount.get(key) || [];
    if (!accountRows.length) {
      healthy = true;
      continue;
    }
    const daily = accountRows.find(row => row.operation === '*');
    const exact = accountRows.find(row => row.operation === operation);
    const effective = daily && daily.state !== 'HEALTHY' ? daily : exact || daily;
    if (!effective || effective.state === 'HEALTHY') {
      healthy = true;
    } else {
      blockers.push(effective);
    }
  }
  return { healthy, blockers };
}

/**
 * Pool-level semantic availability. Missing account state is healthy: a
 * configured route that has never failed must remain eligible. A daily ('*')
 * quota row overrides any stale per-operation health for the same account.
 * Once every configured route is exhausted, exactly one caller may win a
 * short-lived probe lease; the others remain parked.
 */
export async function getSemanticCapacityStatus(
  accounts: ProviderCapacityAccount[] = [],
  nowMs: number = Date.now(),
  dbOverride?: CapacityDb,
): Promise<ProviderCapacityStatus> {
  const signature = accountsSignature(accounts);
  const fresh = cached;
  if (fresh && fresh.signature === signature && nowMs - fresh.at < CACHE_TTL_MS) return fresh.value;
  if (inFlight && inFlight.signature === signature) {
    const shared = await inFlight.promise;
    // A probe is a one-shot permission. Callers waiting on the same in-flight
    // read must not receive the winner's probe.
    if (shared.probe && lastProbeSignature === signature && Date.now() - lastProbeDeliveredAt < CACHE_TTL_MS) {
      return { ...shared, available: false, probe: false };
    }
    return shared;
  }
  const promise = (async () => {
    try {
      const client = await db(dbOverride);
      const rows = await readCapacityRows(client);
      const { healthy, blockers } = effectiveCapacity(rows, accounts);
      let value: ProviderCapacityStatus = { available: true, probe: false, resumeAt: null, reason: null };
      if (!healthy) {
        // One statement, one row lock: concurrent callers serialize on the
        // candidate row. The loser re-checks the lease after the winner
        // commits and finds no eligible row, so exactly one caller receives
        // the reset probe even across processes. Only the effective blocker
        // for each account is eligible: an expired minute row must never
        // bypass a future daily ('*') failure or a non-expired BLOCKED account.
        const blockerJson = JSON.stringify(
          blockers.map(row => ({ provider: row.provider, scope_key: row.scope_key, operation: row.operation })),
        );
        const probe = await client.query(
          `WITH eligible_blocks AS (
             SELECT provider, scope_key, operation
               FROM jsonb_to_recordset($1::jsonb) AS x(provider text, scope_key text, operation text)
           ), candidate AS (
             SELECT s.provider, s.scope_key, s.operation
               FROM provider_capacity_state s
               JOIN eligible_blocks a
                 ON a.provider=s.provider AND a.scope_key=s.scope_key AND a.operation=s.operation
              WHERE s.operation IN ('*','multilingual-semantic-classification')
                AND (
                  (s.state IN ('EXHAUSTED','PROBING') AND (s.resume_at IS NULL OR s.resume_at <= now()))
                  OR (s.state = 'BLOCKED' AND s.resume_at IS NOT NULL AND s.resume_at <= now())
                )
                AND (s.probe_lease_until IS NULL OR s.probe_lease_until <= now())
              ORDER BY COALESCE(s.resume_at, to_timestamp(0)), s.provider, s.scope_key
              LIMIT 1
              FOR UPDATE OF s
           )
           UPDATE provider_capacity_state s
              SET state='PROBING',
                  probe_lease_until=now()+($2::int * interval '1 millisecond'),
                  updated_at=now()
             FROM candidate c
            WHERE s.provider=c.provider AND s.scope_key=c.scope_key AND s.operation=c.operation
            RETURNING s.provider, s.scope_key, s.operation, s.probe_lease_until::text AS probe_lease_until_text`,
          [blockerJson, PROBE_LEASE_MS],
        );
        if (probe.rowCount) {
          const leased = probe.rows[0];
          value = {
            available: true,
            probe: true,
            resumeAt: null,
            reason: 'PROBE',
            probeAccount: {
              provider: leased.provider as 'gemini',
              scopeKey: String(leased.scope_key),
              operation: String(leased.operation),
              leaseUntil: String(leased.probe_lease_until_text),
            },
          };
        }
        if (!value.probe) {
          const resumeTimes = blockers
            .map(row => expiryMs(row.resume_at))
            .filter((ms): ms is number => ms !== null && ms > nowMs);
          value = {
            available: false,
            probe: false,
            resumeAt: resumeTimes.length ? Math.min(...resumeTimes) : null,
            reason: String(blockers[0]?.reason_code || 'PROVIDER_CAPACITY_EXHAUSTED'),
          };
        }
      }
      if (value.probe) {
        lastProbeDeliveredAt = Date.now();
        lastProbeSignature = signature;
      } else {
        cached = { at: nowMs, signature, value };
      }
      return value;
    } catch {
      // A pre-migration/database read failure must not freeze discovery.
      return { available: true, probe: false, resumeAt: null, reason: null };
    } finally {
      if (inFlight?.signature === signature) inFlight = null;
    }
  })();
  inFlight = { signature, promise };
  return promise;
}

/**
 * Non-mutating availability precheck for callers that only need a boolean
 * and will never record probe outcomes against the circuit (admission's
 * Guardrail-1 Decision 2 precheck). Unlike getSemanticCapacityStatus this
 * NEVER grants a PROBING lease: a discarded lease would strand the row in
 * PROBING (false `available: false` for concurrent workers until expiry,
 * recovery never recorded as HEALTHY). Probe-eligible rows (any blocker
 * at/past resume_at) count as available — the actual provider call's own
 * slot/cooldown machinery governs the attempt, and a served call through
 * the legacy lane records success. Read errors PROPAGATE so callers can
 * fail closed instead of silently authorizing a call.
 */
export async function peekSemanticCapacityAvailable(
  accounts: ProviderCapacityAccount[] = [],
  nowMs: number = Date.now(),
  dbOverride?: CapacityDb,
  operation: string = DEFAULT_CAPACITY_OPERATION,
): Promise<boolean> {
  const client = await db(dbOverride);
  const rows = await readCapacityRows(client, operation);
  const { healthy, blockers } = effectiveCapacity(rows, accounts, operation);
  if (healthy) return true;
  // Mirror probe eligibility: active PROBING leases and future resume_at block;
  // any expired EXHAUSTED/PROBING/BLOCKED row may run one controlled recovery probe.
  return blockers.some(row => {
    const leaseMs = expiryMs(row.probe_lease_until);
    if (leaseMs !== null && leaseMs > nowMs) return false;
    const resumeMs = expiryMs(row.resume_at);
    return row.state === 'BLOCKED'
      ? resumeMs !== null && resumeMs <= nowMs
      : resumeMs === null || resumeMs <= nowMs;
  });
}

/**
 * Short-lived (2s TTL) cached + in-flight-coalesced wrapper around
 * `peekSemanticCapacityAvailable` for high-frequency worker claim ticks.
 * Never mutates circuit state or acquires probe leases; read errors propagate
 * (without being cached) so callers keep their own fail-open/fail-closed policy.
 */
export async function peekSemanticCapacityAvailableCached(
  accounts: ProviderCapacityAccount[] = [],
  nowMs: number = Date.now(),
  dbOverride?: CapacityDb,
  operation: string = DEFAULT_CAPACITY_OPERATION,
): Promise<boolean> {
  const key = `${operation}\u0000${accountsSignature(accounts)}`;
  const fresh = peekCached.get(key);
  if (fresh && nowMs - fresh.at < CACHE_TTL_MS && nowMs >= fresh.at) return fresh.value;
  const existing = peekInFlight.get(key);
  if (existing) return existing;
  const promise = peekSemanticCapacityAvailable(accounts, nowMs, dbOverride, operation)
    .then(value => {
      peekCached.set(key, { at: nowMs, value });
      return value;
    })
    .finally(() => {
      if (peekInFlight.get(key) === promise) peekInFlight.delete(key);
    });
  peekInFlight.set(key, promise);
  return promise;
}

export interface GeminiCapacityScopeBlock {
  state: ProviderCapacityName;
  operation: string;
  resumeAt: number | null;
  reasonCode: string | null;
  probeEligible: boolean;
}

/**
 * Per-account lockout lookup against provider_capacity_state. Returns only
 * non-healthy accounts for the requested scope keys:
 *  - `BLOCKED` before `resume_at` (or with null `resume_at`): hard-blocked.
 *  - `BLOCKED` at/past `resume_at` with no active lease: `probeEligible: true`
 *    so replaced credentials can recover via one controlled probe.
 *  - `EXHAUSTED`/`PROBING` with an active `probe_lease_until > nowMs`: hard-blocked
 *    so concurrent workers do not race the probe holder.
 *  - `EXHAUSTED`/`PROBING` with a future `resume_at > nowMs`: hard-blocked until reset.
 *  - `EXHAUSTED`/`PROBING` with past/null `resume_at` and no active lease:
 *    `probeEligible: true` (caller must acquire an atomic probe lease before calling).
 * A daily (`operation='*'`) non-healthy row always overrides an operation-specific row.
 */
export async function getGeminiCapacityScopeBlocks(
  scopeKeys: string[],
  operation: string,
  nowMs: number = Date.now(),
  dbOverride?: CapacityDb,
): Promise<Map<string, GeminiCapacityScopeBlock>> {
  const uniqueScopes = [...new Set(scopeKeys.map(s => String(s || '').trim()).filter(Boolean))];
  const blocks = new Map<string, GeminiCapacityScopeBlock>();
  if (!uniqueScopes.length) return blocks;
  const client = await db(dbOverride);
  const rows = (await client.query(
    `SELECT provider, scope_key, operation, state, resume_at, probe_lease_until, reason_code
       FROM provider_capacity_state
      WHERE provider = 'gemini'
        AND scope_key = ANY($1::text[])
        AND operation IN ('*', $2)`,
    [uniqueScopes, operation],
  )).rows as CapacityRow[];
  const byScope = new Map<string, CapacityRow[]>();
  for (const row of rows) {
    const existing = byScope.get(row.scope_key) || [];
    existing.push(row);
    byScope.set(row.scope_key, existing);
  }
  for (const scope of uniqueScopes) {
    const scopeRows = byScope.get(scope);
    if (!scopeRows?.length) continue;
    const daily = scopeRows.find(row => row.operation === '*');
    const exact = scopeRows.find(row => row.operation === operation);
    const effective = daily && daily.state !== 'HEALTHY' ? daily : exact || daily;
    if (!effective || effective.state === 'HEALTHY') continue;
    const resumeAt = expiryMs(effective.resume_at);
    const leaseMs = expiryMs(effective.probe_lease_until);
    const leaseClear = leaseMs === null || leaseMs <= nowMs;
    const probeEligible = leaseClear && (
      effective.state === 'BLOCKED'
        ? resumeAt !== null && resumeAt <= nowMs
        : resumeAt === null || resumeAt <= nowMs
    );
    blocks.set(scope, {
      state: effective.state,
      operation: effective.operation,
      resumeAt,
      reasonCode: effective.reason_code || null,
      probeEligible,
    });
  }
  return blocks;
}

/**
 * Atomically claim a single probe lease for one reset-eligible scope key.
 * Enforces daily ('*') precedence inside the locked candidate query so an
 * operation row can never be leased while a non-healthy daily row exists.
 * Allows a controlled recovery probe on expired BLOCKED rows after resume_at.
 */
export async function tryAcquireGeminiScopeProbe(
  scopeKey: string,
  operation: string,
  dbOverride?: CapacityDb,
): Promise<ProviderCapacityProbe | null> {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return null;
  const client = await db(dbOverride);
  const probe = await client.query(
    `WITH candidate AS (
       SELECT s.provider, s.scope_key, s.operation
         FROM provider_capacity_state s
        WHERE s.provider = 'gemini'
          AND s.scope_key = $1
          AND s.operation IN ('*', $2)
          AND (
            s.operation = '*'
            OR NOT EXISTS (
              SELECT 1
                FROM provider_capacity_state daily
               WHERE daily.provider = s.provider
                 AND daily.scope_key = s.scope_key
                 AND daily.operation = '*'
                 AND daily.state <> 'HEALTHY'
            )
          )
          AND (
            (s.state IN ('EXHAUSTED','PROBING') AND (s.resume_at IS NULL OR s.resume_at <= now()))
            OR (s.state = 'BLOCKED' AND s.resume_at IS NOT NULL AND s.resume_at <= now())
          )
          AND (s.probe_lease_until IS NULL OR s.probe_lease_until <= now())
        ORDER BY CASE WHEN s.operation = '*' THEN 0 ELSE 1 END
        LIMIT 1
        FOR UPDATE OF s
     )
     UPDATE provider_capacity_state s
        SET state='PROBING',
            probe_lease_until=now()+($3::int * interval '1 millisecond'),
            updated_at=now()
       FROM candidate c
      WHERE s.provider=c.provider AND s.scope_key=c.scope_key AND s.operation=c.operation
      RETURNING s.provider, s.scope_key, s.operation, s.probe_lease_until::text AS probe_lease_until_text`,
    [cleanScope, operation, PROBE_LEASE_MS],
  );
  if (!probe.rowCount) return null;
  const leased = probe.rows[0];
  invalidate();
  return {
    provider: 'gemini',
    scopeKey: String(leased.scope_key),
    operation: String(leased.operation),
    leaseUntil: String(leased.probe_lease_until_text),
  };
}

export async function getProviderCapacitySnapshot(dbOverride?: CapacityDb): Promise<Array<Record<string, unknown>>> {
  const client = await db(dbOverride);
  return (await client.query(
    `SELECT provider, scope_key, operation, state, reason_code, resume_at,
            probe_lease_until, last_success_at, generation, updated_at
       FROM provider_capacity_state
      ORDER BY provider, scope_key, operation`,
  )).rows;
}
