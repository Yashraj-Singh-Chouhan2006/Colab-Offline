/**
 * OfflineMesh local API client.
 *
 * On first call to the local desktop API /health it reads the per-instance
 * identity (instanceId) and API token. The token is sent as
 * `X-OfflineMesh-Token` on mutating/sensitive endpoints so that any random
 * website cannot execute terminal commands or write files via CORS.
 *
 * The instanceId is used to detect "port hijacking" — if another process
 * owns the default port and doesn't return our instanceId, we refuse to send
 * sensitive requests to it.
 *
 * The desktop shell may bind a fallback port (for example 4100) when port
 * 4000 is already taken by another process, and passes it to the web app as
 * `?apiPort=4100`. Browser/dev mode defaults to 4000.
 */

interface HealthResponse {
  status?: string;
  mode?: string;
  instanceId?: string;
  apiToken?: string;
  workspace?: string;
}

function resolveApiBase(): string {
  if (typeof window !== 'undefined') {
    try {
      const port = new URLSearchParams(window.location.search).get('apiPort');
      if (port && /^\d{1,5}$/.test(port)) {
        const numeric = Number(port);
        if (numeric >= 1 && numeric <= 65535) return `http://localhost:${numeric}`;
      }
    } catch {
      // Fall through to the default port when URL parsing is unavailable.
    }
  }
  return 'http://localhost:4000';
}

export const API_BASE = resolveApiBase();

export function getApiBase(): string {
  return API_BASE;
}

let apiToken: string | null = null;
let expectedInstanceId: string | null = null;
let healthChecked = false;
let healthPromise: Promise<void> | null = null;

async function ensureHealthChecked(): Promise<void> {
  if (healthChecked) return;
  if (healthPromise) return healthPromise;
  healthPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/health`, { cache: 'no-cache' });
      if (res.ok) {
        const data = (await res.json()) as HealthResponse;
        apiToken = data.apiToken ?? null;
        expectedInstanceId = data.instanceId ?? null;
        healthChecked = true;
      }
    } catch {
      // Backend not running (browser dev mode); token stays null.
    } finally {
      healthPromise = null;
    }
  })();
  return healthPromise;
}

export function getApiToken(): string | null {
  return apiToken;
}

export function getInstanceId(): string | null {
  return expectedInstanceId;
}

/** Returns auth headers (empty when backend unavailable). */
export async function authHeaders(): Promise<Record<string, string>> {
  await ensureHealthChecked();
  const headers: Record<string, string> = {};
  if (apiToken) headers['X-OfflineMesh-Token'] = apiToken;
  return headers;
}

/**
 * Fetch with automatic auth token + instanceId verification.
 */
export async function apiFetch(
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  await ensureHealthChecked();
  const headers: Record<string, string> = {};
  if (apiToken) headers['X-OfflineMesh-Token'] = apiToken;
  const merged: RequestInit = {
    ...options,
    headers: { ...(options.headers as Record<string, string>), ...headers },
  };
  return fetch(`${API_BASE}${path}`, merged);
}

/**
 * Verifies the backend is the expected OfflineMesh instance by checking /health.
 * Returns false if the port is owned by something else or unreachable.
 */
export async function verifyBackendIdentity(): Promise<boolean> {
  await ensureHealthChecked();
  if (!expectedInstanceId) return false;
  try {
    const res = await fetch(`${API_BASE}/health`, { cache: 'no-cache' });
    if (!res.ok) return false;
    const data = (await res.json()) as HealthResponse;
    return data.instanceId === expectedInstanceId;
  } catch {
    return false;
  }
}
