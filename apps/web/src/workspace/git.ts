/** Client for the local desktop / API server Git endpoints. */

import { apiFetch, getApiBase } from '../lib/api-client';

export interface GitFileStatus {
  path: string;
  index: string;
  worktree: string;
  status: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch: string | null;
  files: GitFileStatus[];
  raw: string;
  root?: string;
}

export interface GitRunResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function getGitApiBase(): string {
  return getApiBase();
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!response.ok) {
    throw new Error(payload?.error ?? `Git backend returned ${response.status}`);
  }
  return payload as T;
}

export async function fetchGitStatus(): Promise<GitStatus | null> {
  try {
    return await postJson<GitStatus>('/api/v1/git/status', {});
  } catch {
    return null;
  }
}

export async function runGit(args: string[]): Promise<GitRunResult> {
  try {
    return await postJson<GitRunResult>('/api/v1/git/run', { args });
  } catch (error) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

export function gitStatusLabel(file: GitFileStatus): string {
  const code = `${file.index}${file.worktree}`;
  if (code.includes('?')) return 'U';
  if (code.includes('A')) return 'A';
  if (code.includes('D')) return 'D';
  if (code.includes('R')) return 'R';
  if (code.includes('M')) return 'M';
  return file.status || 'M';
}
