import crypto from 'node:crypto';
import { Pool } from 'pg';
import { WorkspaceRole } from '@offlinemesh/contracts';
import { SyncPersistenceStore, createSyncServer } from './server.js';

function parseRoomDocumentName(docName: string): { projectId: string } | null {
  // Matches: tenant/{tenantId}/projects/{projectId}/manifest or .../files/{fileId}
  const match = /^tenant\/[^/]+\/projects\/([^/]+)\/(manifest|files\/[^/]+)$/.exec(docName);
  if (!match) return null;
  return { projectId: match[1] };
}

class PostgresSyncStore implements SyncPersistenceStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 20 });
  }

  async loadBinaryState(docName: string): Promise<Uint8Array | null> {
    const res = await this.pool.query<{ binary_state: Buffer }>(
      `SELECT binary_state FROM yjs_document_state WHERE doc_name = $1`,
      [docName],
    );
    const row = res.rows[0];
    return row ? new Uint8Array(row.binary_state) : null;
  }

  async saveBinaryState(
    docName: string,
    binaryState: Uint8Array,
  ): Promise<{ stateHash: string; updatedAt: string }> {
    const stateHash = crypto.createHash('sha256').update(binaryState).digest('hex');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<{ updated_at: Date }>(
        `INSERT INTO yjs_document_state (doc_name, binary_state, state_hash, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (doc_name) DO UPDATE
         SET binary_state = EXCLUDED.binary_state, state_hash = EXCLUDED.state_hash, updated_at = NOW()
         RETURNING updated_at`,
        [docName, Buffer.from(binaryState), stateHash],
      );
      await client.query('COMMIT');
      return { stateHash, updatedAt: res.rows[0].updated_at.toISOString() };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async authorizeRoom(params: {
    userId: string;
    documentName: string;
    tokenVersion?: number;
  }): Promise<{ allowed: boolean; role: WorkspaceRole | null }> {
    const parsed = parseRoomDocumentName(params.documentName);
    if (!parsed) return { allowed: false, role: null };

    const userRes = await this.pool.query<{ token_version: number; status: string }>(
      `SELECT token_version, status FROM users WHERE user_id = $1`,
      [params.userId],
    );
    const user = userRes.rows[0];
    if (!user || user.status !== 'active') return { allowed: false, role: null };
    if (params.tokenVersion !== undefined && user.token_version !== params.tokenVersion) {
      return { allowed: false, role: null };
    }

    const roleRes = await this.pool.query<{ role: WorkspaceRole }>(
      `SELECT COALESCE(pm.permission, wm.role) AS role
       FROM projects p
       LEFT JOIN project_members pm ON p.project_id = pm.project_id AND pm.user_id = $2
       LEFT JOIN workspace_members wm ON p.workspace_id = wm.workspace_id AND wm.user_id = $2 AND wm.status = 'active'
       WHERE p.project_id = $1 AND COALESCE(pm.permission, wm.role) IS NOT NULL`,
      [parsed.projectId, params.userId],
    );
    const role = roleRes.rows[0]?.role ?? null;
    return { allowed: role !== null, role };
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }
}

class MemorySyncStore implements SyncPersistenceStore {
  private readonly docs = new Map<string, Uint8Array>();

  async loadBinaryState(docName: string): Promise<Uint8Array | null> {
    return this.docs.get(docName) ?? null;
  }

  async saveBinaryState(docName: string, binaryState: Uint8Array) {
    const stateHash = crypto.createHash('sha256').update(binaryState).digest('hex');
    this.docs.set(docName, new Uint8Array(binaryState));
    return { stateHash, updatedAt: new Date().toISOString() };
  }

  async authorizeRoom(): Promise<{ allowed: boolean; role: WorkspaceRole | null }> {
    return { allowed: true, role: 'editor' };
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }
}

const port = Number(process.env.SYNC_PORT ?? 4001);
const jwtSecret = process.env.JWT_SECRET ?? 'dev-only-insecure-secret-change-in-prod';
const databaseUrl = process.env.DATABASE_URL;
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim())
  : process.env.NODE_ENV === 'production'
    ? ['http://localhost:5173', 'http://127.0.0.1:5173']
    : [];

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET must be set in production');
}

const store = databaseUrl ? new PostgresSyncStore(databaseUrl) : new MemorySyncStore();
const { server } = createSyncServer({
  port,
  jwtSecret,
  store,
  allowedOrigins,
  allowUnauthenticatedDev: process.env.NODE_ENV !== 'production',
});

server.listen().then(() => {
  console.log(`[sync-server] Hocuspocus listening on ws://0.0.0.0:${port}`);
});
