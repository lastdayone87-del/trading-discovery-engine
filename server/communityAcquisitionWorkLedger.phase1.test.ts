import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  billableInspectionAttempts,
  countsTowardAttemptBudget,
  MAX_GENUINE_INSPECTION_ATTEMPTS,
  resolveCommunityWorkState,
  type CommunityWorkObservation,
} from './communityAcquisitionWorkLedger';

const obs = (over: Partial<CommunityWorkObservation>): CommunityWorkObservation => ({
  channelId: 'UC-test',
  requestedUrl: 'https://creator.example/about',
  outcome: 'ACQUISITION_FAILED',
  retryable: true,
  observedAt: '2026-12-14T00:00:00.000Z',
  ...over,
});

describe('Phase 1 attempt budget: saturation is attempt-free', () => {
  it('genuine attempt cap is three', () => {
    assert.equal(MAX_GENUINE_INSPECTION_ATTEMPTS, 3);
  });

  it('saturation observations never count toward the budget', () => {
    const saturated = obs({ failureClass: 'RENDERED_FALLBACK_SATURATED' });
    assert.equal(countsTowardAttemptBudget(saturated), false);
    assert.equal(billableInspectionAttempts([saturated, saturated, saturated, saturated, saturated]), 0);
  });

  it('saturation-latest URLs park claimable, never exhaust, regardless of billed attempts', () => {
    const latest = obs({ failureClass: 'RENDERED_FALLBACK_SATURATED' });
    assert.deepEqual(
      resolveCommunityWorkState(latest, 99, MAX_GENUINE_INSPECTION_ATTEMPTS),
      { state: 'PARKED_INFRA', terminalReason: 'RENDERED_FALLBACK_SATURATED' },
    );
    const gate = obs({ failureClass: 'BROWSER_GATE_SATURATION' });
    assert.equal(resolveCommunityWorkState(gate, 99, 3).state, 'PARKED_INFRA');
  });

  it('genuine failures still exhaust at the cap', () => {
    const latest = obs({ failureClass: 'HTTP_ERROR' });
    assert.deepEqual(
      resolveCommunityWorkState(latest, 3, MAX_GENUINE_INSPECTION_ATTEMPTS),
      { state: 'EXHAUSTED', terminalReason: 'MAX_ATTEMPTS' },
    );
    assert.equal(resolveCommunityWorkState(latest, 2, 3).state, 'PENDING');
  });

  it('conclusive bot-walls are terminal with a distinct reason', () => {
    for (const failureClass of ['LOGIN_WALL', 'PAYWALL_WALL', 'PERMANENT_ACCESS_BLOCK']) {
      const latest = obs({ failureClass, retryable: false });
      assert.deepEqual(
        resolveCommunityWorkState(latest, 1, 3),
        { state: 'EXHAUSTED', terminalReason: 'BOT_WALL_TERMINAL' },
        failureClass,
      );
    }
  });

  it('bare HTTP errors are not bot-walls (stay retryable to the cap)', () => {
    const latest = obs({ failureClass: 'HTTP_403' });
    assert.equal(resolveCommunityWorkState(latest, 1, 3).state, 'PENDING');
  });
});
