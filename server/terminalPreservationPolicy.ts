import type { ChannelRecord, DiscoverySource } from '../src/types';
import { discoveryEvidenceFingerprint, discoveryFingerprintsEqual, parseDiscoveryFingerprint } from './unifiedAdmission/evidence';

/** Confirmed trading classification is a permanent terminal state. */
export function isPermanentTradingConfirmation(status: string | null | undefined): boolean {
  return status === 'TRADING_CONFIRMED';
}

/**
 * A confirmed trading decision is authoritative against stale classification,
 * composition, review-projection, and enrichment writes. The only supported
 * downgrade path is an audited review action, which sets the transaction-local
 * `app.force_review_rescan` escape before its direct SQL update.
 *
 * This predicate is the application-side guard used by `upsertChannel`; the
 * `channels_protect_trading_confirmation` trigger is the database backstop for
 * every other writer.
 */
export function isConfirmedTradingDowngrade(input: {
  lockedTradingStatus?: string | null;
  incomingTradingStatus?: string | null;
}): boolean {
  return input.lockedTradingStatus === 'TRADING_CONFIRMED'
    && String(input.incomingTradingStatus || 'UNCERTAIN') !== 'TRADING_CONFIRMED';
}

/** Recognize the database backstop's refusal so an insert race can be treated
 * as a preserved write instead of a job failure. */
export function isConfirmedTradingProtectionError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown } | null | undefined;
  return String(candidate?.code || '') === '23514'
    && /confirmed trading channel requires an audited review rescan/i.test(String(candidate?.message || ''));
}

/**
 * Ordinary discovery must not classify, enrich, or downgrade a channel whose
 * trading classification was already confirmed. Explicit operator rechecks /
 * force-rescans (isManualScan=true) are the audited correction lane and are
 * deliberately outside this guard.
 */
export function shouldShortCircuitConfirmedRediscovery(
  channel: Pick<ChannelRecord, 'trading_status'> | null | undefined,
  isManualScan: boolean,
): boolean {
  return !isManualScan && isPermanentTradingConfirmation(channel?.trading_status);
}


/**
 * A confirmed channel must not keep an active enrichment marker once ordinary
 * rediscovery is short-circuited. Terminal review/failure markers are kept.
 */
export function terminalScanStatusForConfirmedRediscovery(
  scanStatus: ChannelRecord['scan_status'],
  hasActiveEnrichmentJob: boolean,
): ChannelRecord['scan_status'] {
  // A live job owns the active marker; only an abandoned pending marker is
  // projected completed. LOCKED is owned by the stale-lock recovery sweep:
  // the inline pipeline can set it without a job row, so it is never treated
  // as abandoned here.
  if (hasActiveEnrichmentJob) return scanStatus;
  return scanStatus === 'ENRICHMENT_PENDING' || scanStatus === 'ENRICHING'
    ? 'COMPLETED'
    : scanStatus;
}


/**
 * A confirmed trading row is not reclassified, but an unresolved creator
 * country still needs the deterministic Gate-1 pass. This is country policy,
 * not trading reclassification, and spends no semantic/YouTube quota.
 */
export function shouldRevalidateConfirmedCountry(
  channel: Pick<ChannelRecord, 'trading_status' | 'country_status'> | null | undefined,
  isManualScan: boolean,
): boolean {
  return !isManualScan
    && channel?.trading_status === 'TRADING_CONFIRMED'
    && channel?.country_status === 'UNCERTAIN';
}


/** The bounded Discord pass may bypass COMPLETED preservation, but never
 * country-terminal or confirmed rows. */
export function shouldBypassPreservationForDiscordEvidence(
  channel: Pick<ChannelRecord, 'trading_status' | 'country_status' | 'scan_status'> | null | undefined,
  forceClassification: boolean,
): boolean {
  return forceClassification === true
    && channel?.trading_status === 'UNCERTAIN'
    && channel?.country_status !== 'REJECTED'
    && channel?.scan_status !== 'SKIPPED_EXCLUDED';
}

/**
 * A country-only evidence pass must not downgrade a previously resolved
 * country decision to UNCERTAIN just because this pass found nothing new.
 */
export function shouldPreserveResolvedCountry(
  existingStatus: string | null | undefined,
  incomingStatus: string | null | undefined,
): boolean {
  const resolved = (value: string | null | undefined) =>
    value === 'CONFIRMED' || value === 'LIKELY' || value === 'REJECTED';
  return resolved(existingStatus) && !resolved(incomingStatus);
}

