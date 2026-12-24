/**
 * Provider catalogue + model discovery for the built-in AI agent panel.
 *
 * Everything runs from the browser with the user's own API key. Keys are read
 * from the provider's own model-listing endpoint so the panel can show which
 * models are free and which are paid for that key.
 */

export type ProviderId =
  | 'tokenrouter'
  | 'openrouter'
  | 'groq'
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'ollama'
  | 'custom';

export type ModelTier = 'free' | 'paid' | 'unknown';

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  description: string;
  baseUrl: string;
  keyUrl?: string;
  keyPlaceholder: string;
  requiresKey: boolean;
  note: string;
}

export interface AgentModel {
  id: string;
  name: string;
  tier: ModelTier;
  tierLabel: string;
  priceLabel?: string;
  contextLength?: number;
  description?: string;
}

export interface KeyStatus {
  ok: boolean;
  message: string;
}

export interface ModelsResult {
  models: AgentModel[];
  keyStatus: KeyStatus | null;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: 'tokenrouter',
    label: 'TokenRouter',
    description: 'OpenAI-compatible model hub with one key for OpenAI, Claude, Gemini, DeepSeek and auto-routing.',
    baseUrl: 'https://api.tokenrouter.io/v1',
    keyUrl: 'https://www.tokenrouter.com/',
    keyPlaceholder: 'tr_...',
    requiresKey: true,
    note: 'Uses https://api.tokenrouter.io/v1 (OpenAI-compatible). Keys start with tr_; models can also use auto-routing IDs like auto:balance or auto:fast.',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    description: 'One key for hundreds of models. Clearly shows free vs paid models and prices.',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    keyPlaceholder: 'sk-or-v1-...',
    requiresKey: false,
    note: 'Model list is public. Free models are marked Free; paid models show per-token prices. Add your key to chat (free models need a key too).',
  },
  {
    id: 'groq',
    label: 'Groq',
    description: 'Very fast open models with a free developer tier.',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    keyPlaceholder: 'gsk_...',
    requiresKey: true,
    note: 'Groq offers a free tier with rate limits for its chat models. Paid usage depends on your Groq plan.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    description: 'Google AI Studio API key (free tier available for most models).',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyUrl: 'https://aistudio.google.com/app/apikey',
    keyPlaceholder: 'AIza...',
    requiresKey: true,
    note: 'Google AI Studio keys include a free tier for most Gemini text models (rate-limited). Billing/paid tier depends on your Google Cloud project.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    description: 'Official OpenAI API key (paid, no free tier).',
    baseUrl: 'https://api.openai.com/v1',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPlaceholder: 'sk-...',
    requiresKey: true,
    note: 'OpenAI API models are paid per token. OpenAI does not provide pricing through its API.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    description: 'Official Anthropic API key (paid, no free tier).',
    baseUrl: 'https://api.anthropic.com/v1',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyPlaceholder: 'sk-ant-...',
    requiresKey: true,
    note: 'Anthropic API models are paid per token. Anthropic does not provide pricing through its API.',
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    description: 'Run open models locally — completely free, no API key needed.',
    baseUrl: 'http://localhost:11434/v1',
    keyPlaceholder: '',
    requiresKey: false,
    note: 'Talks to Ollama on localhost:11434. Start it with `ollama serve` and pull a model (`ollama pull llama3.2`).',
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    description: 'Any OpenAI-compatible endpoint (LM Studio, vLLM, proxy, etc.).',
    baseUrl: '',
    keyPlaceholder: 'API key (optional)',
    requiresKey: false,
    note: 'Enter the base URL ending in /v1. Free/paid badges are derived from pricing metadata or `:free` model IDs when present.',
  },
];

const PROVIDER_MAP: Record<ProviderId, ProviderInfo> = PROVIDERS.reduce(
  (acc, provider) => {
    acc[provider.id] = provider;
    return acc;
  },
  {} as Record<ProviderId, ProviderInfo>,
);

export function getProvider(id: ProviderId): ProviderInfo {
  return PROVIDER_MAP[id] ?? PROVIDER_MAP.openrouter;
}

