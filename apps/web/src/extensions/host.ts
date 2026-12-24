/**
 * OfflineMesh in-app extension host.
 *
 * This is a lightweight browser-side runtime for VS Code extensions:
 *  - loads the real JS bundle from the cached VSIX (CJS module loader)
 *  - provides a practical `vscode` API shim (commands, completion providers,
 *    document formatting providers, configuration, status/output channels,
 *    workspace.fs via the desktop API, EventEmitter/Disposable, Uri/Range/Position)
 *  - activates extensions automatically after install (and on startup)
 *  - exposes registered commands to the Command Palette, completion providers
 *    to IntelliSense and formatting providers to Format Document.
 *
 * Node built-ins and VS Code APIs beyond the shim are not available; such
 * extensions fail gracefully with an error status instead of breaking the IDE.
 */

import {
  InstalledRemoteExtension,
  getInstalledRemoteExtensions,
  isExtensionEnabled,
  subscribeExtensions,
} from './marketplace';
import { getCachedVsix } from './vsix-cache';
import { openVsixArchive } from './vsix';
import { apiFetch } from '../lib/api-client';

export interface ExtensionRuntimeStatus {
  extensionId: string;
  state: 'inactive' | 'activating' | 'active' | 'error';
  message?: string;
  activatedAt?: number;
  commandCount?: number;
  providerCount?: number;
}

export interface ExtensionHostCommand {
  id: string;
  title: string;
  category?: string;
  extensionId: string;
}

export interface HostDocumentInfo {
  text: string;
  path: string;
  languageId: string;
  line: number;
  character: number;
}

export interface ExtensionHostBridge {
  log: (source: string, message: string) => void;
  getActiveDocument?: () => HostDocumentInfo | null;
  showInput?: (options: {
    title?: string;
    prompt?: string;
    value?: string;
    password?: boolean;
  }) => Promise<string | undefined>;
  showQuickPick?: (
    items: Array<{ label: string; description?: string; detail?: string }>,
    options?: { title?: string; placeHolder?: string },
  ) => Promise<string | undefined>;
  applyEdits?: (edits: Array<{ from: number; to: number; insert: string }>) => boolean;
  openFile?: (path: string) => void;
}

export interface ExtensionCompletionItem {
  label: string;
  detail?: string;
  documentation?: string;
  insertText: string;
  type: string;
  boost?: number;
}

export interface ExtensionFormatEdit {
  from: number;
  to: number;
  insert: string;
}

interface ActiveExtension {
  record: InstalledRemoteExtension;
  disposables: Array<{ dispose: () => void }>;
  completionProviders: Array<{ selector: unknown; provider: Record<string, unknown> }>;
  formatProviders: Array<{ selector: unknown; provider: Record<string, unknown> }>;
  hoverProviders: Array<{ selector: unknown; provider: Record<string, unknown> }>;
  moduleExports: Record<string, unknown>;
  descriptor?: Record<string, unknown>;
  deactivate?: () => unknown;
  emitters: {
    activeEditor: ShimEventEmitter<unknown>;
    changeDocument: ShimEventEmitter<unknown>;
    saveDocument: ShimEventEmitter<unknown>;
    openDocument: ShimEventEmitter<unknown>;
    changeConfiguration: ShimEventEmitter<unknown>;
  };
}

type DisposableLike = { dispose: () => void };

let bridge: ExtensionHostBridge = {
  log: () => undefined,
};

export function setExtensionHostBridge(next: ExtensionHostBridge): void {
  bridge = next;
}

const hostListeners = new Set<() => void>();
const statuses = new Map<string, ExtensionRuntimeStatus>();
const activeExtensions = new Map<string, ActiveExtension>();
const commandRegistry = new Map<string, { extensionId: string; handler: (...args: unknown[]) => unknown }>();
const globalCommands = new Map<string, { extensionId: string; handler: (...args: unknown[]) => unknown }>();

let initDone = false;
let syncing = false;
let syncQueued = false;
const attemptedInstalledAt = new Map<string, number>();

function notifyHost(): void {
  hostListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  });
}

export function subscribeExtensionHost(listener: () => void): () => void {
  hostListeners.add(listener);
  return () => hostListeners.delete(listener);
}

export function getRuntimeStatus(extensionId: string): ExtensionRuntimeStatus {
  return statuses.get(extensionId) ?? { extensionId, state: 'inactive' };
}

export function getAllRuntimeStatuses(): Record<string, ExtensionRuntimeStatus> {
  const result: Record<string, ExtensionRuntimeStatus> = {};
  statuses.forEach((status, id) => {
    result[id] = status;
  });
  return result;
}

export function getExtensionHostCommands(): ExtensionHostCommand[] {
  const result: ExtensionHostCommand[] = [];
  for (const [id, entry] of commandRegistry.entries()) {
    const record = activeExtensions.get(entry.extensionId)?.record;
    const contribution = record?.commands?.find((item) => item.command === id);
    result.push({
      id,
      title: contribution?.title ?? id,
      category: contribution?.category,
      extensionId: entry.extensionId,
    });
  }
  return result;
}

export async function executeExtensionCommand(id: string, ...args: unknown[]): Promise<unknown> {
  const entry = commandRegistry.get(id);
  if (!entry) throw new Error(`Command '${id}' is not registered by any active extension.`);
  return await entry.handler(...args);
}

export function initExtensionHost(): void {
  if (initDone) return;
  initDone = true;
  subscribeExtensions(() => {
    void syncExtensions();
  });
  void syncExtensions();
}

async function syncExtensions(): Promise<void> {
  if (syncing) {
    syncQueued = true;
    return;
  }
  syncing = true;
  try {
    const installed = getInstalledRemoteExtensions();
    const liveIds = new Set(installed.map((record) => record.id));
    for (const id of Array.from(activeExtensions.keys())) {
      if (!liveIds.has(id)) deactivateExtension(id);
    }
    for (const id of Array.from(statuses.keys())) {
      if (!liveIds.has(id)) {
        statuses.delete(id);
        attemptedInstalledAt.delete(id);
      }
    }
    for (const record of installed) {
      if (!isExtensionEnabled(record.id)) {
        if (activeExtensions.has(record.id)) deactivateExtension(record.id);
        attemptedInstalledAt.delete(record.id);
        continue;
      }
      if (!record.hasRuntime || !record.main) continue;
      const active = activeExtensions.get(record.id);
      if (active) {
        if (active.record.version === record.version && active.record.installedAt === record.installedAt) {
          continue;
        }
        // Newly updated extension: deactivate the old JS module before reactivating.
        deactivateExtension(record.id);
      }
      const status = statuses.get(record.id);
      if (status && status.state === 'activating') continue;
      if (attemptedInstalledAt.get(record.id) === record.installedAt) continue;
      attemptedInstalledAt.set(record.id, record.installedAt);
      void activateExtension(record);
    }
    notifyHost();
  } finally {
    syncing = false;
    if (syncQueued) {
      syncQueued = false;
      void syncExtensions();
    }
  }
}

export async function retryExtensionActivation(extensionId: string): Promise<void> {
  const record = getInstalledRemoteExtensions().find((item) => item.id === extensionId);
  if (!record || !isExtensionEnabled(extensionId)) return;
  attemptedInstalledAt.delete(extensionId);
  await activateExtension(record);
}

function deactivateExtension(extensionId: string): void {
  const active = activeExtensions.get(extensionId);
  if (!active) return;
  try {
    if (active.deactivate) void active.deactivate();
  } catch {
    // Ignore deactivate errors.
  }
  for (const disposable of active.disposables) {
    try {
      disposable.dispose();
    } catch {
      // Ignore dispose errors.
    }
  }
  for (const [id, entry] of Array.from(commandRegistry.entries())) {
    if (entry.extensionId === extensionId) commandRegistry.delete(id);
  }
  activeExtensions.delete(extensionId);
  statuses.set(extensionId, { extensionId, state: 'inactive' });
  notifyHost();
}

