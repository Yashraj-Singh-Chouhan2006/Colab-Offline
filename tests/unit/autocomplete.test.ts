import { describe, expect, it } from 'vitest';
import { extractFileSymbols } from '../../apps/web/src/editor/autocomplete';

describe('offline cross-file autocomplete symbol extraction', () => {
  it('extracts TypeScript/JavaScript functions, classes, interfaces, types, and exported consts', () => {
    const code = `
      export interface UserProfile { id: string; }
      export type Role = 'owner' | 'editor';
      export class WorkspaceClient {}
      export async function syncProject(id: string) { return id; }
      export const DEFAULT_PORT = 4000;
      function localHelper() {}
    `;
    const symbols = extractFileSymbols('src/client.ts', code);
    expect(symbols).toEqual([
      { label: 'syncProject', type: 'function', filePath: 'src/client.ts' },
      { label: 'localHelper', type: 'function', filePath: 'src/client.ts' },
      { label: 'WorkspaceClient', type: 'class', filePath: 'src/client.ts' },
      { label: 'UserProfile', type: 'interface', filePath: 'src/client.ts' },
      { label: 'Role', type: 'type', filePath: 'src/client.ts' },
      { label: 'DEFAULT_PORT', type: 'variable', filePath: 'src/client.ts' },
    ]);
  });

  it('extracts Python functions and classes', () => {
    const py = `
class SyncWorker:
    pass

async def process_batch(items):
    return items
    `;
    const symbols = extractFileSymbols('worker.py', py);
    expect(symbols).toEqual([
      { label: 'process_batch', type: 'function', filePath: 'worker.py' },
      { label: 'SyncWorker', type: 'class', filePath: 'worker.py' },
    ]);
  });
});

import { vi } from 'vitest';
import { buildApiApp } from '../../apps/api/src/app';
import { InMemoryBackendStore } from '../../apps/api/src/store/memory';

describe('POST /api/v1/ai/complete (Groq proxy)', () => {
  it('returns 503 when GROQ_API_KEY is not configured', async () => {
    const app = await buildApiApp({
      store: new InMemoryBackendStore(),
      jwtSecret: 'test-secret-32-chars-minimum-len',
      wsUrl: 'ws://localhost:4001',
      groqApiKey: '',
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/complete',
      payload: { filePath: 'src/main.py', languageId: 'python', prefix: 'print(' },
    });
    expect(res.statusCode).toBe(503);
    await app.close();
  });

  it('returns cleaned inline suggestion from Groq API when configured', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'greet(Peer(name="Ada", color="#38bdf8")))' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const app = await buildApiApp({
      store: new InMemoryBackendStore(),
      jwtSecret: 'test-secret-32-chars-minimum-len',
      wsUrl: 'ws://localhost:4001',
      groqApiKey: 'gsk_test_mock_key',
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/complete',
      payload: { filePath: 'src/main.py', languageId: 'python', prefix: 'print(' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ suggestion: 'greet(Peer(name="Ada", color="#38bdf8")))' });

    fetchSpy.mockRestore();
    await app.close();
  });
});
