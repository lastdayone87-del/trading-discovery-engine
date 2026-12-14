/**
 * Display-only classifier labels (no decision-record changes).
 * Derives the visible model/classifier name from the EXISTING persisted
 * fields: breakdown.classification_method (+ breakdown.ai_model for the
 * legacy generic semantic method). Deterministic keeps its own label.
 */
const METHOD_LABELS: Record<string, string> = {
  DETERMINISTIC_EVIDENCE: 'Deterministic',
  CLASSIFIER_V12_DIRECT: 'v12',
  QWEN_DIRECT: 'Qwen',
  GLM_CASCADE_DIRECT: 'GLM',
  GLM_BATCH_PENDING: 'GLM pending',
  POLLINATIONS_OVERFLOW_DIRECT: 'Pollinations',
  SEMANTIC_GEMINI: 'Gemini',
  SEMANTIC_GROQ: 'Groq',
  SEMANTIC_GEMINI_FREE: 'Gemini',
  HUMAN_REVIEW_ADMISSION: 'Human review',
  SEMANTIC_ADMISSION: 'Semantic admission',
  SEMANTIC_ABSTAINED: 'AI abstained',
  SEMANTIC_NO_MATCH: 'AI no match',
  DEGRADED_HEURISTIC: 'Degraded heuristic',
};

export function classifierDisplayLabel(
  classificationMethod: string | undefined | null,
  aiModel?: string | null,
): string | null {
  const method = String(classificationMethod || '').trim();
  if (METHOD_LABELS[method]) return METHOD_LABELS[method];
  if (method === 'AI_SEMANTIC_CLASSIFIER') {
    const model = String(aiModel || '').toLowerCase();
    if (model.includes('gemini')) return 'Gemini';
    if (model.includes('llama') || model.includes('groq')) return 'Groq';
    return 'AI Verified';
  }
  return null;
}

/** "Qwen · qwen3-4b-instruct-2507-q4_k_m" when a version string is recorded. */
export function classifierDisplayLabelWithVersion(
  classificationMethod: string | undefined | null,
  aiModel?: string | null,
): string | null {
  const label = classifierDisplayLabel(classificationMethod, aiModel);
  if (!label) return null;
  const model = String(aiModel || '').trim();
  if (!model || model.toLowerCase().includes(label.toLowerCase())) return label;
  return `${label} · ${model}`;
}