async function activateExtension(record: InstalledRemoteExtension): Promise<void> {
  const id = record.id;
  statuses.set(id, { extensionId: id, state: 'activating' });
  notifyHost();

  const emitters = {
    activeEditor: new ShimEventEmitter<unknown>(),
    changeDocument: new ShimEventEmitter<unknown>(),
    saveDocument: new ShimEventEmitter<unknown>(),
    openDocument: new ShimEventEmitter<unknown>(),
    changeConfiguration: new ShimEventEmitter<unknown>(),
  };
  const active: ActiveExtension = {
    record,
    disposables: [],
    completionProviders: [],
    formatProviders: [],
    hoverProviders: [],
    moduleExports: {},
    emitters,
  };

  try {
    const cached = await getCachedVsix(id);
    if (!cached) {
      throw new Error(
        'VSIX is not in the local cache — reinstalling while online is required to execute its runtime code.',
      );
    }
    const files = await loadRuntimeFiles(cached.buffer);
    const main = record.main ?? '';
    const entryCandidate = normalizePath('/' + main.replace(/^\.?\//, ''));
    const entryPath = resolveModuleTarget(entryCandidate, files);
    if (!entryPath) {
      throw new Error(`Extension entry point "${main}" was not found inside the VSIX.`);
    }

    const workspaceFiles = await fetchWorkspaceSnapshot();
    const vscodeApi = createVscodeApi(record, active);
    const exports = loadCommonJsModule(entryPath, files, vscodeApi, record, active, workspaceFiles);
    active.moduleExports = exports as Record<string, unknown>;

    const activateFn =
      typeof (exports as { activate?: unknown }).activate === 'function'
        ? (exports as { activate: (context: unknown) => unknown }).activate.bind(exports)
        : typeof (exports as { default?: { activate?: unknown } }).default?.activate === 'function'
          ? (exports as { default: { activate: (context: unknown) => unknown } }).default.activate.bind(
              (exports as { default: unknown }).default,
            )
          : null;
    active.deactivate =
      typeof (exports as { deactivate?: unknown }).deactivate === 'function'
        ? ((exports as { deactivate: () => unknown }).deactivate.bind(exports) as () => unknown)
        : typeof (exports as { default?: { deactivate?: unknown } }).default?.deactivate === 'function'
          ? ((exports as { default: { deactivate: () => unknown } }).default.deactivate.bind(
              (exports as { default: unknown }).default,
            ) as () => unknown)
          : undefined;

    const context = createExtensionContext(record);
    if (activateFn) {
      await Promise.race([
        Promise.resolve(activateFn(context)),
        new Promise((_, reject) =>
          window.setTimeout(() => reject(new Error('Extension activation timed out after 10s.')), 10_000),
        ),
      ]);
    }

    activeExtensions.set(id, active);
    statuses.set(id, {
      extensionId: id,
      state: 'active',
      activatedAt: Date.now(),
      commandCount: active.disposables.length,
      message: activateFn ? 'Runtime active' : 'Loaded (no activate export)',
    });
    bridge.log(
      'Extensions',
      `Extension host activated ${record.displayName} v${record.version} (${active.completionProviders.length} completion provider(s), ${active.formatProviders.length} formatter(s)).`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    statuses.set(id, {
      extensionId: id,
      state: 'error',
      message,
    });
    bridge.log('Extensions', `Runtime error in ${record.displayName}: ${message}`);
  }
  notifyHost();
}

const MAX_RUNTIME_FILES = 8000;
const MAX_RUNTIME_BYTES = 180 * 1024 * 1024;

/** Loads the current workspace files into memory for the fs shim. */
async function fetchWorkspaceSnapshot(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const res = await apiFetch('/api/v1/workspace/files');
    if (!res.ok) return map;
    const data = (await res.json()) as {
      files?: Array<{ path: string; content: string }>;
    };
    for (const file of data.files ?? []) {
      if (typeof file.path === 'string' && typeof file.content === 'string') {
        map.set(normalizePath('/' + file.path.replace(/\\/g, '/')), file.content);
      }
    }
  } catch {
    // Offline / browser dev mode: fall back to an empty virtual workspace fs.
  }
  return map;
}

function workspaceKeyFromPath(input: string): string {
  let p = String(input ?? '').replace(/\\/g, '/');
  p = p.replace(/^file:\/\//i, '');
  p = p.replace(/^[A-Za-z]:\//, '/');
  p = normalizePath(p.startsWith('/') ? p : '/' + p);
  if (p === '/OfflineMesh' || p === '/OfflineMesh/') return '/';
  if (p.startsWith('/OfflineMesh/')) p = p.slice('/OfflineMesh'.length);
  return normalizePath(p);
}

function makeReadBuffer(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  (bytes as unknown as { toString: (enc?: string) => string }).toString = () => text;
  return bytes;
}

async function loadRuntimeFiles(buffer: ArrayBuffer): Promise<Map<string, string>> {
  const archive = openVsixArchive(buffer);
  const files = new Map<string, string>();
  let totalChars = 0;
  let count = 0;
  for (const name of archive.list()) {
    if (!name.startsWith('extension/')) continue;
    const lower = name.toLowerCase();
    if (!/\.(js|cjs|json)$/.test(lower) && !lower.endsWith('.mjs')) continue;
    if (count >= MAX_RUNTIME_FILES) break;
    let text: string | null;
    try {
      text = await archive.readText(name);
    } catch {
      continue;
    }
    if (text == null) continue;
    totalChars += text.length;
    if (totalChars > MAX_RUNTIME_BYTES) {
      throw new Error('Extension runtime bundle exceeds the 180 MB in-browser limit.');
    }
    files.set(normalizePath('/' + name.slice('extension'.length)), text);
    count += 1;
  }
  return files;
}

// ---------------------------------------------------------------------------
// Module loader + Node builtin shims
// ---------------------------------------------------------------------------

function normalizePath(input: string): string {
  const parts: string[] = [];
  for (const segment of input.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return '/' + parts.join('/');
}

function dirnamePath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

function resolveModuleTarget(base: string, files: Map<string, string>): string | null {
  const candidates = [
    base,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.mjs`,
    `${base}.json`,
    `${base}/index.js`,
    `${base}/index.cjs`,
    `${base}/index.mjs`,
  ];
  for (const candidate of candidates) {
    const normalized = normalizePath(candidate);
    if (files.has(normalized)) return normalized;
  }
  return null;
}

function resolveRequest(fromPath: string, spec: string, files: Map<string, string>): string | null {
  if (spec.startsWith('.')) {
    return resolveModuleTarget(normalizePath(`${dirnamePath(fromPath)}/${spec}`), files);
  }
  let dir = dirnamePath(fromPath);
  for (;;) {
    const candidate = resolveModuleTarget(normalizePath(`${dir}/node_modules/${spec}`), files);
    if (candidate) return candidate;
    if (dir === '/') break;
    dir = dirnamePath(dir);
  }
  return null;
}

function createPathShim(): Record<string, unknown> {
  const join = (...parts: string[]): string => normalizePath(parts.join('/'));
  const parse = (p: string): Record<string, string> => {
    const normalized = p.replace(/\\/g, '/');
    const base = normalized.slice(normalized.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    const dir = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
    return {
      root: normalized.startsWith('/') ? '/' : '',
      dir,
      base,
      ext: dot > 0 ? base.slice(dot) : '',
      name: dot > 0 ? base.slice(0, dot) : base,
    };
  };
  return {
    sep: '/',
    delimiter: ':',
    join,
    resolve: (...parts: string[]) => normalizePath(parts.join('/')),
    normalize: (p: string) => normalizePath(p),
    dirname: (p: string) => dirnamePath(p.replace(/\\/g, '/')) || '.',
    basename: (p: string, ext?: string) => {
      const base = p.replace(/\\/g, '/').split('/').pop() ?? p;
      return ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
    },
    extname: (p: string) => parse(p).ext,
    relative: (from: string, to: string) => {
      const a = normalizePath(from).split('/').filter(Boolean);
      const b = normalizePath(to).split('/').filter(Boolean);
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
      return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
    },
    isAbsolute: (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p),
    parse,
    format: (obj: { dir?: string; base?: string; name?: string; ext?: string }) =>
      obj.dir ? `${obj.dir}/${obj.base ?? `${obj.name ?? ''}${obj.ext ?? ''}`}` : obj.base ?? `${obj.name ?? ''}${obj.ext ?? ''}`,
    posix: null as unknown,
  };
}

function createNodeEventEmitter(): unknown {
  class NodeEmitter {
    private _listeners = new Map<string | symbol, Array<(...args: unknown[]) => void>>();
    on(event: string | symbol, listener: (...args: unknown[]) => void): this {
      const list = this._listeners.get(event) ?? [];
      list.push(listener);
      this._listeners.set(event, list);
      return this;
    }
    addListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
      return this.on(event, listener);
    }
    once(event: string | symbol, listener: (...args: unknown[]) => void): this {
      const wrapper = (...args: unknown[]): void => {
        this.removeListener(event, wrapper);
        listener(...args);
      };
      return this.on(event, wrapper);
    }
    off(event: string | symbol, listener: (...args: unknown[]) => void): this {
      return this.removeListener(event, listener);
    }
    removeListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
      const list = this._listeners.get(event);
      if (list) this._listeners.set(event, list.filter((item) => item !== listener));
      return this;
    }
    removeAllListeners(event?: string | symbol): this {
      if (event === undefined) this._listeners.clear();
      else this._listeners.delete(event);
      return this;
    }
    emit(event: string | symbol, ...args: unknown[]): boolean {
      const list = this._listeners.get(event);
      if (!list || list.length === 0) return false;
      for (const listener of [...list]) {
        try {
          listener(...args);
        } catch (err) {
          console.error('[extension host] event listener error', err);
        }
      }
      return true;
    }
    listenerCount(event: string | symbol): number {
      return this._listeners.get(event)?.length ?? 0;
    }
    listeners(event: string | symbol): Array<(...args: unknown[]) => void> {
      return [...(this._listeners.get(event) ?? [])];
    }
    setMaxListeners(): this {
      return this;
    }
  }
  return NodeEmitter;
}

function createBufferShim(): Record<string, unknown> {
  const make = (input: number | ArrayLike<number>): Uint8Array => {
    const bytes = typeof input === 'number' ? new Uint8Array(input) : new Uint8Array(input);
    (bytes as unknown as { toString: () => string }).toString = () => new TextDecoder().decode(bytes);
    return bytes;
  };
  const ShimBuffer = Object.assign(
    function ShimBuffer(size: number): Uint8Array {
      return make(size);
    },
    {
      from(value: string | ArrayLike<number>, _encoding?: string): Uint8Array {
        return typeof value === 'string' ? make(new TextEncoder().encode(value)) : make(value);
      },
      alloc(size: number): Uint8Array {
        return make(size);
      },
      isBuffer(value: unknown): boolean {
        return value instanceof Uint8Array;
      },
      concat(list: Uint8Array[]): Uint8Array {
        const total = list.reduce((sum, item) => sum + item.length, 0);
        const out = make(total);
        let offset = 0;
        for (const item of list) {
          out.set(item, offset);
          offset += item.length;
        }
        return out;
      },
      byteLength(value: string): number {
        return new TextEncoder().encode(value).length;
      },
    },
  );
  return {
    Buffer: ShimBuffer,
    default: { Buffer: ShimBuffer },
    SlowBuffer: ShimBuffer,
    kMaxLength: 2147483647,
  };
}

function createFsShim(workspaceFiles: Map<string, string>): Record<string, unknown> {
  // In-memory view of the open workspace. Sync reads work immediately; writes
  // are also queued to the desktop workspace API so disk stays in sync.
  const files = new Map<string, string>(workspaceFiles);
  const enoent = (key: string): Error => {
    const err = new Error(`ENOENT: no such file or directory, open '${key}'`) as Error & { code?: string };
    err.code = 'ENOENT';
    return err;
  };
  const isDir = (key: string): boolean => {
    if (key === '/') return true;
    const prefix = key.endsWith('/') ? key : `${key}/`;
    for (const fileKey of files.keys()) {
      if (fileKey.startsWith(prefix)) return true;
    }
    return false;
  };
  const readFile = (p: unknown, encoding?: unknown): unknown => {
    const key = workspaceKeyFromPath(String(p));
    if (!files.has(key)) throw enoent(key);
    const text = files.get(key)!;
    const enc =
      typeof encoding === 'string'
        ? encoding
        : encoding && typeof encoding === 'object' && typeof (encoding as { encoding?: unknown }).encoding === 'string'
          ? String((encoding as { encoding: string }).encoding)
          : undefined;
    return enc ? text : makeReadBuffer(text);
  };
  const writeFile = (p: unknown, data: unknown): void => {
    const key = workspaceKeyFromPath(String(p));
    const text =
      typeof data === 'string'
        ? data
        : new TextDecoder().decode(data as ArrayBufferView | ArrayBuffer);
    files.set(key, text);
    void apiFetch('/api/v1/workspace/file/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: key.replace(/^\/+/, ''), content: text }),
    }).catch(() => undefined);
  };
  const statFor = (key: string): Record<string, unknown> => {
    if (files.has(key)) {
      const size = files.get(key)!.length;
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        size,
        mtimeMs: Date.now(),
        ctimeMs: Date.now(),
        birthtimeMs: Date.now(),
        mode: 0o100644,
        mtime: new Date(),
        ctime: new Date(),
      };
    }
    if (isDir(key)) {
      return {
        isFile: () => false,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        size: 0,
        mtimeMs: Date.now(),
        ctimeMs: Date.now(),
        birthtimeMs: Date.now(),
        mode: 0o040755,
        mtime: new Date(),
        ctime: new Date(),
      };
    }
    throw enoent(key);
  };
  const readdir = (p: unknown): string[] => {
    const key = workspaceKeyFromPath(String(p));
    const prefix = key === '/' ? '/' : `${key}/`;
    const out = new Set<string>();
    for (const fileKey of files.keys()) {
      if (!fileKey.startsWith(prefix)) continue;
      const rest = fileKey.slice(prefix.length);
      if (!rest) continue;
      out.add(rest.split('/')[0]!);
    }
    return Array.from(out);
  };
  const exists = (p: unknown): boolean => {
    const key = workspaceKeyFromPath(String(p));
    return files.has(key) || isDir(key);
  };
  const removeFile = (p: unknown): void => {
    const key = workspaceKeyFromPath(String(p));
    files.delete(key);
    void apiFetch('/api/v1/workspace/file/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: key.replace(/^\/+/, '') }),
    }).catch(() => undefined);
  };
  const renameFile = (from: unknown, to: unknown): void => {
    const fromKey = workspaceKeyFromPath(String(from));
    const toKey = workspaceKeyFromPath(String(to));
    const text = files.get(fromKey);
    if (text === undefined) throw enoent(fromKey);
    files.set(toKey, text);
    files.delete(fromKey);
    void apiFetch('/api/v1/workspace/file/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oldPath: fromKey.replace(/^\/+/, ''),
        newPath: toKey.replace(/^\/+/, ''),
      }),
    }).catch(() => undefined);
  };
  const fsPromises = {
    readFile: async (p: unknown, enc?: unknown) => readFile(p, enc),
    writeFile: async (p: unknown, data: unknown) => writeFile(p, data),
    stat: async (p: unknown) => statFor(workspaceKeyFromPath(String(p))),
    lstat: async (p: unknown) => statFor(workspaceKeyFromPath(String(p))),
    readdir: async (p: unknown) => readdir(p),
    access: async (p: unknown) => {
      if (!exists(p)) throw enoent(workspaceKeyFromPath(String(p)));
    },
    mkdir: async (p: unknown) => {
      void p;
    },
    realpath: async (p: unknown) => String(p),
    unlink: async (p: unknown) => removeFile(p),
    rename: async (from: unknown, to: unknown) => renameFile(from, to),
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
  };
  return {
    existsSync: exists,
    readFileSync: (p: unknown, enc?: unknown) => readFile(p, enc),
    writeFileSync: writeFile,
    appendFileSync: (p: unknown, data: unknown) => {
      const key = workspaceKeyFromPath(String(p));
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBufferView);
      writeFile(p, (files.get(key) ?? '') + text);
    },
    statSync: (p: unknown) => statFor(workspaceKeyFromPath(String(p))),
    lstatSync: (p: unknown) => statFor(workspaceKeyFromPath(String(p))),
    mkdirSync: () => undefined,
    readdirSync: readdir,
    realpathSync: (p: unknown) => String(p),
    unlinkSync: removeFile,
    renameSync: renameFile,
    exists: (p: unknown, cb?: (exists: boolean) => void) => {
      const result = exists(p);
      if (cb) cb(result);
    },
    readFile: (p: unknown, optsOrCb: unknown, maybeCb?: unknown) => {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      try {
        const result = readFile(p, typeof optsOrCb === 'function' ? undefined : optsOrCb);
        if (typeof cb === 'function') (cb as (...args: unknown[]) => void)(null, result);
      } catch (err) {
        if (typeof cb === 'function') (cb as (...args: unknown[]) => void)(err);
      }
    },
    writeFile: (p: unknown, data: unknown, optsOrCb: unknown, maybeCb?: unknown) => {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      try {
        writeFile(p, data);
        if (typeof cb === 'function') (cb as (...args: unknown[]) => void)(null);
      } catch (err) {
        if (typeof cb === 'function') (cb as (...args: unknown[]) => void)(err);
      }
    },
    promises: fsPromises,
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
  };
}

type EmitterLike = {
  on: (event: string | symbol, listener: (...args: unknown[]) => void) => unknown;
  once: (event: string | symbol, listener: (...args: unknown[]) => void) => unknown;
  emit: (event: string | symbol, ...args: unknown[]) => boolean;
  removeListener: (event: string | symbol, listener: (...args: unknown[]) => void) => unknown;
};

function createEmitterLike(): EmitterLike {
  const EmitterCtor = createNodeEventEmitter() as new () => EmitterLike;
  return new EmitterCtor();
}

function quotePowerShell(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function createChildProcessShim(): Record<string, unknown> {
  const runCommand = async (
    command: string,
  ): Promise<{ stdout: string; stderr: string; code: number }> => {
    try {
      const res = await apiFetch('/api/v1/terminal/exec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, cwd: '.', stream: false }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { stdout: '', stderr: `Command failed (HTTP ${res.status}) ${text.slice(0, 200)}`, code: 1 };
      }
      const data = (await res.json()) as { stdout?: string; stderr?: string; exitCode?: number };
      return { stdout: data.stdout ?? '', stderr: data.stderr ?? '', code: data.exitCode ?? 0 };
    } catch (err) {
      return { stdout: '', stderr: err instanceof Error ? err.message : String(err), code: 1 };
    }
  };

  const makeChild = (command: string, callback?: (...args: unknown[]) => void): Record<string, unknown> => {
    const childEmitter = createEmitterLike();
    const stdoutEmitter = createEmitterLike();
    const stderrEmitter = createEmitterLike();
    const stdout = {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        stdoutEmitter.on(event, listener);
        return stdout;
      },
      once: (event: string, listener: (...args: unknown[]) => void) => {
        stdoutEmitter.once(event, listener);
        return stdout;
      },
      off: (event: string, listener: (...args: unknown[]) => void) => {
        stdoutEmitter.removeListener(event, listener);
        return stdout;
      },
      pipe: (dest: { write?: (chunk: unknown) => void }) => {
        stdoutEmitter.on('data', (chunk) => dest?.write?.(chunk));
        return dest;
      },
      setEncoding: () => stdout,
    };
    const stderr = {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        stderrEmitter.on(event, listener);
        return stderr;
      },
      once: (event: string, listener: (...args: unknown[]) => void) => {
        stderrEmitter.once(event, listener);
        return stderr;
      },
      off: (event: string, listener: (...args: unknown[]) => void) => {
        stderrEmitter.removeListener(event, listener);
        return stderr;
      },
      pipe: (dest: { write?: (chunk: unknown) => void }) => {
        stderrEmitter.on('data', (chunk) => dest?.write?.(chunk));
        return dest;
      },
      setEncoding: () => stderr,
    };
    const child: Record<string, unknown> = {
      pid: Math.floor(Math.random() * 100000),
      stdout,
      stderr,
      stdin: { write: () => true, end: () => undefined, on: () => undefined },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        childEmitter.on(event, listener);
        return child;
      },
      once: (event: string, listener: (...args: unknown[]) => void) => {
        childEmitter.once(event, listener);
        return child;
      },
      off: (event: string, listener: (...args: unknown[]) => void) => {
        childEmitter.removeListener(event, listener);
        return child;
      },
      kill: () => true,
    };
    void runCommand(command).then((result) => {
      if (result.stdout) stdoutEmitter.emit('data', makeReadBuffer(result.stdout));
      stdoutEmitter.emit('end');
      if (result.stderr) stderrEmitter.emit('data', makeReadBuffer(result.stderr));
      stderrEmitter.emit('end');
      if (callback) {
        const err =
          result.code === 0
            ? null
            : Object.assign(new Error(result.stderr || `Command exited with code ${result.code}`), {
                code: result.code,
                stdout: result.stdout,
                stderr: result.stderr,
              });
        callback(err, result.stdout, result.stderr);
      }
      childEmitter.emit('exit', result.code, null);
      childEmitter.emit('close', result.code, null);
    });
    return child;
  };

  const extractCallback = (...args: unknown[]): ((...cbArgs: unknown[]) => void) | undefined => {
    for (let i = args.length - 1; i >= 0; i -= 1) {
      if (typeof args[i] === 'function') return args[i] as (...cbArgs: unknown[]) => void;
    }
    return undefined;
  };

  return {
    exec: (command: string, optionsOrCb?: unknown, maybeCb?: unknown) => {
      void optionsOrCb;
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
      return makeChild(String(command), cb as ((...args: unknown[]) => void) | undefined);
    },
    execFile: (file: string, args?: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
      const argv = Array.isArray(args) ? args.map(String) : [];
      const cb = typeof args === 'function' ? args : typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
      const command = `& ${quotePowerShell(file)} ${argv.map(quotePowerShell).join(' ')}`.trim();
      return makeChild(command, cb as ((...args: unknown[]) => void) | undefined);
    },
    spawn: (file: string, argsOrOptions?: unknown, _maybeOptions?: unknown) => {
      const argv = Array.isArray(argsOrOptions) ? argsOrOptions.map(String) : [];
      const command = argv.length > 0 ? `& ${quotePowerShell(file)} ${argv.map(quotePowerShell).join(' ')}` : String(file);
      return makeChild(command);
    },
    spawnSync: () => {
      throw new Error('child_process.spawnSync is not available in the browser extension host; use async exec/execFile.');
    },
    execSync: () => {
      throw new Error('child_process.execSync is not available in the browser extension host; use async exec/execFile.');
    },
    execFileSync: () => {
      throw new Error('child_process.execFileSync is not available in the browser extension host; use async execFile.');
    },
    fork: () => {
      throw new Error('child_process.fork is not available in the browser extension host.');
    },
    _extractCallback: extractCallback,
  };
}

function createProcessShim(): Record<string, unknown> {
  return {
    platform: 'win32',
    arch: 'x64',
    env: { NODE_ENV: 'production' },
    cwd: () => '/OfflineMesh',
    versions: { node: '20.0.0', vscode: '1.85.0' },
    release: { name: 'node' },
    nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
      void Promise.resolve().then(() => fn(...args));
    },
    on: () => undefined,
    once: () => undefined,
    emitWarning: () => undefined,
    exit: () => undefined,
    version: 'v20.0.0',
  };
}

/**
 * Best-effort ESM -> CommonJS transform for extensions whose entry point is an
 * ES module (package.json "type": "module", .mjs, or bundled `import`/`export`
 * syntax). Handles the import/export forms produced by JavaScript bundlers.
 */
function transformEsmToCjs(input: string): string | null {
  let source = input;
  let changed = false;
  const exported: string[] = [];
  const epilogue: string[] = [];
  let counter = 0;
  const nextVar = (prefix: string): string => `__om_${prefix}_${counter++}`;

  // export * from 'x' / export * as ns from 'x'
  source = source.replace(
    /^[ \t]*export\s+\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s*)?from\s*['"]([^'"]+)['"];?/gm,
    (_m, ns: string | undefined, spec: string) => {
      changed = true;
      const req = nextVar('req');
      if (ns) {
        return `const ${req} = require(${JSON.stringify(spec)});\nconst ${ns} = __omImportStar(${req});`;
      }
      return (
        `const ${req} = require(${JSON.stringify(spec)});\n` +
        `for (const __k in ${req}) if (__k !== 'default' && !Object.prototype.hasOwnProperty.call(exports, __k)) exports[__k] = ${req}[__k];`
      );
    },
  );

  // export { a, b as c } from 'x'
  source = source.replace(
    /^[ \t]*export\s*\{([^{}]*)\}\s*from\s*['"]([^'"]+)['"];?/gm,
    (_m, list: string, spec: string) => {
      changed = true;
      const req = nextVar('req');
      const lines = [`const ${req} = require(${JSON.stringify(spec)});`];
      for (const raw of list.split(',')) {
        const part = raw.trim();
        if (!part) continue;
        const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
        if (!m) continue;
        lines.push(`exports[${JSON.stringify(m[2] ?? m[1])}] = ${req}[${JSON.stringify(m[1])}];`);
      }
      return lines.join('\n');
    },
  );

  // export { a, b as c };
  source = source.replace(/^[ \t]*export\s*\{([^{}]*)\};?/gm, (_m, list: string) => {
    changed = true;
    const lines: string[] = [];
    for (const raw of list.split(',')) {
      const part = raw.trim();
      if (!part) continue;
      const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
      if (!m) continue;
      lines.push(`exports[${JSON.stringify(m[2] ?? m[1])}] = ${m[1]};`);
    }
    return lines.join('\n');
  });

  // export default function/class Name
  source = source.replace(
    /^([ \t]*)export\s+default\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm,
    (_m, ws: string, kind: string, name: string) => {
      changed = true;
      epilogue.push(`exports.default = ${name};`);
      return `${ws}${kind} ${name}`;
    },
  );

  // export default expression
  source = source.replace(/^([ \t]*)export\s+default\s+/gm, (_m, ws: string) => {
    changed = true;
    return `${ws}exports.default = `;
  });

  // export function / class
  source = source.replace(
    /^([ \t]*)export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm,
    (_m, ws: string, kind: string, name: string) => {
      changed = true;
      exported.push(name);
      return `${ws}${kind} ${name}`;
    },
  );

  // export const / let / var
  source = source.replace(
    /^([ \t]*)export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    (_m, ws: string, kind: string, name: string) => {
      changed = true;
      exported.push(name);
      return `${ws}${kind} ${name}`;
    },
  );

  // import ... from 'spec'
  source = source.replace(
    /^[ \t]*import\s+(?!\()([^;]+?)\s+from\s*['"]([^'"]+)['"];?/gm,
    (_m, clause: string, spec: string) => {
      changed = true;
      const req = nextVar('req');
      const lines: string[] = [`const ${req} = require(${JSON.stringify(spec)});`];
      let rest = clause.trim();
      if (!rest.startsWith('*') && !rest.startsWith('{')) {
        const defaultMatch = /^([A-Za-z_$][\w$]*)\s*(?:,\s*([\s\S]+))?$/.exec(rest);
        if (defaultMatch) {
          lines.push(`const ${defaultMatch[1]} = __omImportDefault(${req});`);
          rest = (defaultMatch[2] ?? '').trim();
        }
      }
      if (rest.startsWith('*')) {
        const ns = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(rest);
        if (ns) lines.push(`const ${ns[1]} = __omImportStar(${req});`);
      } else if (rest.startsWith('{')) {
        const inner = rest.replace(/^\{|\}$/g, '');
        const parts = inner
          .split(',')
          .map((p) => {
            const m = /^\s*([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(p);
            if (!m) return '';
            return m[2] ? `${m[1]}: ${m[2]}` : m[1];
          })
          .filter(Boolean);
        if (parts.length > 0) lines.push(`const { ${parts.join(', ')} } = ${req};`);
      }
      return lines.join('\n');
    },
  );

  // import 'side-effect';
  source = source.replace(/^[ \t]*import\s+['"]([^'"]+)['"];?/gm, (_m, spec: string) => {
    changed = true;
    return `require(${JSON.stringify(spec)});`;
  });

  if (!changed) return null;

  const helpers =
    'function __omImportDefault(m) { return m && m.__esModule ? m.default : (m && Object.prototype.hasOwnProperty.call(m, "default") ? m.default : m); }\n' +
    'function __omImportStar(m) { if (m && m.__esModule) return m; const r = {}; if (m) { for (const k in m) r[k] = m[k]; r.default = m; } return r; }\n';
  const trailer = [
    ...exported.map((name) => `exports[${JSON.stringify(name)}] = ${name};`),
    ...epilogue,
  ].join('\n');
  return `${helpers}${source}\n${trailer}`;
}

function loadCommonJsModule(
  entryPath: string,
  files: Map<string, string>,
  vscodeApi: Record<string, unknown>,
  record: InstalledRemoteExtension,
  active: ActiveExtension,
  workspaceFiles: Map<string, string>,
): unknown {
  const cache = new Map<string, { exports: unknown }>();
  const pathShim = createPathShim();
  pathShim.posix = pathShim;
  pathShim.win32 = pathShim;
  const makeEmitterCtor = () => createNodeEventEmitter() as new () => Record<string, unknown>;
  const ReadableShim = makeEmitterCtor();
  const WritableShim = makeEmitterCtor();
  const PassThroughShim = makeEmitterCtor();
  const TransformShim = makeEmitterCtor();
  const nodeStreamShim = {
    Readable: ReadableShim,
    Writable: WritableShim,
    Duplex: PassThroughShim,
    PassThrough: PassThroughShim,
    Transform: TransformShim,
    pipeline: (...args: unknown[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') (cb as (err?: unknown) => void)(null);
    },
    finished: (_stream: unknown, cb?: (err?: unknown) => void) => {
      if (typeof cb === 'function') cb();
    },
  };
  const nodeEvents = createNodeEventEmitter();
  const bufferShim = createBufferShim();
  const processShim = createProcessShim();
  const utilShim = {
    format: (format: string, ...args: unknown[]): string => {
      let index = 0;
      return String(format).replace(/%[sdifjoO%]/g, (token) => {
        if (token === '%%') return '%';
        const value = args[index];
        index += 1;
        if (token === '%d' || token === '%i') return String(Number(value));
        if (token === '%j') return JSON.stringify(value);
        if (token === '%o' || token === '%O') return String(value);
        return String(value);
      });
    },
    inspect: (value: unknown): string => {
      try {
        return typeof value === 'string' ? `'${value}'` : JSON.stringify(value);
      } catch {
        return String(value);
      }
    },
    promisify: (fn: (...args: unknown[]) => unknown) => {
      return (...args: unknown[]): Promise<unknown> =>
        new Promise((resolve, reject) => {
          try {
            fn(...args, (err: unknown, ...rest: unknown[]) => {
              if (err) reject(err);
              else resolve(rest.length > 1 ? rest : rest[0]);
            });
          } catch (err) {
            reject(err);
          }
        });
    },
    inherits: () => undefined,
    deprecate: (fn: (...args: unknown[]) => unknown) => fn,
    types: { isPromise: (value: unknown) => value instanceof Promise },
  };
  let activeRequire: ((spec: string) => unknown) | null = null;
  const makeNodeModule = (mod: unknown): Record<string, unknown> => ({
    exports: mod,
    default: mod,
  });
  const builtinMap: Record<string, Record<string, unknown>> = {
    vscode: vscodeApi,
    path: pathShim,
    'path/posix': pathShim,
    events: nodeEvents as Record<string, unknown>,
    util: utilShim,
    buffer: bufferShim,
    node: {},
    process: processShim,
    os: {
      platform: () => 'win32',
      tmpdir: () => '/OfflineMesh/.tmp',
      homedir: () => '/OfflineMesh',
      EOL: '\r\n',
      cpus: () => [],
      totalmem: () => 8 * 1024 * 1024 * 1024,
    },
    fs: createFsShim(workspaceFiles),
    'original-fs': createFsShim(workspaceFiles),
    child_process: createChildProcessShim(),
    stream: nodeStreamShim,
    'string_decoder': {
      StringDecoder: class StringDecoder {
        private decoder = new TextDecoder();
        write(chunk: Uint8Array): string {
          return this.decoder.decode(chunk, { stream: true });
        }
        end(chunk?: Uint8Array): string {
          return chunk ? this.decoder.decode(chunk) : this.decoder.decode();
        }
      },
    },
    querystring: {
      parse: (value: string) => {
        const out: Record<string, string> = {};
        for (const [key, val] of new URLSearchParams(String(value).replace(/^\?/, ''))) out[key] = val;
        return out;
      },
      stringify: (value: Record<string, unknown>) =>
        new URLSearchParams(
          Object.entries(value ?? {})
            .filter(([, val]) => val !== undefined && val !== null)
            .map(([key, val]) => [key, String(val)]),
        ).toString(),
    },
    timers: {
      setTimeout: (...args: Parameters<typeof setTimeout>) => window.setTimeout(...args),
      clearTimeout: (id: number) => window.clearTimeout(id),
      setInterval: (...args: Parameters<typeof setInterval>) => window.setInterval(...args),
      clearInterval: (id: number) => window.clearInterval(id),
      setImmediate: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
        window.setTimeout(() => fn(...args), 0),
      clearImmediate: (id: number) => window.clearTimeout(id),
    },
    module: {
      createRequire: () => (spec: string) => {
        if (activeRequire) return activeRequire(spec);
        throw new Error(`Cannot resolve module '${spec}' before the extension host loader is ready.`);
      },
      builtinModules: [
        'vscode', 'path', 'events', 'util', 'buffer', 'process', 'os', 'fs',
        'child_process', 'url', 'crypto', 'assert', 'stream', 'string_decoder',
        'querystring', 'timers',
      ],
    },
    url: { URL, URLSearchParams, fileURLToPath: (value: string | URL) => String(value) },
    crypto: {
      randomBytes: (size: number) => {
        const bytes = new Uint8Array(size);
        crypto.getRandomValues(bytes);
        return bytes;
      },
      randomUUID: () => crypto.randomUUID(),
      createHash: () => {
        throw new Error('crypto.createHash is not available in the browser extension host.');
      },
    },
    assert: Object.assign(
      function assert(condition: unknown, message?: string): void {
        if (!condition) throw new Error(message ?? 'Assertion failed');
      },
      {
        ok: (condition: unknown, message?: string): void => {
          if (!condition) throw new Error(message ?? 'Assertion failed');
        },
      },
    ) as unknown as Record<string, unknown>,
  };

  const load = (modulePath: string): unknown => {
    const cached = cache.get(modulePath);
    if (cached) return cached.exports;

    const source = files.get(modulePath);
    if (source == null) throw new Error(`Module file not found: ${modulePath}`);

    if (modulePath.endsWith('.json')) {
      const parsed = JSON.parse(source);
      cache.set(modulePath, { exports: parsed });
      return parsed;
    }

    const module = { exports: {} as unknown };
    cache.set(modulePath, module);
    const localRequire = (spec: string): unknown => {
      if (Object.prototype.hasOwnProperty.call(builtinMap, spec)) {
        if (spec === 'vscode') return vscodeApi;
        return builtinMap[spec]!.default ?? builtinMap[spec];
      }
      if (spec.startsWith('node:')) {
        const bare = spec.slice(5);
        if (Object.prototype.hasOwnProperty.call(builtinMap, bare)) {
          return builtinMap[bare]!.default ?? builtinMap[bare];
        }
      }
      const resolved = resolveRequest(modulePath, spec, files);
      if (resolved) return load(resolved);
      throw new Error(
        `Cannot find module '${spec}' (imported by ${record.id}/${modulePath.slice(1)}). Native/Node-only dependencies are not available in the OfflineMesh browser extension host.`,
      );
    };
    activeRequire = localRequire;

    const dir = dirnamePath(modulePath);
    const execute = (code: string): void => {
      const factory = new Function(
        'exports',
        'require',
        'module',
        '__filename',
        '__dirname',
        'process',
        'Buffer',
        'global',
        'globalThis',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
        'console',
        'fetch',
        'URL',
        'URLSearchParams',
        'TextEncoder',
        'TextDecoder',
        'atob',
        'btoa',
        'crypto',
        `${code}\n//# sourceURL=offlinemesh-ext://${record.id}${modulePath}`,
      );
      const globalObject = globalThis as unknown as Record<string, unknown>;
      factory(
        module.exports,
        localRequire,
        module,
        modulePath,
        dir,
        processShim,
        bufferShim.Buffer,
        globalObject,
        globalThis,
        window.setTimeout.bind(window),
        window.clearTimeout.bind(window),
        window.setInterval.bind(window),
        window.clearInterval.bind(window),
        queueMicrotask.bind(globalThis),
        console,
        fetch.bind(globalThis),
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        atob.bind(globalThis),
        btoa.bind(globalThis),
        crypto,
      );
    };

    try {
      execute(source);
    } catch (err) {
      // ES modules (package.json "type":"module", .mjs or bundled import/export)
      // throw a SyntaxError in the CommonJS wrapper. Retry after converting
      // import/export statements to require/exports calls.
      if (
        err instanceof SyntaxError &&
        (modulePath.endsWith('.mjs') ||
          /import|export|module/i.test(err.message) ||
          /^[ \t]*(?:import\s+(?!\()|export\s+)/m.test(source))
      ) {
        const transformed = transformEsmToCjs(source);
        if (transformed) {
          try {
            module.exports = {};
            execute(transformed);
            return module.exports;
          } catch (esmErr) {
            cache.delete(modulePath);
            throw esmErr;
          }
        }
      }
      cache.delete(modulePath);
      throw err;
    }
    return module.exports;
  };

  void active;
  return load(entryPath);
}

// ---------------------------------------------------------------------------
// VS Code API shim
// ---------------------------------------------------------------------------

class ShimEventEmitter<T> {
  private readonly listeners = new Set<(event: T) => void>();
  readonly event = (listener: (event: T) => void): DisposableLike => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };
  fire(data: T): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(data);
      } catch (err) {
        console.error('[extension host] event listener error', err);
      }
    }
  }
  dispose(): void {
    this.listeners.clear();
  }
}

