import { configuredGeminiRoutes, geminiRouteOrg } from '../evidenceEngine/providers/GeminiSemanticProvider';
import { isGeminiOrgCooldownActive } from '../providerResilience';

export function allRoutesCoolingDown(perRouteCooling: boolean[]): boolean {
  return perRouteCooling.length === 0 || perRouteCooling.every(Boolean);
}

/**
 * A configured route is usable only when it exists and is not cooling. An
 * unconfigured provider is unavailable, not healthy.
 */
export function judgeRoutePoolHealthy(
  configured: { gemini: boolean },
  cooling: { gemini: boolean },
): boolean {
  return configured.gemini && !cooling.gemini;
}

/**
 * Preflight for the unified pre-catalog semantic judge (the EvidenceEngine
 * chain, not the retired admission-specific judge). Deterministic admission
 * does not need this check; ambiguous candidates use the same provider pool
 * as classification, so a cooling/unconfigured pool defers without a call.
 */
export async function preCatalogSemanticRouteAvailable(): Promise<boolean> {
  const geminiRoutes = configuredGeminiRoutes();
  if (geminiRoutes.length === 0) return false;
  const geminiCooling = allRoutesCoolingDown(
    await Promise.all(geminiRoutes.map(route => isGeminiOrgCooldownActive(geminiRouteOrg(route)))),
  );
  return judgeRoutePoolHealthy(
    { gemini: true },
    { gemini: geminiCooling },
  );
}

/** @deprecated Use preCatalogSemanticRouteAvailable. Kept for older callers. */
export const admissionSemanticRouteAvailable = preCatalogSemanticRouteAvailable;
