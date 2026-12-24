/**
 * Display-only classifier labels (no decision-record changes).
 * Derives the visible model/classifier name from the EXISTING persisted
 * fields: breakdown.classification_method (+ breakdown.ai_model for the
 * legacy generic semantic method). Deterministic keeps its own label.
 */
const METHOD_LABELS: Record<string, string> = {
  DETERMINISTIC_EVIDENCE: 'Deterministic',
  CLASSIFIER_V12_DIRECT: 'v12',
  CLASSIFIER_V13_DIRECT: 'v13',
  QWEN_DIRECT: 'Qwen',
  GLM_CASCADE_DIRECT: 'GLM',
  GLM_BATCH_PENDING: 'GLM pending',
  POLLINATIONS_OVERFLOW_DIRECT: 'Pollinations',
  SEMANTIC_GEMINI: 'Gemini',
  SEMANTIC_GROQ: 'Groq',
  SEMANTIC_GEMINI_FREE: 'Gemini',
  HUMAN_REVIEW_ADMISSION: 'Human review',
  SEMANTIC_ADMISSION: 'Semantic admission',
  UNIFIED_DECISION_2: 'Gemini Decision 2',
  UNIFIED_GLYPH_CLUSTER: 'Glyph Cluster',
  SEMANTIC_ABSTAINED: 'AI abstained',
  SEMANTIC_NO_MATCH: 'AI no match',
  DEGRADED_HEURISTIC: 'Degraded heuristic',
  HEURISTIC_ONLY: 'Heuristic',
};

/** Methods whose persisted ai_model actually denotes the deciding model. */
const MODEL_BACKED_METHODS = new Set([
  'CLASSIFIER_V12_DIRECT',
  'CLASSIFIER_V13_DIRECT',
  'QWEN_DIRECT',
  'GLM_CASCADE_DIRECT',
  'POLLINATIONS_OVERFLOW_DIRECT',
  'SEMANTIC_GEMINI',
  'SEMANTIC_GROQ',
  'SEMANTIC_GEMINI_FREE',
  'AI_SEMANTIC_CLASSIFIER',
  'UNIFIED_DECISION_2',
  'UNIFIED_GLYPH_CLUSTER',
]);

export function classifierDisplayLabel(
  classificationMethod: string | undefined | null,
  aiModel?: string | null,
): string | null {
  const method = String(classificationMethod || '').trim();
  // Own-property check: persisted values like 'constructor' must not resolve
  // through Object.prototype.
  if (Object.prototype.hasOwnProperty.call(METHOD_LABELS, method)) {
    return METHOD_LABELS[method];
  }
  if (method === 'AI_SEMANTIC_CLASSIFIER') {
    const model = String(aiModel || '').toLowerCase();
    if (model.includes('gemini')) return 'Gemini';
    if (model.includes('llama') || model.includes('groq') || model.includes('gpt-oss')) return 'Groq';
    return 'AI Verified';
  }
  return null;
}

/**
 * Label plus recorded model version, only for model-backed methods
 * (deterministic/human/heuristic rows never gain a spurious model suffix).
 * Provider prefixes are stripped so "gemini-2.5-flash" renders
 * "Gemini · 2.5-flash" instead of hiding the version.
 */
export function classifierDisplayLabelWithVersion(
  classificationMethod: string | undefined | null,
  aiModel?: string | null,
): string | null {
  const label = classifierDisplayLabel(classificationMethod, aiModel);
  if (!label) return null;
  const method = String(classificationMethod || '').trim();
  if (!MODEL_BACKED_METHODS.has(method)) return label;
  const model = String(aiModel || '').trim();
  if (!model) return label;
  const lowerLabel = label.toLowerCase();
  const afterPrefix = model.slice(label.length);
  const remainder = model.toLowerCase().startsWith(lowerLabel) && /^[-_ ]/.test(afterPrefix)
    ? afterPrefix.replace(/^[-_ ]+/, '')
    : model;
  return remainder && remainder.toLowerCase() !== model.toLowerCase()
    ? `${label} · ${remainder}`
    : `${label} · ${model}`;
}
