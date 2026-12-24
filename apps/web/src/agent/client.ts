/**
 * Browser-side chat client for the AI agent panel. Supports every provider
 * configured in providers.ts with streaming where the provider offers SSE.
 */

import { getProvider, ProviderId, resolveBaseUrl } from './providers';

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface StreamChatOptions {
  providerId: ProviderId;
  apiKey: string;
  model: string;
  customBaseUrl?: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function extractErrorMessage(payload: unknown): string {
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

async function readHttpError(response: Response, providerLabel: string): Promise<Error> {
  let detail = '';
  try {
    const text = await response.text();
    if (text) {
      try {
        detail = extractErrorMessage(JSON.parse(text)) || text;
      } catch {
        detail = text;
      }
    }
  } catch {
    // Ignore body-read errors.
  }
  detail = detail.trim();
  if (detail.length > 500) detail = `${detail.slice(0, 500)}…`;
  let hint: string;
  if (response.status === 401) {
    hint = `${providerLabel} rejected the API key (401). Check that the key is valid and active.`;
  } else if (response.status === 402) {
    hint = `${providerLabel} reports insufficient credits (402). Pick a free model or add credits to your account.`;
  } else if (response.status === 403) {
    hint = `${providerLabel} denied access (403). Your key may not have access to this model.`;
  } else if (response.status === 404) {
    hint = `${providerLabel} could not find that model or endpoint (404). Refresh the model list and pick an available model.`;
  } else if (response.status === 429) {
    hint = `${providerLabel} rate-limited the request (429). Wait a moment or choose another model.`;
  } else if (response.status >= 500) {
    hint = `${providerLabel} is having a server problem (${response.status}). Try again shortly.`;
  } else {
    hint = `${providerLabel} request failed (${response.status}).`;
  }
  return new Error(detail ? `${hint} ${detail}` : hint);
}

async function readEventStream(
  response: Response,
  onData: (data: string) => void,
): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) continue;
        if (trimmed.startsWith('data:')) {
          onData(trimmed.slice(5).trim());
        }
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      onData(tail.slice(5).trim());
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock-release issues.
    }
  }
}

function extractOpenAIContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let out = '';
    for (const part of value) {
      const record = asRecord(part);
      if (record && typeof record.text === 'string') out += record.text;
    }
    return out;
  }
  return '';
}

async function streamOpenAICompatible(
  options: StreamChatOptions,
  base: string,
  providerLabel: string,
  extraHeaders: Record<string, string> = {},
): Promise<string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (options.apiKey.trim()) {
    headers.Authorization = `Bearer ${options.apiKey.trim()}`;
  }
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    signal: options.signal,
    body: JSON.stringify({
      model: options.model,
      messages: options.messages,
      stream: true,
    }),
  });
  if (!response.ok) {
    throw await readHttpError(response, providerLabel);
  }

  let full = '';
  const consumeChunk = (payload: unknown): void => {
    const json = asRecord(payload);
    if (!json) return;
    if (json.error) {
      const message =
        extractErrorMessage(json) || JSON.stringify(json.error);
      throw new Error(`${providerLabel}: ${message}`);
    }
    const choices = json.choices;
    const first = Array.isArray(choices) ? asRecord(choices[0]) : null;
    const delta = asRecord(first?.delta) ?? asRecord(first?.message);
    const piece = extractOpenAIContent(delta?.content);
    if (piece) {
      full += piece;
      options.onDelta?.(piece);
    }
  };

  const contentType = response.headers.get('content-type') ?? '';
  if (response.body && contentType.includes('text/event-stream')) {
    await readEventStream(response, (data) => {
      if (data === '[DONE]' || !data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      consumeChunk(parsed);
    });
  } else {
    // Some proxies ignore `stream: true` and return a regular JSON response.
    const payload = (await response.json()) as unknown;
    consumeChunk(payload);
  }
  return full;
}