export function resolveBaseUrl(providerId: ProviderId, customBaseUrl?: string): string {
  if (providerId === 'custom') {
    const cleaned = (customBaseUrl ?? '').trim().replace(/\/+$/, '');
    if (!cleaned) {
      throw new Error('Enter a base URL for the custom OpenAI-compatible endpoint (for example http://localhost:1234/v1).');
    }
    return cleaned;
  }
  return getProvider(providerId).baseUrl;
}

function formatUsdPerMillion(pricePerToken: number): string {
  const perMillion = pricePerToken * 1_000_000;
  if (!Number.isFinite(perMillion)) return '$?';
  if (perMillion === 0) return '$0';
  if (perMillion < 0.001) return `$${perMillion.toExponential(2)}`;
  if (perMillion < 0.01) return `$${perMillion.toFixed(4)}`;
  if (perMillion < 1) return `$${perMillion.toFixed(3)}`;
  return `$${perMillion.toFixed(2)}`;
}

function formatContext(tokens?: number): string | undefined {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M ctx`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K ctx`;
  return `${tokens} ctx`;
}

export function formatModelContext(tokens?: number): string | undefined {
  return formatContext(tokens);
}

const TIER_RANK: Record<ModelTier, number> = { free: 0, paid: 1, unknown: 2 };

function sortModels(models: AgentModel[]): AgentModel[] {
  return models.sort(
    (a, b) =>
      TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );
}

interface RawJson {
  [key: string]: unknown;
}

function asRecord(value: unknown): RawJson | null {
  return value && typeof value === 'object' ? (value as RawJson) : null;
}

function extractApiMessage(payload: unknown): string {
  const record = asRecord(payload);
  if (!record) return typeof payload === 'string' ? payload : '';
  const err = record.error;
  if (typeof err === 'string') return err;
  const errRecord = asRecord(err);
  if (errRecord && typeof errRecord.message === 'string') return errRecord.message;
  if (typeof record.message === 'string') return record.message;
  if (typeof record.detail === 'string') return record.detail;
  return '';
}

function friendlyHttpError(status: number, providerLabel: string, detail: string): Error {
  let prefix: string;
  if (status === 401) {
    prefix = `${providerLabel} rejected the API key (401). Check that the key is valid and active.`;
  } else if (status === 402) {
    prefix = `${providerLabel} reports insufficient credits (402). Pick a free model or add credits to your account.`;
  } else if (status === 403) {
    prefix = `${providerLabel} denied access (403). Your key may not have access to this model.`;
  } else if (status === 404) {
    prefix = `${providerLabel} could not find that model or endpoint (404). Refresh the model list and pick an available model.`;
  } else if (status === 429) {
    prefix = `${providerLabel} rate-limited the request (429). Wait a moment or choose another model.`;
  } else if (status >= 500) {
    prefix = `${providerLabel} is having a server problem (${status}). Try again shortly.`;
  } else {
    prefix = `${providerLabel} request failed (${status}).`;
  }
  const trimmed = detail.trim();
  if (!trimmed) return new Error(prefix);
  const shortDetail = trimmed.length > 400 ? `${trimmed.slice(0, 400)}…` : trimmed;
  return new Error(`${prefix} ${shortDetail}`);
}

async function readResponseDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return '';
    try {
      return extractApiMessage(JSON.parse(text)) || text;
    } catch {
      return text;
    }
  } catch {
    return '';
  }
}

async function requestJson(
  url: string,
  init: RequestInit,
  providerId: ProviderId,
  providerLabel: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    if (err instanceof Error && err.name === 'AbortError') throw err;
    const local = providerId === 'ollama' || providerId === 'custom';
    const hint = local
      ? ' Make sure the server is running and allows requests from this page (CORS).'
      : ' Check your internet connection.';
    throw new Error(`Could not reach ${providerLabel}.${hint}`);
  }
  if (!response.ok) {
    const detail = await readResponseDetail(response);
    throw friendlyHttpError(response.status, providerLabel, detail);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`${providerLabel} returned a response that was not valid JSON.`);
  }
}