class Disposable {
  constructor(private readonly callOnDispose: () => void) {}
  dispose(): void {
    try {
      this.callOnDispose();
    } catch {
      // Ignore dispose errors.
    }
  }
  static from(...disposables: Array<{ dispose: () => void } | undefined | null>): Disposable {
    return new Disposable(() => {
      for (const item of disposables) {
        try {
          item?.dispose();
        } catch {
          // Ignore dispose errors.
        }
      }
    });
  }
}

class Position {
  constructor(
    public readonly line: number,
    public readonly character: number,
  ) {}
  compareTo(other: Position): number {
    if (this.line !== other.line) return this.line - other.line;
    return this.character - other.character;
  }
  isBefore(other: Position): boolean {
    return this.compareTo(other) < 0;
  }
  isBeforeOrEqual(other: Position): boolean {
    return this.compareTo(other) <= 0;
  }
  isAfter(other: Position): boolean {
    return this.compareTo(other) > 0;
  }
  isAfterOrEqual(other: Position): boolean {
    return this.compareTo(other) >= 0;
  }
  isEqual(other: Position): boolean {
    return this.line === other.line && this.character === other.character;
  }
  translate(lineDelta = 0, characterDelta = 0): Position {
    return new Position(this.line + lineDelta, this.character + characterDelta);
  }
  with(line?: number, character?: number): Position {
    return new Position(line ?? this.line, character ?? this.character);
  }
  toJSON(): { line: number; character: number } {
    return { line: this.line, character: this.character };
  }
}

