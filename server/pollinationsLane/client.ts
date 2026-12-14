import type { QwenEvidenceSnapshot } from '../qwenLane/policy';
import { parseGlmBatchOutput, type GlmVerdict } from '../glmLane/policy';
import {
  POLLINATIONS_MODEL_ALIAS,
  POLLINATIONS_SYSTEM_PROMPT,
  formatPollinationsChannelLine,
  parseRetryAfterMs,
  pollinationsMaxAttempts,
  pollinationsMinIntervalMs,
} from './policy';

export interface PollinationsBatchCallResult {
  ok: boolean;
  /** Local-index verdicts (only trusted when ok and complete). */
  verdicts: Map<number, GlmVerdict>;
  attempts: number;
  failures: Array<{ attempt: number; status: number; code: string | null; waitMs: number }>;
  latencyMs: number;
  /** Actual served model name returned by the endpoint (alias ≠ served model). */
  modelResp?: string;
  promptTokens?: number;
  completionTokens?: number;
  error?: string;
}

export interface PollinationsClientDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Absolute deadline: no attempt starts after it; in-flight attempts abort at it. */
  deadlineAtMs?: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Module-level pacing state: the free tier allows 1 reply per 45s per IP.
 * Any HTTP reply (complete, incomplete, or rate-limited) starts the window,
 * so the next chunk/call can never slip inside the provider's cooldown.
 * Single-process by design: production runs one app replica (multi-replica
 * deploys would need a shared pacing store — documented limitation). */
let lastReplyAtMs = 0;
/** Provider-requested cooldown horizon (Retry-After), retained across calls/chunks. */
let nextAllowedAtMs = 0;

export function __resetPollinationsPacingForTests(): void {
  lastReplyAtMs = 0;
  nextAllowedAtMs = 0;
}

function errorCodeOf(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const error = (body as { error?: { code?: unknown } }).error;
  return error?.code != null ? String(error.code) : null;
}

/**
 * One overflow batch call (<=20 channels, compact C2 prompt). Paces itself
 * to the free tier's 1-reply/45s limit, honors Retry-After on 402/429, and
 * requires a complete index set before returning ok — anything else is a
 * failed attempt (retry), never a partial success. Exhaustion returns
 * ok=false so the caller fails open to Gemini/Groq.
 */