function authHeaders(apiKey: string): Record<string, string> {
  return apiKey.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {};
}

interface OpenRouterPricing {
  prompt?: string | number;
  completion?: string | number;
  request?: string | number;
}

function classifyPricedModel(pricing: OpenRouterPricing | undefined, modelId: string): {
  tier: ModelTier;
  tierLabel: string;
  priceLabel?: string;
} {
  if (pricing) {
    const prompt = Number(pricing.prompt);
    const completion = Number(pricing.completion);
    const request = pricing.request === undefined ? 0 : Number(pricing.request);
    if (Number.isFinite(prompt) && Number.isFinite(completion)) {
      const free = prompt <= 0 && completion <= 0 && (!Number.isFinite(request) || request <= 0);
      if (free) {
        return { tier: 'free', tierLabel: 'Free', priceLabel: 'Free' };
      }
      return {
        tier: 'paid',
        tierLabel: 'Paid',
        priceLabel: `${formatUsdPerMillion(prompt)} in · ${formatUsdPerMillion(completion)} out / 1M tokens`,
      };
    }
  }
  if (/:free$/i.test(modelId)) {
    return { tier: 'free', tierLabel: 'Free', priceLabel: 'Free' };
  }
  return { tier: 'unknown', tierLabel: 'Pricing unknown' };
}

async function fetchOpenRouterKeyStatus(
  base: string,
  apiKey: string,
): Promise<KeyStatus> {
  try {
    const response = await fetch(`${base}/key`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!response.ok) {
      const detail = await readResponseDetail(response);
      if (response.status === 401) {
        return { ok: false, message: 'OpenRouter rejected this API key (401). Check the key and try again.' };
      }
      return {
        ok: false,
        message: friendlyHttpError(response.status, 'OpenRouter', detail).message,
      };
    }
    const json = asRecord(await response.json());
    const data = asRecord(json?.data) ?? {};
    const pieces: string[] = ['Key verified'];
    if (data.is_free_tier === true) pieces.push('free tier');
    if (typeof data.limit_remaining === 'number') {
      pieces.push(`$${data.limit_remaining.toFixed(2)} credits remaining`);
    } else if (data.limit === null || data.limit === undefined) {
      pieces.push('no key spend limit');
    }
    if (typeof data.usage === 'number' && data.usage > 0) {
      pieces.push(`$${data.usage.toFixed(2)} used`);
    }
    return { ok: true, message: pieces.join(' · ') };
  } catch {
    return { ok: false, message: 'Could not verify the key with OpenRouter.' };
  }
}

async function fetchOpenRouterModels(
  base: string,
  apiKey: string,
): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models`,
    { headers: authHeaders(apiKey) },
    'openrouter',
    'OpenRouter',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.data) ? record.data : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== 'string') continue;
    const architecture = asRecord(item.architecture);
    const outputModalities = Array.isArray(architecture?.output_modalities)
      ? (architecture?.output_modalities as unknown[]).map((m) => String(m).toLowerCase())
      : null;
    if (outputModalities && outputModalities.length > 0 && !outputModalities.includes('text')) {
      continue;
    }
    const pricing = asRecord(item.pricing) as OpenRouterPricing | null;
    const classified = classifyPricedModel(pricing ?? undefined, item.id);
    models.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name : item.id,
      tier: classified.tier,
      tierLabel: classified.tierLabel,
      priceLabel: classified.priceLabel,
      contextLength:
        typeof item.context_length === 'number'
          ? item.context_length
          : typeof asRecord(item.top_provider)?.context_length === 'number'
            ? (asRecord(item.top_provider)?.context_length as number)
            : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
    });
  }
  let keyStatus: KeyStatus | null = null;
  if (apiKey.trim()) {
    keyStatus = await fetchOpenRouterKeyStatus(base, apiKey.trim());
  }
  return { models: sortModels(models), keyStatus };
}

async function fetchTokenRouterModels(base: string, apiKey: string): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models`,
    { headers: authHeaders(apiKey) },
    'tokenrouter',
    'TokenRouter',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(payload)
      ? payload
      : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id;
    if (/(embedding|moderation|whisper|tts|transcribe|dall-e|image-generation|audio-only)/i.test(id)) {
      continue;
    }
    const pricing = asRecord(item.pricing) as OpenRouterPricing | null;
    const classified =
      pricing && (pricing.prompt !== undefined || pricing.completion !== undefined)
        ? classifyPricedModel(pricing, id)
        : /(:free|-free)$/i.test(id)
          ? { tier: 'free' as ModelTier, tierLabel: 'Free', priceLabel: 'Free' }
          : { tier: 'unknown' as ModelTier, tierLabel: 'Pricing unknown' };
    const topProvider = asRecord(item.top_provider);
    models.push({
      id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name : id,
      tier: classified.tier,
      tierLabel: classified.tierLabel,
      priceLabel: classified.priceLabel,
      contextLength:
        typeof item.context_length === 'number'
          ? item.context_length
          : typeof topProvider?.context_length === 'number'
            ? (topProvider.context_length as number)
            : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
    });
  }
  return {
    models: sortModels(models),
    keyStatus: {
      ok: true,
      message: `Key verified · ${models.length} TokenRouter models available`,
    },
  };
}