class Range {
  constructor(
    public readonly start: Position,
    public readonly end: Position,
  ) {}
  get isEmpty(): boolean {
    return this.start.isEqual(this.end);
  }
  get isSingleLine(): boolean {
    return this.start.line === this.end.line;
  }
  contains(positionOrRange: Position | Range): boolean {
    if (positionOrRange instanceof Range) {
      return this.contains(positionOrRange.start) && this.contains(positionOrRange.end);
    }
    return positionOrRange.isAfterOrEqual(this.start) && positionOrRange.isBeforeOrEqual(this.end);
  }
  isEqual(other: Range): boolean {
    return this.start.isEqual(other.start) && this.end.isEqual(other.end);
  }
  intersection(other: Range): Range | undefined {
    const start = this.start.isAfter(other.start) ? this.start : other.start;
    const end = this.end.isBefore(other.end) ? this.end : other.end;
    return start.isAfter(end) ? undefined : new Range(start, end);
  }
  union(other: Range): Range {
    const start = this.start.isBefore(other.start) ? this.start : other.start;
    const end = this.end.isAfter(other.end) ? this.end : other.end;
    return new Range(start, end);
  }
  static fromPositions(start: Position, end = start): Range {
    return new Range(start, end);
  }
}

class Selection extends Range {
  constructor(
    public readonly anchor: Position,
    public readonly active: Position,
  ) {
    super(
      anchor.isBefore(active) ? anchor : active,
      anchor.isBefore(active) ? active : anchor,
    );
  }
  get isReversed(): boolean {
    return this.anchor.isAfter(this.active);
  }
}

