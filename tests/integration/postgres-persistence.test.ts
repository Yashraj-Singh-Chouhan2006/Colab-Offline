import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { buildApiApp } from '../../apps/api/src/app';
import { PostgresBackendStore } from '../../apps/api/src/store/postgres';
import { createSyncServer } from '../../apps/sync-server/src/server';

const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = 'pg-integration-test-secret-32-chars!!';

describe.skipIf(!DATABASE_URL)('Real PostgreSQL Integration Suite (Task 3)', () => {
  let pool: Pool;
  let store: PostgresBackendStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    const migrationsDir = path.resolve(process.cwd(), 'infrastructure/database/migrations');
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await pool.query(sql);
    }
    store = new PostgresBackendStore(DATABASE_URL!);
  });

  afterAll(async () => {
    await store?.close();
    await pool?.end();
  });

  it('runs auth, project/file CRUD, binary Yjs persistence, server restart, and checkpoint restore against PostgreSQL', async () => {
    const app = await buildApiApp({
      store,
      jwtSecret: JWT_SECRET,
      wsUrl: 'ws://localhost:4001',
    });

    const uniqueEmail = `pg-${Date.now()}@example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: uniqueEmail, password: 'password123', displayName: 'PG User' },
    });
    expect(reg.statusCode).toBe(201);
    const { accessToken } = reg.json();

    const ws = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/workspaces',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { name: 'PG Workspace' },
      })
    ).json();

    const project = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { workspaceId: ws.workspaceId, name: 'PG Project' },
      })
    ).json();

    const file = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.projectId}/files`,
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { operationId: `pg-op-${Date.now()}`, path: 'src/pg.ts' },
      })
    ).json();
    expect(file.languageId).toBe('typescript');

    // Persist binary Yjs state in PostgreSQL
    const docName = `tenant/default/projects/${project.projectId}/files/${file.fileId}`;
    const ydoc = new Y.Doc();
    ydoc.getText('content').insert(0, 'export const pgDurable = true;');
    await store.saveDocumentState(docName, Y.encodeStateAsUpdate(ydoc));

    // Checkpoint & restore
    const ckpt = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.projectId}/checkpoints`,
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { docName, reason: 'pg-baseline' },
      })
    ).json();

    await store.saveDocumentState(docName, Y.encodeStateAsUpdate(new Y.Doc()));
    const restoreRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/checkpoints/${ckpt.checkpointId}/restore`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(restoreRes.statusCode).toBe(200);

    // Simulate sync-server restart loading from PostgreSQL
    const { server } = createSyncServer({
      port: 0,
      jwtSecret: JWT_SECRET,
      store: {
        loadBinaryState: async (name) => (await store.getDocumentState(name))?.binaryState ?? null,
        saveBinaryState: async (name, bin) => store.saveDocumentState(name, bin),
        authorizeRoom: async () => ({ allowed: true, role: 'owner' }),
        healthCheck: () => store.healthCheck(),
      },
    });
    const reloaded = new Y.Doc();
    await server.configuration.onLoadDocument!({ documentName: docName, document: reloaded } as never);
    expect(reloaded.getText('content').toString()).toBe('export const pgDurable = true;');

    await app.close();
  });
});