export interface CountryPolicySnapshot {
  countryStatus?: string | null;
  country?: string | null;
  tradingStatus?: string | null;
  scanStatus?: string | null;
}

/** Map a raw channels row (snake_case columns) to the policy snapshot shape. */
export function countryPolicySnapshotFromRow(
  row: { country_status?: string | null; country?: string | null; trading_status?: string | null; scan_status?: string | null } | null | undefined,
): CountryPolicySnapshot | null {
  if (!row) return null;
  return {
    countryStatus: row.country_status ?? null,
    country: row.country ?? null,
    ...(row.trading_status !== undefined ? { tradingStatus: row.trading_status ?? null } : {}),
    ...(row.scan_status !== undefined ? { scanStatus: row.scan_status ?? null } : {}),
  };
}

/** Compare a channel's locked country policy with the snapshot a slower pass read. */
export function countryPolicySnapshotMatches(
  locked: CountryPolicySnapshot | null | undefined,
  expected: CountryPolicySnapshot,
): boolean {
  if (!locked) return false;
  if (String(locked.countryStatus || '') !== String(expected.countryStatus || '')) return false;
  if (String(locked.country || '') !== String(expected.country || '')) return false;
  if (expected.tradingStatus !== undefined
    && String(locked.tradingStatus || '') !== String(expected.tradingStatus || '')) return false;
  if (expected.scanStatus !== undefined
    && String(locked.scanStatus || '') !== String(expected.scanStatus || '')) return false;
  return true;
}

/**
 * Machine NON_TRADING rows may be reconsidered only when the freshly observed
 * creator evidence differs from the evidence checksum that produced the
 * rejection. There is no time-based recheck: age alone is not new evidence.
 * Legacy rows without a persisted checksum stay preserved, and the absence of
 * a current checksum fails closed.
 */
export function machineNonTradingRediscoveryEligible(
  existing: ChannelRecord,
  currentEvidenceChecksum?: string | null,
  currentFingerprint?: { channelName?: string; description?: string } | null,
): boolean {
  const machineNonTrading = existing.trading_status === 'NON_TRADING' || existing.scan_status === 'SKIPPED_NON_TRADING';
  if (!machineNonTrading) return false;

  // Human and country-policy decisions remain authoritative. Only a machine
  // semantic rejection can be reconsidered when its evidence changes.
  if (existing.trading_status === 'HUMAN_REJECTED' || existing.country_status === 'REJECTED' || existing.scan_status === 'SKIPPED_EXCLUDED') {
    return false;
  }

  // Only the discovery-visible fingerprint (channel name + bio) captured at
  // rejection time is comparable against a rediscovery sighting. The full
  // canonical checksums also cover the fetched video sample, which an
  // ordinary sighting cannot reproduce; comparing across hash families would
  // manufacture spurious eligibility. No fingerprint => fail closed.
  //
  // Preferred path: structured two-surface fingerprints. Equality is
  // truncation-tolerant (search snippet vs hydrated bio) but sensitive to
  // changes anywhere in the observable window, so a bio edit after the
  // hashed prefix still earns a recheck while an unchanged channel does
  // not churn. Legacy single-hash rows (pre-structured-fingerprint deploys)
  // keep exact-hash comparison against the caller-supplied checksum.
  const storedRaw = existing.trading_relevance_breakdown?.rediscovery_evidence_checksum || null;
  if (!storedRaw) return false;
  const storedFingerprint = parseDiscoveryFingerprint(storedRaw);
  if (storedFingerprint) {
    const incoming = currentFingerprint
      ? discoveryEvidenceFingerprint(currentFingerprint)
      : null;
    if (!incoming) return false;
    return !discoveryFingerprintsEqual(storedFingerprint, incoming);
  }
  const current = String(currentEvidenceChecksum || '').trim();
  if (!current) return false;
  return storedRaw !== current;
}