class ShimUri {
  constructor(
    public readonly scheme: string,
    public readonly authority: string,
    public readonly path: string,
    public readonly query = '',
    public readonly fragment = '',
  ) {}
  get fsPath(): string {
    return this.path;
  }
  with(change: Partial<{ scheme: string; authority: string; path: string; query: string; fragment: string }>): ShimUri {
    return new ShimUri(
      change.scheme ?? this.scheme,
      change.authority ?? this.authority,
      change.path ?? this.path,
      change.query ?? this.query,
      change.fragment ?? this.fragment,
    );
  }
  toString(): string {
    return `${this.scheme}://${this.authority}${this.path}${this.query ? `?${this.query}` : ''}${
      this.fragment ? `#${this.fragment}` : ''
    }`;
  }
  toJSON(): Record<string, unknown> {
    return { scheme: this.scheme, authority: this.authority, path: this.path, query: this.query, fragment: this.fragment };
  }
  static file(path: string): ShimUri {
    return new ShimUri('file', '', path.replace(/\\/g, '/'));
  }
  static parse(value: string): ShimUri {
    try {
      const parsed = new URL(value);
      return new ShimUri(parsed.protocol.replace(/:$/, ''), parsed.host, parsed.pathname, parsed.search.replace(/^\?/, ''), parsed.hash.replace(/^#/, ''));
    } catch {
      return ShimUri.file(value);
    }
  }
  static joinPath(base: ShimUri, ...segments: string[]): ShimUri {
    return ShimUri.file(normalizePath(`${base.path}/${segments.join('/')}`));
  }
}

class Location {
  constructor(
    public readonly uri: ShimUri,
    public readonly range: Range,
  ) {}
}

class CompletionItem {
  detail?: string;
  documentation?: unknown;
  insertText?: string | SnippetString;
  filterText?: string;
  sortText?: string;
  preselect?: boolean;
  kind?: number;
  additionalTextEdits?: unknown[];
  command?: unknown;
  constructor(
    public label: string | { label: string; description?: string },
    kind?: number,
  ) {
    this.kind = kind;
  }
}

class CompletionList {
  items: CompletionItem[];
  isIncomplete: boolean;
  constructor(items: CompletionItem[] = [], isIncomplete = false) {
    this.items = items;
    this.isIncomplete = isIncomplete;
  }
}

class SnippetString {
  constructor(public value: string) {}
}

class MarkdownString {
  supportHtml = false;
  constructor(public value = '') {}
  appendText(value: string): MarkdownString {
    this.value += value;
    return this;
  }
  appendMarkdown(value: string): MarkdownString {
    this.value += value;
    return this;
  }
  appendCodeblock(value: string, language = ''): MarkdownString {
    this.value += `\n\`\`\`${language}\n${value}\n\`\`\`\n`;
    return this;
  }
  isTrusted = false;
}

class TextEdit {
  constructor(
    public readonly range: Range,
    public readonly newText: string,
  ) {}
  static replace(range: Range, newText: string): TextEdit {
    return new TextEdit(range, newText);
  }
  static insert(position: Position, newText: string): TextEdit {
    return new TextEdit(new Range(position, position), newText);
  }
  static delete(range: Range): TextEdit {
    return new TextEdit(range, '');
  }
}

class WorkspaceEdit {
  private readonly edits: Array<{ uri: ShimUri; range: Range; newText: string }> = [];
  replace(uri: ShimUri, range: Range, newText: string): void {
    this.edits.push({ uri, range, newText });
  }
  insert(uri: ShimUri, position: Position, newText: string): void {
    this.edits.push({ uri, range: new Range(position, position), newText });
  }
  delete(uri: ShimUri, range: Range): void {
    this.edits.push({ uri, range, newText: '' });
  }
  set(uri: ShimUri, edits: TextEdit[]): void {
    for (const edit of edits) this.edits.push({ uri, range: edit.range, newText: edit.newText });
  }
  entries(): Array<{ uri: ShimUri; range: Range; newText: string }> {
    return this.edits;
  }
}

class ThemeColor {
  constructor(public readonly id: string) {}
}

class ThemeIcon {
  constructor(
    public readonly id: string,
    public readonly color?: ThemeColor,
  ) {}
}

class CancellationTokenSource {
  private cancelled = false;
  private readonly emitter = new ShimEventEmitter<void>();
  readonly token = {
    get isCancellationRequested(): boolean {
      return (this as unknown as { _cancelled?: boolean })._cancelled ?? false;
    },
    onCancellationRequested: (listener: () => void): DisposableLike => this.emitter.event(listener),
  };
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    (this.token as unknown as { _cancelled: boolean })._cancelled = true;
    this.emitter.fire();
  }
  dispose(): void {
    this.emitter.dispose();
  }
}

class Diagnostic {
  source?: string;
  code?: string | number;
  constructor(
    public readonly range: Range,
    public readonly message: string,
    public readonly severity: number = 0,
  ) {}
}

function createMemento(storageKey: string): {
  keys: () => string[];
  get: <T>(key: string, defaultValue?: T) => T | undefined;
  update: (key: string, value: unknown) => Promise<void>;
} {
  const readAll = (): Record<string, unknown> => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  return {
    keys: () => Object.keys(readAll()),
    get: <T>(key: string, defaultValue?: T): T | undefined => {
      const data = readAll();
      return Object.prototype.hasOwnProperty.call(data, key) ? (data[key] as T) : defaultValue;
    },
    update: async (key: string, value: unknown): Promise<void> => {
      const data = readAll();
      if (value === undefined) delete data[key];
      else data[key] = value;
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(data));
      } catch {
        // Ignore quota errors.
      }
    },
  };
}

