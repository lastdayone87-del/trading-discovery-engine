import { parseQwenOutput, type QwenParsed } from './policy';

export interface QwenClientResult {
  parsed: QwenParsed | null;
  raw: string;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface QwenClientDeps {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  maxTokens?: number;
}

/** Out-of-process llama.cpp sidecar client (loopback only by deployment). */
export async function classifyWithQwenSidecar(
  systemPrompt: string,
  userText: string,
  deps: QwenClientDeps = {},
): Promise<QwenClientResult> {
  const url = deps.url || process.env.QWEN_SIDECAR_URL || 'http://127.0.0.1:8099/v1/chat/completions';
  const parsedTimeout = Number(process.env.QWEN_REQUEST_TIMEOUT_MS);
  const timeoutMs = deps.timeoutMs ?? (Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.min(parsedTimeout, 2147483647)
    : 600000);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('QWEN_REQUEST_TIMEOUT')), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userText },
          ],
          temperature: 0,
          max_tokens: deps.maxTokens ?? 320,
          response_format: { type: 'json_object' },
        }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (controller.signal.aborted || /abort/i.test(message) || /QWEN_REQUEST_TIMEOUT/.test(message)) {
        throw new Error('QWEN_REQUEST_TIMEOUT');
      }
      throw new Error(`QWEN_SIDECAR_UNAVAILABLE: ${message.slice(0, 160)}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`QWEN_SIDECAR_HTTP_${response.status}`);
    }
    let payload: any;
    try {
      payload = await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw new Error('QWEN_REQUEST_TIMEOUT');
      if (error instanceof SyntaxError) throw new Error('QWEN_SIDECAR_UNAVAILABLE: malformed sidecar response');
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`QWEN_SIDECAR_UNAVAILABLE: ${message.slice(0, 160)}`);
    }
    const raw = String(payload?.choices?.[0]?.message?.content || '');
    return {
      parsed: parseQwenOutput(raw),
      raw: raw.slice(0, 2000),
      latencyMs: Date.now() - started,
      promptTokens: Number(payload?.usage?.prompt_tokens) || undefined,
      completionTokens: Number(payload?.usage?.completion_tokens) || undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}
