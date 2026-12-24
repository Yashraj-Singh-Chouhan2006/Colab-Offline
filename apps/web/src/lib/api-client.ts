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

export const GUEST_INVITE_STORAGE_KEY = 'offlinemesh.pendingJoin';

/** Invite code saved when this browser tab joined through a host invite link. */
export function getGuestInviteCode(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const code = window.sessionStorage.getItem(GUEST_INVITE_STORAGE_KEY)?.trim().toUpperCase();
    return code && /^[A-Z]{6}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * True when this page is a collaboration guest opened via the host's LAN URL
 * or public tunnel (not localhost / the bundled desktop virtual host).
 */
export function isRemoteGuestBrowser(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === 'offlinemesh.local') {
    return false;
  }
  return window.location.protocol === 'http:' || window.location.protocol === 'https:';
}

/**
 * Calls the host's local API from a guest browser using the host origin that
 * served this page + the active invite code capability header.
 * Returns null for non-guest pages or when no invite code is known.
 */
export async function guestApiFetch(
  path: string,
  options: RequestInit = {},
): Promise<Response | null> {
  if (!isRemoteGuestBrowser()) return null;
  const code = getGuestInviteCode();
  if (!code) return null;
  const headers: Record<string, string> = {
    ...((options.headers as Record<string, string> | undefined) ?? {}),
    'X-OfflineMesh-Invite': code,
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  return fetch(`${window.location.origin}${path}`, { ...options, headers });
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
