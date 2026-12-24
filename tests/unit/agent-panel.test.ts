import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractFilePathFromInfo,
  parseMessageSegments,
} from '../../apps/web/src/components/AgentPanel';
import { fetchModels } from '../../apps/web/src/agent/providers';

describe('AI agent message parsing', () => {
  it('splits prose, file edits and shell commands out of a reply', () => {
    const reply = [
      'Here is the fix.',
      '',
      '```file:src/app.ts',
      'export const answer = 42;',
      '```',
      '',
      'Run this to verify:',
      '',
      '```bash',
      'npm test',
      '```',
    ].join('\n');

    const segments = parseMessageSegments(reply);
    expect(segments).toEqual([
      { kind: 'text', text: 'Here is the fix.' },
      { kind: 'code', info: 'file:src/app.ts', code: 'export const answer = 42;' },
      { kind: 'text', text: 'Run this to verify:' },
      { kind: 'code', info: 'bash', code: 'npm test' },
    ]);
  });

  it('keeps an unclosed code fence while a response is still streaming', () => {
    const segments = parseMessageSegments('Working on it\n```file:a.py\nprint(1)');
    expect(segments).toHaveLength(2);
    expect(segments[1]).toMatchObject({
      kind: 'code',
      info: 'file:a.py',
      code: 'print(1)',
    });
  });
});

describe('AI agent file path extraction', () => {
  it('understands file: info strings and language-prefixed paths', () => {
    expect(extractFilePathFromInfo('file:src/components/App.tsx')).toBe(
      'src/components/App.tsx',
    );
    expect(extractFilePathFromInfo('tsx src/App.tsx')).toBe('src/App.tsx');
    expect(extractFilePathFromInfo('python main.py')).toBe('main.py');
    expect(extractFilePathFromInfo('.env')).toBe('.env');
  });

  it('does not mistake plain language tags for files', () => {
    expect(extractFilePathFromInfo('')).toBeNull();
    expect(extractFilePathFromInfo('typescript')).toBeNull();
    expect(extractFilePathFromInfo('c++')).toBeNull();
    expect(extractFilePathFromInfo('bash')).toBeNull();
  });
});

describe('AI agent model discovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('classifies OpenRouter models as free or paid from pricing metadata', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'paid/model-a',
                name: 'Paid Model A',
                context_length: 128000,
                architecture: { output_modalities: ['text'] },
                pricing: { prompt: '0.0000005', completion: '0.0000015' },
              },
              {
                id: 'vendor/model-free',
                name: 'Free Model',
                context_length: 32000,
                architecture: { output_modalities: ['text'] },
                pricing: { prompt: '0', completion: '0' },
              },
              {
                id: 'vendor/image-only',
                name: 'Image Only',
                architecture: { output_modalities: ['image'] },
                pricing: { prompt: '0', completion: '0' },
              },
              {
                id: 'vendor/legacy:free',
                name: 'Legacy Free',
                architecture: { output_modalities: ['text'] },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchModels('openrouter', '');
    expect(result.keyStatus).toBeNull();
    expect(result.models.map((model) => model.id)).toEqual([
      'vendor/model-free',
      'vendor/legacy:free',
      'paid/model-a',
    ]);
    expect(result.models[0]).toMatchObject({ tier: 'free', tierLabel: 'Free' });
    expect(result.models[1]).toMatchObject({ tier: 'free', tierLabel: 'Free' });
    expect(result.models[2]).toMatchObject({
      tier: 'paid',
      tierLabel: 'Paid',
      contextLength: 128000,
    });
    expect(result.models[2]!.priceLabel).toContain('$0.500 in');
    expect(result.models[2]!.priceLabel).toContain('$1.50 out');
  });

  it('verifies an OpenRouter key and reports credit status', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'vendor/free',
                name: 'Free',
                pricing: { prompt: '0', completion: '0' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/key')) {
        return new Response(
          JSON.stringify({
            data: { is_free_tier: true, limit: null, limit_remaining: 4.5, usage: 1.2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchModels('openrouter', 'sk-or-test');
    expect(result.keyStatus?.ok).toBe(true);
    expect(result.keyStatus?.message).toContain('Key verified');
    expect(result.keyStatus?.message).toContain('$4.50 credits remaining');
  });

  it('loads TokenRouter models from api.tokenrouter.io with a bearer key', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://api.tokenrouter.io/v1/models') {
        const auth = new Headers(init?.headers).get('Authorization');
        if (auth !== 'Bearer tr_test_key') {
          return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'deepseek/deepseek-v4.1-flash-1214-free',
                name: 'DeepSeek V4.1 Flash (free)',
                context_length: 128000,
                pricing: { prompt: '0', completion: '0' },
              },
              {
                id: 'openai:gpt-4o',
                name: 'GPT-4o',
                pricing: { prompt: '0.0000025', completion: '0.00001' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchModels('tokenrouter', 'tr_test_key');
    expect(result.keyStatus?.ok).toBe(true);
    expect(result.keyStatus?.message).toContain('TokenRouter');
    expect(result.models.map((m) => m.id)).toEqual([
      'deepseek/deepseek-v4.1-flash-1214-free',
      'openai:gpt-4o',
    ]);
    expect(result.models[0]).toMatchObject({ tier: 'free', tierLabel: 'Free' });
    expect(result.models[1]).toMatchObject({ tier: 'paid', tierLabel: 'Paid' });
    await expect(fetchModels('tokenrouter', '')).rejects.toThrow(/TokenRouter needs an API key/);
  });

  it('surfaces a clear error when a provider rejects the API key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    await expect(fetchModels('groq', 'bad-key')).rejects.toThrow(
      /Groq rejected the API key \(401\)/,
    );
    await expect(fetchModels('groq', '')).rejects.toThrow(/needs an API key/);
  });
});
