import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { FileId, SyncState } from '@offlinemesh/contracts';
import {
  deriveSyncState,
  getCollaborativeFileDocName,
  getFileText,
} from '@offlinemesh/crdt-engine';
import { extractFileSymbols, WorkspaceSymbolItem } from './editor/autocomplete';
import {
  createPythonEnvironment,
  installPythonPackage,
  runPythonInBrowser,
} from './editor/pythonRunner';
import { AgentPanel } from './components/AgentPanel';
import { ConflictJournal } from '@offlinemesh/conflict-engine';
import { SyncStatusBadge } from './components/SyncStatusBadge';
import { CodeEditor, CodeEditorHandle, CursorPosition } from './components/CodeEditor';
import { ConflictPanel } from './components/ConflictPanel';
import { EditorTabs } from './components/EditorTabs';
import { ThemePicker } from './components/ThemePicker';
import { TypingIndicator } from './components/TypingIndicator';
import { CommandItem, CommandPalette, TextSearchHit } from './components/CommandPalette';
import { MenuBar, MenuGroup } from './components/MenuBar';
import { OutputLogEntry, WorkbenchPanel, WorkbenchTab } from './components/WorkbenchPanel';
import {
  NavigatorSidebar,
  NavigatorTab,
  parseDocumentSymbols,
} from './components/NavigatorSidebar';
import { EditorMinimap } from './components/EditorMinimap';
import { EditorSettings, EditorSettingsModal } from './components/EditorSettingsModal';
import {
  CollaborationPanel,
} from './components/CollaborationPanel';
import {
  CloudCollab,
  CloudCollabConfig,
  CloudCollabStatus,
} from './collaboration/cloud-collab';
import { PeerMesh, PeerMeshStatus, PeerVoiceState } from './collaboration/peer-mesh';

const RemoteAudioPlayer: React.FC<{ stream: MediaStream }> = ({ stream }) => {
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    void el.play().catch(() => undefined);
  }, [stream]);
  return <audio ref={ref} autoPlay playsInline style={{ display: 'none' }} />;
};
import { PresencePeer } from './collaboration/presence';
import { detectLanguage } from './languages';
import {
  DEFAULT_THEME_ID,
  THEMES,
  applyTheme,
  getTheme,
} from './themes';
import {
  DEMO_PROJECT_ID,
  DEMO_USER_ID,
  WorkspaceFileSession,
  workspaceStore,
} from './workspace/store';

const INITIAL_PEER_STATUS: PeerMeshStatus = {
  state: 'idle',
  mode: 'lan',
  role: null,
  peerCount: 0,
  message: 'Starting local collaboration…',
};

const INITIAL_CLOUD_STATUS: CloudCollabStatus = {
  state: 'idle',
  message: 'Remote server is disconnected',
};

