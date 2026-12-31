import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { enrichChannelClaimableDuringCooldown, allRoutesCoolingDown } from './queueManager';

test('gemini healthy allows ENRICH claim', () => {
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiCooldownActive: false }), true);
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiCooldownActive: false, geminiFreeCooldownActive: true }), true);
});

test('gemini cooldown blocks ENRICH claim unless healthy free-tier fallback exists', () => {
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiCooldownActive: true }), false);
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiCooldownActive: true, freeTierFallbackHealthy: false }), false);
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiCooldownActive: true, freeTierFallbackHealthy: true }), true);
});

test('gemini claim gate consults per-account cooldowns, never a global window', () => {
  const source = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('isGeminiOrgCooldownActive('), 'gemini gate must read the per-account cooldown');
  assert.ok(source.includes('geminiRouteOrg('), 'gemini gate must resolve the account identity per route');
});

test('free-gemini route claims only outside its own cooldown, never paid gemini state', () => {
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiFreeSelected: true, geminiCooldownActive: true, geminiFreeCooldownActive: false }), true);
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiFreeSelected: true, geminiCooldownActive: false, geminiFreeCooldownActive: true }), false);
  // Paid-gemini selection ignores the free cooldown entirely.
  assert.equal(enrichChannelClaimableDuringCooldown({ geminiCooldownActive: false, geminiFreeCooldownActive: true }), true);
});

test('free-gemini cooldown helper reads only the gemini-free ledger', async () => {
  const { isGeminiFreeSemanticCooldownActive } = await import('./providerResilience');
  const fnStr = isGeminiFreeSemanticCooldownActive.toString();
  assert.ok(fnStr.includes('resolveGeminiFreeSemanticCooldownExpiryMs'), 'must resolve via the free-tier resolver');
});

test('pool cooling composes per-route states: open while any account is healthy', () => {
  assert.equal(allRoutesCoolingDown([]), true);
  assert.equal(allRoutesCoolingDown([false]), false);
  assert.equal(allRoutesCoolingDown([true]), true);
  assert.equal(allRoutesCoolingDown([true, false]), false);
  assert.equal(allRoutesCoolingDown([true, true, false, true]), false);
  assert.equal(allRoutesCoolingDown([true, true]), true);
});

test('multi-account gemini pool keeps the ENRICH claim open while one account is healthy', () => {
  assert.equal(allRoutesCoolingDown([true, false, true]), false);
  assert.equal(allRoutesCoolingDown([true, true, true]), true);
});