async function fetchGroqModels(base: string, apiKey: string): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models`,
    { headers: authHeaders(apiKey) },
    'groq',
    'Groq',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.data) ? record.data : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== 'string') continue;
    if (/whisper|tts|embed|guard|moderation|playai/i.test(item.id)) continue;
    models.push({
      id: item.id,
      name: item.id,
      tier: 'free',
      tierLabel: 'Free tier',
      priceLabel: 'Free tier (rate-limited)',
      contextLength:
        typeof item.context_window === 'number'
          ? item.context_window
          : typeof item.max_completion_tokens === 'number'
            ? undefined
            : undefined,
    });
  }
  return {
    models: sortModels(models),
    keyStatus: { ok: true, message: `Key verified · ${models.length} models available on Groq` },
  };
}

async function fetchGeminiModels(base: string, apiKey: string): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models?pageSize=1000`,
    { headers: { 'x-goog-api-key': apiKey.trim() } },
    'gemini',
    'Google Gemini',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.models) ? record.models : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.name !== 'string') continue;
    const methods = Array.isArray(item.supportedGenerationMethods)
      ? (item.supportedGenerationMethods as unknown[]).map(String)
      : [];
    if (methods.length > 0 && !methods.includes('generateContent')) continue;
    const id = item.name.replace(/^models\//, '');
    if (/embedding|aqa/i.test(id)) continue;
    const paidOnly = /image|imagen|veo|live|audio|tts/i.test(id);
    models.push({
      id,
      name: typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName : id,
      tier: paidOnly ? 'paid' : 'free',
      tierLabel: paidOnly ? 'Paid' : 'Free tier',
      priceLabel: paidOnly
        ? 'Paid model · check Google AI pricing'
        : 'Free tier in AI Studio (rate-limited)',
      contextLength: typeof item.inputTokenLimit === 'number' ? item.inputTokenLimit : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
    });
  }
  return {
    models: sortModels(models),
    keyStatus: { ok: true, message: `Key verified · ${models.length} Gemini models available` },
  };
}

