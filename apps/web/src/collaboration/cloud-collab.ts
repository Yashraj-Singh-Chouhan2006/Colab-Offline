import { HocuspocusProvider } from '@hocuspocus/provider';
import { WorkspaceFileSession } from '../workspace/store';
import { clearRemoteAwareness, updateRemoteAwareness } from './remote-awareness';

export interface CloudCollabConfig {
  url: string;
  token?: string;
  documentName?: string;
}

export interface CloudCollabStatus {
  state: 'idle' | 'connecting' | 'connected' | 'synced' | 'error';
  message: string;
  documentName?: string;
}

/**
 * Optional Hocuspocus remote-sync bridge for the active source file.
 *
 * The local `LocalAwareness` remains authoritative for the editor UI. The
 * provider's awareness is bridged two-way so remote cursors and typing state
 * appear exactly like peer-to-peer collaborators.
 */
export class CloudCollab {
  private provider: HocuspocusProvider | null = null;
  private session: WorkspaceFileSession | null = null;
  private localHandler: ((delta: unknown, origin?: unknown) => void) | null = null;
  private remoteChangeHandler: (() => void) | null = null;
  private remoteUpdateHandler: (() => void) | null = null;
  private status: CloudCollabStatus = {
    state: 'idle',
    message: 'Remote server is disconnected',
  };

  constructor(private readonly onStatus?: (status: CloudCollabStatus) => void) {}

  getStatus(): CloudCollabStatus {
    return { ...this.status };
  }

  isConnected(): boolean {
    return this.provider !== null;
  }

  connect(session: WorkspaceFileSession, config: CloudCollabConfig): void {
    this.disconnect();
    const url = config.url.trim();
    if (!url) {
      this.setStatus('error', 'Enter a WebSocket URL first');
      return;
    }

    this.session = session;
    this.setStatus('connecting', `Connecting to ${config.documentName ?? session.docName}`);

    try {
      const provider = new HocuspocusProvider({
        url,
        name: config.documentName?.trim() || session.docName,
        document: session.doc,
        token: config.token?.trim() || null,
        connect: true,
        quiet: true,
        onStatus: ({ status: socketStatus }) => {
          if (socketStatus === 'connecting') {
            this.setStatus('connecting', 'Opening the sync socket');
          } else if (socketStatus === 'connected') {
            this.setStatus('connected', 'Connected — synchronizing changes');
          } else if (socketStatus === 'disconnected') {
            this.setStatus('idle', 'Remote socket disconnected');
          }
        },
        onSynced: ({ state }) => {
          if (state) {
            this.setStatus('synced', 'Remote workspace synchronized');
          }
        },
        onAuthenticationFailed: ({ reason }) => {
          this.setStatus('error', reason || 'Remote authentication failed');
          this.disconnect();
        },
        onDisconnect: () => {
          this.setStatus('error', 'Disconnected from the remote workspace');
        },
      });
      this.provider = provider;
      this.bridgeAwareness(session, provider);
    } catch (error) {
      this.setStatus(
        'error',
        error instanceof Error ? error.message : 'Could not start the remote provider',
      );
      this.provider = null;
    }
  }

  disconnect(): void {
    this.detachAwareness();
    if (this.provider) {
      try {
        this.provider.destroy();
      } catch {
        // Ignore provider teardown races.
      }
      this.provider = null;
    }
    this.session = null;
    if (this.status.state !== 'error') {
      this.setStatus('idle', 'Remote server is disconnected');
    }
  }

  private bridgeAwareness(session: WorkspaceFileSession, provider: HocuspocusProvider): void {
    const providerAwareness = provider.awareness;
    if (!providerAwareness) return;

    const mirrorRemoteStates = (): void => {
      const states = new Map<number, Record<string, unknown>>();
      const providerClientId = providerAwareness.clientID;
      providerAwareness.getStates().forEach((state, clientId) => {
        if (clientId === providerClientId) return;
        if (clientId === session.awareness.clientID) return;
        if (state && typeof state === 'object') {
          states.set(clientId, state as Record<string, unknown>);
        }
      });
      updateRemoteAwareness(session, 'cloud', states);
    };

    this.localHandler = (_delta: unknown, origin?: unknown): void => {
      if (origin === 'remote') return;
      providerAwareness.setLocalState(session.awareness.getLocalState());
    };
    this.remoteChangeHandler = () => mirrorRemoteStates();
    this.remoteUpdateHandler = () => mirrorRemoteStates();

    session.awareness.on('change', this.localHandler);
    providerAwareness.on('change', this.remoteChangeHandler);
    providerAwareness.on('update', this.remoteUpdateHandler);

    // Seed the remote presence with the local user and mirror anything already known.
    providerAwareness.setLocalState(session.awareness.getLocalState());
    mirrorRemoteStates();
  }

  private detachAwareness(): void {
    if (this.session && this.localHandler) {
      this.session.awareness.off('change', this.localHandler);
    }
    const providerAwareness = this.provider?.awareness;
    if (providerAwareness) {
      if (this.remoteChangeHandler) {
        providerAwareness.off('change', this.remoteChangeHandler);
      }
      if (this.remoteUpdateHandler) {
        providerAwareness.off('update', this.remoteUpdateHandler);
      }
    }
    if (this.session) {
      clearRemoteAwareness(this.session, 'cloud');
    }
    this.localHandler = null;
    this.remoteChangeHandler = null;
    this.remoteUpdateHandler = null;
  }

  private setStatus(
    state: CloudCollabStatus['state'],
    message: string,
    documentName?: string,
  ): void {
    this.status = { state, message, documentName };
    this.onStatus?.({ ...this.status });
  }
}