const EXT_CONFIG_KEY = 'offlinemesh.extensionConfig.v1';

function readConfigOverrides(): Record<string, unknown> {
  try {
    const raw = window.localStorage.getItem(EXT_CONFIG_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeConfigOverrides(data: Record<string, unknown>): void {
  try {
    window.localStorage.setItem(EXT_CONFIG_KEY, JSON.stringify(data));
  } catch {
    // Ignore quota errors.
  }
}

function createExtensionContext(record: InstalledRemoteExtension): Record<string, unknown> {
  const extensionRoot = `/extensions/${record.id}`;
  const globalState = createMemento('offlinemesh.extState.global.v1');
  const workspaceState = createMemento('offlinemesh.extState.ws.v1');
  return {
    subscriptions: [] as DisposableLike[],
    extensionPath: extensionRoot,
    extensionUri: ShimUri.file(extensionRoot),
    storagePath: `${extensionRoot}/storage`,
    globalStoragePath: `${extensionRoot}/global-storage`,
    globalStorageUri: ShimUri.file(`${extensionRoot}/global-storage`),
    logUri: ShimUri.file(`${extensionRoot}/logs`),
    logPath: `${extensionRoot}/logs`,
    storageUri: ShimUri.file(`${extensionRoot}/storage`),
    extensionMode: 1,
    language: 'en',
    asAbsolutePath: (relativePath: string) => `${extensionRoot}/${relativePath}`,
    globalState,
    workspaceState,
    secrets: {
      get: async () => undefined,
      store: async () => undefined,
      delete: async () => undefined,
      onDidChange: new ShimEventEmitter<void>().event,
    },
    environmentVariableCollection: {
      replace: () => undefined,
      append: () => undefined,
      prepend: () => undefined,
      clear: () => undefined,
      delete: () => undefined,
      persistent: false,
      description: '',
      [Symbol.iterator]: function* () {},
    },
  };
}

// ---------------------------------------------------------------------------
// Text document helpers (shared by API + providers)
// ---------------------------------------------------------------------------

function makeDocument(info: HostDocumentInfo): Record<string, unknown> {
  const text = info.text;
  const lines = text.split('\n');
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const fileName = `/OfflineMesh/${info.path.replace(/^[/\\]+/, '').replace(/\\/g, '/')}`;
  const uri = ShimUri.file(fileName);
  const positionAt = (posOffset: number): Position => {
    const clamped = Math.max(0, Math.min(text.length, posOffset));
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (lineStarts[mid]! <= clamped) low = mid;
      else high = mid - 1;
    }
    return new Position(low, clamped - lineStarts[low]!);
  };
  const offsetAt = (position: Position): number => {
    const line = Math.max(0, Math.min(lines.length - 1, position.line));
    return Math.min(text.length, (lineStarts[line] ?? 0) + Math.max(0, Math.min(lines[line]!.length, position.character)));
  };
  const lineAt = (lineOrPosition: number | Position): Record<string, unknown> => {
    const lineNumber = typeof lineOrPosition === 'number' ? lineOrPosition : lineOrPosition.line;
    const clamped = Math.max(0, Math.min(lines.length - 1, lineNumber));
    const lineText = lines[clamped] ?? '';
    const startOffset = lineStarts[clamped] ?? 0;
    return {
      lineNumber: clamped,
      text: lineText,
      range: new Range(new Position(clamped, 0), new Position(clamped, lineText.length)),
      rangeIncludingLineBreak: new Range(
        new Position(clamped, 0),
        new Position(clamped + 1 < lines.length ? clamped + 1 : clamped, clamped + 1 < lines.length ? 0 : lineText.length),
      ),
      firstNonWhitespaceCharacterIndex: lineText.search(/\S/),
      isEmptyOrWhitespace: lineText.trim().length === 0,
      getText: () => lineText,
      start: new Position(clamped, 0),
      end: new Position(clamped, lineText.length),
      startOffset,
      endOffset: startOffset + lineText.length,
    };
  };
  return {
    uri,
    fileName,
    isUntitled: false,
    languageId: info.languageId,
    version: 1,
    isDirty: false,
    isClosed: false,
    eol: 1,
    lineCount: lines.length,
    getText: (range?: Range): string => {
      if (!range) return text;
      return text.slice(offsetAt(range.start), offsetAt(range.end));
    },
    lineAt,
    offsetAt,
    positionAt,
    getWordRangeAtPosition: (position: Position, regex?: RegExp): Range | undefined => {
      const lineText = lines[position.line] ?? '';
      const re = regex ? new RegExp(regex.source, regex.flags.replace('g', '')) : /[A-Za-z0-9_$]+/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(lineText)) !== null) {
        if (position.character >= match.index && position.character <= match.index + match[0].length) {
          return new Range(
            new Position(position.line, match.index),
            new Position(position.line, match.index + match[0].length),
          );
        }
        if (match[0].length === 0) break;
      }
      return undefined;
    },
    validateRange: (range: Range) => range,
    validatePosition: (position: Position) => position,
    save: async () => true,
  };
}

function makeTextEditor(info: HostDocumentInfo): Record<string, unknown> {
  const doc = makeDocument(info);
  const position = new Position(info.line, info.character);
  const selection = new Selection(position, position);
  return {
    document: doc,
    selection,
    selections: [selection],
    options: { tabSize: 2, insertSpaces: true },
    viewColumn: 1,
    visibleRanges: [new Range(new Position(0, 0), position)],
    async edit(): Promise<boolean> {
      return true;
    },
    revealRange: () => undefined,
    show: () => undefined,
    hide: () => undefined,
  };
}

function activeDoc(): HostDocumentInfo | null {
  return bridge.getActiveDocument?.() ?? null;
}

function currentDocument(): Record<string, unknown> {
  const info = activeDoc();
  if (info) return makeDocument(info);
  return makeDocument({ text: '', path: 'untitled', languageId: 'plaintext', line: 0, character: 0 });
}

function relativeWorkspacePath(uri: unknown): string {
  let path = '';
  if (uri instanceof ShimUri) path = uri.path;
  else if (uri && typeof uri === 'object' && 'path' in (uri as Record<string, unknown>)) {
    path = String((uri as Record<string, unknown>).path ?? '');
  } else {
    path = String(uri ?? '');
  }
  path = path.replace(/\\/g, '/');
  if (path.startsWith('/OfflineMesh/')) path = path.slice('/OfflineMesh/'.length);
  return path.replace(/^\/+/, '');
}

async function fetchWorkspaceFile(path: string): Promise<{ content: string; size: number } | null> {
  try {
    const res = await apiFetch('/api/v1/workspace/files');
    if (!res.ok) return null;
    const data = (await res.json()) as { files?: Array<{ path: string; content: string; size?: number }> };
    const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '');
    const match = data.files?.find((file) => file.path.replace(/\\/g, '/') === normalized);
    return match ? { content: match.content, size: match.size ?? match.content.length } : null;
  } catch {
    return null;
  }
}

function selectorMatches(selector: unknown, languageId: string): boolean {
  if (!selector) return true;
  if (typeof selector === 'string') return selector === '*' || selector === languageId;
  if (Array.isArray(selector)) return selector.some((item) => selectorMatches(item, languageId));
  if (typeof selector === 'object') {
    const lang = (selector as { language?: unknown }).language;
    if (!lang || lang === '*') return true;
    if (typeof lang === 'string') return lang === languageId;
    if (Array.isArray(lang)) return lang.includes(languageId);
  }
  return false;
}

function registerTracked<T extends DisposableLike>(active: ActiveExtension, disposable: T): T {
  active.disposables.push(disposable);
  return disposable;
}