async function fetchOpenAIModels(base: string, apiKey: string): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models`,
    { headers: authHeaders(apiKey) },
    'openai',
    'OpenAI',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.data) ? record.data : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id;
    if (/(embedding|moderation|tts|whisper|transcribe|dall-e|audio|realtime|sora|search|computer-use|babbage|davinci|instruct)/i.test(id)) {
      continue;
    }
    if (!/^(gpt-|o[1-9](?:-|$)|chatgpt-)/i.test(id)) continue;
    models.push({
      id,
      name: id,
      tier: 'paid',
      tierLabel: 'Paid',
      priceLabel: 'Paid · check OpenAI pricing',
    });
  }
  return {
    models: sortModels(models),
    keyStatus: { ok: true, message: `Key verified · ${models.length} OpenAI chat models available` },
  };
}

async function fetchAnthropicModels(base: string, apiKey: string): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models?limit=100`,
    {
      headers: {
        'x-api-key': apiKey.trim(),
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
    },
    'anthropic',
    'Anthropic Claude',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.data) ? record.data : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== 'string') continue;
    models.push({
      id: item.id,
      name:
        typeof item.display_name === 'string' && item.display_name.trim()
          ? item.display_name
          : item.id,
      tier: 'paid',
      tierLabel: 'Paid',
      priceLabel: 'Paid · check Anthropic pricing',
    });
  }
  return {
    models: sortModels(models),
    keyStatus: { ok: true, message: `Key verified · ${models.length} Claude models available` },
  };
}

async function fetchOllamaModels(base: string): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models`,
    {},
    'ollama',
    'Ollama (local)',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.data) ? record.data : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== 'string') continue;
    models.push({
      id: item.id,
      name: item.id,
      tier: 'free',
      tierLabel: 'Local · Free',
      priceLabel: 'Runs on your machine',
    });
  }
  if (models.length === 0) {
    throw new Error('Ollama is running but no models are installed. Pull one with `ollama pull llama3.2` and refresh.');
  }
  return { models: sortModels(models), keyStatus: null };
}

async function fetchCustomModels(base: string, apiKey: string): Promise<ModelsResult> {
  const payload = await requestJson(
    `${base}/models`,
    { headers: authHeaders(apiKey) },
    'custom',
    'Custom endpoint',
  );
  const record = asRecord(payload);
  const rawModels = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(payload)
      ? payload
      : [];
  const models: AgentModel[] = [];
  for (const raw of rawModels) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== 'string') continue;
    const pricing = asRecord(item.pricing) as OpenRouterPricing | null;
    const classified =
      pricing && (pricing.prompt !== undefined || pricing.completion !== undefined)
        ? classifyPricedModel(pricing, item.id)
        : /:free$/i.test(item.id)
          ? { tier: 'free' as ModelTier, tierLabel: 'Free', priceLabel: 'Free' }
          : /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(base)
            ? { tier: 'free' as ModelTier, tierLabel: 'Local · Free', priceLabel: 'Runs locally' }
            : { tier: 'unknown' as ModelTier, tierLabel: 'Pricing unknown' };
    models.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name : item.id,
      tier: classified.tier,
      tierLabel: classified.tierLabel,
      priceLabel: classified.priceLabel,
      contextLength:
        typeof item.context_length === 'number' ? item.context_length : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
    });
  }
  return {
    models: sortModels(models),
    keyStatus: apiKey.trim()
      ? { ok: true, message: `Connected · ${models.length} models available` }
      : null,
  };
}

/**
 * Fetches the models available for a provider/key and classifies each one as
 * free or paid using the provider's own pricing metadata.
 */
export async function fetchModels(
  providerId: ProviderId,
  apiKey: string,
  customBaseUrl?: string,
): Promise<ModelsResult> {
  const provider = getProvider(providerId);
  const key = apiKey.trim();
  if (provider.requiresKey && !key) {
    throw new Error(`${provider.label} needs an API key. Enter your key and press "Save & load models".`);
  }
  const base = resolveBaseUrl(providerId, customBaseUrl);
  switch (providerId) {
    case 'tokenrouter':
      return await fetchTokenRouterModels(base, key);
    case 'openrouter':
      return await fetchOpenRouterModels(base, key);
    case 'groq':
      return await fetchGroqModels(base, key);
    case 'gemini':
      return await fetchGeminiModels(base, key);
    case 'openai':
      return await fetchOpenAIModels(base, key);
    case 'anthropic':
      return await fetchAnthropicModels(base, key);
    case 'ollama':
      return await fetchOllamaModels(base);
    case 'custom':
      return await fetchCustomModels(base, key);
    default:
      return await fetchOpenRouterModels(provider.baseUrl, key);
  }
}
