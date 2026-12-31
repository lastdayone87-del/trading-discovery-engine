/**
 * Measured production model defaults.
 *
 * These are the values the deployment must use when the corresponding
 * environment overrides are absent. They are kept in a lightweight module so
 * the production config verifier can check them without importing provider
 * clients or their runtime dependencies.
 */
export const DEFAULT_MULTILINGUAL_CANDIDATE_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_MULTILINGUAL_ADJUDICATOR_MODEL = 'gemini-3.5-flash-lite';
