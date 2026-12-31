import type { UnifiedDecision, UnifiedProviderResult, UnifiedSecondOpinion } from './types';

export const UNIFIED_ADMIT_THRESHOLD = 0.85;
export const UNIFIED_REJECT_THRESHOLD = 0.15;
/** A high topic probability alone can never admit a channel without substantive activity. */
export const UNIFIED_MIN_ACTIVITY_PROBABILITY = 0.30;
/** A hard negative-category signal blocks admission even when the trade topic score is high. */
export const UNIFIED_NEGATIVE_CATEGORY_CEILING = 0.85;
export const GLYPH_ADMIT_THRESHOLD = 0.90;
export const GLYPH_REJECT_THRESHOLD = 0.05;
export const GLYPH_DECISION2_FLOOR = 0.35;

export interface UnifiedPolicyOutcome {
  decision: UnifiedDecision;
  reasonCodes: string[];
}

/**
 * The category guards are part of the admit safety case. When the provider
 * did not return a guard probability, admission cannot verify the guard, so
 * the admit band degrades to UNCERTAIN instead of treating missing as zero.
 */
function categoryProbabilitiesMissing(result: UnifiedProviderResult): boolean {
  const c = result.categoryProbabilities;
  return c.generalNewsOrEntertainment == null
    || c.cryptoProjectOrTokenPromotion == null
    || c.makeMoneyOrGenericBusinessPromotion == null
    || c.personalFinanceWithoutInvestingEducation == null;
}

function categoryBlocked(result: UnifiedProviderResult): string[] {
  const blocked: string[] = [];
  const c = result.categoryProbabilities;
  if ((c.generalNewsOrEntertainment ?? 0) >= UNIFIED_NEGATIVE_CATEGORY_CEILING) {
    blocked.push('GENERAL_NEWS_OR_ENTERTAINMENT');
  }
  if ((c.cryptoProjectOrTokenPromotion ?? 0) >= UNIFIED_NEGATIVE_CATEGORY_CEILING) {
    blocked.push('CRYPTO_PROJECT_OR_TOKEN_PROMOTION');
  }
  if ((c.makeMoneyOrGenericBusinessPromotion ?? 0) >= UNIFIED_NEGATIVE_CATEGORY_CEILING) {
    blocked.push('MAKE_MONEY_OR_GENERIC_BUSINESS_PROMOTION');
  }
  if ((c.personalFinanceWithoutInvestingEducation ?? 0) >= UNIFIED_NEGATIVE_CATEGORY_CEILING) {
    blocked.push('PERSONAL_FINANCE_WITHOUT_INVESTING_EDUCATION');
  }
  return blocked;
}

/**
 * Decision 2 bands. Rejection is deliberately conservative; uncertainty is a
 * hold, never an implicit admit. The substantive-activity floor is a hard
 * requirement: a high trading-topic probability cannot compensate for missing
 * evidence that the channel actually trades, teaches trading or analyses
 * markets.
 */
