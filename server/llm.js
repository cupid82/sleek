// One code path for both providers: Gemini exposes an OpenAI-compatible
// Chat Completions endpoint, so tools/messages use the same format.
// API keys are read from process.env on the server and never sent to the browser.

export const PROVIDERS = {
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    envKey: 'GOOGLE_API_KEY',
    // flash-lite + low reasoning answers in ~1s; flash/pro are smarter but 10–25s per step.
    models: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.1-pro-preview'],
    defaultModel: 'gemini-3.5-flash-lite',
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    models: ['gpt-5.4-mini', 'gpt-5.5', 'gpt-4.1-mini'],
    defaultModel: 'gpt-5.4-mini',
  },
};

export function defaultProvider() {
  const wanted = process.env.DEFAULT_PROVIDER;
  if (wanted && PROVIDERS[wanted]) return wanted;
  return 'gemini';
}

export function listProviders() {
  return {
    default: defaultProvider(),
    providers: Object.entries(PROVIDERS).map(([id, p]) => ({
      id,
      label: p.label,
      models: p.models,
      defaultModel: p.defaultModel,
      configured: Boolean(process.env[p.envKey]),
    })),
  };
}

/** Pick a provider/model from the allowlist; unknown values fall back to defaults. */
export function resolveModel(provider, model) {
  const id = PROVIDERS[provider] ? provider : defaultProvider();
  const p = PROVIDERS[id];
  return { provider: id, model: p.models.includes(model) ? model : p.defaultModel };
}

function errorText(body, fallback) {
  const e = Array.isArray(body) ? body[0]?.error : body?.error;
  if (typeof e === 'string') return e;
  return e?.message || fallback;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 45_000;

export async function chatCompletion({ provider, model, messages, tools, signal }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`Unknown provider "${provider}".`);
  const key = process.env[p.envKey];
  if (!key) throw new Error(`${p.label} is not configured: add ${p.envKey} to the .env file and restart the server.`);

  // No temperature / max_tokens: newer reasoning models reject them.
  const body = { model, messages };
  if (tools?.length) body.tools = tools;
  // Reasoning models think less (and answer much faster) at low effort.
  if (/^(gemini-3|gpt-5|o\d)/.test(model)) body.reasoning_effort = process.env.REASONING_EFFORT || 'low';

  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    const timeout = AbortSignal.timeout(LLM_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${p.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      if (timeout.aborted && !signal?.aborted) {
        if (attempt < 1) { console.log(`[llm] ${model} timed out after ${LLM_TIMEOUT_MS / 1000}s, retrying`); continue; }
        throw new Error(`${p.label} (${model}) did not answer within ${LLM_TIMEOUT_MS / 1000}s. Try again or pick another model.`);
      }
      throw e;
    }
    const text = await res.text();
    console.log(`[llm] ${model} ${res.status} ${Date.now() - started}ms`);
    let json;
    try { json = JSON.parse(text); } catch { json = null; }

    if (res.ok) {
      const msg = json?.choices?.[0]?.message;
      if (!msg) throw new Error(`${p.label} returned an empty response.`);
      return msg; // returned unchanged so provider-specific fields (e.g. Gemini thought signatures) round-trip
    }
    // Retry transient server errors (e.g. 503 "high demand") with backoff; quota/auth errors fail straight away.
    if (res.status >= 500 && attempt < 3) {
      const wait = 2000 * 2 ** attempt;
      console.log(`[llm] ${model} returned ${res.status}, retrying in ${wait / 1000}s`);
      await sleep(wait);
      if (signal?.aborted) throw new Error('Stopped.');
      continue;
    }
    throw new Error(`${p.label} (${model}) error ${res.status}: ${errorText(json, text.slice(0, 300) || res.statusText)}`);
  }
}
