import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AGENT_CHAT_STORAGE_KEY,
  AgentConfig,
  loadAgentConfig,
  saveAgentConfig,
} from '../agent/config';
import { ChatMessage, streamChat } from '../agent/client';
import {
  formatModelContext,
  getProvider,
  KeyStatus,
  PROVIDERS,
  ProviderId,
  fetchModels,
  AgentModel,
} from '../agent/providers';

export interface AgentContextFile {
  path: string;
  content: string;
}

export interface AgentPanelProps {
  open: boolean;
  onClose: () => void;
  activeFilePath: string | null;
  getWorkspaceFiles: () => AgentContextFile[];
  /** Writes/creates a workspace file and returns a short status message. */
  onApplyFile: (path: string, content: string) => Promise<string>;
  /** Executes a shell command in the IDE terminal and returns its output. */
  onRunCommand: (command: string) => Promise<string>;
}

interface ChatEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  providerId?: ProviderId;
  model?: string;
  error?: string;
}

interface MessageSegment {
  kind: 'text' | 'code';
  text?: string;
  info?: string;
  code?: string;
}

type TierFilter = 'all' | 'free' | 'paid';

const SUGGESTIONS: Array<{ label: string; prompt: string }> = [
  {
    label: 'Explain active file',
    prompt:
      'Explain what the active file does, its main components, and any potential issues.',
  },
  {
    label: 'Find bugs',
    prompt:
      'Review the workspace for bugs, edge cases, and risky code. Suggest fixes and apply complete file edits where needed.',
  },
  {
    label: 'Add comments',
    prompt:
      'Add concise, helpful comments to the active file without changing its behavior, and return the complete updated file.',
  },
  {
    label: 'Write tests',
    prompt: 'Write tests for the active file and return the complete test file content.',
  },
];

const SHELL_LANGS = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'powershell',
  'ps1',
  'cmd',
  'console',
  'terminal',
]);

export function parseMessageSegments(content: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let textBuffer: string[] = [];
  let inCode = false;
  let info = '';
  let codeBuffer: string[] = [];

  const flushText = (): void => {
    const text = textBuffer.join('\n').trim();
    if (text) segments.push({ kind: 'text', text });
    textBuffer = [];
  };

  for (const line of lines) {
    if (!inCode) {
      const open = /^\s*```(.*)$/.exec(line);
      if (open) {
        flushText();
        inCode = true;
        info = open[1].trim();
        codeBuffer = [];
      } else {
        textBuffer.push(line);
      }
    } else if (/^\s*```\s*$/.test(line)) {
      segments.push({
        kind: 'code',
        info,
        code: codeBuffer.join('\n'),
      });
      inCode = false;
      info = '';
      codeBuffer = [];
    } else {
      codeBuffer.push(line);
    }
  }
  if (inCode) {
    segments.push({ kind: 'code', info, code: codeBuffer.join('\n') });
  } else {
    flushText();
  }
  return segments;
}

