import {
  GLM_MODEL_VERSION_DEFAULT,
  GLM_SYSTEM_PROMPT,
  formatGlmChannelLine,
  glmApiKey,
  glmBackoffBaseMs,
  glmMaxAttempts,
  parseGlmBatchOutput,
  type GlmVerdict,
} from './policy';
import type { QwenEvidenceSnapshot } from '../qwenLane/policy';

export interface GlmAttemptFailure {
  attempt: number;
  status: number;
  code: string | null;
  waitMs: number;
}

export interface GlmBatchCallResult {
  ok: boolean;
  verdicts: Map<number, GlmVerdict>;
  attempts: number;
  failures: GlmAttemptFailure[];
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  error?: string;
}

export type GlmFetchImpl = typeof fetch;

export interface GlmClientDeps {
  fetchImpl?: GlmFetchImpl;
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  apiKey?: string;
  timeoutMs?: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errorCodeOf(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const error = (body as { error?: { code?: unknown } }).error;
  return error?.code != null ? String(error.code) : null;
}

/**
 * One validated batch call: thinking disabled, temperature 0, JSON-only
 * labels. Retries HTTP 429 (incl. Z.AI codes 1302/1305) and 5xx/network
 * failures with exponential backoff; exhaustion returns ok=false so the
 * caller fails open to the next stage with zero channel loss.
 */
export async function callGlmBatch(
  snapshots: QwenEvidenceSnapshot[],
  deps: GlmClientDeps = {},
): Promise<GlmBatchCallResult> {
  const env = deps.env || process.env;
  const apiKey = deps.apiKey ?? glmApiKey(env);
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || defaultSleep;
  const maxAttempts = glmMaxAttempts(env);
  const backoffBaseMs = glmBackoffBaseMs(env);
  const timeoutMs = deps.timeoutMs ?? 180_000;
  const startedAt = Date.now();
  const failures: GlmAttemptFailure[] = [];

  if (!apiKey) {
    return { ok: false, verdicts: new Map(), attempts: 0, failures, latencyMs: 0, error: 'GLM_API_KEY_MISSING' };
  }
  const lines = snapshots.map((snapshot, index) => formatGlmChannelLine(index, snapshot));
  const body = {
    model: String(env.GLM_MODEL || GLM_MODEL_VERSION_DEFAULT),
    messages: [
      { role: 'system', content: GLM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Classify each channel line (format: index|name|description|titles):\n${lines.join('\n')}`,
      },
    ],
    temperature: 0,
    max_tokens: 4000,
    thinking: { type: 'disabled' },
  };

  let lastError = 'GLM_CALL_FAILED';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl('https://api.z.ai/api/paas/v4/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let payload: unknown = null;
      let bodyReadFailed = false;
      try {
        payload = await response.json();
      } catch {
        bodyReadFailed = true;
      }
      if (response.ok && !bodyReadFailed) {
        const content = String(
          (payload as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content || '',
        );
        const verdicts = parseGlmBatchOutput(content);
        // Completeness contract: every input index 0..n-1 exactly present
        // (size alone would accept {1,2} for n=2). Incomplete = retry.
        const complete = verdicts.size === snapshots.length
          && snapshots.every((_, index) => verdicts.has(index));
        if (!complete) {
          lastError = `GLM_INCOMPLETE_BATCH_${verdicts.size}/${snapshots.length}`;
          if (attempt + 1 >= maxAttempts) {
            failures.push({ attempt, status: response.status, code: 'INCOMPLETE_BATCH', waitMs: 0 });
            break;
          }
          const waitMs = backoffBaseMs * 2 ** attempt;
          failures.push({ attempt, status: response.status, code: 'INCOMPLETE_BATCH', waitMs });
          await sleep(waitMs);
          continue;
        }
        const usage = (payload as { usage?: { prompt_tokens?: number; completion_tokens?: number } })?.usage;
        clearTimeout(timer);
        return {
          ok: true,
          verdicts,
          attempts: attempt + 1,
          failures,
          latencyMs: Date.now() - startedAt,
          promptTokens: Number(usage?.prompt_tokens) || undefined,
          completionTokens: Number(usage?.completion_tokens) || undefined,
        };
      }
      if (bodyReadFailed) {
        lastError = 'GLM_RESPONSE_BODY_READ_FAILED';
        if (attempt + 1 >= maxAttempts) {
          failures.push({ attempt, status: response.status, code: 'BODY_READ_FAILED', waitMs: 0 });
          break;
        }
        const waitMs = backoffBaseMs * 2 ** attempt;
        failures.push({ attempt, status: response.status, code: 'BODY_READ_FAILED', waitMs });
        await sleep(waitMs);
        continue;
      }
      const code = errorCodeOf(payload);
      lastError = `GLM_HTTP_${response.status}${code ? `_${code}` : ''}`;
      // Retry only transient 429s (1302 rate limit / 1305 overload / unknown
      // code). Documented non-transient codes (1113/1311 balance or model
      // access, 1308/1310 usage limits) fail fast to the next stage.
      const nonTransient429 = code !== null && ['1113', '1311', '1308', '1310'].includes(code);
      const retryable = (response.status === 429 && !nonTransient429) || response.status >= 500;
      if (!retryable || attempt + 1 >= maxAttempts) {
        failures.push({ attempt, status: response.status, code, waitMs: 0 });
        break;
      }
      const waitMs = backoffBaseMs * 2 ** attempt;
      failures.push({ attempt, status: response.status, code, waitMs });
      await sleep(waitMs);
    } catch (error) {
      clearTimeout(timer);
      lastError = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      if (attempt + 1 >= maxAttempts) {
        failures.push({ attempt, status: 0, code: null, waitMs: 0 });
        break;
      }
      const waitMs = backoffBaseMs * 2 ** attempt;
      failures.push({ attempt, status: 0, code: null, waitMs });
      await sleep(waitMs);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: false,
    verdicts: new Map(),
    attempts: failures.length,
    failures,
    latencyMs: Date.now() - startedAt,
    error: lastError,
  };
}