function readStoredTheme(): string {
  try {
    return window.localStorage.getItem('offlinemesh.theme') ?? DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

function readStoredTypingFx(): boolean {
  try {
    const raw = window.localStorage.getItem('offlinemesh.typingFx');
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  fontSize: 13.5,
  tabSize: 2,
  wordWrap: false,
  minimap: true,
  typingEffects: true,
  autoRecommend: true,
  groqApiKey: '',
  groqFallbackApiKey: '',
  groqModel: 'openai/gpt-oss-20b',
};

function readStoredEditorSettings(): EditorSettings {
  try {
    const raw = window.localStorage.getItem('offlinemesh.editorSettings');
    if (!raw) return { ...DEFAULT_EDITOR_SETTINGS, typingEffects: readStoredTypingFx() };
    const parsed = JSON.parse(raw) as Partial<EditorSettings>;
    return { ...DEFAULT_EDITOR_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_EDITOR_SETTINGS, typingEffects: readStoredTypingFx() };
  }
}

export const App: React.FC = () => {
  const snapshot = useSyncExternalStore(
    workspaceStore.subscribe,
    workspaceStore.getSnapshot,
  );
  const files = snapshot.files;

  const journal = useMemo(() => new ConflictJournal(), []);
  const [activeFileId, setActiveFileId] = useState<FileId | null>(
    () => files[0]?.fileId ?? null,
  );
  const [openTabIds, setOpenTabIds] = useState<FileId[]>(() =>
    files[0] ? [files[0].fileId] : [],
  );
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [themeId, setThemeId] = useState<string>(readStoredTheme);
  const [editorSettings, setEditorSettings] = useState<EditorSettings>(readStoredEditorSettings);
  const typingEffectsEnabled = editorSettings.typingEffects;
  const setTypingEffectsEnabled = useCallback(
    (updater: boolean | ((prev: boolean) => boolean)) => {
      setEditorSettings((prev) => ({
        ...prev,
        typingEffects: typeof updater === 'function' ? updater(prev.typingEffects) : updater,
      }));
    },
    [],
  );
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [navigatorTab, setNavigatorTab] = useState<NavigatorTab>('files');
  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [paletteInitialQuery, setPaletteInitialQuery] = useState<string>('');
  const [panelOpen, setPanelOpen] = useState<boolean>(false);
  const [panelTab, setPanelTab] = useState<WorkbenchTab>('terminal');
  const [terminalCwd, setTerminalCwd] = useState<string>('.');
  const [outputLogs, setOutputLogs] = useState<OutputLogEntry[]>(() => [
    {
      id: 'init-1',
      timestamp: new Date().toLocaleTimeString(),
      source: 'CRDT',
      message: 'Colab Offline Yjs + IndexedDB workspace initialized.',
    },
  ]);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [localPersisted, setLocalPersisted] = useState<boolean>(false);
  const [hasLocalError, setHasLocalError] = useState<boolean>(false);
  const [collabOpen, setCollabOpen] = useState<boolean>(true);
  const [agentOpen, setAgentOpen] = useState<boolean>(false);
  const [voiceState, setVoiceState] = useState<PeerVoiceState>({
    micEnabled: false,
    remoteStreams: [],
  });
  const [mesh, setMesh] = useState<PeerMesh | null>(null);
  const [peerStatus, setPeerStatus] = useState<PeerMeshStatus>(INITIAL_PEER_STATUS);
  const [presence, setPresence] = useState<PresencePeer[]>([]);
  const [cloudStatus, setCloudStatus] = useState<CloudCollabStatus>(INITIAL_CLOUD_STATUS);
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1 });
  const cloudRef = useRef<CloudCollab | null>(null);
  const editorRef = useRef<CodeEditorHandle | null>(null);
  const previousFileRef = useRef<FileId | null>(activeFileId);

  const activeFile = files.find((file) => file.fileId === activeFileId) ?? null;
  const activeSession: WorkspaceFileSession | undefined = activeFile
    ? workspaceStore.getSession(activeFile.fileId)
    : undefined;
  const activeLanguage = activeFile ? detectLanguage(activeFile.path) : null;
  const activeDocumentName =
    activeSession?.docName ??
    (activeFile
      ? getCollaborativeFileDocName(DEMO_PROJECT_ID, activeFile.fileId)
      : 'offlinemesh:project:demo-project:file:…');

  useEffect(() => {
    applyTheme(themeId);
    try {
      window.localStorage.setItem('offlinemesh.theme', themeId);
    } catch {
      // Theme persistence is best-effort when storage is blocked.
    }
  }, [themeId]);

  useEffect(() => {
    try {
      window.localStorage.setItem('offlinemesh.typingFx', String(typingEffectsEnabled));
      window.localStorage.setItem('offlinemesh.editorSettings', JSON.stringify(editorSettings));
    } catch {
      // Best-effort preference persistence.
    }
  }, [typingEffectsEnabled, editorSettings]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && event.shiftKey && key === 'p') {
        event.preventDefault();
        setPaletteInitialQuery('>');
        setPaletteOpen(true);
      } else if (mod && event.shiftKey && key === 'o') {
        event.preventDefault();
        setPaletteInitialQuery('@');
        setPaletteOpen(true);
      } else if (mod && event.shiftKey && key === 'f') {
        event.preventDefault();
        setPaletteInitialQuery('%');
        setPaletteOpen(true);
      } else if ((mod && (key === 'k' || key === 'p')) || event.key === 'F1') {
        event.preventDefault();
        setPaletteInitialQuery(event.key === 'F1' ? '>' : '');
        setPaletteOpen(true);
      } else if (mod && event.key === '`') {
        event.preventDefault();
        setPanelTab('terminal');
        setPanelOpen((open) => !open);
      } else if (mod && key === 'b') {
        event.preventDefault();
        setSidebarOpen((open) => !open);
      } else if (mod && event.key === ',') {
        event.preventDefault();
        setSettingsOpen((open) => !open);
      } else if (mod && key === 's') {
        event.preventDefault();
        if (activeSession) {
          void activeSession.persistence.flush().then((ok) => {
            if (ok) {
              setLocalPersisted(true);
              appendLog('Save', `Flushed ${activeFile?.path ?? 'file'} to IndexedDB.`);
            }
          });
        }
      } else if (mod && key === 'g') {
        event.preventDefault();
        const raw = window.prompt('Go to line number:');
        const num = Number(raw);
        if (Number.isFinite(num) && num >= 1) handleJumpToLine(num, 1);
      } else if (mod && key === 'w') {
        event.preventDefault();
        if (activeFileId) closeFileTab(activeFileId);
      } else if (mod && event.key === '=') {
        event.preventDefault();
        setEditorSettings((s) => ({ ...s, fontSize: Math.min(20, +(s.fontSize + 1).toFixed(1)) }));
      } else if (mod && event.key === '-') {
        event.preventDefault();
        setEditorSettings((s) => ({ ...s, fontSize: Math.max(11, +(s.fontSize - 1).toFixed(1)) }));
      } else if (mod && event.key === '0') {
        event.preventDefault();
        setEditorSettings((s) => ({ ...s, fontSize: 13.5 }));
      } else if (event.key === 'F5') {
        event.preventDefault();
        void handleRunActiveFile();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    const onOnline = (): void => setIsOnline(true);
    const onOffline = (): void => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (files.length === 0) {
      setActiveFileId(null);
      setOpenTabIds([]);
      return;
    }
    const existingIds = new Set(files.map((f) => f.fileId));
    setOpenTabIds((prev) => {
      const kept = prev.filter((id) => existingIds.has(id));
      // The manifest hydrates from IndexedDB asynchronously after mount, so
      // open the first file automatically once the workspace becomes ready.
      return kept.length > 0 ? kept : [files[0]!.fileId];
    });
    setActiveFileId((current) => {
      if (current && existingIds.has(current)) return current;
      return files[0]!.fileId;
    });
  }, [files]);

  const openFileTab = useCallback((fileId: FileId): void => {
    setOpenTabIds((prev) => (prev.includes(fileId) ? prev : [...prev, fileId]));
    setActiveFileId(fileId);
  }, []);

  const closeFileTab = useCallback(
    (fileId: FileId): void => {
      setOpenTabIds((prev) => {
        const next = prev.filter((id) => id !== fileId);
        if (activeFileId === fileId) {
          const idx = prev.indexOf(fileId);
          const fallback = next[Math.min(idx, next.length - 1)] ?? null;
          setActiveFileId(fallback);
        }
        return next;
      });
    },
    [activeFileId],
  );

  const openTabs = useMemo(
    () =>
      openTabIds
        .map((id) => files.find((f) => f.fileId === id))
        .filter((f): f is NonNullable<typeof f> => Boolean(f)),
    [files, openTabIds],
  );

  useEffect(() => {
    if (activeFileId) {
      workspaceStore.setActiveFile(activeFileId);
    }
  }, [activeFileId]);

  useEffect(() => {
    const peerMesh = new PeerMesh(workspaceStore, {
      onStatus: setPeerStatus,
      onVoiceChange: (voice) => {
        setVoiceState(voice);
        if (voice.error) {
          appendLog('Voice', voice.error);
        }
      },
      onDivergence: (ev) => {
        journal.recordConflict({
          projectId: DEMO_PROJECT_ID,
          fileId: ev.fileId,
          conflictKind: 'text_overlap',
          bundle: {
            baseContent: ev.localContent,
            localContent: ev.localContent,
            remoteContent: ev.remoteContent,
            mergedContent: ev.mergedContent,
          },
          evidence: [`Incoming offline changes from ${ev.peerName}`],
        });
        setConflictRevision((r) => r + 1);
        appendLog(
          'Sync Capsule',
          `Held incoming changes from ${ev.peerName} for review instead of silently merging.`,
        );
        return true;
      },
    });
    peerMesh.start();
    setMesh(peerMesh);

    const cloud = new CloudCollab(setCloudStatus);
    cloudRef.current = cloud;

    return () => {
      cloud.disconnect();
      cloudRef.current = null;
      peerMesh.dispose();
      setMesh(null);
      setPeerStatus(INITIAL_PEER_STATUS);
      setCloudStatus(INITIAL_CLOUD_STATUS);
    };
  }, []);

  useEffect(() => {
    if (previousFileRef.current === activeFileId) return;
    previousFileRef.current = activeFileId;
    cloudRef.current?.disconnect();
    setCloudStatus({
      state: 'idle',
      message: 'Remote server is disconnected',
    });
  }, [activeFileId]);

  useEffect(() => {
    if (!activeSession) {
      setPresence([]);
      return;
    }
    const buildPresence = (): PresencePeer[] => {
      const next: PresencePeer[] = [];
      activeSession.awareness.getStates().forEach((state, clientId) => {
        if (clientId === activeSession.awareness.clientID) return;
        const user = state.user as { name?: unknown; color?: unknown } | undefined;
        next.push({
          id: String(clientId),
          name: typeof user?.name === 'string' ? user.name : 'Remote peer',
          color: typeof user?.color === 'string' ? user.color : '#38bdf8',
          typing: state.typing === true,
          activeFileId:
            typeof state.activeFileId === 'string' ? state.activeFileId : undefined,
          transport: 'webrtc',
        });
      });
      return next.sort((a, b) => a.id.localeCompare(b.id));
    };
    const samePresence = (a: PresencePeer[], b: PresencePeer[]): boolean =>
      a.length === b.length &&
      a.every(
        (peer, index) =>
          peer.id === b[index]!.id &&
          peer.name === b[index]!.name &&
          peer.color === b[index]!.color &&
          peer.typing === b[index]!.typing &&
          peer.activeFileId === b[index]!.activeFileId,
      );
    // Local awareness updates (cursor moves, typing timestamps) fire on every
    // keystroke; only remote-origin changes can alter the peer list.
    const handleAwareness = (_delta: unknown, origin?: unknown): void => {
      if (origin === 'local') return;
      const next = buildPresence();
      setPresence((current) => (samePresence(current, next) ? current : next));
    };
    handleAwareness(undefined, 'remote');
    activeSession.awareness.on('change', handleAwareness);
    return () => {
      activeSession.awareness.off('change', handleAwareness);
    };
  }, [activeSession]);

  useEffect(() => {
    if (!activeSession) {
      setLocalPersisted(false);
      return;
    }
    let mounted = true;
    setLocalPersisted(false);
    void activeSession.persistence.whenSynced
      .catch(() => false)
      .then((ok) => {
        if (!mounted) return;
        setLocalPersisted(ok);
        setHasLocalError(!ok);
      });
    return () => {
      mounted = false;
    };
  }, [activeSession]);

  const [conflictRevision, setConflictRevision] = useState(0);
  const conflicts = useMemo(
    () => journal.listByProject(DEMO_PROJECT_ID),
    [journal, conflictRevision],
  );
  const syncState: SyncState = deriveSyncState({
    isOnline,
    hasLocalError,
    hasUnresolvedConflicts: conflicts.some((c) => c.status !== 'resolved'),
    localPersisted,
    pendingUpdates: 0,
    isSyncing:
      cloudStatus.state === 'connecting' || peerStatus.state === 'connecting',
    serverAcked: cloudStatus.state === 'synced' ? true : undefined,
  });

  const handleCreateFileWithContent = useCallback((path: string, template = ''): void => {
    const existing = workspaceStore.getSnapshot().files.find((f) => f.path === path);
    if (existing) {
      setActiveFileId(existing.fileId);
      return;
    }
    try {
      const record = workspaceStore.createFile(path);
      if (template) {
        const session = workspaceStore.getSession(record.fileId);
        if (session && session.text.length === 0) {
          session.text.insert(0, template);
        }
      }
      openFileTab(record.fileId);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'Could not create file');
    }
  }, [openFileTab]);

  const handleCreateFile = useCallback((): void => {
    const name = window.prompt('New file path (e.g. .env or src/utils/format.py):');
    if (!name?.trim()) return;
    handleCreateFileWithContent(name);
  }, [handleCreateFileWithContent]);

  const handleRenameFile = useCallback((fileId: FileId, newPath: string): string | null => {
    const trimmed = newPath.trim();
    if (!trimmed) return 'File path is required.';
    const duplicate = workspaceStore
      .getSnapshot()
      .files.find((file) => file.path === trimmed && file.fileId !== fileId);
    if (duplicate) return `A file already exists at "${trimmed}".`;
    const updated = workspaceStore.renameFile(fileId, trimmed);
    if (!updated) {
      return 'That file path is invalid or already unavailable.';
    }
    return null;
  }, []);

  const handleDeleteFile = useCallback((fileId: FileId): void => {
    workspaceStore.deleteFile(fileId);
  }, []);

  const handleActivity = useCallback((): void => {
    if (activeFileId) {
      workspaceStore.markTyping(activeFileId);
    }
  }, [activeFileId]);

  const handleCursorChange = useCallback((position: CursorPosition): void => {
    setCursor(position);
  }, []);

  const handleCloudConnect = useCallback(
    (config: CloudCollabConfig): void => {
      if (!activeSession) {
        setCloudStatus({
          state: 'error',
          message: 'Select a file before connecting to a remote server',
        });
        return;
      }
      cloudRef.current?.connect(activeSession, config);
    },
    [activeSession],
  );

  const handleCloudDisconnect = useCallback((): void => {
    cloudRef.current?.disconnect();
    setCloudStatus({
      state: 'idle',
      message: 'Remote server is disconnected',
    });
  }, []);

  const handleUserNameChange = useCallback((name: string): void => {
    workspaceStore.setUserName(name);
  }, []);

  const appendLog = useCallback((source: string, message: string): void => {
    setOutputLogs((prev) => [
      ...prev.slice(-99),
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toLocaleTimeString(),
        source,
        message,
      },
    ]);
  }, []);

  const openPaletteMode = useCallback((prefix: string): void => {
    setPaletteInitialQuery(prefix);
    setPaletteOpen(true);
  }, []);

  const handleJumpToLine = useCallback((line: number, column = 1): void => {
    editorRef.current?.jumpToLine(line, column);
  }, []);

  const handleSelectFileAndLine = useCallback(
    (fileId: FileId, line?: number): void => {
      openFileTab(fileId);
      if (line !== undefined) {
        window.setTimeout(() => {
          editorRef.current?.jumpToLine(line, 1);
        }, 40);
      }
    },
    [openFileTab],
  );

  const handleSelectSidebarTab = useCallback(
    (tab: NavigatorTab): void => {
      if (sidebarOpen && navigatorTab === tab) {
        setSidebarOpen(false);
      } else {
        setNavigatorTab(tab);
        setSidebarOpen(true);
      }
    },
    [navigatorTab, sidebarOpen],
  );

  const handleSearchWorkspaceText = useCallback(
    (query: string): TextSearchHit[] => {
      const q = query.toLowerCase();
      const hits: TextSearchHit[] = [];
      for (const f of files) {
        const session = workspaceStore.getSession(f.fileId);
        if (!session) continue;
        const lines = session.text.toString().split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i]!.toLowerCase().includes(q)) {
            hits.push({
              fileId: f.fileId,
              filePath: f.path,
              line: i + 1,
              preview: lines[i]!,
            });
            if (hits.length >= 60) return hits;
          }
        }
      }
      return hits;
    },
    [files],
  );

  const handleReplaceAllInWorkspace = useCallback(
    (query: string, replacement: string): { filesUpdated: number; replacements: number } => {
      if (!query) return { filesUpdated: 0, replacements: 0 };
      let filesUpdated = 0;
      let replacements = 0;
      for (const f of files) {
        const session = workspaceStore.getSession(f.fileId);
        if (!session) continue;
        const original = session.text.toString();
        if (!original.includes(query)) continue;
        const parts = original.split(query);
        const count = parts.length - 1;
        if (count > 0) {
          session.doc.transact(() => {
            session.text.delete(0, session.text.length);
            session.text.insert(0, parts.join(replacement));
          });
          filesUpdated += 1;
          replacements += count;
        }
      }
      if (replacements > 0) {
        appendLog('Replace', `Replaced ${replacements} occurrence(s) across ${filesUpdated} file(s).`);
      }
      return { filesUpdated, replacements };
    },
    [appendLog, files],
  );

  const handleRunActiveFile = useCallback(async (): Promise<string> => {
    if (!activeFile || !activeSession) {
      return 'No active file selected.';
    }
    const code = activeSession.text.toString();
    setPanelOpen(true);
    setPanelTab('output');
    appendLog('Run', `Running ${activeFile.path}…`);

    try {
      const response = await fetch('http://localhost:4000/api/v1/terminal/run-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: activeFile.path, content: code }),
      });
      if (response.ok) {
        const result = (await response.json()) as {
          exitCode: number;
          stdout: string;
          stderr: string;
        };
        const out = [result.stdout.trimEnd(), result.stderr.trimEnd()]
          .filter(Boolean)
          .join('\n') || `(finished with exit code ${result.exitCode})`;
        appendLog('Run', `${activeFile.path} (exit ${result.exitCode}):\n${out}`);
        return out;
      }
    } catch {
      // Fall back to in-browser JS sandbox when API is offline.
    }

    const isPy = /\.py$/i.test(activeFile.path);
    if (isPy) {
      appendLog('Run', 'Loading in-browser Python (Pyodide)…');
      try {
        const res = await runPythonInBrowser(code);
        const msg = `${activeFile.path} (browser Python):\n${res.output}`;
        appendLog('Run', msg);
        return msg;
      } catch (err) {
        const msg = `Python browser error: ${err instanceof Error ? err.message : String(err)}`;
        appendLog('Run', msg);
        return msg;
      }
    }

    const isJs = /\.(js|mjs|cjs)$/i.test(activeFile.path);
    if (!isJs) {
      const msg = `Backend offline; browser fallback only runs .js and .py files (${activeFile.path}).`;
      appendLog('Run', msg);
      return msg;
    }

    const logs: string[] = [];
    const sandboxConsole = {
      log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => logs.push(`[warn] ${args.map(String).join(' ')}`),
      error: (...args: unknown[]) => logs.push(`[error] ${args.map(String).join(' ')}`),
    };
    try {
      const fn = new Function('console', code);
      const ret = fn(sandboxConsole);
      if (ret !== undefined) logs.push(String(ret));
      const out = logs.length > 0 ? logs.join('\n') : '(executed with no console output)';
      appendLog('Run', `${activeFile.path} ->\n${out}`);
      return out;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      appendLog('Run', `${activeFile.path} error: ${errMsg}`);
      return `Error: ${errMsg}`;
    }
  }, [activeFile, activeSession, appendLog]);

  const handleTerminalCommand = useCallback(
    async (raw: string): Promise<string> => {
      const parts = raw.trim().split(/\s+/);
      const cmd = parts[0]?.toLowerCase() ?? '';
      const arg = parts.slice(1).join(' ');

      if ((cmd === 'python' || cmd === 'python3') && parts[1] === '-m' && parts[2] === 'venv') {
        const envName = parts[3] || '.venv';
        const res = await createPythonEnvironment(envName);
        appendLog('Python', res.output);
        return res.output;
      }
      if ((cmd === 'pip' || cmd === 'pip3') && parts[1] === 'install') {
        const pkg = parts.slice(2).join(' ');
        const res = await installPythonPackage(pkg);
        appendLog('Python', res.output);
        return res.output;
      }

      switch (cmd) {
        case 'help':
          return [
            'Real Shell + Colab Offline IDE commands:',
            '  <any shell command>  Runs on local machine via API (e.g. node -v, git status, pnpm test, dir)',
            '  ide:files            List in-browser CRDT workspace files',
            '  touch <path>         Create a new file in browser CRDT workspace (e.g. touch .env)',
            '  run                  Run active JS file in browser sandbox',
            '  python -m venv .venv Create in-browser Python environment (Pyodide)',
            '  pip install <pkg>    Install Python package in browser environment',
            '  env                  Create .env in browser CRDT workspace',
            '  sync                 Show CRDT & server sync status',
            '  ports                Switch to Ports tab',
            '  clear                Clear terminal output',
          ].join('\n');
        case 'ide:files':
          return files.map((f) => `${f.path}\t(${f.languageId})`).join('\n') || '(empty workspace)';
        case 'touch': {
          if (!arg) return 'Usage: touch <path>';
          handleCreateFileWithContent(arg);
          appendLog('Terminal', `Created ${arg}`);
          return `Created ${arg}`;
        }
        case 'env': {
          handleCreateFileWithContent(
            '.env',
            `NODE_ENV=development\nAPI_PORT=4000\nSYNC_PORT=4001\nJWT_SECRET=dev-secret\nDATABASE_URL=postgres://postgres:postgres@localhost:5432/offlinemesh\n`,
          );
          return 'Created .env in workspace.';
        }
        case 'run':
          return await handleRunActiveFile();
        case 'sync':
          return `SyncState: ${syncState} | Online: ${isOnline} | LocalPersisted: ${localPersisted} | Cloud: ${cloudStatus.state} | Peers: ${presence.length}`;
        case 'ports':
          setPanelTab('ports');
          return 'Switched to Ports tab.';
        default: {
          try {
            const ideFiles = files
              .map((f) => {
                const s = workspaceStore.getSession(f.fileId);
                return s ? { path: f.path, content: s.text.toString() } : null;
              })
              .filter((x): x is { path: string; content: string } => x !== null);

            const response = await fetch('http://localhost:4000/api/v1/terminal/exec', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ command: raw, cwd: terminalCwd, ideFiles }),
            });
            if (!response.ok) {
              const errText = await response.text();
              return `[API ${response.status}] ${errText}`;
            }
            const result = (await response.json()) as {
              exitCode: number;
              stdout: string;
              stderr: string;
              relativeCwd?: string;
            };
            if (result.relativeCwd) {
              setTerminalCwd(result.relativeCwd);
            }
            const combined = [result.stdout.trimEnd(), result.stderr.trimEnd()]
              .filter(Boolean)
              .join('\n');
            appendLog('Terminal', `$ ${raw} (exit ${result.exitCode})`);
            return combined || (result.exitCode === 0 ? '' : `(exit ${result.exitCode})`);
          } catch (err) {
            return `Could not reach backend terminal at http://localhost:4000 (${err instanceof Error ? err.message : String(err)}).`;
          }
        }
      }
    },
    [
      appendLog,
      cloudStatus.state,
      files,
      handleCreateFileWithContent,
      handleRunActiveFile,
      isOnline,
      localPersisted,
      presence.length,
      syncState,
      terminalCwd,
    ],
  );

  const activeTheme = getTheme(themeId);
  const peerCount = presence.length;
  const cloudConnected = cloudStatus.state === 'connected' || cloudStatus.state === 'synced';

  const paletteCommands = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      {
        id: 'env-python-venv',
        category: 'Python',
        label: 'Python: Create Environment...',
        description: 'Creates .env + requirements.txt for Python project',
        keywords: 'python venv environment requirements pip',
        run: () => {
          handleCreateFileWithContent(
            'requirements.txt',
            `# Python project dependencies\nfastapi>=0.115.0\nuvicorn>=0.32.0\npython-dotenv>=1.0.1\n`,
          );
          handleCreateFileWithContent(
            '.env',
            `PYTHON_ENV=development\nAPI_PORT=4000\nSYNC_PORT=4001\n`,
          );
        },
      },
      {
        id: 'env-create',
        category: 'Env',
        label: 'Create .env',
        description: 'Backend API, Sync Server, JWT, and Database variables',
        keywords: 'environment dotenv config secret port',
        run: () =>
          handleCreateFileWithContent(
            '.env',
            `NODE_ENV=development\nAPI_PORT=4000\nSYNC_PORT=4001\nJWT_SECRET=dev-secret-change-in-production\nDATABASE_URL=postgres://postgres:postgres@localhost:5432/offlinemesh\nALLOWED_ORIGINS=http://localhost:5173\n`,
          ),
      },
      {
        id: 'env-local-create',
        category: 'Env',
        label: 'Create .env.local',
        description: 'Frontend Vite API & WebSocket sync URLs',
        keywords: 'vite frontend env local ws',
        run: () =>
          handleCreateFileWithContent(
            '.env.local',
            `VITE_API_URL=http://localhost:4000\nVITE_SYNC_URL=ws://localhost:4001\n`,
          ),
      },
      {
        id: 'env-example-create',
        category: 'Env',
        label: 'Create .env.example',
        description: 'Safe template without real secrets',
        keywords: 'template env example',
        run: () =>
          handleCreateFileWithContent(
            '.env.example',
            `NODE_ENV=development\nAPI_PORT=4000\nSYNC_PORT=4001\nJWT_SECRET=\nDATABASE_URL=\n`,
          ),
      },
      {
        id: 'file-new',
        category: 'File',
        label: 'New File…',
        description: 'Create any file in the project',
        keywords: 'create touch add',
        run: handleCreateFile,
      },
      {
        id: 'file-package-json',
        category: 'Template',
        label: 'Create package.json',
        description: 'Node / TypeScript package manifest',
        keywords: 'npm pnpm manifest',
        run: () =>
          handleCreateFileWithContent(
            'package.json',
            `{\n  "name": "offlinemesh-app",\n  "version": "0.1.0",\n  "private": true,\n  "type": "module",\n  "scripts": {\n    "dev": "vite",\n    "build": "tsc && vite build"\n  }\n}\n`,
          ),
      },
      {
        id: 'file-readme',
        category: 'Template',
        label: 'Create README.md',
        description: 'Project documentation template',
        keywords: 'markdown docs',
        run: () =>
          handleCreateFileWithContent(
            'README.md',
            `# Colab Offline Project\n\nBuilt offline-first with Yjs + IndexedDB.\n`,
          ),
      },
      {
        id: 'view-terminal',
        category: 'View',
        label: panelOpen && panelTab === 'terminal' ? 'Hide Terminal' : 'Show Terminal',
        shortcut: 'Ctrl+`',
        run: () => {
          setPanelTab('terminal');
          setPanelOpen((prev) => (panelTab === 'terminal' ? !prev : true));
        },
      },
      {
        id: 'view-problems',
        category: 'View',
        label: 'Show Problems',
        run: () => {
          setPanelTab('problems');
          setPanelOpen(true);
        },
      },
      {
        id: 'view-ports',
        category: 'View',
        label: 'Show Forwarded Ports',
        run: () => {
          setPanelTab('ports');
          setPanelOpen(true);
        },
      },
      {
        id: 'run-active-file',
        category: 'Run',
        label: 'Run Active File',
        shortcut: 'F5',
        run: () => {
          void handleRunActiveFile();
        },
      },
      {
        id: 'view-minimap',
        category: 'View',
        label: editorSettings.minimap ? 'Hide Code Minimap' : 'Show Code Minimap',
        run: () => setEditorSettings((s) => ({ ...s, minimap: !s.minimap })),
      },
      {
        id: 'view-wordwrap',
        category: 'View',
        label: editorSettings.wordWrap ? 'Disable Word Wrap' : 'Enable Word Wrap',
        run: () => setEditorSettings((s) => ({ ...s, wordWrap: !s.wordWrap })),
      },
      {
        id: 'prefs-settings',
        category: 'Preferences',
        label: 'Open Editor Settings…',
        shortcut: 'Ctrl+,',
        run: () => setSettingsOpen(true),
      },
      {
        id: 'edit-undo',
        category: 'Edit',
        label: 'Undo',
        shortcut: 'Ctrl+Z',
        run: () => editorRef.current?.undo(),
      },
      {
        id: 'edit-redo',
        category: 'Edit',
        label: 'Redo',
        shortcut: 'Ctrl+Y',
        run: () => editorRef.current?.redo(),
      },
      {
        id: 'edit-comment',
        category: 'Edit',
        label: 'Toggle Line Comment',
        shortcut: 'Ctrl+/',
        run: () => editorRef.current?.toggleLineComment(activeLanguage?.lineComments[0] ?? '//'),
      },
      {
        id: 'edit-format',
        category: 'Edit',
        label: 'Format Document (Trim Whitespace)',
        run: () => editorRef.current?.formatDocument(),
      },
      {
        id: 'sel-duplicate',
        category: 'Selection',
        label: 'Copy Line Down',
        shortcut: 'Shift+Alt+↓',
        run: () => editorRef.current?.duplicateLineDown(),
      },
      {
        id: 'sel-move-up',
        category: 'Selection',
        label: 'Move Line Up',
        shortcut: 'Alt+↑',
        run: () => editorRef.current?.moveLine('up'),
      },
      {
        id: 'sel-move-down',
        category: 'Selection',
        label: 'Move Line Down',
        shortcut: 'Alt+↓',
        run: () => editorRef.current?.moveLine('down'),
      },
      {
        id: 'view-zoom-in',
        category: 'View',
        label: 'Zoom In (Increase Font Size)',
        shortcut: 'Ctrl+=',
        run: () => setEditorSettings((s) => ({ ...s, fontSize: Math.min(20, +(s.fontSize + 1).toFixed(1)) })),
      },
      {
        id: 'view-zoom-out',
        category: 'View',
        label: 'Zoom Out (Decrease Font Size)',
        shortcut: 'Ctrl+-',
        run: () => setEditorSettings((s) => ({ ...s, fontSize: Math.max(11, +(s.fontSize - 1).toFixed(1)) })),
      },
      {
        id: 'view-typing-fx',
        category: 'View',
        label: typingEffectsEnabled ? 'Disable Typing Effects' : 'Enable Typing Effects',
        description: 'Toggle keystroke sparks & caret glow while typing',
        keywords: 'fx sparks animation power mode',
        run: () => setTypingEffectsEnabled((prev) => !prev),
      },
      {
        id: 'view-auto-recommend',
        category: 'View',
        label: editorSettings.autoRecommend
          ? 'Disable Auto Recommendations'
          : 'Enable Auto Recommendations',
        description: 'Toggle offline snippets, keywords, and cross-file symbol suggestions',
        keywords: 'autocomplete intellisense suggestions recommendations',
        run: () => setEditorSettings((s) => ({ ...s, autoRecommend: !s.autoRecommend })),
      },
      {
        id: 'view-collab',
        category: 'View',
        label: collabOpen ? 'Hide Collaborate Panel' : 'Show Collaborate Panel',
        description: 'Toggle peers and remote sync sidebar',
        run: () => setCollabOpen((prev) => !prev),
      },
      {
        id: 'sync-connect-local',
        category: 'Sync',
        label: 'Connect to Local Hocuspocus Server',
        description: 'ws://localhost:4001',
        keywords: 'websocket remote server connect',
        run: () => handleCloudConnect({ url: 'ws://localhost:4001' }),
      },
      {
        id: 'sync-disconnect',
        category: 'Sync',
        label: 'Disconnect Remote Server',
        description: 'Switch back to local-only / LAN mode',
        run: handleCloudDisconnect,
      },
      {
        id: 'sync-copy-room',
        category: 'Sync',
        label: 'Copy Active Document Room Name',
        description: activeDocumentName,
        run: () => {
          void navigator.clipboard?.writeText(activeDocumentName);
        },
      },
      ...THEMES.map((t) => ({
        id: `theme:${t.id}`,
        category: 'Theme',
        label: `Theme: ${t.name}`,
        description: t.id === themeId ? 'Currently active' : 'Apply editor color theme',
        keywords: 'color dark light appearance',
        run: () => setThemeId(t.id),
      })),
      ...files.map((f) => ({
        id: `open:${f.fileId}`,
        category: 'Open',
        label: f.path,
        description: f.languageId,
        keywords: 'goto file switch tab',
        run: () => openFileTab(f.fileId),
      })),
    ];
    return items;
  }, [
    activeDocumentName,
    collabOpen,
    files,
    handleCloudConnect,
    handleCloudDisconnect,
    handleCreateFile,
    handleCreateFileWithContent,
    handleRunActiveFile,
    openFileTab,
    editorSettings.minimap,
    editorSettings.wordWrap,
    panelOpen,
    panelTab,
    themeId,
    typingEffectsEnabled,
  ]);

  const menuGroups = useMemo<MenuGroup[]>(
    () => [
      {
        id: 'file',
        label: 'File',
        items: [
          { id: 'f-new', label: 'New File…', shortcut: 'Ctrl+K', onSelect: handleCreateFile },
          {
            id: 'f-env',
            label: 'New .env File',
            onSelect: () =>
              handleCreateFileWithContent(
                '.env',
                `NODE_ENV=development\nAPI_PORT=4000\nSYNC_PORT=4001\nJWT_SECRET=dev-secret\n`,
              ),
          },
          { id: 'f-open', label: 'Open File…', shortcut: 'Ctrl+P', onSelect: () => openPaletteMode('') },
          {
            id: 'f-save',
            label: 'Save / Flush to IndexedDB',
            shortcut: 'Ctrl+S',
            divider: true,
            disabled: !activeSession,
            onSelect: () => {
              if (!activeSession) return;
              void activeSession.persistence.flush().then((ok) => {
                if (ok) {
                  setLocalPersisted(true);
                  appendLog('Save', `Flushed ${activeFile?.path ?? 'file'} to IndexedDB.`);
                }
              });
            },
          },
          {
            id: 'f-export',
            label: 'Download Active File',
            disabled: !activeFile || !activeSession,
            onSelect: () => {
              if (!activeFile || !activeSession) return;
              const blob = new Blob([activeSession.text.toString()], { type: 'text/plain;charset=utf-8' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = activeFile.path.split('/').pop() ?? 'file.txt';
              a.click();
              URL.revokeObjectURL(url);
            },
          },
          {
            id: 'f-close',
            label: 'Close Editor Tab',
            shortcut: 'Ctrl+W',
            divider: true,
            disabled: !activeFileId,
            onSelect: () => {
              if (activeFileId) closeFileTab(activeFileId);
            },
          },
          {
            id: 'f-close-all',
            label: 'Close All Tabs',
            disabled: openTabs.length === 0,
            onSelect: () => {
              setOpenTabIds([]);
              setActiveFileId(null);
            },
          },
        ],
      },
      {
        id: 'edit',
        label: 'Edit',
        items: [
          { id: 'e-undo', label: 'Undo', shortcut: 'Ctrl+Z', onSelect: () => editorRef.current?.undo() },
          { id: 'e-redo', label: 'Redo', shortcut: 'Ctrl+Y', onSelect: () => editorRef.current?.redo() },
          { id: 'e-find-file', label: 'Find in File', shortcut: 'Ctrl+F', divider: true, onSelect: () => editorRef.current?.triggerFind() },
          {
            id: 'e-find',
            label: 'Find & Replace in Files',
            shortcut: 'Ctrl+Shift+F',
            onSelect: () => {
              setNavigatorTab('find');
              setSidebarOpen(true);
            },
          },
          {
            id: 'e-comment',
            label: 'Toggle Line Comment',
            shortcut: 'Ctrl+/',
            divider: true,
            onSelect: () => editorRef.current?.toggleLineComment(activeLanguage?.lineComments[0] ?? '//'),
          },
          { id: 'e-format', label: 'Format Document', onSelect: () => editorRef.current?.formatDocument() },
          { id: 'e-settings', label: 'Preferences: Settings…', shortcut: 'Ctrl+,', divider: true, onSelect: () => setSettingsOpen(true) },
        ],
      },
      {
        id: 'selection',
        label: 'Selection',
        items: [
          { id: 's-all', label: 'Select All', shortcut: 'Ctrl+A', onSelect: () => editorRef.current?.selectAll() },
          { id: 's-line', label: 'Expand Selection to Line', shortcut: 'Ctrl+L', onSelect: () => editorRef.current?.selectLine() },
          { id: 's-dup', label: 'Copy Line Down', shortcut: 'Shift+Alt+↓', divider: true, onSelect: () => editorRef.current?.duplicateLineDown() },
          { id: 's-up', label: 'Move Line Up', shortcut: 'Alt+↑', onSelect: () => editorRef.current?.moveLine('up') },
          { id: 's-down', label: 'Move Line Down', shortcut: 'Alt+↓', onSelect: () => editorRef.current?.moveLine('down') },
          { id: 's-indent', label: 'Indent Line', shortcut: 'Ctrl+]', divider: true, onSelect: () => editorRef.current?.indentSelection('in') },
          { id: 's-outdent', label: 'Outdent Line', shortcut: 'Ctrl+[', onSelect: () => editorRef.current?.indentSelection('out') },
          {
            id: 's-fx',
            label: typingEffectsEnabled ? 'Disable Typing Sparks' : 'Enable Typing Sparks',
            divider: true,
            onSelect: () => setTypingEffectsEnabled((p) => !p),
          },
        ],
      },
      {
        id: 'view',
        label: 'View',
        items: [
          { id: 'v-cmd', label: 'Command Palette…', shortcut: 'Ctrl+Shift+P', onSelect: () => openPaletteMode('>') },
          { id: 'v-sidebar', label: sidebarOpen ? 'Hide Primary Side Bar' : 'Show Primary Side Bar', shortcut: 'Ctrl+B', divider: true, onSelect: () => setSidebarOpen((p) => !p) },
          { id: 'v-explorer', label: 'Explorer', onSelect: () => { setNavigatorTab('files'); setSidebarOpen(true); } },
          { id: 'v-search', label: 'Search', shortcut: 'Ctrl+Shift+F', onSelect: () => { setNavigatorTab('find'); setSidebarOpen(true); } },
          { id: 'v-outline', label: 'Outline / Symbols', onSelect: () => { setNavigatorTab('symbols'); setSidebarOpen(true); } },
          { id: 'v-minimap', label: editorSettings.minimap ? 'Hide Minimap' : 'Show Minimap', divider: true, onSelect: () => setEditorSettings((s) => ({ ...s, minimap: !s.minimap })) },
          { id: 'v-wrap', label: editorSettings.wordWrap ? 'Disable Word Wrap' : 'Enable Word Wrap', onSelect: () => setEditorSettings((s) => ({ ...s, wordWrap: !s.wordWrap })) },
          { id: 'v-zoom-in', label: 'Zoom In', shortcut: 'Ctrl+=', onSelect: () => setEditorSettings((s) => ({ ...s, fontSize: Math.min(20, +(s.fontSize + 1).toFixed(1)) })) },
          { id: 'v-zoom-out', label: 'Zoom Out', shortcut: 'Ctrl+-', onSelect: () => setEditorSettings((s) => ({ ...s, fontSize: Math.max(11, +(s.fontSize - 1).toFixed(1)) })) },
          { id: 'v-problems', label: 'Problems', divider: true, onSelect: () => { setPanelTab('problems'); setPanelOpen(true); } },
          { id: 'v-output', label: 'Output', onSelect: () => { setPanelTab('output'); setPanelOpen(true); } },
          { id: 'v-debug', label: 'Debug Console', onSelect: () => { setPanelTab('debug'); setPanelOpen(true); } },
          { id: 'v-terminal', label: 'Terminal', shortcut: 'Ctrl+`', onSelect: () => { setPanelTab('terminal'); setPanelOpen((p) => (panelTab === 'terminal' ? !p : true)); } },
          { id: 'v-ports', label: 'Ports', onSelect: () => { setPanelTab('ports'); setPanelOpen(true); } },
          { id: 'v-collab', label: collabOpen ? 'Hide Collaborate Panel' : 'Show Collaborate Panel', divider: true, onSelect: () => setCollabOpen((p) => !p) },
        ],
      },
      {
        id: 'go',
        label: 'Go',
        items: [
          {
            id: 'g-next-tab',
            label: 'Next Editor Tab',
            disabled: openTabs.length < 2,
            onSelect: () => {
              if (openTabs.length < 2) return;
              const idx = openTabs.findIndex((f) => f.fileId === activeFileId);
              openFileTab(openTabs[(idx + 1) % openTabs.length]!.fileId);
            },
          },
          {
            id: 'g-prev-tab',
            label: 'Previous Editor Tab',
            disabled: openTabs.length < 2,
            onSelect: () => {
              if (openTabs.length < 2) return;
              const idx = openTabs.findIndex((f) => f.fileId === activeFileId);
              openFileTab(openTabs[(idx - 1 + openTabs.length) % openTabs.length]!.fileId);
            },
          },
          { id: 'g-file', label: 'Go to File…', shortcut: 'Ctrl+P', divider: true, onSelect: () => openPaletteMode('') },
          { id: 'g-symbol', label: 'Go to Symbol in Editor…', shortcut: 'Ctrl+Shift+O', onSelect: () => openPaletteMode('@') },
          {
            id: 'g-line',
            label: 'Go to Line/Column…',
            shortcut: 'Ctrl+G',
            onSelect: () => {
              const raw = window.prompt('Go to line number:');
              const num = Number(raw);
              if (Number.isFinite(num) && num >= 1) handleJumpToLine(num, 1);
            },
          },
        ],
      },
      {
        id: 'run',
        label: 'Run',
        items: [
          { id: 'r-run', label: 'Run Active File', shortcut: 'F5', onSelect: () => { void handleRunActiveFile(); } },
          { id: 'r-debug', label: 'Open Debug Console', onSelect: () => { setPanelTab('debug'); setPanelOpen(true); } },
          {
            id: 'r-tests',
            label: 'Run Workspace Tests (pnpm test)',
            divider: true,
            onSelect: () => {
              setPanelTab('terminal');
              setPanelOpen(true);
              void handleTerminalCommand('pnpm test');
            },
          },
        ],
      },
      {
        id: 'terminal',
        label: 'Terminal',
        items: [
          { id: 't-new', label: 'Toggle Integrated Terminal', shortcut: 'Ctrl+`', onSelect: () => { setPanelTab('terminal'); setPanelOpen(true); } },
          {
            id: 't-git',
            label: 'Run Git Status',
            divider: true,
            onSelect: () => {
              setPanelTab('terminal');
              setPanelOpen(true);
              void handleTerminalCommand('git status -sb');
            },
          },
          {
            id: 't-env',
            label: 'Generate .env via Terminal',
            onSelect: () => {
              setPanelTab('terminal');
              setPanelOpen(true);
              void handleTerminalCommand('env');
            },
          },
        ],
      },
      {
        id: 'help',
        label: 'Help',
        items: [
          { id: 'h-cmd', label: 'Show All Commands', shortcut: 'F1', onSelect: () => openPaletteMode('>') },
          {
            id: 'h-keys',
            label: 'Keyboard Shortcuts Reference',
            onSelect: () => {
              setPanelTab('output');
              setPanelOpen(true);
              appendLog(
                'Shortcuts',
                'Ctrl+P Quick Open | Ctrl+Shift+P Commands | Ctrl+Shift+O Symbols | Ctrl+G Go to Line | Ctrl+B Sidebar | Ctrl+` Terminal | Ctrl+, Settings | F5 Run',
              );
            },
          },
          {
            id: 'h-about',
            label: 'About Colab Offline IDE',
            divider: true,
            onSelect: () => {
              setPanelTab('output');
              setPanelOpen(true);
              appendLog('Help', 'Colab Offline IDE — Local-first CRDT collaborative editor powered by Yjs, IndexedDB, and Hocuspocus.');
            },
          },
        ],
      },
    ],
    [
      activeFile,
      activeFileId,
      activeLanguage,
      activeSession,
      appendLog,
      closeFileTab,
      collabOpen,
      editorSettings.minimap,
      editorSettings.wordWrap,
      handleCreateFile,
      handleCreateFileWithContent,
      handleJumpToLine,
      handleRunActiveFile,
      handleTerminalCommand,
      openFileTab,
      openPaletteMode,
      openTabs,
      panelTab,
      sidebarOpen,
      typingEffectsEnabled,
    ],
  );

  return (
    <div className="workspace-shell">
      <header className="topbar">
        <div className="topbar__left">
          <div className="brand-mark" aria-hidden="true">
            <span>C</span>
            <span>O</span>
          </div>
          <MenuBar groups={menuGroups} />
        </div>

        <div className="topbar__center">
          <button
            type="button"
            className="command-trigger"
            onClick={() => openPaletteMode('')}
            title="Quick Open & Command Palette (Ctrl+P / Ctrl+Shift+P)"
          >
            <span className="command-trigger__icon" aria-hidden="true">⌕</span>
            <span className="command-trigger__label">colab-offline — Search files or run commands</span>
            <kbd className="command-trigger__kbd">Ctrl P</kbd>
          </button>
          <TypingIndicator peers={presence} />
        </div>

        <div className="topbar__right">
          <span className={`connection-pill ${isOnline ? 'is-online' : 'is-offline'}`}>
            <span className="connection-pill__dot" />
            {isOnline ? 'Online' : 'Offline'}
          </span>
          <ThemePicker themeId={themeId} onChange={setThemeId} />
          <button
            type="button"
            className={`collab-trigger mic-trigger ${voiceState.micEnabled ? 'is-mic-on' : ''}`}
            onClick={() => {
              void mesh?.toggleMic();
            }}
            aria-pressed={voiceState.micEnabled}
            title={
              voiceState.error
                ? voiceState.error
                : voiceState.micEnabled
                  ? 'Mute microphone'
                  : 'Turn on microphone (P2P Voice)'
            }
          >
            <span className="collab-trigger__icon" aria-hidden="true">
              {voiceState.micEnabled ? '🎙️' : '🔇'}
            </span>
            {voiceState.micEnabled ? 'Mic On' : 'Mic Off'}
            {voiceState.remoteStreams.length > 0 && (
              <span className="collab-trigger__live" title="Peer voice active" />
            )}
          </button>
          {voiceState.remoteStreams.map((stream) => (
            <RemoteAudioPlayer key={stream.id} stream={stream} />
          ))}
          <button
            type="button"
            className={`collab-trigger ${agentOpen ? 'is-active' : ''}`}
            onClick={() => {
              const next = !agentOpen;
              setAgentOpen(next);
              if (next) setCollabOpen(false);
            }}
            aria-pressed={agentOpen}
          >
            <span className="collab-trigger__icon" aria-hidden="true">✨</span>
            Agent
          </button>
          <button
            type="button"
            className={`collab-trigger ${collabOpen ? 'is-active' : ''}`}
            onClick={() => {
              const next = !collabOpen;
              setCollabOpen(next);
              if (next) setAgentOpen(false);
            }}
            aria-pressed={collabOpen}
          >
            <span className="collab-trigger__icon" aria-hidden="true">◎</span>
            Collaborate
            {peerCount > 0 && <span className="collab-trigger__count">{peerCount}</span>}
            {cloudConnected && <span className="collab-trigger__live" title="Remote server connected" />}
          </button>
          <SyncStatusBadge state={syncState} />
        </div>
      </header>

      <main className={`workspace-main ${collabOpen || agentOpen ? 'has-collab' : ''} ${sidebarOpen ? '' : 'is-sidebar-collapsed'}`}>
        <NavigatorSidebar
          activeTab={navigatorTab}
          sidebarOpen={sidebarOpen}
          onSelectSidebarTab={handleSelectSidebarTab}
          typingEffectsEnabled={typingEffectsEnabled}
          onToggleTypingEffects={() => setTypingEffectsEnabled((prev) => !prev)}
          autoRecommendEnabled={editorSettings.autoRecommend}
          onToggleAutoRecommend={() =>
            setEditorSettings((s) => ({ ...s, autoRecommend: !s.autoRecommend }))
          }
          onOpenSettings={() => setSettingsOpen(true)}
          files={files}
          activeFileId={activeFileId}
          onSelectFile={openFileTab}
          onCreateFile={handleCreateFile}
          onRenameFile={handleRenameFile}
          onDeleteFile={handleDeleteFile}
          activeFile={activeFile}
          activeFileContent={activeSession?.text.toString() ?? ''}
          activeDocumentName={activeDocumentName}
          localPersisted={localPersisted}
          onSelectFileAtLine={handleSelectFileAndLine}
          onJumpToLine={handleJumpToLine}
          onSearchAllFiles={handleSearchWorkspaceText}
          onReplaceAllInWorkspace={handleReplaceAllInWorkspace}
        />

        <section className="editor-pane">
          <EditorTabs
            files={openTabs}
            activeFileId={activeFileId}
            onSelectFile={openFileTab}
            onCloseTab={closeFileTab}
          />

          {activeFile && activeSession ? (
            <>
              <div className="editor-breadcrumbs">
                <span className="breadcrumbs__folder">colab-offline</span>
                <span className="breadcrumbs__sep">/</span>
                <span className="breadcrumbs__file">{activeFile.path}</span>
                {(() => {
                  const syms = parseDocumentSymbols(activeSession.text.toString());
                  if (syms.length === 0) return null;
                  return (
                    <>
                      <span className="breadcrumbs__sep">›</span>
                      <select
                        className="breadcrumbs__jumpbar"
                        aria-label="Jump to symbol"
                        value=""
                        onChange={(e) => {
                          const line = Number(e.target.value);
                          if (Number.isFinite(line) && line >= 1) handleJumpToLine(line, 1);
                        }}
                      >
                        <option value="" disabled>
                          ƒ Jump to symbol ({syms.length})
                        </option>
                        {syms.map((s) => (
                          <option key={`${s.line}:${s.name}`} value={s.line}>
                            {s.kind} {s.name} (Ln {s.line})
                          </option>
                        ))}
                      </select>
                    </>
                  );
                })()}
                {activeLanguage && (
                  <span className="language-chip">
                    <span
                      className="language-chip__dot"
                      style={{ background: activeLanguage.color }}
                    />
                    {activeLanguage.label}
                  </span>
                )}
              </div>
              <div className="editor-stage">
                <div className="editor-wrap">
                  <CodeEditor
                    ref={editorRef}
                    docName={activeSession.docName}
                    doc={activeSession.doc}
                    filePath={activeFile.path}
                    awareness={activeSession.awareness}
                    typingEffectsEnabled={typingEffectsEnabled}
                    autoRecommendEnabled={editorSettings.autoRecommend}
                    groqConfig={{
                      apiKey: editorSettings.groqApiKey,
                      model: editorSettings.groqModel,
                    }}
                    fontSize={editorSettings.fontSize}
                    tabSize={editorSettings.tabSize}
                    wordWrap={editorSettings.wordWrap}
                    onActivity={handleActivity}
                    onCursorChange={handleCursorChange}
                    getWorkspaceSymbols={() => {
                      const snapshot = workspaceStore.getSnapshot();
                      const items: WorkspaceSymbolItem[] = [];
                      for (const f of snapshot.files) {
                        if (f.status === 'tombstoned') continue;
                        const session = workspaceStore.getSession(f.fileId);
                        if (!session) continue;
                        const content = getFileText(session.doc).toString();
                        items.push(...extractFileSymbols(f.path, content));
                      }
                      return items;
                    }}
                  />
                </div>
                <EditorMinimap
                  content={activeSession.text.toString()}
                  activeLine={cursor.line}
                  visible={editorSettings.minimap}
                  onJumpToLine={handleJumpToLine}
                />
              </div>
            </>
          ) : (
            <div className="empty-state">
              <div className="empty-state__icon">⌘</div>
              <h2>No file selected</h2>
              <p>Create a file in the explorer to start editing with your team.</p>
            </div>
          )}

          <ConflictPanel
            conflicts={conflicts}
            files={files}
            getSnapshot={(ref) => journal.getSnapshot(ref)}
            onResolve={(id, strategy) => {
              const record = journal.getRecord(id);
              if (record) {
                const session = workspaceStore.getSession(record.fileId);
                const local = journal.getSnapshot(record.localContentRef) ?? '';
                const remote = journal.getSnapshot(record.remoteContentRef) ?? '';
                const merged = journal.getSnapshot(record.mergedContentRef ?? '') ?? remote;
                if (session && strategy !== 'keep_local') {
                  let nextContent = local;
                  if (strategy === 'keep_remote') {
                    nextContent = remote;
                  } else if (strategy === 'keep_both') {
                    nextContent = `${local}\n\n# --- Incoming offline changes ---\n${remote}`;
                  } else if (strategy === 'manual_merge') {
                    nextContent = merged;
                  }
                  session.doc.transact(() => {
                    const len = session.text.length;
                    session.text.delete(0, len);
                    session.text.insert(0, nextContent);
                  }, 'conflict-capsule-resolve');
                }
              }
              journal.resolveConflict(id, strategy, DEMO_USER_ID);
              setConflictRevision((r) => r + 1);
            }}
          />

          <WorkbenchPanel
            open={panelOpen}
            activeTab={panelTab}
            onTabChange={setPanelTab}
            onClose={() => setPanelOpen(false)}
            files={files}
            activeFilePath={activeFile?.path ?? null}
            activeFileContent={activeSession?.text.toString() ?? ''}
            outputLogs={outputLogs}
            terminalCwd={terminalCwd}
            onJumpToLine={handleJumpToLine}
            onRunCommand={handleTerminalCommand}
          />
        </section>

        <CollaborationPanel
          open={collabOpen}
          onClose={() => setCollabOpen(false)}
          mesh={mesh}
          peerStatus={peerStatus}
          peers={presence}
          localUser={workspaceStore.user}
          onUserNameChange={handleUserNameChange}
          activeFilePath={activeFile?.path ?? null}
          activeDocumentName={activeDocumentName}
          cloudStatus={cloudStatus}
          onCloudConnect={handleCloudConnect}
          onCloudDisconnect={handleCloudDisconnect}
        />
        <AgentPanel
          open={agentOpen}
          isOnline={isOnline}
          activeFilePath={activeFile?.path ?? null}
          activeFileContent={activeSession ? activeSession.text.toString() : ''}
          projectFiles={files.map((f) => f.path)}
          groqApiKey={editorSettings.groqApiKey}
          groqFallbackApiKey={editorSettings.groqFallbackApiKey}
          groqModel={editorSettings.groqModel}
          onApplyCodeToActiveFile={(code) => {
            if (!activeSession) return;
            activeSession.doc.transact(() => {
              const current = activeSession.text.toString();
              activeSession.text.delete(0, current.length);
              activeSession.text.insert(0, code);
            }, 'ai-agent-apply');
            appendLog('Agent', `Applied AI edit to ${activeFile?.path ?? 'active file'}.`);
          }}
          onClose={() => setAgentOpen(false)}
        />
      </main>

      <footer className="statusbar">
        <div className="statusbar__group">
          <span className="statusbar__item statusbar__item--brand">
            <span className="statusbar__branch">⑂</span> main
          </span>
          <button
            type="button"
            className="statusbar__item statusbar__btn"
            onClick={() => {
              setPanelTab('terminal');
              setPanelOpen((p) => !p);
            }}
            title="Toggle Workbench Panel (Ctrl+`)"
          >
            ⌘ Terminal / Panel
          </button>
          <span className="statusbar__item">
            <span className={`statusbar__dot statusbar__dot--${peerStatus.state}`} />
            {peerCount > 0 ? `${peerCount} peer${peerCount === 1 ? '' : 's'} connected` : 'Solo session'}
          </span>
          {cloudConnected && (
            <span className="statusbar__item statusbar__item--cloud">
              <span className="statusbar__dot statusbar__dot--connected" />
              Remote sync
            </span>
          )}
          {!localPersisted && !hasLocalError && (
            <span className="statusbar__item">Restoring local cache…</span>
          )}
        </div>
        <div className="statusbar__group statusbar__group--right">
          <span className="statusbar__item">Ln {cursor.line}, Col {cursor.column}</span>
          <span className="statusbar__item">Spaces: {editorSettings.tabSize}</span>
          <span className="statusbar__item">UTF-8</span>
          {activeLanguage && (
            <span className="statusbar__item">
              <span
                className="statusbar__lang-dot"
                style={{ background: activeLanguage.color }}
              />
              {activeLanguage.label}
            </span>
          )}
          <span className="statusbar__item">{activeTheme.name}</span>
        </div>
      </footer>
      <CommandPalette
        open={paletteOpen}
        initialQuery={paletteInitialQuery}
        onClose={() => setPaletteOpen(false)}
        commands={paletteCommands}
        files={files}
        activeFileContent={activeSession?.text.toString() ?? ''}
        onSelectFile={handleSelectFileAndLine}
        onJumpToLine={handleJumpToLine}
        onSearchText={handleSearchWorkspaceText}
        onQuickCreateFile={(path) => handleCreateFileWithContent(path)}
      />
      <EditorSettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={editorSettings}
        themeId={themeId}
        onThemeChange={setThemeId}
        onUpdateSettings={(patch) => setEditorSettings((prev) => ({ ...prev, ...patch }))}
      />
    </div>
  );
};