export interface ChannelPreservationOptions {
  /**
   * A live enrichment job is authoritative for an UNCERTAIN row. A stale
   * blocked-reopen projection may have marked the row COMPLETED just before
   * that job was admitted; the job must still classify instead of being
   * skipped by the completed-row preservation rule.
   */
  allowActiveEnrichmentClassification?: boolean;
  /** Fresh creator-evidence checksum, when this pass acquired authoritative evidence. */
  currentEvidenceChecksum?: string | null;
  /** Fresh discovery-surface fingerprint input (channel name + bio as observed
   * on this pass). Preferred over the checksum when the stored fingerprint is
   * structured: comparison is truncation-tolerant but change-sensitive. */
  currentDiscoveryFingerprint?: { channelName?: string; description?: string } | null;
}

/**
 * Decide whether discovery should preserve an existing row before any expensive
 * country/trading/community work begins.
 *
 * Human and country-policy terminal decisions remain immutable to ordinary
 * discovery. Machine NON_TRADING decisions are different: a fresh autonomous
 * rediscovery may pass through the current retrieval firewall again only when
 * the observed creator-evidence checksum differs from the checksum that
 * produced the rejection — age alone never earns a recheck. The search hit
 * itself is not creator evidence; it merely earns the channel another chance
 * to collect fresh independent creator evidence if the current
 * retrieval-admission policy still finds a plausible trading hypothesis.
 *
 * IMPORTANT: an existing row whose country is still UNCERTAIN is not a
 * country-terminal decision. It must be allowed back through Gate 1 so fresh
 * first-party channel evidence (including the About/bio) can be resolved before
 * the row is preserved. Otherwise a previously admitted excluded-country
 * creator can remain permanently hidden behind a stale UNCERTAIN country state.
 */

export function shouldPreserveExistingChannel(
  existing: ChannelRecord,
  source: DiscoverySource,
  isManualScan: boolean,
  now = Date.now(),
  options: ChannelPreservationOptions = {},
): boolean {
  // Keep the explicit Stage-1 serving/evaluation separation visible: ordinary
  // discovery follows preservation policy; the recheck lane is the deliberate
  // operator override.
  if (source !== 'recheck') {
    // TRADING_CONFIRMED is permanent under ordinary rediscovery, including
    // rows whose creator country is still UNCERTAIN. Country exclusion remains
    // a separate serving-policy concern; it must not be resolved by
    // reclassifying the creator's trading status or spending semantic quota.
    if (shouldShortCircuitConfirmedRediscovery(existing, isManualScan)) return true;
    const hardTerminal =
      existing.country_status === 'REJECTED' ||
      existing.trading_status === 'HUMAN_REJECTED' ||
      existing.scan_status === 'SKIPPED_EXCLUDED';
    if (hardTerminal) return true;

    // Machine-owned evidence deferrals are waiting for a bounded enrichment
    // retry, not for another stage-0 classification of the same sparse
    // metadata. Ordinary rediscovery must not spend semantic work or create a
    // new diagnostic on every sighting; the classification-resolution sweep
    // owns the retry cadence and the cycle ceiling. Explicit operator scans stay
    // outside this guard.
    if (existing.scan_status === 'INTAKE_DEFERRED' || existing.scan_status === 'PROVIDER_DEFERRED') {
      // An unresolved country is not evidence deferral: let Gate 1 run so a
      // fresh sighting can resolve the creator's country or apply exclusion.
      if (existing.country_status === 'UNCERTAIN') return false;
      return !isManualScan && source !== 'manual_search';
    }

    // Country uncertainty is explicitly non-terminal. Re-run Gate 1 so the
    // current creator evidence can resolve the country and apply exclusions.
    // A TRADING_CONFIRMED row with UNCERTAIN country is short-circuited above
    // and handled by shouldRevalidateConfirmedCountry, which fetches country
    // evidence without reclassifying trading.
    if (existing.country_status === 'UNCERTAIN') return false;

    const machineNonTrading = existing.trading_status === 'NON_TRADING' || existing.scan_status === 'SKIPPED_NON_TRADING';
    if (machineNonTrading) {
      const autonomousRediscovery = source === 'automated_query' || String(source) === 'autonomous';
      if (autonomousRediscovery && !isManualScan
        && machineNonTradingRediscoveryEligible(existing, options.currentEvidenceChecksum, options.currentDiscoveryFingerprint)) {
        return false;
      }
      return true;
    }

    return !isManualScan && (
      existing.trading_status === 'TRADING_CONFIRMED' ||
      (existing.scan_status === 'COMPLETED' && options.allowActiveEnrichmentClassification !== true)
    );
  }

  return false;
}
