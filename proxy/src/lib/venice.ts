/**
 * Venice AI forwarder (OpenAI-compatible /chat/completions).
 *
 * When `cfg.veniceApiKey` is empty (dev / CI) this module NEVER makes a network
 * call — it returns a deterministic offline stub so tests and local runs work
 * without a real key. When a key is present it forwards to the real upstream.
 *
 * ⚠️⚠️ INFERRED VENICE SHAPES ⚠️⚠️
 * The following are NOT confirmed against Venice's live API and are marked so
 * loudly on purpose. They MUST be verified before production:
 *   1. Per-model USD pricing (MODEL_PRICING below) — placeholder rates.
 *   2. The cost basis (token-priced like OpenAI). Venice may bill differently
 *      (e.g. VCU / compute units). Replace `costFromUsageUsd` accordingly.
 *   3. The pre-flight cost estimate heuristic (`estimateCostUsd`).
 *   4. The request-id response header name (`x-venice-request-id` assumed).
 * Everywhere these appear is tagged `INFERRED`.
 */

import type { ProxyConfig } from './env.js';

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface VeniceResult {
  status: number;
  /** Parsed JSON body (non-streaming) or the assembled stub object. */
  payload: any;
  usage: ChatUsage | null;
  veniceRequestId: string | null;
  /** Actual cost of the call in USD (from usage). */
  costUsd: number;
}

// ⚠️ INFERRED pricing — USD per 1,000,000 tokens. Placeholder values only.
const MODEL_PRICING: Record<string, { inputPerM: number; outputPerM: number }> = {
  'llama-3.3-70b': { inputPerM: 0.7, outputPerM: 0.9 },
  'qwen-2.5-coder-32b': { inputPerM: 0.5, outputPerM: 0.6 },
  'default': { inputPerM: 0.8, outputPerM: 1.0 }, // ⚠️ INFERRED fallback rate
};

function priceFor(model: string): { inputPerM: number; outputPerM: number } {
  return MODEL_PRICING[model] ?? MODEL_PRICING['default'];
}

/** Actual USD cost from a usage block. ⚠️ INFERRED cost model (token-priced). */
export function costFromUsageUsd(model: string, usage: ChatUsage | null): number {
  if (!usage) return 0;
  const p = priceFor(model);
  return (
    (usage.prompt_tokens / 1_000_000) * p.inputPerM +
    (usage.completion_tokens / 1_000_000) * p.outputPerM
  );
}

/**
 * Pre-flight cost estimate, before the upstream call returns real usage.
 * ⚠️ INFERRED heuristic: assumes ~4 chars/token for the prompt and bills the
 * full `max_tokens` (default 512) as completion. Conservative on purpose so we
 * never let a depositor exceed quota; the actual recorded cost is reconciled
 * from the real usage block after the call.
 */
export function estimateCostUsd(body: any): number {
  const model: string = body?.model ?? 'default';
  const p = priceFor(model);
  let promptChars = 0;
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (typeof m?.content === 'string') promptChars += m.content.length;
    }
  }
  const estPromptTokens = Math.ceil(promptChars / 4);
  const estCompletionTokens = Number(body?.max_tokens ?? 512);
  return (
    (estPromptTokens / 1_000_000) * p.inputPerM +
    (estCompletionTokens / 1_000_000) * p.outputPerM
  );
}

/** Deterministic offline stub completion (used when no Venice key). */
function buildStub(body: any): VeniceResult {
  const model: string = body?.model ?? 'default';
  let promptChars = 0;
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (typeof m?.content === 'string') promptChars += m.content.length;
    }
  }
  const promptTokens = Math.max(1, Math.ceil(promptChars / 4));
  // Test hook: `_stubCompletionTokens` lets route tests pin the ACTUAL cost
  // independently of the pre-flight estimate (which is driven by `max_tokens`),
  // so settle/lockout/refund scenarios are deterministic. Offline stub only —
  // a real Venice key never reaches this branch.
  const completionTokens = Number.isFinite(body?._stubCompletionTokens)
    ? Math.max(0, Math.floor(body._stubCompletionTokens))
    : 16;
  const usage: ChatUsage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
  const payload = {
    id: 'chatcmpl-stub-offline',
    object: 'chat.completion',
    created: 0, // caller may stamp; stub keeps deterministic
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: '[offline stub] no Venice key configured' },
        finish_reason: 'stop',
      },
    ],
    usage,
    _stub: true,
  };
  return {
    status: 200,
    payload,
    usage,
    veniceRequestId: 'stub-no-upstream',
    costUsd: costFromUsageUsd(model, usage),
  };
}

/**
 * Forward a (non-streaming) chat completion to Venice, or return the stub.
 *
 * Streaming is NOT supported in cache. v0 — the route rejects `stream: true`
 * with a 501 (see routes/completions.ts FIX-3), so this function only ever
 * handles the non-streaming JSON path + the offline stub. Any `stream` field is
 * forced to `false` upstream as a defensive belt-and-braces.
 */
export async function callVenice(cfg: ProxyConfig, body: any): Promise<VeniceResult> {
  if (!cfg.veniceApiKey) {
    // OFFLINE: never touches the network. Required for dev/CI (no real key).
    return buildStub(body);
  }

  const res = await fetch(`${cfg.veniceBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.veniceApiKey}`,
    },
    body: JSON.stringify({ ...body, stream: false }),
  });

  const payload: any = await res.json().catch(() => ({}));
  const usage: ChatUsage | null = payload?.usage ?? null;
  // ⚠️ INFERRED header name for the upstream request id.
  const veniceRequestId = res.headers.get('x-venice-request-id');
  const model: string = body?.model ?? 'default';
  return {
    status: res.status,
    payload,
    usage,
    veniceRequestId,
    costUsd: costFromUsageUsd(model, usage),
  };
}

/**
 * OpenAI-compatible model catalogue. Mirrors callVenice's offline behaviour:
 * with no Venice key it returns a small deterministic stub (dev/CI need no
 * network); with a key it forwards to Venice's /models filtered to text models,
 * and caches the result briefly so tool polling (Cursor / OpenWebUI re-fetch
 * /models frequently) doesn't hammer the upstream.
 */
let modelsCache: { at: number; payload: any } | null = null;
const MODELS_TTL_MS = 5 * 60 * 1000;

export async function listModels(cfg: ProxyConfig): Promise<{ status: number; payload: any }> {
  if (!cfg.veniceApiKey) {
    // OFFLINE: never touches the network. Mirrors callVenice's no-key path.
    return {
      status: 200,
      payload: {
        object: 'list',
        data: [
          { id: 'llama-3.3-70b', object: 'model', owned_by: 'venice' },
          { id: 'qwen-2.5-coder-32b', object: 'model', owned_by: 'venice' },
        ],
        _stub: true,
      },
    };
  }

  const now = Date.now();
  if (modelsCache && now - modelsCache.at < MODELS_TTL_MS) {
    return { status: 200, payload: modelsCache.payload };
  }

  const res = await fetch(`${cfg.veniceBaseUrl}/models?type=text`, {
    headers: { authorization: `Bearer ${cfg.veniceApiKey}` },
  });
  const payload: any = await res.json().catch(() => ({}));
  if (res.status === 200 && Array.isArray(payload?.data)) {
    modelsCache = { at: now, payload };
  }
  return { status: res.status, payload };
}
