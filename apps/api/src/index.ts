import fs from 'node:fs';
import path from 'node:path';
import { buildApiApp } from './app.js';
import { InMemoryBackendStore } from './store/memory.js';
import { PostgresBackendStore } from './store/postgres.js';

// Load root .env when running via pnpm dev (apps/api cwd)
for (const candidate of [path.resolve(process.cwd(), '../../.env'), path.resolve(process.cwd(), '.env')]) {
  if (fs.existsSync(candidate) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(candidate);
    break;
  }
}

const port = Number(process.env.API_PORT ?? 4000);
const jwtSecret = process.env.JWT_SECRET ?? 'dev-only-insecure-secret-change-in-prod';
const wsUrl = process.env.VITE_SYNC_WS_URL ?? 'ws://localhost:4001';
const databaseUrl = process.env.DATABASE_URL;
const corsOrigin: boolean | string[] = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim())
  : process.env.NODE_ENV === 'production'
    ? ['http://localhost:5173', 'http://127.0.0.1:5173', 'https://offlinemesh.local']
    : true;

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET must be set in production');
}

const store = databaseUrl
  ? new PostgresBackendStore(databaseUrl)
  : new InMemoryBackendStore();

const app = await buildApiApp({
  store,
  jwtSecret,
  wsUrl,
  corsOrigin,
  logger: true,
});

app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
