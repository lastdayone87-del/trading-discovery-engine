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
  if (p >= GLYPH_ADMIT_THRESHOLD && primaryTrading >= GLYPH_DECISION2_FLOOR
    && primary.activityProbability >= UNIFIED_MIN_ACTIVITY_PROBABILITY) {
    return {
      source: 'GLYPH_CLUSTER',
      model: glyph.model,
      probability: p,
      decision: 'ADMIT',
      reasonCodes: ['GLYPH_ADMIT_BAND', 'DECISION2_ABOVE_FLOOR', 'SUBSTANTIVE_ACTIVITY_CONFIRMED'],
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

export function unifiedLaneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.UNIFIED_ADMISSION_LANE_ENABLED ?? '').trim().toLowerCase();
  return raw !== 'off' && raw !== 'false' && raw !== '0';
}

export function glyphSecondOpinionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(String(env.FREEAI_API_KEY || env.GLYPH_API_KEY || '').trim())
    && String(env.GLYPH_SECOND_OPINION_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
}