function createVscodeApi(
  record: InstalledRemoteExtension,
  active: ActiveExtension,
): Record<string, unknown> {
  const extensionId = record.id;
  const extensionRoot = `/extensions/${extensionId}`;
  const configDefaults: Record<string, unknown> = {};
  const configurationProperties =
    (record as unknown as { configuration?: Record<string, { default?: unknown }> }).configuration ?? {};
  for (const [key, schema] of Object.entries(configurationProperties)) {
    if (schema && typeof schema === 'object' && 'default' in schema) {
      configDefaults[key] = schema.default;
    }
  }

  const descriptor = {
    id: extensionId,
    extensionPath: extensionRoot,
    extensionUri: ShimUri.file(extensionRoot),
    packageJSON: {
      name: record.name,
      publisher: record.namespace,
      displayName: record.displayName,
      version: record.version,
      description: record.description,
      main: record.main,
      contributes: {
        commands: record.commands,
        languages: record.languages,
      },
    },
    extensionKind: 1,
    get isActive(): boolean {
      return activeExtensions.has(extensionId);
    },
    get exports(): unknown {
      return active.moduleExports;
    },
    async activate(): Promise<unknown> {
      return active.moduleExports;
    },
  };
  active.descriptor = descriptor;

  const commandDisposable = (id: string, handler: (...args: unknown[]) => unknown): Disposable =>
    registerTracked(
      active,
      new Disposable(() => {
        commandRegistry.delete(id);
      }),
    ) as Disposable;

  const api: Record<string, unknown> = {
    version: '1.85.0',
    Position,
    Range,
    Selection,
    Location,
    Uri: ShimUri,
    Disposable,
    EventEmitter: ShimEventEmitter,
    CancellationTokenSource,
    CompletionItem,
    CompletionList,
    CompletionItemKind: {
      Text: 0,
      Method: 1,
      Function: 2,
      Constructor: 3,
      Field: 4,
      Variable: 5,
      Class: 6,
      Interface: 7,
      Module: 8,
      Property: 9,
      Unit: 10,
      Value: 11,
      Enum: 12,
      Keyword: 13,
      Snippet: 14,
      Color: 15,
      File: 16,
      Reference: 17,
      Folder: 18,
      EnumMember: 19,
      Constant: 20,
      Struct: 21,
      Event: 22,
      Operator: 23,
      TypeParameter: 24,
    },
    SnippetString,
    MarkdownString,
    TextEdit,
    WorkspaceEdit,
    ThemeColor,
    ThemeIcon,
    Diagnostic,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    EndOfLine: { LF: 1, CRLF: 2 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown): Disposable => {
        commandRegistry.set(id, { extensionId, handler });
        globalCommands.set(id, { extensionId, handler });
        return commandDisposable(id, handler);
      },
      executeCommand: async (id: string, ...args: unknown[]): Promise<unknown> => {
        const entry = commandRegistry.get(id);
        if (!entry) throw new Error(`Command '${id}' not found.`);
        return await entry.handler(...args);
      },
      getCommands: async (filterInternal = true): Promise<string[]> => {
        const ids = Array.from(commandRegistry.keys());
        return filterInternal ? ids.filter((id) => !id.startsWith('_')) : ids;
      },
    },
    window: {
      get activeTextEditor(): unknown {
        const info = activeDoc();
        return info ? makeTextEditor(info) : undefined;
      },
      get visibleTextEditors(): unknown[] {
        const info = activeDoc();
        return info ? [makeTextEditor(info)] : [];
      },
      onDidChangeActiveTextEditor: active.emitters.activeEditor.event,
      onDidChangeTextEditorSelection: new ShimEventEmitter<unknown>().event,
      onDidChangeVisibleTextEditors: new ShimEventEmitter<unknown>().event,
      onDidChangeTextEditorVisibleRanges: new ShimEventEmitter<unknown>().event,
      showInformationMessage: async (message: string, ...items: unknown[]): Promise<unknown> => {
        bridge.log('Extensions', `${record.displayName}: ${message}`);
        void items;
        return undefined;
      },
      showWarningMessage: async (message: string, ...items: unknown[]): Promise<unknown> => {
        bridge.log('Extensions', `${record.displayName} [warning]: ${message}`);
        void items;
        return undefined;
      },
      showErrorMessage: async (message: string, ...items: unknown[]): Promise<unknown> => {
        bridge.log('Extensions', `${record.displayName} [error]: ${message}`);
        void items;
        return undefined;
      },
      showInputBox: async (options?: {
        title?: string;
        prompt?: string;
        value?: string;
        password?: boolean;
        placeHolder?: string;
      }): Promise<string | undefined> => {
        if (bridge.showInput) return bridge.showInput(options ?? {});
        return window.prompt(options?.prompt ?? options?.title ?? 'Input', options?.value ?? '') ?? undefined;
      },
      showQuickPick: async (
        items: unknown,
        options?: { title?: string; placeHolder?: string },
      ): Promise<unknown> => {
        const resolved = await Promise.resolve(items);
        const list = Array.isArray(resolved) ? resolved : [];
        const normalized = list.map((item) => {
          if (typeof item === 'string') return { label: item };
          const obj = item as { label?: string; description?: string; detail?: string };
          return { label: obj.label ?? String(item), description: obj.description, detail: obj.detail };
        });
        if (bridge.showQuickPick) {
          const picked = await bridge.showQuickPick(normalized, options);
          return list.find((item) => {
            const label = typeof item === 'string' ? item : (item as { label?: string }).label;
            return label === picked;
          });
        }
        return undefined;
      },
      showOpenDialog: async (): Promise<undefined> => undefined,
      showSaveDialog: async (): Promise<undefined> => undefined,
      showTextDocument: async (docOrUri: unknown): Promise<unknown> => {
        const path = relativeWorkspacePath(docOrUri);
        if (path) bridge.openFile?.(path);
        return makeTextEditor({
          text: '',
          path,
          languageId: 'plaintext',
          line: 0,
          character: 0,
        });
      },
      createOutputChannel: (name: string): Record<string, unknown> => {
        const write = (text: string): void => bridge.log('Extensions', `[${record.displayName}/${name}] ${text}`);
        return {
          name,
          append: (value: string) => {
            if (value) write(value.replace(/\n$/, ''));
          },
          appendLine: (value: string) => write(value),
          replace: (value: string) => write(value),
          clear: () => undefined,
          show: () => undefined,
          hide: () => undefined,
          dispose: () => undefined,
        };
      },
      createStatusBarItem: (alignment?: number, priority?: number): Record<string, unknown> => ({
        alignment: alignment ?? 1,
        priority: priority ?? 0,
        text: '',
        tooltip: undefined,
        command: undefined,
        color: undefined,
        backgroundColor: undefined,
        name: undefined,
        accessibilityInformation: undefined,
        show: () => undefined,
        hide: () => undefined,
        dispose: () => undefined,
      }),
      withProgress: async <T>(_options: unknown, task: (progress: unknown, token: unknown) => Promise<T>): Promise<T> => {
        const cts = new CancellationTokenSource();
        return await task({ report: () => undefined }, cts.token);
      },
      setStatusBarMessage: (text: string): Disposable => {
        bridge.log('Extensions', `${record.displayName}: ${text}`);
        return new Disposable(() => undefined);
      },
      registerWebviewPanelSerializer: () => new Disposable(() => undefined),
      registerUriHandler: () => new Disposable(() => undefined),
      createWebviewPanel: (viewType: string): Record<string, unknown> => {
        bridge.log('Extensions', `${record.displayName}: webview panels are not supported in OfflineMesh (${viewType}).`);
        const emitter = new ShimEventEmitter<void>();
        return {
          viewType,
          title: '',
          webview: { html: '', options: {}, onDidReceiveMessage: new ShimEventEmitter<unknown>().event, postMessage: async () => true, asWebviewUri: (uri: unknown) => uri },
          onDidDispose: emitter.event,
          onDidChangeViewState: new ShimEventEmitter<unknown>().event,
          reveal: () => undefined,
          dispose: () => emitter.fire(),
        };
      },
    },
    workspace: {
      get workspaceFolders(): Array<Record<string, unknown>> {
        return [{ uri: ShimUri.file('/OfflineMesh'), name: 'OfflineMesh', index: 0 }];
      },
      get rootPath(): string {
        return '/OfflineMesh';
      },
      get name(): string | undefined {
        return 'OfflineMesh';
      },
      get textDocuments(): unknown[] {
        const info = activeDoc();
        return [info ? makeDocument(info) : currentDocument()];
      },
      getWorkspaceFolder: (): Record<string, unknown> => ({
        uri: ShimUri.file('/OfflineMesh'),
        name: 'OfflineMesh',
        index: 0,
      }),
      getConfiguration: (section?: string): Record<string, unknown> => {
        const prefix = section ? `${section}.` : '';
        const readValue = (key: string, defaultValue?: unknown): unknown => {
          const fullKey = `${prefix}${key}`;
          const overrides = readConfigOverrides();
          if (Object.prototype.hasOwnProperty.call(overrides, fullKey)) return overrides[fullKey];
          if (Object.prototype.hasOwnProperty.call(configDefaults, fullKey)) return configDefaults[fullKey];
          return defaultValue;
        };
        return {
          get: readValue,
          has: (key: string): boolean => {
            const fullKey = `${prefix}${key}`;
            const overrides = readConfigOverrides();
            return (
              Object.prototype.hasOwnProperty.call(overrides, fullKey) ||
              Object.prototype.hasOwnProperty.call(configDefaults, fullKey)
            );
          },
          inspect: (key: string): { key: string; defaultValue?: unknown; globalValue?: unknown } => {
            const fullKey = `${prefix}${key}`;
            const overrides = readConfigOverrides();
            return {
              key: fullKey,
              defaultValue: configDefaults[fullKey],
              globalValue: overrides[fullKey],
            };
          },
          update: async (key: string, value: unknown): Promise<void> => {
            const fullKey = `${prefix}${key}`;
            const overrides = readConfigOverrides();
            if (value === undefined) delete overrides[fullKey];
            else overrides[fullKey] = value;
            writeConfigOverrides(overrides);
            active.emitters.changeConfiguration.fire({ affectsConfiguration: (s: string) => fullKey.startsWith(s) });
          },
        };
      },
      onDidChangeConfiguration: active.emitters.changeConfiguration.event,
      onDidChangeTextDocument: active.emitters.changeDocument.event,
      onDidSaveTextDocument: active.emitters.saveDocument.event,
      onDidOpenTextDocument: active.emitters.openDocument.event,
      onWillSaveTextDocument: new ShimEventEmitter<unknown>().event,
      onDidCloseTextDocument: new ShimEventEmitter<unknown>().event,
      onDidChangeWorkspaceFolders: new ShimEventEmitter<unknown>().event,
      onDidChangeActiveTextEditor: active.emitters.activeEditor.event,
      asRelativePath: (pathOrUri: unknown): string => relativeWorkspacePath(pathOrUri),
      openTextDocument: async (uriOrPath?: unknown): Promise<Record<string, unknown>> => {
        const path = uriOrPath ? relativeWorkspacePath(uriOrPath) : activeDoc()?.path ?? '';
        const file = path ? await fetchWorkspaceFile(path) : null;
        const info = activeDoc();
        if (info && info.path === path && file == null) return makeDocument(info);
        return makeDocument({
          text: file?.content ?? '',
          path,
          languageId: path.split('.').pop()?.toLowerCase() ?? 'plaintext',
          line: 0,
          character: 0,
        });
      },
      applyEdit: async (edit: WorkspaceEdit): Promise<boolean> => {
        const info = activeDoc();
        if (!info || !(edit instanceof WorkspaceEdit) || !bridge.applyEdits) return false;
        const doc = makeDocument(info);
        const offsetAt = doc.offsetAt as (position: Position) => number;
        const edits = edit
          .entries()
          .filter((entry) => relativeWorkspacePath(entry.uri) === info.path)
          .map((entry) => ({
            from: offsetAt(entry.range.start),
            to: offsetAt(entry.range.end),
            insert: entry.newText,
          }));
        return bridge.applyEdits(edits);
      },
      fs: {
        readFile: async (uri: unknown): Promise<Uint8Array> => {
          const file = await fetchWorkspaceFile(relativeWorkspacePath(uri));
          if (!file) throw new Error(`File not found: ${relativeWorkspacePath(uri)}`);
          return new TextEncoder().encode(file.content);
        },
        writeFile: async (uri: unknown, content: Uint8Array | string): Promise<void> => {
          const path = relativeWorkspacePath(uri);
          const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
          const res = await apiFetch('/api/v1/workspace/file/write', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path, content: text }),
          });
          if (!res.ok) throw new Error(`writeFile failed (HTTP ${res.status})`);
        },
        stat: async (uri: unknown): Promise<Record<string, unknown>> => {
          const path = relativeWorkspacePath(uri);
          const file = await fetchWorkspaceFile(path);
          if (!file) throw new Error(`File not found: ${path}`);
          return { type: 1, ctime: Date.now(), mtime: Date.now(), size: file.size };
        },
        readDirectory: async (): Promise<Array<[string, number]>> => [],
      },
      createFileSystemWatcher: (): Record<string, unknown> => {
        const emitter = new ShimEventEmitter<unknown>();
        return {
          onDidCreate: emitter.event,
          onDidChange: emitter.event,
          onDidDelete: emitter.event,
          dispose: () => emitter.dispose(),
        };
      },
    },
    languages: {
      registerCompletionItemProvider: (
        selector: unknown,
        provider: Record<string, unknown>,
        ...triggerCharacters: string[]
      ): Disposable => {
        const entry = { selector, provider };
        active.completionProviders.push(entry);
        if (triggerCharacters.length > 0) {
          (entry as unknown as { triggerCharacters: string[] }).triggerCharacters = triggerCharacters;
        }
        return registerTracked(
          active,
          new Disposable(() => {
            const index = active.completionProviders.indexOf(entry);
            if (index >= 0) active.completionProviders.splice(index, 1);
          }),
        ) as Disposable;
      },
      registerDocumentFormattingEditProvider: (selector: unknown, provider: Record<string, unknown>): Disposable => {
        const entry = { selector, provider };
        active.formatProviders.push(entry);
        return registerTracked(
          active,
          new Disposable(() => {
            const index = active.formatProviders.indexOf(entry);
            if (index >= 0) active.formatProviders.splice(index, 1);
          }),
        ) as Disposable;
      },
      registerDocumentRangeFormattingEditProvider: (selector: unknown, provider: Record<string, unknown>): Disposable => {
        const entry = { selector, provider };
        active.formatProviders.push(entry);
        return registerTracked(
          active,
          new Disposable(() => {
            const index = active.formatProviders.indexOf(entry);
            if (index >= 0) active.formatProviders.splice(index, 1);
          }),
        ) as Disposable;
      },
      registerHoverProvider: (selector: unknown, provider: Record<string, unknown>): Disposable => {
        const entry = { selector, provider };
        active.hoverProviders.push(entry);
        return registerTracked(
          active,
          new Disposable(() => {
            const index = active.hoverProviders.indexOf(entry);
            if (index >= 0) active.hoverProviders.splice(index, 1);
          }),
        ) as Disposable;
      },
      registerCodeActionsProvider: () => new Disposable(() => undefined),
      registerCodeLensProvider: () => new Disposable(() => undefined),
      registerDefinitionProvider: () => new Disposable(() => undefined),
      registerDocumentSymbolProvider: () => new Disposable(() => undefined),
      registerSignatureHelpProvider: () => new Disposable(() => undefined),
      registerCallHierarchyProvider: () => new Disposable(() => undefined),
      createDiagnosticCollection: (): Record<string, unknown> => ({
        name: 'diagnostics',
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        forEach: () => undefined,
        get: () => [],
        has: () => false,
        dispose: () => undefined,
        [Symbol.iterator]: function* () {},
      }),
      getDiagnostics: () => [],
      match: () => 1,
    },
    extensions: {
      getExtension: (id: string): Record<string, unknown> | undefined => {
        if (id.toLowerCase() === extensionId.toLowerCase()) return descriptor;
        const activeOther = activeExtensions.get(id);
        if (activeOther) return activeOther.descriptor;
        return undefined;
      },
      get all(): unknown[] {
        return [descriptor];
      },
      onDidChange: new ShimEventEmitter<unknown>().event,
    },
    env: {
      appName: 'OfflineMesh',
      appRoot: '/',
      appHost: 'desktop',
      language: 'en',
      machineId: 'offlinemesh-local',
      sessionId: `${Math.random().toString(36).slice(2)}`,
      uiKind: 1,
      isNewAppInstall: false,
      remoteName: undefined,
      shell: 'powershell.exe',
      openExternal: async (uri: unknown): Promise<boolean> => {
        const target = typeof uri === 'string' ? uri : String(uri);
        window.open(target, '_blank', 'noopener,noreferrer');
        return true;
      },
      asExternalUri: async (uri: unknown): Promise<unknown> => uri,
      clipboard: {
        readText: async (): Promise<string> => {
          try {
            return await navigator.clipboard.readText();
          } catch {
            return '';
          }
        },
        writeText: async (value: string): Promise<void> => {
          try {
            await navigator.clipboard.writeText(value);
          } catch {
            // Ignore clipboard failures.
          }
        },
      },
    },
    authentication: {
      getSession: async () => undefined,
      onDidChangeSessions: new ShimEventEmitter<unknown>().event,
      registerAuthenticationProvider: () => new Disposable(() => undefined),
    },
  };
  void globalCommands;
  return api;
}