function normalizeAgentPath(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

export function extractFilePathFromInfo(info: string): string | null {
  const cleaned = info.trim();
  if (!cleaned) return null;
  const direct = /^file\s*:\s*(.+)$/i.exec(cleaned);
  if (direct) {
    const path = normalizeAgentPath(direct[1]);
    return path || null;
  }
  for (const rawToken of cleaned.split(/\s+/)) {
    const token = rawToken
      .replace(/^["'`(]+|["'`):;]+$/g, '')
      .trim();
    if (!token || token.includes('://') || token.includes('=')) continue;
    if (/^file:/i.test(token)) {
      const path = normalizeAgentPath(token.slice(5));
      if (path) return path;
      continue;
    }
    const looksLikePath =
      token.includes('/') ||
      /\.[A-Za-z0-9]{1,12}$/.test(token) ||
      /^\.[\w.-]+$/.test(token);
    if (!looksLikePath) continue;
    const path = normalizeAgentPath(token);
    if (path) return path;
  }
  return null;
}

function isShellInfo(info: string): boolean {
  const first = info.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return SHELL_LANGS.has(first);
}

function buildSystemPrompt(
  files: AgentContextFile[],
  activeFilePath: string | null,
): string {
  const instructions = [
    'You are Colab Offline Agent, an expert coding assistant embedded in a local-first IDE.',
    'Be concise, accurate, and practical. Use the workspace context below when relevant.',
    'If you are unsure about something not shown, say so instead of inventing details.',
    '',
    'EDITING PROTOCOL:',
    '- To create or modify a file, reply with a fenced code block whose info string is exactly `file:<workspace-relative-path>` and put the COMPLETE final file content inside. Example:',
    '```file:src/main.ts',
    '<full file content>',
    '```',
    '- Never truncate a file or write placeholders like "// rest unchanged" inside a `file:` block; always output the whole file.',
    '- You may output several `file:` blocks in one reply when multiple files need changes.',
    '- For shell commands you want the user to run, use a fenced block tagged `bash`.',
    '- The user can click Apply on a `file:` block or Run on a `bash` block, so only emit blocks you actually want applied or executed.',
  ];

  const sorted = [...files].sort((a, b) => {
    if (a.path === activeFilePath) return -1;
    if (b.path === activeFilePath) return 1;
    return a.path.localeCompare(b.path);
  });

  const MAX_TOTAL = 60_000;
  const ACTIVE_MAX = 24_000;
  const OTHER_MAX = 10_000;
  const contextParts: string[] = [];
  let used = 0;
  let included = 0;

  for (const file of sorted) {
    if (used >= MAX_TOTAL) break;
    const limit = Math.min(
      file.path === activeFilePath ? ACTIVE_MAX : OTHER_MAX,
      MAX_TOTAL - used,
    );
    if (limit <= 0) break;
    const original = file.content ?? '';
    const truncated = original.length > limit;
    const body = truncated ? original.slice(0, limit) : original;
    contextParts.push(
      `--- FILE: ${file.path}${file.path === activeFilePath ? ' (active)' : ''} ---\n${body}${
        truncated ? '\n... [truncated]' : ''
      }`,
    );
    used += body.length;
    included += 1;
  }

  const omitted = files.length - included;
  const context =
    contextParts.length > 0
      ? contextParts.join('\n\n') +
        (omitted > 0 ? `\n\n(${omitted} more file(s) omitted to stay within context budget.)` : '')
      : '(workspace is empty)';

  return [
    ...instructions,
    '',
    `Active file: ${activeFilePath ?? '(none)'}`,
    `Workspace files (${files.length}):`,
    context,
  ].join('\n');
}

function loadStoredChat(): ChatEntry[] {
  try {
    const raw = window.localStorage.getItem(AGENT_CHAT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const entries: ChatEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (record.role !== 'user' && record.role !== 'assistant') continue;
      if (typeof record.content !== 'string') continue;
      entries.push({
        id:
          typeof record.id === 'string'
            ? record.id
            : `${record.role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: record.role,
        content: record.content,
        createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
        providerId:
          typeof record.providerId === 'string'
            ? (record.providerId as ProviderId)
            : undefined,
        model: typeof record.model === 'string' ? record.model : undefined,
        error: typeof record.error === 'string' ? record.error : undefined,
      });
    }
    return entries.slice(-40);
  } catch {
    return [];
  }
}

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Fall through to textarea fallback.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    document.body.removeChild(area);
  } catch {
    // Clipboard unavailable.
  }
}

export const AgentPanel: React.FC<AgentPanelProps> = ({
  open,
  onClose,
  activeFilePath,
  getWorkspaceFiles,
  onApplyFile,
  onRunCommand,
}) => {
  const initialConfigRef = useRef<AgentConfig | null>(null);
  if (!initialConfigRef.current) initialConfigRef.current = loadAgentConfig();
  const initialConfig = initialConfigRef.current;
  const [config, setConfig] = useState<AgentConfig>(initialConfig);
  const [keyDraft, setKeyDraft] = useState<string>(
    () => initialConfig.keys[initialConfig.providerId] ?? '',
  );
  const [customUrlDraft, setCustomUrlDraft] = useState<string>(
    () => initialConfig.customBaseUrl,
  );
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<AgentModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [modelSummary, setModelSummary] = useState('');
  const [keyStatus, setKeyStatus] = useState<KeyStatus | null>(null);
  const [tierFilter, setTierFilter] = useState<TierFilter>('all');
  const [modelQuery, setModelQuery] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [messages, setMessages] = useState<ChatEntry[]>(() => loadStoredChat());
  const [streamingId, setStreamingId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [chatError, setChatError] = useState('');
  const [actionStatus, setActionStatus] = useState<
    Record<string, { kind: 'ok' | 'err'; text: string }>
  >({});
  const [applyingBlocks, setApplyingBlocks] = useState<Record<string, boolean>>({});
  const [runningBlocks, setRunningBlocks] = useState<Record<string, boolean>>({});

  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const streamingRef = useRef(false);

  // Re-sync drafts when the panel first opens if config changed outside.
  // (Kept simple: drafts are initialized from the persisted config once.)

  useEffect(() => {
    saveAgentConfig(config);
  }, [config]);

  useEffect(() => {
    if (streamingId) return;
    try {
      window.localStorage.setItem(
        AGENT_CHAT_STORAGE_KEY,
        JSON.stringify(messages.slice(-40)),
      );
    } catch {
      // Chat persistence is best-effort.
    }
  }, [messages, streamingId]);

  const provider = getProvider(config.providerId);
  const activeKey = (config.keys[config.providerId] ?? '').trim();
  const selectedModelId = config.selectedModels[provider.id] ?? '';
  const selectedModel = models.find((model) => model.id === selectedModelId) ?? null;

  // Load/filter models whenever the provider, saved key or base URL changes.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const currentProvider = getProvider(config.providerId);
    const key = (config.keys[config.providerId] ?? '').trim();

    if (currentProvider.requiresKey && !key) {
      setModels([]);
      setModelsError('');
      setModelsLoading(false);
      setKeyStatus(null);
      setModelSummary('');
      return;
    }
    if (currentProvider.id === 'custom' && !config.customBaseUrl.trim()) {
      setModels([]);
      setModelsError('');
      setModelsLoading(false);
      setKeyStatus(null);
      setModelSummary('Enter the endpoint base URL (ending in /v1) to load models.');
      return;
    }

    setModelsLoading(true);
    setModelsError('');
    fetchModels(currentProvider.id, key, config.customBaseUrl)
      .then((result) => {
        if (cancelled) return;
        setModels(result.models);
        setKeyStatus(result.keyStatus);
        const freeCount = result.models.filter((model) => model.tier === 'free').length;
        const paidCount = result.models.filter((model) => model.tier === 'paid').length;
        const unknownCount = result.models.filter((model) => model.tier === 'unknown').length;
        const parts = [`${result.models.length} models`, `${freeCount} free`, `${paidCount} paid`];
        if (unknownCount > 0) parts.push(`${unknownCount} pricing unknown`);
        setModelSummary(parts.join(' · '));
        setConfig((prev) => {
          const existing = prev.selectedModels[currentProvider.id];
          const stillAvailable =
            Boolean(existing) && result.models.some((model) => model.id === existing);
          if (stillAvailable) return prev;
          const preferred =
            result.models.find((model) => model.tier === 'free') ?? result.models[0];
          if (!preferred) return prev;
          return {
            ...prev,
            selectedModels: {
              ...prev.selectedModels,
              [currentProvider.id]: preferred.id,
            },
          };
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setModels([]);
        setKeyStatus(null);
        setModelSummary('');
        setModelsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, config.providerId, activeKey, config.customBaseUrl, refreshTick]);

  useEffect(() => {
    const el = messagesScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, streamingId]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const freeCount = useMemo(
    () => models.filter((model) => model.tier === 'free').length,
    [models],
  );
  const paidCount = useMemo(
    () => models.filter((model) => model.tier === 'paid').length,
    [models],
  );
  const visibleModels = useMemo(() => {
    const query = modelQuery.trim().toLowerCase();
    return models.filter((model) => {
      if (tierFilter === 'free' && model.tier !== 'free') return false;
      if (tierFilter === 'paid' && model.tier !== 'paid') return false;
      if (!query) return true;
      return (
        model.id.toLowerCase().includes(query) ||
        model.name.toLowerCase().includes(query) ||
        (model.description?.toLowerCase().includes(query) ?? false)
      );
    });
  }, [models, tierFilter, modelQuery]);

  const handleProviderChange = (nextProviderId: ProviderId): void => {
    if (nextProviderId === config.providerId) return;
    setConfig((prev) => ({ ...prev, providerId: nextProviderId }));
    setKeyDraft(config.keys[nextProviderId] ?? '');
    setCustomUrlDraft(config.customBaseUrl);
    setModels([]);
    setModelsError('');
    setModelsLoading(false);
    setModelSummary('');
    setKeyStatus(null);
    setModelQuery('');
    setTierFilter('all');
    setChatError('');
  };

  const handleSaveKey = (): void => {
    const trimmedKey = keyDraft.trim();
    setConfig((prev) => ({
      ...prev,
      keys: { ...prev.keys, [prev.providerId]: trimmedKey },
      customBaseUrl:
        prev.providerId === 'custom' ? customUrlDraft.trim() : prev.customBaseUrl,
    }));
    setRefreshTick((tick) => tick + 1);
  };

  const sendPrompt = useCallback(
    async (rawText: string): Promise<void> => {
      const text = rawText.trim();
      if (!text || streamingRef.current) return;
      const activeProvider = getProvider(config.providerId);
      const key = (config.keys[config.providerId] ?? '').trim();
      const modelId = config.selectedModels[config.providerId] ?? '';
      if ((activeProvider.requiresKey || activeProvider.id === 'openrouter') && !key) {
        setChatError(
          `Enter your ${activeProvider.label} API key above before sending a message.`,
        );
        return;
      }
      if (!modelId) {
        setChatError('Select a model from the list above before sending a message.');
        return;
      }
      setChatError('');

      const userEntry: ChatEntry = {
        id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'user',
        content: text,
        createdAt: Date.now(),
      };
      const assistantId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const assistantEntry: ChatEntry = {
        id: assistantId,
        role: 'assistant',
        content: '',
        createdAt: Date.now(),
        providerId: config.providerId,
        model: modelId,
      };

      const historyEntries = [
        ...messages
          .filter(
            (entry) =>
              entry.role === 'user' ||
              (entry.role === 'assistant' && entry.content.trim().length > 0),
          )
          .slice(-24),
        userEntry,
      ];
      const history = historyEntries.map(
        (entry): ChatMessage => ({ role: entry.role, content: entry.content }),
      );

      let requestMessages: ChatMessage[] = history;
      if (config.includeContext) {
        let workspaceFiles: AgentContextFile[] = [];
        try {
          workspaceFiles = getWorkspaceFiles();
        } catch {
          workspaceFiles = [];
        }
        requestMessages = [
          {
            role: 'system',
            content: buildSystemPrompt(workspaceFiles, activeFilePath),
          },
          ...history,
        ];
      }

      setInput('');
      setMessages((prev) => [...prev.slice(-39), userEntry, assistantEntry]);
      setStreamingId(assistantId);
      streamingRef.current = true;
      const controller = new AbortController();
      abortRef.current = controller;
      let streamed = '';

      try {
        const finalText = await streamChat({
          providerId: config.providerId,
          apiKey: key,
          model: modelId,
          customBaseUrl: config.customBaseUrl,
          messages: requestMessages,
          signal: controller.signal,
          onDelta: (delta) => {
            streamed += delta;
            setMessages((prev) =>
              prev.map((entry) =>
                entry.id === assistantId ? { ...entry, content: streamed } : entry,
              ),
            );
          },
        });
        const combined = finalText || streamed;
        setMessages((prev) =>
          prev.map((entry) =>
            entry.id === assistantId
              ? {
                  ...entry,
                  content: combined.trim()
                    ? combined
                    : '(The model returned an empty response.)',
                }
              : entry,
          ),
        );
      } catch (err) {
        const aborted =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError');
        if (aborted) {
          setMessages((prev) =>
            prev.map((entry) =>
              entry.id === assistantId
                ? {
                    ...entry,
                    content: streamed
                      ? `${streamed}\n\n_(stopped)_`
                      : '_(stopped before any output)_',
                  }
                : entry,
            ),
          );
        } else {
          const message = err instanceof Error ? err.message : String(err);
          setMessages((prev) =>
            prev.map((entry) =>
              entry.id === assistantId
                ? { ...entry, content: streamed, error: message }
                : entry,
            ),
          );
        }
      } finally {
        streamingRef.current = false;
        abortRef.current = null;
        setStreamingId(null);
      }
    },
    [activeFilePath, config, getWorkspaceFiles, messages],
  );

  const handleStop = (): void => {
    abortRef.current?.abort();
  };

  const handleClearChat = (): void => {
    abortRef.current?.abort();
    setMessages([]);
    setChatError('');
    setActionStatus({});
  };

  const handleApplyFile = async (
    blockKey: string,
    path: string,
    content: string,
  ): Promise<void> => {
    setApplyingBlocks((prev) => ({ ...prev, [blockKey]: true }));
    try {
      const result = await onApplyFile(path, content);
      setActionStatus((prev) => ({
        ...prev,
        [blockKey]: { kind: 'ok', text: result },
      }));
    } catch (err) {
      setActionStatus((prev) => ({
        ...prev,
        [blockKey]: {
          kind: 'err',
          text: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setApplyingBlocks((prev) => {
        const next = { ...prev };
        delete next[blockKey];
        return next;
      });
    }
  };

  const handleApplyAll = async (
    entries: Array<{ key: string; path: string; code: string }>,
  ): Promise<void> => {
    for (const entry of entries) {
      await handleApplyFile(entry.key, entry.path, entry.code);
    }
  };

  const handleRunBlock = async (blockKey: string, code: string): Promise<void> => {
    setRunningBlocks((prev) => ({ ...prev, [blockKey]: true }));
    setActionStatus((prev) => ({
      ...prev,
      [blockKey]: { kind: 'ok', text: 'Running command…' },
    }));
    try {
      const output = await onRunCommand(code);
      setActionStatus((prev) => ({
        ...prev,
        [blockKey]: {
          kind: 'ok',
          text: output.trim() ? output.trimEnd() : 'Command finished with no output.',
        },
      }));
    } catch (err) {
      setActionStatus((prev) => ({
        ...prev,
        [blockKey]: {
          kind: 'err',
          text: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setRunningBlocks((prev) => {
        const next = { ...prev };
        delete next[blockKey];
        return next;
      });
    }
  };

  if (!open) return null;

  return (
    <aside className="agent-panel" aria-label="AI Agent">
      <div className="agent-panel__header">
        <div>
          <div className="eyebrow">AI AGENT</div>
          <h2>Agent</h2>
        </div>
        <div className="agent-panel__header-actions">
          <button
            type="button"
            className="agent-icon-btn"
            onClick={handleClearChat}
            title="New chat (clear conversation)"
            disabled={messages.length === 0 && streamingId === null}
          >
            New
          </button>
          <button
            type="button"
            className="agent-icon-btn agent-panel__close"
            onClick={onClose}
            aria-label="Close AI agent panel"
          >
            ×
          </button>
        </div>
      </div>

      <section className="agent-section">
        <label className="agent-label" htmlFor="agent-provider-select">
          Provider
        </label>
        <select
          id="agent-provider-select"
          className="agent-select"
          value={provider.id}
          onChange={(event) => handleProviderChange(event.target.value as ProviderId)}
        >
          {PROVIDERS.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <p className="agent-hint">{provider.description}</p>

        {provider.id === 'custom' && (
          <div className="agent-field">
            <label className="agent-label" htmlFor="agent-base-url">
              Base URL
            </label>
            <input
              id="agent-base-url"
              className="agent-input"
              type="url"
              placeholder="http://localhost:1234/v1"
              value={customUrlDraft}
              onChange={(event) => setCustomUrlDraft(event.target.value)}
              spellCheck={false}
            />
          </div>
        )}

        {provider.id === 'ollama' ? (
          <p className="agent-hint">{provider.note}</p>
        ) : (
          <>
            <label className="agent-label" htmlFor="agent-api-key">
              {provider.requiresKey
                ? 'API key'
                : 'API key (optional to browse models, required to chat)'}
            </label>
            <div className="agent-key-row">
              <input
                id="agent-api-key"
                className={`agent-input ${
                  keyStatus && !keyStatus.ok ? 'is-invalid' : ''
                }`}
                type={showKey ? 'text' : 'password'}
                placeholder={provider.keyPlaceholder || 'Paste API key'}
                value={keyDraft}
                onChange={(event) => setKeyDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    handleSaveKey();
                  }
                }}
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="button"
                className="agent-mini-btn"
                onClick={() => setShowKey((value) => !value)}
                title={showKey ? 'Hide API key' : 'Show API key'}
              >
                {showKey ? 'Hide' : 'Show'}
              </button>
            </div>
            <div className="agent-key-actions">
              <button
                type="button"
                className="agent-btn agent-btn--primary"
                onClick={handleSaveKey}
                disabled={modelsLoading}
              >
                {modelsLoading ? 'Loading…' : 'Save & load models'}
              </button>
              {provider.keyUrl && (
                <a
                  className="agent-link"
                  href={provider.keyUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Get API key ↗
                </a>
              )}
            </div>
            <p className="agent-hint agent-hint--privacy">
              Your key is stored only in this browser and sent directly to{' '}
              {provider.label}.
            </p>
          </>
        )}

        {keyStatus && (
          <div
            className={`agent-key-status ${
              keyStatus.ok ? 'is-ok' : 'is-err'
            }`}
            role="status"
          >
            {keyStatus.ok ? '✓ ' : '! '}
            {keyStatus.message}
          </div>
        )}
      </section>

      <section className="agent-section agent-models">
        <div className="agent-section__head">
          <span className="agent-label">Models</span>
          <button
            type="button"
            className="agent-mini-btn"
            onClick={() => setRefreshTick((tick) => tick + 1)}
            disabled={modelsLoading}
            title="Refresh the model list from the provider"
          >
            {modelsLoading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
        {modelSummary && (
          <div className="agent-models__summary">{modelSummary}</div>
        )}
        {provider.note && <p className="agent-hint">{provider.note}</p>}
        {modelsError && (
          <div className="agent-error" role="alert">
            {modelsError}
          </div>
        )}
        {models.length > 0 && (
          <>
            <div className="agent-models__filters">
              <div
                className="agent-tier-tabs"
                role="tablist"
                aria-label="Filter models by free or paid"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tierFilter === 'all'}
                  className={tierFilter === 'all' ? 'is-active' : ''}
                  onClick={() => setTierFilter('all')}
                >
                  All ({models.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tierFilter === 'free'}
                  className={`${tierFilter === 'free' ? 'is-active ' : ''}is-free`}
                  onClick={() => setTierFilter('free')}
                >
                  Free ({freeCount})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tierFilter === 'paid'}
                  className={`${tierFilter === 'paid' ? 'is-active ' : ''}is-paid`}
                  onClick={() => setTierFilter('paid')}
                >
                  Paid ({paidCount})
                </button>
              </div>
              <input
                className="agent-input agent-input--search"
                type="search"
                placeholder="Search models…"
                value={modelQuery}
                onChange={(event) => setModelQuery(event.target.value)}
              />
            </div>
            <div
              className="agent-model-list"
              role="listbox"
              aria-label="Available models"
            >
              {visibleModels.length === 0 && (
                <div className="agent-hint">No models match this filter/search.</div>
              )}
              {visibleModels.map((model) => {
                const selected = model.id === selectedModelId;
                const ctx = formatModelContext(model.contextLength);
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`agent-model ${selected ? 'is-selected' : ''}`}
                    onClick={() =>
                      setConfig((prev) => ({
                        ...prev,
                        selectedModels: {
                          ...prev.selectedModels,
                          [provider.id]: model.id,
                        },
                      }))
                    }
                    title={model.description || model.id}
                  >
                    <div className="agent-model__top">
                      <span className="agent-model__name">{model.name}</span>
                      <span
                        className={`agent-model__badge agent-model__badge--${model.tier}`}
                      >
                        {model.tierLabel}
                      </span>
                    </div>
                    <div className="agent-model__meta">
                      <span className="agent-model__id">{model.id}</span>
                      {ctx && <span>{ctx}</span>}
                    </div>
                    {model.priceLabel && (
                      <div className="agent-model__price">{model.priceLabel}</div>
                    )}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </section>

      <section className="agent-chat">
        <div className="agent-chat__selected">
          <span className="agent-label">Chat model</span>
          {selectedModel ? (
            <span className="agent-chat__selected-name" title={selectedModel.id}>
              {selectedModel.name}
              <span
                className={`agent-model__badge agent-model__badge--${selectedModel.tier}`}
              >
                {selectedModel.tierLabel}
              </span>
            </span>
          ) : selectedModelId ? (
            <span className="agent-chat__selected-name">{selectedModelId}</span>
          ) : (
            <span className="agent-hint">No model selected</span>
          )}
        </div>

        <div className="agent-messages" ref={messagesScrollRef}>
          {messages.length === 0 && (
            <div className="agent-empty">
              <div className="agent-empty__icon" aria-hidden="true">
                ✦
              </div>
              <p className="agent-empty__title">Ask the agent about your code</p>
              <p className="agent-hint">
                It can read your workspace context, answer questions, and propose
                complete file edits you can apply with one click.
              </p>
              <div className="agent-suggestions">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion.label}
                    type="button"
                    className="agent-suggestion"
                    disabled={streamingId !== null}
                    onClick={() => void sendPrompt(suggestion.prompt)}
                  >
                    {suggestion.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((message) => {
            const isStreamingMessage = streamingId === message.id;
            const segments =
              message.role === 'assistant'
                ? parseMessageSegments(message.content)
                : [];
            const fileBlocks: Array<{ key: string; path: string; code: string }> = [];
            if (message.role === 'assistant') {
              segments.forEach((segment, index) => {
                if (segment.kind === 'code' && segment.code !== undefined) {
                  const filePath = extractFilePathFromInfo(segment.info ?? '');
                  if (filePath) {
                    fileBlocks.push({
                      key: `${message.id}:${index}`,
                      path: filePath,
                      code: segment.code,
                    });
                  }
                }
              });
            }
            return (
              <div
                key={message.id}
                className={`agent-msg agent-msg--${message.role}`}
              >
                <div className="agent-msg__meta">
                  <span>{message.role === 'user' ? 'You' : 'Agent'}</span>
                  {message.role === 'assistant' && message.model && (
                    <span className="agent-msg__model" title={message.model}>
                      {getProvider(message.providerId ?? provider.id).label} ·{' '}
                      {message.model}
                    </span>
                  )}
                </div>
                {message.role === 'user' ? (
                  <div className="agent-msg__bubble agent-msg__bubble--user">
                    {message.content}
                  </div>
                ) : (
                  <div className="agent-msg__bubble agent-msg__bubble--assistant">
                    {segments.length === 0 && isStreamingMessage && (
                      <span className="agent-typing">Thinking…</span>
                    )}
                    {segments.map((segment, index) => {
                      if (segment.kind === 'text') {
                        return (
                          <p key={index} className="agent-msg__text">
                            {segment.text}
                          </p>
                        );
                      }
                      const code = segment.code ?? '';
                      const info = segment.info ?? '';
                      const filePath = extractFilePathFromInfo(info);
                      const shell = isShellInfo(info);
                      const blockKey = `${message.id}:${index}`;
                      const status = actionStatus[blockKey];
                      const applying = Boolean(applyingBlocks[blockKey]);
                      const running = Boolean(runningBlocks[blockKey]);
                      return (
                        <div key={index} className="agent-code">
                          <div className="agent-code__header">
                            <span className="agent-code__lang">
                              {filePath
                                ? `file: ${filePath}`
                                : shell
                                  ? 'shell command'
                                  : info || 'code'}
                            </span>
                            <div className="agent-code__actions">
                              <button
                                type="button"
                                className="agent-mini-btn"
                                onClick={() => void copyText(code)}
                                title="Copy code"
                              >
                                Copy
                              </button>
                              {filePath && (
                                <button
                                  type="button"
                                  className="agent-mini-btn agent-mini-btn--primary"
                                  disabled={isStreamingMessage || applying}
                                  onClick={() =>
                                    void handleApplyFile(blockKey, filePath, code)
                                  }
                                >
                                  {applying ? 'Applying…' : 'Apply'}
                                </button>
                              )}
                              {shell && (
                                <button
                                  type="button"
                                  className="agent-mini-btn agent-mini-btn--primary"
                                  disabled={isStreamingMessage || running}
                                  onClick={() => void handleRunBlock(blockKey, code)}
                                >
                                  {running ? 'Running…' : 'Run'}
                                </button>
                              )}
                            </div>
                          </div>
                          <pre className="agent-code__pre">
                            <code>{code}</code>
                          </pre>
                          {status && (
                            <div
                              className={`agent-code__status agent-code__status--${status.kind}`}
                            >
                              {status.text}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {message.error && (
                      <div className="agent-msg__error" role="alert">
                        {message.error}
                      </div>
                    )}
                    {!isStreamingMessage && fileBlocks.length > 1 && (
                      <div className="agent-msg__actions">
                        <button
                          type="button"
                          className="agent-btn agent-btn--secondary"
                          onClick={() => void handleApplyAll(fileBlocks)}
                        >
                          Apply all {fileBlocks.length} files
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {chatError && (
          <div className="agent-error" role="alert">
            {chatError}
          </div>
        )}

        <div className="agent-composer">
          <textarea
            className="agent-textarea"
            rows={3}
            placeholder={
              streamingId
                ? 'Agent is responding…'
                : 'Ask the agent to explain, fix, or edit your code… (Enter to send, Shift+Enter for newline)'
            }
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                if (!streamingId) void sendPrompt(input);
              }
            }}
            disabled={streamingId !== null}
          />
          <div className="agent-composer__row">
            <label
              className="agent-context-toggle"
              title="Send the active file and workspace files as context"
            >
              <input
                type="checkbox"
                checked={config.includeContext}
                onChange={(event) =>
                  setConfig((prev) => ({
                    ...prev,
                    includeContext: event.target.checked,
                  }))
                }
              />
              Workspace context
            </label>
            {streamingId ? (
              <button
                type="button"
                className="agent-btn agent-btn--danger"
                onClick={handleStop}
              >
                Stop
              </button>
            ) : (
              <button
                type="button"
                className="agent-btn agent-btn--primary"
                onClick={() => void sendPrompt(input)}
                disabled={!input.trim()}
              >
                Send
              </button>
            )}
          </div>
        </div>
      </section>
    </aside>
  );
};