async function streamGemini(
  options: StreamChatOptions,
  base: string,
  providerLabel: string,
): Promise<string> {
  const modelPath = options.model.replace(/^models\//, '');
  const systemText = options.messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  const contents = options.messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }],
    }));
  const body: Record<string, unknown> = {
    contents,
    generationConfig: { maxOutputTokens: 8192 },
  };
  if (systemText) {
    body.systemInstruction = { parts: [{ text: systemText }] };
  }
  const response = await fetch(
    `${base}/models/${encodeURIComponent(modelPath)}:streamGenerateContent?alt=sse`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': options.apiKey.trim(),
      },
      signal: options.signal,
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw await readHttpError(response, providerLabel);
  }

  let full = '';
  const consumeChunk = (payload: unknown): void => {
    const json = asRecord(payload);
    if (!json) return;
    if (json.error) {
      const message = extractErrorMessage(json) || JSON.stringify(json.error);
      throw new Error(`${providerLabel}: ${message}`);
    }
    const feedback = asRecord(json.promptFeedback);
    if (typeof feedback?.blockReason === 'string' && !full) {
      throw new Error(`${providerLabel} blocked the prompt (${feedback.blockReason}).`);
    }
    const candidates = json.candidates;
    const first = Array.isArray(candidates) ? asRecord(candidates[0]) : null;
    const content = asRecord(first?.content);
    const parts = content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const partRecord = asRecord(part);
        if (
          partRecord &&
          typeof partRecord.text === 'string' &&
          partRecord.thought !== true
        ) {
          full += partRecord.text;
          options.onDelta?.(partRecord.text);
        }
      }
    }
  };

  const contentType = response.headers.get('content-type') ?? '';
  if (response.body && contentType.includes('text/event-stream')) {
    await readEventStream(response, (data) => {
      if (!data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      consumeChunk(parsed);
    });
  } else {
    consumeChunk(await response.json());
  }
  return full;
}

async function streamAnthropic(
  options: StreamChatOptions,
  base: string,
  providerLabel: string,
): Promise<string> {
  const systemText = options.messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  const messages = options.messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content,
    }));
  const body: Record<string, unknown> = {
    model: options.model,
    max_tokens: 4096,
    messages,
    stream: true,
  };
  if (systemText) body.system = systemText;

  const response = await fetch(`${base}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': options.apiKey.trim(),
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    signal: options.signal,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw await readHttpError(response, providerLabel);
  }

  let full = '';
  const contentType = response.headers.get('content-type') ?? '';
  if (response.body && contentType.includes('text/event-stream')) {
    await readEventStream(response, (data) => {
      if (!data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      const json = asRecord(parsed);
      if (!json) return;
      if (json.type === 'content_block_delta') {
        const delta = asRecord(json.delta);
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          full += delta.text;
          options.onDelta?.(delta.text);
        }
      } else if (json.type === 'error') {
        const error = asRecord(json.error);
        throw new Error(
          `${providerLabel}: ${typeof error?.message === 'string' ? error.message : 'stream error'}`,
        );
      }
    });
  } else {
    const payload = asRecord(await response.json());
    const content = payload?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        const record = asRecord(block);
        if (record?.type === 'text' && typeof record.text === 'string') {
          full += record.text;
          options.onDelta?.(record.text);
        }
      }
    }
  }
  return full;
}

/**
 * Streams a chat completion from the selected provider and returns the final
 * assistant text. Calls `options.onDelta` as text arrives.
 */
export async function streamChat(options: StreamChatOptions): Promise<string> {
  const provider = getProvider(options.providerId);
  const base = resolveBaseUrl(options.providerId, options.customBaseUrl);
  try {
    switch (options.providerId) {
      case 'openrouter': {
        const extra: Record<string, string> = { 'X-Title': 'Colab Offline' };
        if (typeof window !== 'undefined' && /^https?:/i.test(window.location.origin)) {
          extra['HTTP-Referer'] = window.location.origin;
        }
        return await streamOpenAICompatible(options, base, provider.label, extra);
      }
      case 'groq':
      case 'tokenrouter':
      case 'openai':
      case 'ollama':
      case 'custom':
        return await streamOpenAICompatible(options, base, provider.label);
      case 'gemini':
        return await streamGemini(options, base, provider.label);
      case 'anthropic':
        return await streamAnthropic(options, base, provider.label);
      default:
        return await streamOpenAICompatible(options, base, provider.label);
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    if (err instanceof Error && err.name === 'AbortError') throw err;
    if (err instanceof TypeError) {
      const local = options.providerId === 'ollama' || options.providerId === 'custom';
      throw new Error(
        `Could not reach ${provider.label} at ${base}.${
          local
            ? ' Make sure the server is running and allows browser requests (CORS).'
            : ' Check your internet connection.'
        }`,
      );
    }
    throw err;
  }
}