// ---------------------------------------------------------------------------
// Public hooks used by the IDE (IntelliSense, Format Document, events)
// ---------------------------------------------------------------------------

function normalizeSnippetText(value: string, fileName: string): string {
  const baseName = fileName.split('/').pop() ?? fileName;
  return value
    .replace(/\$\{\d+\|([^,|}]*)[^}]*\}/g, '$1')
    .replace(/\$\{\d+:([^}]*)\}/g, '$1')
    .replace(/\$\{TM_FILENAME_BASE\}/g, baseName.replace(/\.[^.]+$/, ''))
    .replace(/\$\{TM_FILENAME\}/g, baseName)
    .replace(/\$\{([^}]*)\}/g, '$1')
    .replace(/\$[1-9]/g, '')
    .replace(/\$0/g, '');
}

function mapCompletionKind(kind: number | undefined): string {
  switch (kind) {
    case 1:
      return 'method';
    case 2:
      return 'function';
    case 3:
      return 'function';
    case 4:
      return 'property';
    case 5:
      return 'variable';
    case 6:
      return 'class';
    case 7:
      return 'interface';
    case 8:
      return 'namespace';
    case 9:
      return 'property';
    case 12:
      return 'enum';
    case 13:
      return 'keyword';
    case 14:
      return 'snippet';
    case 20:
      return 'constant';
    case 21:
      return 'struct';
    default:
      return 'text';
  }
}

export async function getExtensionCompletions(info: HostDocumentInfo): Promise<ExtensionCompletionItem[]> {
  if (activeExtensions.size === 0) return [];
  const document = makeDocument(info);
  const items: ExtensionCompletionItem[] = [];
  const seen = new Set<string>();
  const position = new Position(info.line, info.character);
  const wordMatch = /[A-Za-z0-9_$]*$/.exec(info.text.slice(0, offsetFor(info, info.line, info.character)));
  const triggerChar = wordMatch && wordMatch[0].length === 0 && info.character > 0
    ? info.text[offsetFor(info, info.line, info.character) - 1]
    : undefined;

  for (const active of activeExtensions.values()) {
    for (const entry of active.completionProviders) {
      if (!selectorMatches(entry.selector, info.languageId)) continue;
      const triggerChars = (entry as unknown as { triggerCharacters?: string[] }).triggerCharacters ?? [];
      if (triggerChar && triggerChars.length > 0 && !triggerChars.includes(triggerChar)) {
        // Still allow providers that want manual invocation only when no trigger match.
        if (wordMatch && wordMatch[0].length === 0) continue;
      }
      try {
        const provider = entry.provider as {
          provideCompletionItems?: (doc: unknown, pos: Position, token: unknown, context: unknown) => unknown;
        };
        if (typeof provider.provideCompletionItems !== 'function') continue;
        const cts = new CancellationTokenSource();
        const result = await provider.provideCompletionItems(
          document,
          position,
          cts.token,
          { triggerKind: triggerChar ? 1 : 0, triggerCharacter: triggerChar },
        );
        const rawItems: unknown[] = Array.isArray(result)
          ? result
          : result && typeof result === 'object' && Array.isArray((result as { items?: unknown[] }).items)
            ? (result as { items: unknown[] }).items
            : [];
        for (const raw of rawItems.slice(0, 100)) {
          if (!raw || typeof raw !== 'object') continue;
          const item = raw as {
            label?: string | { label?: string };
            detail?: string;
            documentation?: unknown;
            insertText?: string | { value?: string } | { value?: string; newText?: string };
            textEdit?: { newText?: string };
            kind?: number;
            sortText?: string;
          };
          const label = typeof item.label === 'string' ? item.label : item.label?.label ?? '';
          if (!label || seen.has(label)) continue;
          seen.add(label);
          const insertRaw =
            item.textEdit?.newText ??
            (typeof item.insertText === 'string'
              ? item.insertText
              : item.insertText && typeof item.insertText === 'object' && 'value' in item.insertText
                ? String(item.insertText.value ?? label)
                : label);
          let documentation = '';
          if (typeof item.documentation === 'string') documentation = item.documentation;
          else if (item.documentation && typeof item.documentation === 'object' && 'value' in item.documentation) {
            documentation = String((item.documentation as { value?: unknown }).value ?? '');
          }
          items.push({
            label,
            detail: item.detail ?? undefined,
            documentation: documentation || undefined,
            insertText: normalizeSnippetText(insertRaw, info.path),
            type: mapCompletionKind(item.kind),
            boost: 3,
          });
        }
      } catch (err) {
        bridge.log(
          'Extensions',
          `Completion provider error in ${active.record.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return items;
}

function offsetFor(info: HostDocumentInfo, line: number, character: number): number {
  const lines = info.text.split('\n');
  let offset = 0;
  for (let i = 0; i < Math.min(line, lines.length); i += 1) offset += lines[i]!.length + 1;
  return Math.min(info.text.length, offset + character);
}

export async function formatWithExtension(info: HostDocumentInfo & {
  tabSize: number;
  insertSpaces: boolean;
}): Promise<{ extensionId: string; extensionName: string; edits: ExtensionFormatEdit[] } | null> {
  if (activeExtensions.size === 0) return null;
  const document = makeDocument(info);
  for (const active of activeExtensions.values()) {
    for (const entry of active.formatProviders) {
      if (!selectorMatches(entry.selector, info.languageId)) continue;
      try {
        const provider = entry.provider as {
          provideDocumentFormattingEdits?: (
            doc: unknown,
            options: { tabSize: number; insertSpaces: boolean },
            token: unknown,
          ) => unknown;
        };
        if (typeof provider.provideDocumentFormattingEdits !== 'function') continue;
        const cts = new CancellationTokenSource();
        const result = await provider.provideDocumentFormattingEdits(
          document,
          { tabSize: info.tabSize, insertSpaces: info.insertSpaces },
          cts.token,
        );
        const rawEdits: unknown[] = Array.isArray(result) ? result : [];
        if (rawEdits.length === 0) continue;
        const offsetAt = document.offsetAt as (position: Position) => number;
        const edits: ExtensionFormatEdit[] = [];
        for (const raw of rawEdits) {
          if (!raw || typeof raw !== 'object') continue;
          const edit = raw as { range?: Range; newText?: string };
          if (!edit.range || typeof edit.newText !== 'string') continue;
          edits.push({
            from: offsetAt(edit.range.start),
            to: offsetAt(edit.range.end),
            insert: edit.newText,
          });
        }
        if (edits.length > 0) {
          return { extensionId: active.record.id, extensionName: active.record.displayName, edits };
        }
      } catch (err) {
        bridge.log(
          'Extensions',
          `Formatter error in ${active.record.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return null;
}

export function notifyHostActiveEditorChanged(info: HostDocumentInfo | null): void {
  for (const active of activeExtensions.values()) {
    try {
      active.emitters.activeEditor.fire(info ? makeTextEditor(info) : undefined);
    } catch {
      // Ignore emitter errors.
    }
  }
}

export function notifyHostDocumentSaved(info: HostDocumentInfo): void {
  for (const active of activeExtensions.values()) {
    try {
      active.emitters.saveDocument.fire(makeDocument(info));
    } catch {
      // Ignore emitter errors.
    }
  }
}

export function notifyHostDocumentChanged(info: HostDocumentInfo): void {
  for (const active of activeExtensions.values()) {
    try {
      active.emitters.changeDocument.fire({
        document: makeDocument(info),
        contentChanges: [],
        reason: undefined,
      });
    } catch {
      // Ignore emitter errors.
    }
  }
}