export async function callPollinationsBatch(
  snapshots: QwenEvidenceSnapshot[],
  deps: PollinationsClientDeps = {},
): Promise<PollinationsBatchCallResult> {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || defaultSleep;
  const nowMs = deps.nowMs || Date.now;
  const maxAttempts = pollinationsMaxAttempts(env);
  const minIntervalMs = pollinationsMinIntervalMs(env);
  const timeoutMs = deps.timeoutMs ?? 240_000;
  const startedAt = nowMs();
  const failures: PollinationsBatchCallResult['failures'] = [];
  const lines = snapshots.map((snapshot, index) => formatPollinationsChannelLine(index, snapshot));
  const body = {
    model: POLLINATIONS_MODEL_ALIAS,
    messages: [
      { role: 'system', content: POLLINATIONS_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Classify each channel line (format: index|name|description|titles):\n${lines.join('\n')}`,
      },
    ],
    temperature: 0,
  };

  let lastError = 'POLLINATIONS_CALL_FAILED';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (deps.deadlineAtMs != null && nowMs() >= deps.deadlineAtMs) {
      failures.push({ attempt, status: 0, code: 'DEADLINE_EXCEEDED', waitMs: 0 });
      lastError = 'POLLINATIONS_DEADLINE_EXCEEDED';
      break;
    }
    // Proactive pacing: never send inside the free-tier window or a
    // retained Retry-After cooldown from any prior call/chunk.
    const paceUntil = Math.max(lastReplyAtMs > 0 ? lastReplyAtMs + minIntervalMs : 0, nextAllowedAtMs);
    const paceWait = paceUntil - nowMs();
    if (paceWait > 0) {
      await sleep(paceWait);
      if (deps.deadlineAtMs != null && nowMs() >= deps.deadlineAtMs) {
        failures.push({ attempt, status: 0, code: 'DEADLINE_EXCEEDED', waitMs: 0 });
        lastError = 'POLLINATIONS_DEADLINE_EXCEEDED';
        break;
      }
    }
    const controller = new AbortController();
    const attemptTimeoutMs = deps.deadlineAtMs != null
      ? Math.max(1_000, Math.min(timeoutMs, deps.deadlineAtMs - nowMs()))
      : timeoutMs;
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
    try {
      const response = await fetchImpl('https://text.pollinations.ai/openai', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 cascade-overflow-lab',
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
      lastReplyAtMs = nowMs();
      if (response.status === 413) {
        // Payload too large: never retry as-is (caller splits the batch),
        // regardless of whether the error body parsed.
        failures.push({ attempt, status: response.status, code: errorCodeOf(payload), waitMs: 0 });
        lastError = `POLLINATIONS_HTTP_413${errorCodeOf(payload) ? `_${errorCodeOf(payload)}` : ''}`;
        break;
      }
      if (response.ok && !bodyReadFailed) {
        const content = String(
          (payload as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content || '',
        );
        const verdicts = parseGlmBatchOutput(content);
        const complete = verdicts.size === snapshots.length
          && snapshots.every((_, index) => verdicts.has(index));
        if (!complete) {
          lastError = `POLLINATIONS_INCOMPLETE_BATCH_${verdicts.size}/${snapshots.length}`;
          if (attempt + 1 >= maxAttempts) {
            failures.push({ attempt, status: response.status, code: 'INCOMPLETE_BATCH', waitMs: 0 });
            break;
          }
          const waitMs = minIntervalMs;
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
          latencyMs: nowMs() - startedAt,
          modelResp: String((payload as { model?: unknown })?.model || 'unknown'),
          promptTokens: Number(usage?.prompt_tokens) || undefined,
          completionTokens: Number(usage?.completion_tokens) || undefined,
        };
      }
      if (bodyReadFailed && (response.status < 400 || response.status >= 500)) {
        lastError = 'POLLINATIONS_RESPONSE_BODY_READ_FAILED';
        if (attempt + 1 >= maxAttempts) {
          failures.push({ attempt, status: response.status, code: 'BODY_READ_FAILED', waitMs: 0 });
          break;
        }
        const waitMs = minIntervalMs;
        failures.push({ attempt, status: response.status, code: 'BODY_READ_FAILED', waitMs });
        await sleep(waitMs);
        continue;
      }
      const code = errorCodeOf(payload);
      lastError = `POLLINATIONS_HTTP_${response.status}${code ? `_${code}` : ''}`;
      const rateLimited = response.status === 402 || response.status === 429;
      if (rateLimited) {
        // Retain the provider cooldown even when this was the final attempt:
        // the next chunk/call must not slip inside the requested window.
        const requestedWait = parseRetryAfterMs(response.headers?.get?.('retry-after'), nowMs(), minIntervalMs);
        nextAllowedAtMs = Math.max(nextAllowedAtMs, nowMs() + requestedWait);
      }
      const retryable = rateLimited || response.status >= 500;
      if (!retryable || attempt + 1 >= maxAttempts) {
        failures.push({ attempt, status: response.status, code, waitMs: 0 });
        break;
      }
      const waitMs = rateLimited ? Math.max(0, nextAllowedAtMs - nowMs()) : Math.min(120_000, minIntervalMs * 2 ** attempt);
      failures.push({ attempt, status: response.status, code, waitMs });
      await sleep(waitMs);
    } catch (error) {
      lastError = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      if (attempt + 1 >= maxAttempts) {
        failures.push({ attempt, status: 0, code: null, waitMs: 0 });
        break;
      }
      const waitMs = minIntervalMs;
      failures.push({ attempt, status: 0, code: null, waitMs });
      await sleep(waitMs);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: false,
    verdicts: new Map(),
    attempts: Math.max(failures.length, 0),
    failures,
    latencyMs: nowMs() - startedAt,
    error: lastError,
  };
}
