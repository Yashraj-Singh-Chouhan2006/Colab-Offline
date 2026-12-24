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
  normalizeProjectPath,
} from '@offlinemesh/crdt-engine';
import { extractFileSymbols, WorkspaceSymbolItem } from './editor/autocomplete';
import { ConflictJournal } from '@offlinemesh/conflict-engine';
import { SyncStatusBadge } from './components/SyncStatusBadge';
import { CodeEditor, CodeEditorHandle, CursorPosition } from './components/CodeEditor';
import { ConflictPanel } from './components/ConflictPanel';
import { EditorTabs } from './components/EditorTabs';
import { ThemePicker } from './components/ThemePicker';
import { TypingIndicator } from './components/TypingIndicator';
import { CommandItem, CommandPalette, TextSearchHit } from './components/CommandPalette';
import { MenuBar, MenuGroup } from './components/MenuBar';
import {
  OutputLogEntry,
  TerminalRunHooks,
  WorkbenchPanel,
  WorkbenchTab,
} from './components/WorkbenchPanel';
import { Modal } from './components/Modal';
import {
  BackendHttpError,
  DiskWorkspace,
  createDiskFile,
  createDiskFolder,
  createDiskProject,
  deleteDiskPath,
  fetchBackendHealth,
  listDiskWorkspace,
  openDiskFolder,
  pickDiskFolder,
  pickDiskNewFile,
  pickDiskNewFolder,
  renameDiskPath,
  writeDiskFile,
} from './workspace/disk';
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
import { AgentPanel } from './components/AgentPanel';
import {
  CloudCollab,
  CloudCollabConfig,
  CloudCollabStatus,
} from './collaboration/cloud-collab';
import { PeerMesh, PeerMeshStatus } from './collaboration/peer-mesh';
import { PresencePeer } from './collaboration/presence';
import { detectLanguage } from './languages';
import { formatWithPrettier } from './extensions/prettier';
import { apiFetch, getApiBase, guestApiFetch, isRemoteGuestBrowser } from './lib/api-client';
import { ProposalCapsule, ProposalCapsuleItem } from './components/ProposalCapsule';
import { ChangeProposal } from './collaboration/offline-proposals';
import { RemoteVoicePeer, VoiceChat } from './collaboration/voice-chat';
import { isPyodideLoaded, runPythonFileInBrowser, runPythonTerminalCommand } from './runtime/pyodide-runner';
import { runBrowserShellCommand } from './runtime/browser-shell';
import {
  executeExtensionCommand,
  getExtensionHostCommands,
  initExtensionHost,
  notifyHostActiveEditorChanged,
  notifyHostDocumentSaved,
  setExtensionHostBridge,
  subscribeExtensionHost,
} from './extensions/host';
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
  formatOnSave: false,
  groqApiKey: '',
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
  const [dialogMode, setDialogMode] = useState<'new-file' | 'new-folder' | 'new-project' | 'open-folder' | null>(null);
  const [dialogInput, setDialogInput] = useState<string>('');
  const [dialogError, setDialogError] = useState<string>('');
  const [projectTemplate, setProjectTemplate] = useState<'empty' | 'python' | 'node' | 'web'>('python');
  const [diskFolders, setDiskFolders] = useState<string[]>([]);
  const [diskRoot, setDiskRoot] = useState<string>('');
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [gitChanges, setGitChanges] = useState<number>(0);
  const diskEnabledRef = useRef(false);
  const diskRootRef = useRef('');
  const dirtyDiskFilesRef = useRef<Set<FileId>>(new Set());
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
  const [mesh, setMesh] = useState<PeerMesh | null>(null);
  const [proposalState, setProposalState] = useState<{
    pending: ChangeProposal[];
    resolved: ProposalCapsuleItem[];
  }>({ pending: [], resolved: [] });
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  const [voicePeers, setVoicePeers] = useState<RemoteVoicePeer[]>([]);
  const voiceRef = useRef<VoiceChat | null>(null);
  const [peerStatus, setPeerStatus] = useState<PeerMeshStatus>(INITIAL_PEER_STATUS);
  const [presence, setPresence] = useState<PresencePeer[]>([]);
  const [cloudStatus, setCloudStatus] = useState<CloudCollabStatus>(INITIAL_CLOUD_STATUS);
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1 });
  const [hostRevision, setHostRevision] = useState<number>(0);
  const cursorRef = useRef<CursorPosition>(cursor);
  cursorRef.current = cursor;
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
  const activeFileRef = useRef(activeFile);
  const activeSessionRef = useRef(activeSession);
  activeFileRef.current = activeFile;
  activeSessionRef.current = activeSession;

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
      } else if (mod && event.shiftKey && key === 'a') {
        event.preventDefault();
        setAgentOpen((open) => !open);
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
        const session = activeSessionRef.current;
        const file = activeFileRef.current;
        if (session) {
          const path = file?.path;
          const original = session.text.toString();
          void (async () => {
            let content = original;
            if (editorSettings.formatOnSave) {
              const result = await formatWithPrettier(content, path ?? '', {
                tabWidth: editorSettings.tabSize,
              });
              if (result.formatted !== null && result.formatted !== original) {
                content = result.formatted;
                // Apply formatted content directly to the collaborative doc.
                // Delete first, then insert (inserting before deleting would
                // shift the original text and corrupt the document).
                session.text.delete(0, original.length);
                session.text.insert(0, content);
                appendLog('Format', result.reason ?? 'Formatted on save.');
              } else if (result.reason) {
                appendLog('Format', result.reason);
              }
            }
            const diskTask =
              diskEnabledRef.current && path
                ? writeDiskFile(path, content)
                    .then(() => true)
                    .catch(() => false)
                : Promise.resolve(true);
            notifyHostDocumentSaved({
              text: content,
              path: path ?? 'untitled',
              languageId: detectLanguage(path ?? 'untitled').id,
              line: Math.max(0, cursorRef.current.line - 1),
              character: Math.max(0, cursorRef.current.column - 1),
            });
            void Promise.all([session.persistence.flush(), diskTask]).then(([ok, diskOk]) => {
              if (ok) {
                setLocalPersisted(true);
                appendLog(
                  'Save',
                  diskOk && diskEnabledRef.current && path
                    ? `Saved ${path} to disk (${diskRootRef.current}) and IndexedDB.`
                    : `Flushed ${path ?? 'file'} to IndexedDB.`,
                );
              }
            });
          })();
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
      } else if (mod && !event.shiftKey && key === 'o') {
        event.preventDefault();
        handleOpenFolder();
      } else if (mod && event.shiftKey && key === 'n') {
        event.preventDefault();
        handleNewWindow();
      } else if (event.key === 'F5') {
        event.preventDefault();
        void handleRunActiveFile();
      } else if (event.altKey && event.shiftKey && key === 'f') {
        event.preventDefault();
        editorRef.current?.formatDocument();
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
    let voice: VoiceChat | null = null;
    const peerMesh = new PeerMesh(workspaceStore, {
      onStatus: setPeerStatus,
      onVoicePacket: (from, user, packet) => {
        voice?.handleRemotePacket(from, user, packet);
      },
      onProposal: (proposal) => {
        setProposalState((prev) => {
          const exists = prev.pending.some((p) => p.id === proposal.id);
          const pending = exists
            ? prev.pending.map((p) => (p.id === proposal.id ? proposal : p))
            : [...prev.pending, proposal];
          return { ...prev, pending };
        });
      },
      onProposalResolved: (proposalId, approved, info) => {
        setProposalState((prev) => {
          const match = prev.pending.find((p) => p.id === proposalId);
          const pending = prev.pending.filter((p) => p.id !== proposalId);
          if (!match) return { ...prev, pending };
          const resolved: ProposalCapsuleItem = {
            proposal: match,
            status: approved ? 'approved' : 'rejected',
            resolvedBy: info.by,
            resolvedAt: Date.now(),
          };
          return {
            pending,
            resolved: [
              ...prev.resolved.filter((r) => r.proposal.id !== proposalId),
              resolved,
            ].slice(-6),
          };
        });
        appendLog(
          'Review',
          `${info.by} ${approved ? 'approved' : 'rejected'} offline changes to ${info.filePath}.`,
        );
      },
    });
    voice = new VoiceChat({
      sendPacket: (packet) => peerMesh.sendVoicePacket(packet),
      onLocalChange: (active) => setVoiceActive(active),
      onRemotePeersChange: (peers) => setVoicePeers(peers),
    });
    voiceRef.current = voice;
    peerMesh.start();
    setMesh(peerMesh);

    const cloud = new CloudCollab(setCloudStatus);
    cloudRef.current = cloud;

    return () => {
      voiceRef.current = null;
      voice?.dispose();
      setVoiceActive(false);
      setVoiceBusy(false);
      setVoicePeers([]);
      cloud.disconnect();
      cloudRef.current = null;
      peerMesh.dispose();
      setMesh(null);
      setPeerStatus(INITIAL_PEER_STATUS);
      setCloudStatus(INITIAL_CLOUD_STATUS);
    };
  }, []);

  const handleToggleVoice = useCallback(async (): Promise<void> => {
    const voice = voiceRef.current;
    if (!voice) return;
    setVoiceError('');
    if (voice.isActive()) {
      voice.stop();
      appendLog('Voice', 'Microphone turned off.');
      return;
    }
    setVoiceBusy(true);
    try {
      await voice.start();
      appendLog('Voice', 'Microphone is live — collaborators can hear you.');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setVoiceError(message);
      appendLog('Voice', `Could not start microphone: ${message}`);
    } finally {
      setVoiceBusy(false);
    }
  }, [appendLog]);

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

  const conflicts = journal.listByProject(DEMO_PROJECT_ID);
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

  const activeProposalItems = useMemo<ProposalCapsuleItem[]>(() => {
    if (!activeFile) return [];
    const matches = (p: ChangeProposal): boolean =>
      p.docName === activeDocumentName || p.filePath === activeFile.path;
    const pending: ProposalCapsuleItem[] = proposalState.pending
      .filter(matches)
      .map((proposal) => ({ proposal, status: 'pending' }));
    const resolved = proposalState.resolved.filter((item) => matches(item.proposal));
    return [...pending, ...resolved];
  }, [activeFile, activeDocumentName, proposalState]);

  const handleApproveProposal = useCallback(
    (proposalId: string): void => {
      const proposal = proposalState.pending.find((p) => p.id === proposalId);
      const ok = mesh?.approveProposal(proposalId) ?? false;
      if (!ok) {
        appendLog('Review', 'Could not apply that offline change — the file is not ready yet.');
        return;
      }
      const line = proposal?.summary.insertionLine;
      if (line) {
        window.setTimeout(() => editorRef.current?.jumpToLine(line, 1), 120);
      }
    },
    [appendLog, mesh, proposalState.pending],
  );

  const handleRejectProposal = useCallback(
    (proposalId: string): void => {
      if (!(mesh?.rejectProposal(proposalId) ?? false)) {
        appendLog('Review', 'Could not reject that offline change — it may already be resolved.');
      }
    },
    [appendLog, mesh],
  );

  const handleDismissProposal = useCallback((proposalId: string): void => {
    setProposalState((prev) => ({
      ...prev,
      resolved: prev.resolved.filter((item) => item.proposal.id !== proposalId),
    }));
  }, []);

  useEffect(() => {
    setExtensionHostBridge({
      log: (source, message) => appendLog(source, message),
      getActiveDocument: () => {
        const file = activeFileRef.current;
        const session = activeSessionRef.current;
        if (!file || !session) return null;
        return {
          text: session.text.toString(),
          path: file.path,
          languageId: detectLanguage(file.path).id,
          line: Math.max(0, cursorRef.current.line - 1),
          character: Math.max(0, cursorRef.current.column - 1),
        };
      },
      showInput: async (options) =>
        window.prompt(options.prompt ?? options.title ?? 'Input', options.value ?? '') ?? undefined,
      showQuickPick: async (items, options) => {
        if (items.length === 0) return undefined;
        const listing = items
          .map((item, index) => `${index + 1}. ${item.label}${item.description ? ` — ${item.description}` : ''}`)
          .join('\n');
        const answer = window.prompt(`${options?.title ?? 'Select an item'}:\n${listing}`, '1');
        if (!answer) return undefined;
        const numeric = Number(answer);
        if (Number.isFinite(numeric) && numeric >= 1 && numeric <= items.length) {
          return items[numeric - 1]!.label;
        }
        return items.find((item) => item.label === answer.trim())?.label;
      },
      applyEdits: (edits) => {
        const session = activeSessionRef.current;
        if (!session) return false;
        const sorted = [...edits].sort((a, b) => b.from - a.from);
        for (const edit of sorted) {
          const from = Math.max(0, Math.min(session.text.length, edit.from));
          const to = Math.max(from, Math.min(session.text.length, edit.to));
          if (to > from) session.text.delete(from, to - from);
          if (edit.insert) session.text.insert(from, edit.insert);
        }
        return true;
      },
    });
    initExtensionHost();
    const unsubscribe = subscribeExtensionHost(() => setHostRevision((value) => value + 1));
    return unsubscribe;
  }, [appendLog]);

  useEffect(() => {
    const file = activeFileRef.current;
    const session = activeSessionRef.current;
    if (!file || !session) return;
    notifyHostActiveEditorChanged({
      text: session.text.toString(),
      path: file.path,
      languageId: detectLanguage(file.path).id,
      line: Math.max(0, cursorRef.current.line - 1),
      character: Math.max(0, cursorRef.current.column - 1),
    });
  }, [activeFileId]);

  const [formatNotice, setFormatNotice] = useState<string>('');
  const formatNoticeTimer = useRef<number | null>(null);
  const showFormatNotice = useCallback(
    (message: string): void => {
      appendLog('Format', message);
      setFormatNotice(message);
      if (formatNoticeTimer.current) window.clearTimeout(formatNoticeTimer.current);
      formatNoticeTimer.current = window.setTimeout(() => setFormatNotice(''), 3600);
    },
    [appendLog],
  );

  useEffect(
    () => () => {
      if (formatNoticeTimer.current) window.clearTimeout(formatNoticeTimer.current);
    },
    [],
  );

  const flushDirtyDiskFiles = useCallback(async (): Promise<void> => {
    if (!diskEnabledRef.current) return;
    const ids = Array.from(dirtyDiskFilesRef.current);
    for (const id of ids) {
      dirtyDiskFilesRef.current.delete(id);
      const live = workspaceStore.getFile(id);
      const session = workspaceStore.getSession(id);
      if (!live || live.status !== 'active' || !session) continue;
      try {
        await writeDiskFile(live.path, session.text.toString());
      } catch {
        // Disk sync is best-effort; a failed write must not break editing.
      }
    }
  }, []);

  const refreshDiskFolders = useCallback(async (): Promise<void> => {
    if (!diskEnabledRef.current) return;
    const disk = await listDiskWorkspace();
    if (disk) setDiskFolders(disk.directories);
  }, []);

  const handleCreateFileWithContent = useCallback(
    async (path: string, template = ''): Promise<boolean> => {
      let normalized: string;
      try {
        normalized = normalizeProjectPath(path.trim());
      } catch (error) {
        window.alert(error instanceof Error ? error.message : 'Invalid file path');
        return false;
      }
      const existing = workspaceStore.getSnapshot().files.find((f) => f.path === normalized);
      if (existing) {
        openFileTab(existing.fileId);
        return true;
      }

      // Create the file on the real disk first when the desktop backend is active.
      let content = template;
      let createdOnDisk = false;
      if (diskEnabledRef.current) {
        try {
          const created = await createDiskFile(normalized, template, false);
          createdOnDisk = true;
          if (created.existed) content = created.content ?? '';
        } catch (error) {
          window.alert(error instanceof Error ? error.message : 'Could not create file on disk');
          return false;
        }
      }

      try {
        const record = workspaceStore.createFile(normalized);
        if (content) {
          workspaceStore.setFileContent(record.fileId, content);
        }
        openFileTab(record.fileId);
        if (createdOnDisk) {
          appendLog('File', `Created ${record.path} on disk (${diskRootRef.current})`);
          dirtyDiskFilesRef.current.delete(record.fileId);
          void refreshDiskFolders();
        }
        return true;
      } catch (error) {
        if (createdOnDisk) {
          void deleteDiskPath(normalized).catch(() => undefined);
        }
        window.alert(error instanceof Error ? error.message : 'Could not create file');
        return false;
      }
    },
    [appendLog, openFileTab, refreshDiskFolders],
  );

  const applyDiskWorkspaceSnapshot = useCallback(
    (disk: DiskWorkspace): void => {
      diskEnabledRef.current = true;
      diskRootRef.current = disk.root;
      setDiskRoot(disk.root);
      setDiskFolders(disk.directories);
      setTerminalCwd('.');
      dirtyDiskFilesRef.current.clear();
      const created = workspaceStore.replaceWorkspaceFiles(disk.files);
      setOpenTabIds(created[0] ? [created[0].fileId] : []);
      setActiveFileId(created[0]?.fileId ?? null);
      appendLog('Workspace', `Opened folder: ${disk.root} (${created.length} file(s))`);
    },
    [appendLog],
  );

  const refreshDiskWorkspace = useCallback(async (): Promise<void> => {
    if (!diskEnabledRef.current) return;
    const disk = await listDiskWorkspace();
    if (!disk) return;
    let imported = 0;
    for (const file of disk.files) {
      const exists = workspaceStore.listFiles().some((record) => record.path === file.path);
      if (exists) continue;
      try {
        const record = workspaceStore.createFile(file.path);
        workspaceStore.setFileContent(record.fileId, file.content);
        dirtyDiskFilesRef.current.delete(record.fileId);
        imported += 1;
      } catch {
        // Ignore paths the CRDT manifest rejects.
      }
    }
    setDiskFolders(disk.directories);
    if (imported > 0) {
      appendLog('Disk', `Imported ${imported} new file(s) created via terminal.`);
    }
  }, [appendLog]);

  /**
   * Makes sure the real-disk desktop workspace is connected before using
   * native file/folder dialogs. This also works if the user clicks New File
   * immediately after launch, before the startup sync effect has finished.
   */
  const ensureDiskBackend = useCallback(async (): Promise<boolean> => {
    if (diskEnabledRef.current) return true;
    try {
      const health = await fetchBackendHealth();
      if (!health || health.mode !== 'desktop' || !health.instanceId) return false;
      const disk = await listDiskWorkspace();
      if (!disk) return false;
      diskEnabledRef.current = true;
      diskRootRef.current = disk.root;
      setDiskRoot(disk.root);
      setDiskFolders(disk.directories);
      let imported = 0;
      for (const file of disk.files) {
        const exists = workspaceStore.listFiles().some((record) => record.path === file.path);
        if (exists) continue;
        try {
          const record = workspaceStore.createFile(file.path);
          workspaceStore.setFileContent(record.fileId, file.content);
          dirtyDiskFilesRef.current.delete(record.fileId);
          imported += 1;
        } catch {
          // Ignore paths the CRDT manifest rejects.
        }
      }
      if (imported > 0) {
        appendLog('Disk', `Imported ${imported} file(s) from ${disk.root}.`);
      }
      return true;
    } catch {
      return false;
    }
  }, [appendLog]);

  const openNewFileDialog = useCallback((): void => {
    setDialogInput('');
    setDialogError('');
    setDialogMode('new-file');
  }, []);

  const openNewFolderDialog = useCallback((): void => {
    setDialogInput('');
    setDialogError('');
    setDialogMode('new-folder');
  }, []);

  const handleCreateFile = useCallback((): void => {
    void (async () => {
      const hasDisk = await ensureDiskBackend();
      if (!hasDisk) {
        openNewFileDialog();
        return;
      }
      try {
        const picked = await pickDiskNewFile();
        if (!picked || picked.cancelled || !picked.path) return;
        const ok = await handleCreateFileWithContent(picked.path);
        if (ok) {
          appendLog('File', `Selected ${picked.absolutePath ?? picked.path} from File Explorer.`);
        }
      } catch (err) {
        if (err instanceof BackendHttpError && (err.status === 404 || err.status === 405)) {
          openNewFileDialog();
          return;
        }
        window.alert(err instanceof Error ? err.message : 'Could not open the file dialog.');
      }
    })();
  }, [appendLog, ensureDiskBackend, handleCreateFileWithContent, openNewFileDialog]);

  const handleCreateFolder = useCallback((): void => {
    void (async () => {
      const hasDisk = await ensureDiskBackend();
      if (!hasDisk) {
        openNewFolderDialog();
        return;
      }
      try {
        const picked = await pickDiskNewFolder();
        if (!picked || picked.cancelled || !picked.path) return;
        appendLog(
          'Folder',
          `Created real folder ${picked.path}${picked.absolutePath ? ` (${picked.absolutePath})` : ''}`,
        );
        setDiskFolders((prev) =>
          prev.includes(picked.path!)
            ? prev
            : [...prev, picked.path!].sort((a, b) => a.localeCompare(b)),
        );
        void refreshDiskFolders();
      } catch (err) {
        if (err instanceof BackendHttpError && (err.status === 404 || err.status === 405)) {
          openNewFolderDialog();
          return;
        }
        window.alert(err instanceof Error ? err.message : 'Could not open the folder dialog.');
      }
    })();
  }, [appendLog, ensureDiskBackend, openNewFolderDialog, refreshDiskFolders]);

  const handleNewProject = useCallback((): void => {
    setDialogInput('');
    setDialogError('');
    setProjectTemplate('python');
    setDialogMode('new-project');
  }, []);

  const handleOpenFolder = useCallback((): void => {
    void (async () => {
      const hasDisk = await ensureDiskBackend();
      if (hasDisk) {
        try {
          const picked = await pickDiskFolder();
          if (picked) {
            if ('cancelled' in picked && picked.cancelled) return;
            if ('root' in picked) {
              applyDiskWorkspaceSnapshot(picked);
              return;
            }
          }
        } catch (err) {
          if (!(err instanceof BackendHttpError && (err.status === 404 || err.status === 405))) {
            window.alert(err instanceof Error ? err.message : 'Could not open the folder dialog.');
            return;
          }
        }
      }
      setDialogInput(diskRootRef.current || '');
      setDialogError('');
      setDialogMode('open-folder');
    })();
  }, [applyDiskWorkspaceSnapshot, ensureDiskBackend]);

  const handleNewWindow = useCallback((): void => {
    window.open(window.location.href, '_blank', 'noopener,noreferrer');
  }, []);

  const submitWorkspaceDialog = useCallback((): void => {
    const value = dialogInput.trim();
    if (!value) {
      setDialogError('Please enter a value.');
      return;
    }

    if (dialogMode === 'new-file') {
      void handleCreateFileWithContent(value).then((ok) => {
        if (ok) {
          setDialogMode(null);
        } else {
          setDialogError('Could not create file (check path or duplicate name).');
        }
      });
      return;
    }

    if (dialogMode === 'new-folder') {
      if (!diskEnabledRef.current) {
        setDialogError('Folders are written to disk only when the local backend/desktop app is running.');
        return;
      }
      void createDiskFolder(value)
        .then((result) => {
          appendLog(
            'Folder',
            `Created real folder ${result.path}${result.absolutePath ? ` (${result.absolutePath})` : ''}`,
          );
          setDiskFolders((prev) =>
            prev.includes(result.path) ? prev : [...prev, result.path].sort((a, b) => a.localeCompare(b)),
          );
          setDialogMode(null);
        })
        .catch((err) => {
          setDialogError(err instanceof Error ? err.message : 'Could not create folder');
        });
      return;
    }

    if (dialogMode === 'new-project') {
      if (!diskEnabledRef.current) {
        const starter =
          projectTemplate === 'python'
            ? [{ path: 'main.py', content: `def main():\n    print("Hello from ${value}!")\n\nif __name__ == "__main__":\n    main()\n` }]
            : projectTemplate === 'node'
              ? [{ path: 'index.ts', content: `console.log("Hello from ${value}!");\n` }]
              : projectTemplate === 'web'
                ? [{ path: 'index.html', content: `<h1>${value}</h1>\n` }]
                : [{ path: 'README.md', content: `# ${value}\n` }];
        const created = workspaceStore.replaceWorkspaceFiles(starter);
        setOpenTabIds(created[0] ? [created[0].fileId] : []);
        setActiveFileId(created[0]?.fileId ?? null);
        setDialogMode(null);
        return;
      }
      void createDiskProject({ name: value, template: projectTemplate })
        .then((disk) => {
          applyDiskWorkspaceSnapshot(disk);
          setDialogMode(null);
        })
        .catch((err) => {
          setDialogError(err instanceof Error ? err.message : 'Could not create project');
        });
      return;
    }

    if (dialogMode === 'open-folder') {
      if (!diskEnabledRef.current) {
        setDialogError('Open Folder requires the local backend or OfflineMesh Desktop app.');
        return;
      }
      void openDiskFolder(value)
        .then((disk) => {
          applyDiskWorkspaceSnapshot(disk);
          setDialogMode(null);
        })
        .catch((err) => {
          setDialogError(err instanceof Error ? err.message : 'Could not open folder');
        });
    }
  }, [
    appendLog,
    applyDiskWorkspaceSnapshot,
    dialogInput,
    dialogMode,
    handleCreateFileWithContent,
    projectTemplate,
  ]);

  const handleRenameFile = useCallback(
    async (fileId: FileId, newPath: string): Promise<string | null> => {
      const trimmed = newPath.trim();
      if (!trimmed) return 'File path is required.';
      const current = workspaceStore.getFile(fileId);
      if (!current) return 'File not found.';
      const duplicate = workspaceStore
        .getSnapshot()
        .files.find((file) => file.path === trimmed && file.fileId !== fileId);
      if (duplicate) return `A file already exists at "${trimmed}".`;
      const updated = workspaceStore.renameFile(fileId, trimmed);
      if (!updated) {
        return 'That file path is invalid or already unavailable.';
      }
      if (diskEnabledRef.current) {
        try {
          await renameDiskPath(current.path, updated.path);
          appendLog('File', `Renamed ${current.path} → ${updated.path} on disk`);
          void refreshDiskFolders();
        } catch (error) {
          workspaceStore.renameFile(fileId, current.path);
          return error instanceof Error ? error.message : 'Could not rename file on disk';
        }
      }
      return null;
    },
    [appendLog, refreshDiskFolders],
  );

  const handleDeleteFile = useCallback(
    (fileId: FileId): void => {
      const current = workspaceStore.getFile(fileId);
      if (!current || !diskEnabledRef.current) {
        workspaceStore.deleteFile(fileId);
        return;
      }
      void (async () => {
        try {
          await deleteDiskPath(current.path);
          dirtyDiskFilesRef.current.delete(fileId);
          workspaceStore.deleteFile(fileId);
          appendLog('File', `Deleted ${current.path} from disk`);
        } catch (error) {
          window.alert(error instanceof Error ? error.message : 'Could not delete file on disk');
        }
      })();
    },
    [appendLog],
  );

  const handleOpenFileByPath = useCallback(
    async (path: string): Promise<void> => {
      const existing = workspaceStore.getSnapshot().files.find((f) => f.path === path);
      if (existing) {
        openFileTab(existing.fileId);
        return;
      }
      if (!diskEnabledRef.current) return;
      const disk = await listDiskWorkspace();
      const file = disk?.files.find((entry) => entry.path === path);
      if (!file) return;
      try {
        const record = workspaceStore.createFile(file.path);
        workspaceStore.setFileContent(record.fileId, file.content);
        dirtyDiskFilesRef.current.delete(record.fileId);
        openFileTab(record.fileId);
      } catch {
        // Ignore unreadable paths.
      }
    },
    [openFileTab],
  );

  // One-time startup sync between the CRDT workspace and real files on disk.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const health = await fetchBackendHealth();
      // Only treat the backend as OfflineMesh Desktop when it identifies
      // itself with our mode + instanceId (guards against a foreign process
      // that happens to own port 4000).
      if (cancelled || !health || health.mode !== 'desktop' || !health.instanceId) return;
      await workspaceStore.whenReady();
      if (cancelled) return;
      const disk = await listDiskWorkspace();
      if (cancelled || !disk) return;

      diskEnabledRef.current = true;
      diskRootRef.current = disk.root;
      setDiskRoot(disk.root);

      const diskByPath = new Map(disk.files.map((file) => [file.path, file.content]));
      for (const file of disk.files) {
        const exists = workspaceStore.listFiles().some((record) => record.path === file.path);
        if (exists) continue;
        try {
          const record = workspaceStore.createFile(file.path);
          workspaceStore.setFileContent(record.fileId, file.content);
          dirtyDiskFilesRef.current.delete(record.fileId);
        } catch {
          // Skip paths the manifest rejects.
        }
      }

      let written = 0;
      let loaded = 0;
      for (const record of workspaceStore.listFiles()) {
        const session = await workspaceStore.whenSessionSynced(record.fileId);
        if (cancelled) return;
        if (!session) continue;
        const current = session.text.toString();
        if (diskByPath.has(record.path)) {
          const diskContent = diskByPath.get(record.path) ?? '';
          if (current !== diskContent) {
            workspaceStore.setFileContent(record.fileId, diskContent);
            dirtyDiskFilesRef.current.delete(record.fileId);
            loaded += 1;
          }
        } else {
          try {
            await createDiskFile(record.path, current, false);
            written += 1;
          } catch {
            // Skip files that cannot be written.
          }
        }
      }
      if (cancelled) return;
      const refreshed = await listDiskWorkspace();
      setDiskFolders(refreshed ? refreshed.directories : disk.directories);
      appendLog(
        'Disk',
        `Real workspace at ${disk.root}: ${disk.files.length} file(s) on disk, ${written} written, ${loaded} loaded.`,
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [appendLog]);

  // Mirror live CRDT edits to real files on disk (debounced).
  useEffect(() => {
    const attached = new Set<FileId>();
    const cleanups: Array<() => void> = [];
    const timers = new Map<FileId, number>();
    const attach = (): void => {
      for (const record of workspaceStore.listFiles()) {
        if (attached.has(record.fileId)) continue;
        const session = workspaceStore.getSession(record.fileId);
        if (!session) continue;
        attached.add(record.fileId);
        const observer = (): void => {
          if (!diskEnabledRef.current) return;
          dirtyDiskFilesRef.current.add(record.fileId);
          const existing = timers.get(record.fileId);
          if (existing) window.clearTimeout(existing);
          timers.set(
            record.fileId,
            window.setTimeout(() => {
              timers.delete(record.fileId);
              void flushDirtyDiskFiles();
            }, 350),
          );
        };
        session.text.observe(observer);
        cleanups.push(() => session.text.unobserve(observer));
      }
    };
    attach();
    const unsubscribe = workspaceStore.subscribe(attach);
    return () => {
      unsubscribe();
      cleanups.forEach((fn) => fn());
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [flushDirtyDiskFiles]);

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

  const collectWorkspaceFilesForRun = useCallback((): Array<{ path: string; content: string }> => {
    return files
      .filter((f) => f.status !== 'tombstoned')
      .map((f) => {
        const session = workspaceStore.getSession(f.fileId);
        return session ? { path: f.path, content: session.text.toString() } : null;
      })
      .filter((x): x is { path: string; content: string } => x !== null);
  }, [files]);

  const handleAgentApplyFile = useCallback(
    async (path: string, content: string): Promise<string> => {
      let normalized: string;
      try {
        normalized = normalizeProjectPath(path.trim());
      } catch (error) {
        return `Invalid path: ${error instanceof Error ? error.message : String(error)}`;
      }
      const existing = workspaceStore
        .getSnapshot()
        .files.find((f) => f.status !== 'tombstoned' && f.path === normalized);
      if (existing) {
        const session = workspaceStore.getSession(existing.fileId);
        if (session && session.text.toString() === content) {
          openFileTab(existing.fileId);
          return `${normalized} already has this content.`;
        }
        workspaceStore.setFileContent(existing.fileId, content);
        openFileTab(existing.fileId);
        if (diskEnabledRef.current) {
          try {
            await writeDiskFile(normalized, content);
            dirtyDiskFilesRef.current.delete(existing.fileId);
          } catch (error) {
            appendLog(
              'Agent',
              `Updated ${normalized} in workspace (disk sync failed: ${
                error instanceof Error ? error.message : String(error)
              })`,
            );
            return `Updated ${normalized} in workspace (disk sync failed).`;
          }
        }
        appendLog(
          'Agent',
          `Applied AI edit to ${normalized} (${content.split('\n').length} lines).`,
        );
        return `Applied changes to ${normalized}.`;
      }
      const created = await handleCreateFileWithContent(normalized, content);
      if (!created) return `Could not create ${normalized}.`;
      appendLog('Agent', `Created ${normalized} from AI edit.`);
      return `Created ${normalized}.`;
    },
    [appendLog, handleCreateFileWithContent, openFileTab],
  );

  const handleRunActiveFile = useCallback(async (): Promise<string> => {
    if (!activeFile || !activeSession) {
      return 'No active file selected.';
    }
    const code = activeSession.text.toString();
    setPanelOpen(true);
    setPanelTab('output');
    appendLog('Run', `Running ${activeFile.path}…`);
    await flushDirtyDiskFiles();

    // Guest browser opened via invite link: ask the host desktop backend to
    // compile/run the file so every language (C/C++, Java, Kotlin, Go, …) works.
    if (isRemoteGuestBrowser()) {
      try {
        const guestRes = await guestApiFetch('/api/v1/terminal/run-file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: activeFile.path, content: code }),
        });
        if (guestRes && guestRes.ok) {
          const result = (await guestRes.json()) as {
            exitCode: number;
            stdout: string;
            stderr: string;
          };
          const out =
            [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join('\n') ||
            `(finished with exit code ${result.exitCode})`;
          appendLog('Run', `${activeFile.path} (host, exit ${result.exitCode}):\n${out}`);
          return out;
        }
      } catch {
        // Host unavailable; use the in-browser fallbacks below.
      }
    }

    try {
      const response = await apiFetch('/api/v1/terminal/run-file', {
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
      // Fall back to in-browser runners when API is offline.
    }

    // Python in the browser via Pyodide (no backend required).
    if (/\.py$/i.test(activeFile.path)) {
      appendLog(
        'Pyodide',
        isPyodideLoaded()
          ? 'Running Python in browser via Pyodide…'
          : 'Loading Python runtime (Pyodide) in browser — first run downloads ~15 MB…',
      );
      try {
        const pyFiles = collectWorkspaceFilesForRun();
        const result = await runPythonFileInBrowser(activeFile.path, pyFiles, [], '.');
        const out =
          [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join('\n') ||
          `(finished with exit code ${result.exitCode})`;
        appendLog('Run', `${activeFile.path} (Pyodide, exit ${result.exitCode}):\n${out}`);
        return out;
      } catch (err) {
        const msg = `Python (Pyodide) failed: ${err instanceof Error ? err.message : String(err)}`;
        appendLog('Run', msg);
        return msg;
      }
    }

    const isJs = /\.(js|mjs|cjs)$/i.test(activeFile.path);
    if (!isJs) {
      const msg = `Backend offline; browser fallback runs .py (Pyodide), .js files and basic shell commands (${activeFile.path}).`;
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
  }, [activeFile, activeSession, appendLog, collectWorkspaceFilesForRun, flushDirtyDiskFiles]);
  const handleTerminalCommand = useCallback(
    async (raw: string, hooks?: TerminalRunHooks): Promise<string> => {
      const parts = raw.trim().split(/\s+/);
      const cmd = parts[0]?.toLowerCase() ?? '';
      const arg = parts.slice(1).join(' ');

      switch (cmd) {
        case 'help':
          return [
            'Real Shell + OfflineMesh IDE commands:',
            '  <any shell command>  Runs on your machine with live streaming output (node -v, git status, gcc, javac, pnpm test…)',
            '  cd <dir>             Change directory to any path on this machine (cd ~, cd .., cd C:\\Users\\you\\Project)',
            '  run                  Compile & run the active IDE file (.py .js .ts .c .cpp .java .kt .rb .dart)',
            '  toolchains           Check which compilers/runtimes are installed and how to install missing ones',
            `  ide:files            List workspace files (real disk root: ${diskRootRef.current || 'desktop app only'})`,
            '  touch <path>         Create a real file on disk and open it (e.g. touch .env)',
            '  env                  Create .env as a real file on disk',
            '  sync                 Show CRDT & server sync status',
            '  ports                Switch to Ports tab',
            '  clear                Clear terminal output',
          ].join('\n');
        case 'toolchains': {
          try {
            const res =
              (isRemoteGuestBrowser()
                ? await guestApiFetch('/api/v1/terminal/toolchains')
                : null) ?? (await fetch(`${getApiBase()}/api/v1/terminal/toolchains`));
            if (!res.ok) {
              return `[API ${res.status}] ${await res.text()}`;
            }
            const data = (await res.json()) as {
              toolchains?: Array<{
                id: string;
                label: string;
                installed: boolean;
                version?: string;
                installHint?: string;
              }>;
            };
            const list = data.toolchains ?? [];
            if (list.length === 0) return 'No toolchain information returned by the backend.';
            const lines = ['Toolchain status:'];
            for (const tool of list) {
              lines.push(
                tool.installed
                  ? `  [OK]      ${tool.label.padEnd(14)} ${tool.version || 'installed'}`
                  : `  [MISSING] ${tool.label.padEnd(14)} install: ${tool.installHint || 'not found in PATH'}`,
              );
            }
            return lines.join('\n');
          } catch (err) {
            return `Could not reach backend at ${getApiBase()} (${err instanceof Error ? err.message : String(err)}).`;
          }
        }
        case 'ide:files': {
          const diskNote = diskEnabledRef.current
            ? `\nReal disk root: ${diskRootRef.current}`
            : '\nDesktop backend not connected: files live in browser storage only.';
          return (files.map((f) => `${f.path}\t(${f.languageId})`).join('\n') || '(empty workspace)') + diskNote;
        }
        case 'touch': {
          if (!arg) return 'Usage: touch <path>';
          const created = await handleCreateFileWithContent(arg);
          if (!created) return `Could not create ${arg}`;
          appendLog('Terminal', `Created ${arg}`);
          return diskEnabledRef.current
            ? `Created ${arg} on disk at ${diskRootRef.current}\\${arg.trim().replace(/^[/\\]+/, '').replace(/\//g, '\\')}`
            : `Created ${arg}`;
        }
        case 'env': {
          const created = await handleCreateFileWithContent(
            '.env',
            `NODE_ENV=development\nAPI_PORT=4000\nSYNC_PORT=4001\nJWT_SECRET=dev-secret\nDATABASE_URL=postgres://postgres:postgres@localhost:5432/offlinemesh\n`,
          );
          if (!created) return 'Could not create .env';
          return diskEnabledRef.current
            ? `Created .env on disk at ${diskRootRef.current}\\.env`
            : 'Created .env in workspace.';
        }
        case 'run':
          return await handleRunActiveFile();
        case 'sync':
          return `SyncState: ${syncState} | Online: ${isOnline} | LocalPersisted: ${localPersisted} | Cloud: ${cloudStatus.state} | Peers: ${presence.length}`;
        case 'ports':
          setPanelTab('ports');
          return 'Switched to Ports tab.';
        default: {
          // Make sure shell commands see the latest editor edits on disk.
          await flushDirtyDiskFiles();

          // Auto-correct a common Python venv mistake:
          //   `python -m .venv venv`  ->  `python -m venv .venv`
          let commandToRun = raw;
          const trimmedRaw = raw.trim();
          const venvSwap = /^(python3?(?:\.\d+)?|py)\s+-m\s+(\.[\\/]?\S+|\S*[\\/]\S*)\s+venv\s*$/i.exec(
            trimmedRaw,
          );
          if (venvSwap) {
            commandToRun = `${venvSwap[1]} -m venv ${venvSwap[2]}`;
            appendLog(
              'Terminal',
              `Auto-corrected "${trimmedRaw}" to "${commandToRun}" (module is "venv", folder comes after).`,
            );
          }

          const ideFiles = files
            .map((f) => {
              const s = workspaceStore.getSession(f.fileId);
              return s ? { path: f.path, content: s.text.toString() } : null;
            })
            .filter((x): x is { path: string; content: string } => x !== null);

          const browserCwd = terminalCwd.replace(/^\.\/?/, '').replace(/^\/+|\/+$/g, '');

          const runBrowserFallbacks = async (): Promise<string | null> => {
            // Python runs fully in the browser via Pyodide (CPython WASM).
            if (/^\s*(?:&\s*)?(?:[^\s]*[\\/])?(?:python3?|py)(?:\.exe)?(?:\s|$)/i.test(commandToRun)) {
              try {
                const pyResult = await runPythonTerminalCommand(commandToRun, ideFiles, browserCwd || '.');
                if (pyResult) {
                  if (!isPyodideLoaded()) {
                    appendLog('Pyodide', 'Python runtime loaded in browser via Pyodide.');
                  }
                  const combined = [pyResult.stdout.trimEnd(), pyResult.stderr.trimEnd()]
                    .filter(Boolean)
                    .join('\n');
                  appendLog('Terminal', `$ ${raw} (Pyodide, exit ${pyResult.exitCode})`);
                  return combined || (pyResult.exitCode === 0 ? '' : `(exit ${pyResult.exitCode})`);
                }
              } catch (err) {
                return `Pyodide error: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
            const shellResult = await runBrowserShellCommand(commandToRun, {
              files: ideFiles,
              cwd: browserCwd,
              writeFile: async (filePath, content, append) => {
                const existing = workspaceStore.getSnapshot().files.find((f) => f.path === filePath);
                if (existing) {
                  const session = workspaceStore.getSession(existing.fileId);
                  const next = append ? `${session?.text.toString() ?? ''}${content}` : content;
                  workspaceStore.setFileContent(existing.fileId, next);
                } else {
                  await handleCreateFileWithContent(filePath, content);
                }
              },
              deleteFile: async (filePath) => {
                const existing = workspaceStore.getSnapshot().files.find((f) => f.path === filePath);
                if (!existing) return;
                workspaceStore.deleteFile(existing.fileId);
                if (diskEnabledRef.current) {
                  try { await deleteDiskPath(filePath); } catch { /* best-effort */ }
                }
              },
              renameFile: async (oldPath, newPath) => {
                const existing = workspaceStore.getSnapshot().files.find((f) => f.path === oldPath);
                if (!existing) return;
                workspaceStore.renameFile(existing.fileId, newPath);
                if (diskEnabledRef.current) {
                  try { await renameDiskPath(oldPath, newPath); } catch { /* best-effort */ }
                }
              },
            });
            if (shellResult.handled) {
              if (shellResult.newCwd !== undefined) {
                setTerminalCwd(shellResult.newCwd || '.');
              }
              appendLog('Terminal', `$ ${raw} (browser, exit ${shellResult.exitCode ?? 0})`);
              return (
                shellResult.output ||
                (shellResult.exitCode && shellResult.exitCode !== 0 ? `(exit ${shellResult.exitCode})` : '')
              );
            }
            return null;
          };

          // Guest browser (opened via invite link): execute on the host desktop
          // machine so every installed language/runtime works from the link.
          if (isRemoteGuestBrowser()) {
            try {
              const guestRes = await guestApiFetch('/api/v1/terminal/exec', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  command: commandToRun,
                  cwd: terminalCwd,
                  ideFiles,
                  stream: false,
                }),
                signal: hooks?.signal,
              });
              if (guestRes && guestRes.ok) {
                const result = (await guestRes.json()) as {
                  exitCode: number;
                  stdout: string;
                  stderr: string;
                  relativeCwd?: string;
                };
                if (result.relativeCwd) setTerminalCwd(result.relativeCwd);
                const combined = [result.stdout.trimEnd(), result.stderr.trimEnd()]
                  .filter(Boolean)
                  .join('\n');
                appendLog('Terminal', `$ ${raw} (host, exit ${result.exitCode})`);
                return combined || (result.exitCode === 0 ? '' : `(exit ${result.exitCode})`);
              }
            } catch (err) {
              if (err instanceof DOMException && err.name === 'AbortError') {
                appendLog('Terminal', `$ ${raw} (stopped)`);
                throw err;
              }
              // Host terminal unavailable; fall through to browser runners.
            }
          }

          try {
            const useStream = Boolean(hooks?.onOutput);
            const response = await apiFetch('/api/v1/terminal/exec', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                command: commandToRun,
                cwd: terminalCwd,
                ideFiles,
                stream: useStream,
              }),
              signal: hooks?.signal,
            });
            if (!response.ok) {
              const errText = await response.text();
              const fallback = await runBrowserFallbacks();
              if (fallback !== null) return fallback;
              return `[API ${response.status}] ${errText}`;
            }

            const contentType = response.headers.get('content-type') ?? '';
            if (useStream && contentType.includes('ndjson') && response.body) {
              const reader = response.body.getReader();
              const decoder = new TextDecoder();
              let buffer = '';
              let exitCode = 0;
              let sawOutput = false;

              const handleStreamLine = (line: string): void => {
                if (!line.trim()) return;
                let evt: {
                  type?: string;
                  text?: string;
                  exitCode?: number;
                  relativeCwd?: string;
                };
                try {
                  evt = JSON.parse(line) as typeof evt;
                } catch {
                  return;
                }
                if (evt.type === 'stdout' || evt.type === 'stderr') {
                  const text = evt.text ?? '';
                  if (text) {
                    sawOutput = true;
                    hooks?.onOutput?.(text, evt.type);
                  }
                } else if (evt.type === 'exit') {
                  exitCode = evt.exitCode ?? 0;
                  if (evt.relativeCwd) setTerminalCwd(evt.relativeCwd);
                }
              };

              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';
                for (const line of lines) handleStreamLine(line);
              }
              buffer += decoder.decode();
              if (buffer.trim()) handleStreamLine(buffer);

              appendLog('Terminal', `$ ${raw} (exit ${exitCode})`);
              await refreshDiskWorkspace();
              if (sawOutput) return '';
              return exitCode === 0 ? '' : `(exit ${exitCode})`;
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
            await refreshDiskWorkspace();
            return combined || (result.exitCode === 0 ? '' : `(exit ${result.exitCode})`);
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') {
              appendLog('Terminal', `$ ${raw} (stopped)`);
              throw err;
            }
            const fallback = await runBrowserFallbacks();
            if (fallback !== null) return fallback;
            if (isRemoteGuestBrowser()) {
              return [
                'Host terminal is not reachable right now.',
                'Browser fallback supports: python (Pyodide), node/JavaScript, and basic shell commands (ls, cd, pwd, cat, echo, touch, rm, cp, mv, mkdir).',
                'For C/C++, Java, Kotlin, Ruby, Go or Dart, keep the host OfflineMesh app online and reconnect with a fresh invite link.',
              ].join('\n');
            }
            return `Could not reach backend terminal at ${getApiBase()} (${err instanceof Error ? err.message : String(err)}).`;
          }
        }
      }
    },
    [
      appendLog,
      cloudStatus.state,
      files,
      flushDirtyDiskFiles,
      handleCreateFileWithContent,
      handleRunActiveFile,
      isOnline,
      localPersisted,
      presence.length,
      refreshDiskWorkspace,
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
        id: 'file-new-project',
        category: 'File',
        label: 'New Project…',
        description: 'Create a new project folder on disk with starter template',
        keywords: 'project workspace create init',
        run: handleNewProject,
      },
      {
        id: 'file-open-folder',
        category: 'File',
        label: 'Open Folder…',
        shortcut: 'Ctrl+O',
        description: 'Open any folder on disk in OfflineMesh',
        keywords: 'folder directory workspace open',
        run: handleOpenFolder,
      },
      {
        id: 'file-new',
        category: 'File',
        label: 'New File…',
        description: 'Create a real file on disk and open it',
        keywords: 'create touch add',
        run: handleCreateFile,
      },
      {
        id: 'folder-new',
        category: 'File',
        label: 'New Folder…',
        description: 'Create a real folder on disk inside the workspace',
        keywords: 'mkdir directory create folder',
        run: handleCreateFolder,
      },
      {
        id: 'file-new-window',
        category: 'File',
        label: 'New Window',
        shortcut: 'Ctrl+Shift+N',
        description: 'Open another OfflineMesh editor window',
        keywords: 'window new duplicate open',
        run: handleNewWindow,
      },
      {
        id: 'git-show',
        category: 'Git',
        label: 'Git: Show Source Control',
        description: 'Open the Source Control panel (status, commit, branches, diff, log)',
        keywords: 'git scm commit branch stage diff log',
        run: () => {
          setNavigatorTab('git');
          setSidebarOpen(true);
        },
      },
      {
        id: 'git-status-terminal',
        category: 'Git',
        label: 'Git: Run "git status" in Terminal',
        keywords: 'git status terminal shell',
        run: () => {
          setPanelTab('terminal');
          setPanelOpen(true);
          void handleTerminalCommand('git status -sb');
        },
      },
      {
        id: 'extensions-show',
        category: 'Extensions',
        label: 'Extensions: Show Marketplace',
        description: 'Browse and install offline extensions & snippet packs',
        keywords: 'extensions marketplace plugins install snippets',
        run: () => {
          setNavigatorTab('extensions');
          setSidebarOpen(true);
        },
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
        id: 'view-agent',
        category: 'View',
        label: agentOpen ? 'Hide AI Agent Panel' : 'Show AI Agent Panel',
        shortcut: 'Ctrl+Shift+A',
        run: () => setAgentOpen((prev) => !prev),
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
        label: 'Format Document (Prettier if installed)',
        shortcut: 'Shift+Alt+F',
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
      ...getExtensionHostCommands().map((cmd) => ({
        id: `extcmd:${cmd.id}`,
        category: cmd.category ?? 'Extensions',
        label: cmd.title,
        description: `Extension command — ${cmd.extensionId}`,
        keywords: `extension command ${cmd.extensionId} ${cmd.id}`,
        run: () => {
          void executeExtensionCommand(cmd.id)
            .then((result) => {
              if (typeof result === 'string' && result.trim()) {
                appendLog('Extensions', result);
              }
            })
            .catch((err) => {
              appendLog(
                'Extensions',
                `Command ${cmd.id} failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        },
      })),
    ];
    return items;
  }, [
    hostRevision,
    activeDocumentName,
    collabOpen,
    agentOpen,
    files,
    handleCloudConnect,
    handleCloudDisconnect,
    handleCreateFile,
    handleCreateFileWithContent,
    handleCreateFolder,
    handleNewProject,
    handleOpenFolder,
    handleNewWindow,
    handleRunActiveFile,
    handleTerminalCommand,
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
          { id: 'f-folder', label: 'New Folder…', onSelect: handleCreateFolder },
          { id: 'f-project', label: 'New Project…', onSelect: handleNewProject },
          { id: 'f-new-window', label: 'New Window', shortcut: 'Ctrl+Shift+N', onSelect: handleNewWindow },
          { id: 'f-open-folder', label: 'Open Folder…', shortcut: 'Ctrl+O', divider: true, onSelect: handleOpenFolder },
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
            label: 'Save (IndexedDB + real disk)',
            shortcut: 'Ctrl+S',
            divider: true,
            disabled: !activeSession,
            onSelect: () => {
              if (!activeSession) return;
              const path = activeFile?.path;
              const diskTask =
                diskEnabledRef.current && path
                  ? writeDiskFile(path, activeSession.text.toString())
                      .then(() => true)
                      .catch(() => false)
                  : Promise.resolve(true);
              void Promise.all([activeSession.persistence.flush(), diskTask]).then(([ok, diskOk]) => {
                if (ok) {
                  setLocalPersisted(true);
                  appendLog(
                    'Save',
                    diskOk && diskEnabledRef.current && path
                      ? `Saved ${path} to disk (${diskRootRef.current}) and IndexedDB.`
                      : `Flushed ${path ?? 'file'} to IndexedDB.`,
                  );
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
          {
            id: 'e-format',
            label: 'Format Document (Prettier if installed)',
            shortcut: 'Shift+Alt+F',
            onSelect: () => editorRef.current?.formatDocument(),
          },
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
          { id: 'v-git', label: 'Source Control (Git)', onSelect: () => { setNavigatorTab('git'); setSidebarOpen(true); } },
          { id: 'v-extensions', label: 'Extensions Marketplace', onSelect: () => { setNavigatorTab('extensions'); setSidebarOpen(true); } },
          { id: 'v-minimap', label: editorSettings.minimap ? 'Hide Minimap' : 'Show Minimap', divider: true, onSelect: () => setEditorSettings((s) => ({ ...s, minimap: !s.minimap })) },
          { id: 'v-wrap', label: editorSettings.wordWrap ? 'Disable Word Wrap' : 'Enable Word Wrap', onSelect: () => setEditorSettings((s) => ({ ...s, wordWrap: !s.wordWrap })) },
          { id: 'v-zoom-in', label: 'Zoom In', shortcut: 'Ctrl+=', onSelect: () => setEditorSettings((s) => ({ ...s, fontSize: Math.min(20, +(s.fontSize + 1).toFixed(1)) })) },
          { id: 'v-zoom-out', label: 'Zoom Out', shortcut: 'Ctrl+-', onSelect: () => setEditorSettings((s) => ({ ...s, fontSize: Math.max(11, +(s.fontSize - 1).toFixed(1)) })) },
          { id: 'v-problems', label: 'Problems', divider: true, onSelect: () => { setPanelTab('problems'); setPanelOpen(true); } },
          { id: 'v-output', label: 'Output', onSelect: () => { setPanelTab('output'); setPanelOpen(true); } },
          { id: 'v-debug', label: 'Debug Console', onSelect: () => { setPanelTab('debug'); setPanelOpen(true); } },
          { id: 'v-terminal', label: 'Terminal', shortcut: 'Ctrl+`', onSelect: () => { setPanelTab('terminal'); setPanelOpen((p) => (panelTab === 'terminal' ? !p : true)); } },
          { id: 'v-ports', label: 'Ports', onSelect: () => { setPanelTab('ports'); setPanelOpen(true); } },
          {
        id: 'view-agent',
        label: agentOpen ? 'Hide AI Agent Panel' : 'Show AI Agent Panel',
        shortcut: 'Ctrl+Shift+A',
        divider: true,
        onSelect: () => setAgentOpen((p) => !p),
      },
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
      agentOpen,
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
          <div className="brand-mark">
            <img src="/colab-offline-mark.png" alt="Colab Offline logo" />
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
            className={`collab-trigger agent-trigger ${agentOpen ? 'is-active' : ''}`}
            onClick={() => setAgentOpen((open) => !open)}
            aria-pressed={agentOpen}
            title="Toggle AI Agent Panel (Ctrl+Shift+A)"
          >
            <span className="collab-trigger__icon" aria-hidden="true">✦</span>
            AI Agent
          </button>
          <button
            type="button"
            className={`collab-trigger ${collabOpen ? 'is-active' : ''}`}
            onClick={() => setCollabOpen((open) => !open)}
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

      <main className={`workspace-main ${collabOpen ? 'has-collab' : ''} ${agentOpen ? 'has-agent' : ''} ${sidebarOpen ? '' : 'is-sidebar-collapsed'}`}>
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
          onCreateFolder={handleCreateFolder}
          folders={diskFolders}
          workspaceRoot={diskRoot}
          onRenameFile={handleRenameFile}
          onDeleteFile={handleDeleteFile}
          onOpenFileByPath={(path) => void handleOpenFileByPath(path)}
          onLog={appendLog}
          onGitStatusSummary={(summary) => {
            setGitBranch(summary.branch);
            setGitChanges(summary.changes);
          }}
          onBeforeGitAction={flushDirtyDiskFiles}
          activeThemeId={themeId}
          onThemeChange={setThemeId}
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
                    onFormatNotice={showFormatNotice}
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
                  <ProposalCapsule
                    items={activeProposalItems}
                    onApprove={handleApproveProposal}
                    onReject={handleRejectProposal}
                    onDismiss={handleDismissProposal}
                  />
                </div>
                <EditorMinimap
                  content={activeSession.text.toString()}
                  activeLine={cursor.line}
                  visible={editorSettings.minimap}
                  onJumpToLine={handleJumpToLine}
                />
                {formatNotice && (
                  <div className="editor-toast" role="status" aria-live="polite">
                    <span className="editor-toast__dot" aria-hidden="true" />
                    <span>{formatNotice}</span>
                    <button
                      type="button"
                      className="editor-toast__close"
                      aria-label="Dismiss notification"
                      onClick={() => setFormatNotice('')}
                    >
                      ×
                    </button>
                  </div>
                )}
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
            getSnapshot={(ref) => journal.getSnapshot(ref)}
            onResolve={(id, strategy) => journal.resolveConflict(id, strategy, DEMO_USER_ID)}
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
          voiceActive={voiceActive}
          voiceBusy={voiceBusy}
          voiceError={voiceError}
          voicePeers={voicePeers}
          onToggleVoice={() => void handleToggleVoice()}
        />

        <AgentPanel
          open={agentOpen}
          onClose={() => setAgentOpen(false)}
          activeFilePath={activeFile?.path ?? null}
          getWorkspaceFiles={collectWorkspaceFilesForRun}
          onApplyFile={handleAgentApplyFile}
          onRunCommand={handleTerminalCommand}
        />
      </main>

      <footer className="statusbar">
        <div className="statusbar__group">
          <button
            type="button"
            className="statusbar__item statusbar__item--brand statusbar__btn"
            title="Open Source Control (Git)"
            onClick={() => {
              setNavigatorTab('git');
              setSidebarOpen(true);
            }}
          >
            <span className="statusbar__branch">⑂</span> {gitBranch || 'git'}
            {gitChanges > 0 ? ` · ${gitChanges}` : ''}
          </button>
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
          <button
            type="button"
            className="statusbar__item statusbar__btn"
            onClick={() => setAgentOpen((open) => !open)}
            title="Toggle AI Agent Panel (Ctrl+Shift+A)"
          >
            ✦ AI Agent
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
      <Modal
        open={dialogMode !== null}
        title={
          dialogMode === 'new-file'
            ? 'New File'
            : dialogMode === 'new-folder'
              ? 'New Folder'
              : dialogMode === 'new-project'
                ? 'New Project'
                : 'Open Folder'
        }
        description={
          dialogMode === 'new-file'
            ? `Creates a real file inside ${diskRoot || 'the workspace folder'} and opens it.`
            : dialogMode === 'new-folder'
              ? `Creates a real folder inside ${diskRoot || 'the workspace folder'}.`
              : dialogMode === 'new-project'
                ? 'Creates a project folder on disk with starter files.'
                : 'Enter an absolute folder path to open on disk.'
        }
        confirmLabel={
          dialogMode === 'new-file'
            ? 'Create File'
            : dialogMode === 'new-folder'
              ? 'Create Folder'
              : dialogMode === 'new-project'
                ? 'Create Project'
                : 'Open Folder'
        }
        confirmDisabled={!dialogInput.trim()}
        onConfirm={submitWorkspaceDialog}
        onCancel={() => setDialogMode(null)}
      >
        <label className="field-label" htmlFor="workspace-dialog-input">
          {dialogMode === 'new-file'
            ? 'File path'
            : dialogMode === 'new-folder'
              ? 'Folder path'
              : dialogMode === 'new-project'
                ? 'Project name'
                : 'Folder path'}
        </label>
        <input
          id="workspace-dialog-input"
          className="text-input"
          value={dialogInput}
          onChange={(event) => {
            setDialogInput(event.target.value);
            setDialogError('');
          }}
          placeholder={
            dialogMode === 'new-file'
              ? 'src/utils/helpers.py'
              : dialogMode === 'new-folder'
                ? 'src/components'
                : dialogMode === 'new-project'
                  ? 'my-new-project'
                  : 'C:\\Users\\you\\Projects\\app'
          }
          spellCheck={false}
        />
        {dialogMode === 'new-project' && (
          <label className="field-label" style={{ marginTop: 10, display: 'block' }}>
            Template
            <select
              className="text-input"
              value={projectTemplate}
              onChange={(event) =>
                setProjectTemplate(event.target.value as 'empty' | 'python' | 'node' | 'web')
              }
            >
              <option value="python">Python</option>
              <option value="node">Node / TypeScript</option>
              <option value="web">Web (HTML)</option>
              <option value="empty">Empty</option>
            </select>
          </label>
        )}
        {dialogError && (
          <div className="collab-error" role="alert" style={{ marginTop: 8 }}>
            {dialogError}
          </div>
        )}
      </Modal>
    </div>
  );
};