export function decideUnifiedPolicy(primary: UnifiedProviderResult): UnifiedPolicyOutcome {
  const trading = Number(primary.probability);
  const activity = Number(primary.activityProbability);
  if (!Number.isFinite(trading) || !Number.isFinite(activity)) {
    return { decision: 'UNCERTAIN', reasonCodes: ['INVALID_PROBABILITY'] };
  }
  if (trading <= UNIFIED_REJECT_THRESHOLD) {
    return {
      decision: 'REJECT',
      reasonCodes: ['TRADING_PROBABILITY_AT_OR_BELOW_REJECT_BAND', `P_TRADING_${trading.toFixed(4)}`],
    };
  }
  const blocked = categoryBlocked(primary);
  if (trading >= UNIFIED_ADMIT_THRESHOLD) {
    if (activity < UNIFIED_MIN_ACTIVITY_PROBABILITY) {
      return {
        decision: 'UNCERTAIN',
        reasonCodes: [
          'ADMIT_BAND_WITHOUT_SUBSTANTIVE_ACTIVITY',
          `P_ACTIVITY_${activity.toFixed(4)}`,
          ...blocked.map(code => `CATEGORY_${code}`),
        ],
      };
    }
    if (categoryProbabilitiesMissing(primary)) {
      return {
        decision: 'UNCERTAIN',
        reasonCodes: [
          'CATEGORY_PROBABILITIES_UNAVAILABLE',
          `P_TRADING_${trading.toFixed(4)}`,
          `P_ACTIVITY_${activity.toFixed(4)}`,
        ],
      };
    }
    if (blocked.length > 0) {
      return {
        decision: 'UNCERTAIN',
        reasonCodes: [
          'ADMIT_BAND_BLOCKED_BY_NON_TRADING_CATEGORY',
          ...blocked.map(code => `CATEGORY_${code}`),
        ],
      };
    }
    return {
      decision: 'ADMIT',
      reasonCodes: [
        'TRADING_PROBABILITY_IN_ADMIT_BAND',
        'SUBSTANTIVE_ACTIVITY_CONFIRMED',
        `P_TRADING_${trading.toFixed(4)}`,
        `P_ACTIVITY_${activity.toFixed(4)}`,
      ],
    };
  }
  return {
    decision: 'UNCERTAIN',
    reasonCodes: ['TRADING_PROBABILITY_IN_UNCERTAIN_BAND', `P_TRADING_${trading.toFixed(4)}`],
  };
}

/**
 * Glyph is a bounded second opinion, never the sole authority. It can resolve
 * the Decision-2 uncertain band only at its extremes, and an admit still
 * requires the primary to be at least modestly trading-positive.
 */
export function applyGlyphSecondOpinion(
  primary: UnifiedProviderResult,
  glyph: { probability: number; model: string; latencyMs: number } | null,
  failureReason?: string,
): UnifiedSecondOpinion | null {
  if (!glyph || !Number.isFinite(glyph.probability)) {
    return failureReason
      ? {
        source: 'GLYPH_CLUSTER',
        model: 'cheaperinference/glyph-cluster',
        probability: 0,
        decision: 'UNCERTAIN',
        reasonCodes: ['GLYPH_SECOND_OPINION_UNAVAILABLE', failureReason],
        latencyMs: 0,
        errorCode: failureReason,
      }
      : null;
  }
  const p = glyph.probability;
  const primaryTrading = primary.probability;
  if (p <= GLYPH_REJECT_THRESHOLD) {
    return {
      source: 'GLYPH_CLUSTER',
      model: glyph.model,
      probability: p,
      decision: 'REJECT',
      reasonCodes: ['GLYPH_REJECT_BAND'],
      latencyMs: glyph.latencyMs,
    };
  }
  // The negative-category ceilings bind Glyph admits exactly as they bind
  // Decision 2 admits: a second opinion can never launder a channel the
  // primary's category guards already flagged as news/token/make-money/
  // personal-finance content, and missing guard data holds instead of admits.
  const categoryGuardBlocks = categoryProbabilitiesMissing(primary) || categoryBlocked(primary).length > 0;
  if (p >= GLYPH_ADMIT_THRESHOLD && primaryTrading >= GLYPH_DECISION2_FLOOR
    && primary.activityProbability >= UNIFIED_MIN_ACTIVITY_PROBABILITY
    && !categoryGuardBlocks) {
    return {
      source: 'GLYPH_CLUSTER',
      model: glyph.model,
      probability: p,
      decision: 'ADMIT',
      reasonCodes: ['GLYPH_ADMIT_BAND', 'DECISION2_ABOVE_FLOOR', 'SUBSTANTIVE_ACTIVITY_CONFIRMED'],
      latencyMs: glyph.latencyMs,
    };
  }
  if (p >= GLYPH_ADMIT_THRESHOLD && categoryGuardBlocks) {
    return {
      source: 'GLYPH_CLUSTER',
      model: glyph.model,
      probability: p,
      decision: 'UNCERTAIN',
      reasonCodes: [
        'GLYPH_ADMIT_BLOCKED_BY_CATEGORY_GUARD',
        ...categoryBlocked(primary).map(code => `CATEGORY_${code}`),
        ...(categoryProbabilitiesMissing(primary) ? ['CATEGORY_PROBABILITIES_UNAVAILABLE'] : []),
      ],
      latencyMs: glyph.latencyMs,
    };
  }
  return {
    source: 'GLYPH_CLUSTER',
    model: glyph.model,
    probability: p,
    decision: 'UNCERTAIN',
    reasonCodes: ['GLYPH_UNCERTAIN_BAND'],
    latencyMs: glyph.latencyMs,
  };
}

