/**
 * Diagnostic-only summarizer for Gemini HTTP 4xx error bodies.
 *
 * Produces a short, single-line, credential-free string that is safe to log.
 * It never returns raw bodies: only an allow-listed subset of the Google API
 * error envelope (`error.code`, `error.status`, a truncated/redacted
 * `error.message`, and field paths from `BadRequest.fieldViolations`) is
 * kept, so echoed request content (channel text) is not emitted wholesale.
 */

export const DECISION2_ERROR_BODY_MAX_CHARS = 300;
const MAX_FIELD_PATHS = 5;

const REDACTIONS: Array<[RegExp, string]> = [
  // Google API keys, generic provider secrets, bearer/basic credentials.
  [/AIza[0-9A-Za-z_\-]{20,}/g, '[REDACTED_KEY]'],
  [/\b(?:sk|pk|rk|gsk|ghp|gho|ghs|xox[abprs])[-_][0-9A-Za-z_\-]{16,}/g, '[REDACTED_KEY]'],
  [/\b(?:Bearer|Basic)\s+[0-9A-Za-z._~+/=\-]{8,}/gi, '[REDACTED_AUTH]'],
  [/\b(?:x-goog-api-key|authorization|api[-_ ]?key|access[-_ ]?token|secret|password|cookie|set-cookie)\b\s*[:=]\s*\S+/gi, '[REDACTED_HEADER]'],
  // JWTs and long opaque tokens.
  [/\beyJ[0-9A-Za-z_\-]{8,}\.[0-9A-Za-z_\-]{8,}\.[0-9A-Za-z_\-]*/g, '[REDACTED_JWT]'],
  [/\b[0-9A-Fa-f]{32,}\b/g, '[REDACTED_HEX]'],
  [/\b[0-9A-Za-z_\-]{40,}\b/g, '[REDACTED_TOKEN]'],
  // Private data: emails, URL query strings / credentials.
  [/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
  [/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED_CREDENTIALS]@'],
  [/(https?:\/\/[^\s?#]+)\?[^\s"']*/gi, '$1?[REDACTED_QUERY]'],
];

export function redactDiagnosticText(value: string, knownSecrets: readonly string[] = []): string {
  let text = value;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) text = text.split(secret).join('[REDACTED_KEY]');
  }
  // Echoed request content is usually quoted; keep only short quoted segments
  // (enum values, field names) and drop long verbatim excerpts.
  text = text.replace(/(["'`])((?:(?!\1).){41,})\1/gs, (_m, q: string) => `${q}[REDACTED_CONTENT]${q}`);
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement);
  return text;
}

function collapse(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function fieldPaths(details: unknown): string[] {
  if (!Array.isArray(details)) return [];
  const paths: string[] = [];
  for (const detail of details) {
    const violations = (detail as { fieldViolations?: unknown } | null)?.fieldViolations;
    if (!Array.isArray(violations)) continue;
    for (const violation of violations) {
      const field = (violation as { field?: unknown } | null)?.field;
      if (typeof field === 'string' && field && paths.length < MAX_FIELD_PATHS) {
        paths.push(collapse(field).slice(0, 80));
      }
    }
  }
  return paths;
}

export function summarizeGeminiErrorBody(
  body: unknown,
  options: { knownSecrets?: readonly string[]; maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? DECISION2_ERROR_BODY_MAX_CHARS;
  const secrets = options.knownSecrets ?? [];
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (!error || typeof error !== 'object') return '(no structured error body)';
  const { code, status, message, details } = error as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof code === 'number' || typeof code === 'string') parts.push(`code=${String(code).slice(0, 20)}`);
  if (typeof status === 'string') parts.push(`status=${collapse(status).slice(0, 40)}`);
  const fields = fieldPaths(details);
  if (fields.length) parts.push(`fields=${fields.join(',')}`);
  if (typeof message === 'string') parts.push(`message=${collapse(message)}`);
  const summary = redactDiagnosticText(parts.join(' '), secrets);
  return summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary;
}