/**
 * A permanently unprovisioned lane (no Decision 2 key configured or every key
 * rejected with an auth/permission error) must degrade to the legacy judge
 * instead of stalling channels in a PROVIDER_DEFERRED retry loop. Shared by
 * Admission and Classification so both sides make the same decision.
 */
export function unifiedLaneUnavailable(evaluation: { reasonCodes?: string[] } | null | undefined): boolean {
  return Boolean(evaluation?.reasonCodes?.some(code =>
    code === 'DECISION2_NO_KEY_CONFIGURED'
    || code === 'DECISION2_HTTP_401'
    || code === 'DECISION2_HTTP_403'
    || code === 'PROVIDER_ROUTE_UNAUTHORIZED'));
}

/**
 * Transient provider exhaustion (outage, cooling keys, daily budget, or a
 * failed configured Glyph second opinion) is an infrastructure wait, not
 * evidence ambiguity: callers route it to a bounded provider retry instead
 * of treating the channel as insufficient evidence. A persisted Glyph
 * failure is recognized via its synthesized `GLYPH_UNAVAILABLE:<code>`
 * reason code (see evaluator) — only retryable failures defer; permanent
 * configuration errors (no key, auth) hold for manual/operator recheck.
 */
export function unifiedProviderUnavailable(evaluation: { reasonCodes?: string[] } | null | undefined): boolean {
  return Boolean(evaluation?.reasonCodes?.some(code =>
    code === 'DECISION2_UNAVAILABLE'
    || code === 'ADMISSION_SEMANTIC_BUDGET_EXHAUSTED'
    || code === 'UNIFIED_REEVALUATION_UNAVAILABLE'
    || code.startsWith('DECISION2_ALL_KEYS_COOLING')
    || code.startsWith('GLYPH_UNAVAILABLE:')));
}

/**
 * Pure Decision 2 provider exhaustion: the evaluator rendered NO Decision 2
 * verdict (all keys cooling, daily budget spent, or an equivalent retryable
 * primary failure — each surfaces as DECISION2_UNAVAILABLE). Deliberately
 * narrower than unifiedProviderUnavailable: a failed Glyph second opinion
 * (including its budget token) still carries a real Decision 2 verdict and
 * must never be discarded by classification fallbacks, and the synthetic
 * UNIFIED_REEVALUATION_UNAVAILABLE hold (lookup/evaluation failure, not
 * capacity) is likewise excluded.
 */
export function unifiedDecision2Unavailable(evaluation: { decision?: string; reasonCodes?: string[] } | null | undefined): boolean {
  if (!evaluation || evaluation.decision !== 'UNCERTAIN') return false;
  const codes = evaluation.reasonCodes || [];
  if (codes.includes('UNIFIED_REEVALUATION_UNAVAILABLE')) return false;
  return codes.some(code =>
    code === 'DECISION2_UNAVAILABLE'
    || code.startsWith('DECISION2_ALL_KEYS_COOLING'));
}

export function unifiedLaneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.UNIFIED_ADMISSION_LANE_ENABLED ?? '').trim().toLowerCase();
  return raw !== 'off' && raw !== 'false' && raw !== '0';
}

export function glyphSecondOpinionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = String(env.GLYPH_SECOND_OPINION_ENABLED ?? 'true').trim().toLowerCase();
  // Trim each slot before fallback: whitespace-only FREEAI_API_KEY must not
  // mask a valid GLYPH_API_KEY (the same rule glyphApiKey applies).
  const configured = Boolean(String(env.FREEAI_API_KEY || '').trim() || String(env.GLYPH_API_KEY || '').trim());
  return configured
    && flag !== 'false' && flag !== 'off' && flag !== '0';
}
