import * as Y from 'yjs';
import { getFileText } from '@offlinemesh/crdt-engine';
import { WorkspaceStore, WorkspaceUser } from '../workspace/store';
import { clearRemoteAwareness, updateRemoteAwareness } from './remote-awareness';
import { apiFetch, getApiBase } from '../lib/api-client';
import {
  ChangeProposal,
  ProposalAuthor,
  buildProposalSummary,
} from './offline-proposals';
import type { VoicePacket } from './voice-chat';

export type PeerNetworkMode = 'lan' | 'internet';
export type PeerRole = 'host' | 'guest' | null;
export type PeerMeshState = 'idle' | 'waiting' | 'connecting' | 'connected' | 'error';

export interface PeerPresence {
  id: string;
  name: string;
  color: string;
  typing: boolean;
  activeFileId?: string;
  transport: 'local-tab' | 'webrtc';
}

export interface PeerMeshStatus {
  state: PeerMeshState;
  mode: PeerNetworkMode;
  role: PeerRole;
  peerCount: number;
  message: string;
}

export interface PeerMeshOptions {
  mode?: PeerNetworkMode;
  onPresence?: (peers: PeerPresence[]) => void;
  onStatus?: (status: PeerMeshStatus) => void;
  /** Fired when a reconnecting peer proposes offline edits that conflict with local edits. */
  onProposal?: (proposal: ChangeProposal) => void;
  /** Fired when a proposal is approved/rejected (local capsule or own outgoing proposal). */
  onProposalResolved?: (
    proposalId: string,
    approved: boolean,
    info: { filePath: string; by: string },
  ) => void;
  /** Fired for voice-chat audio/state packets from a collaborator. */
  onVoicePacket?: (from: string, user: WorkspaceUser, packet: VoicePacket) => void;
}

interface RemoteAwarenessEntry {
  clientId: number;
  state: Record<string, unknown>;
}

interface RemotePeer {
  user: WorkspaceUser;
  states: Map<string, RemoteAwarenessEntry>;
}

interface MeshLink {
  id: string;
  transport: 'local-tab' | 'webrtc';
  peerId?: string;
  /** All remote peer ids known on this link (a relay room link is shared by 2+ peers). */
  peerIds?: Set<string>;
  send: (message: MeshMessage) => void;
  close: () => void;
}

type MeshMessage =
  | {
      v: 1;
      type: 'hello' | 'hello-ack';
      from: string;
      to?: string;
      user: WorkspaceUser;
    }
  | {
      v: 1;
      type: 'doc-full' | 'doc-update';
      from: string;
      to?: string;
      docName: string;
      update: string;
    }
  | {
      v: 1;
      type: 'awareness';
      from: string;
      to?: string;
      docName: string;
      clientId: number;
      state: Record<string, unknown> | null;
    }
  | {
      v: 1;
      type: 'proposal';
      from: string;
      to?: string;
      proposalId: string;
      docName: string;
      filePath: string;
      author: ProposalAuthor;
      baseText: string;
      proposedText: string;
      update: string;
      createdAt: number;
    }
  | {
      v: 1;
      type: 'proposal-decision';
      from: string;
      to?: string;
      proposalId: string;
      docName: string;
      approved: boolean;
      by: string;
      update?: string;
      text?: string;
    }
  | {
      v: 1;
      type: 'ping';
      from: string;
      to?: string;
    }
  | {
      v: 1;
      type: 'voice';
      from: string;
      to?: string;
      user: WorkspaceUser;
      voice: VoicePacket;
    }
  | {
      v: 1;
      type: 'bye';
      from: string;
      to?: string;
    };

interface SignalingPayload {
  v: 1;
  projectId: string;
  kind: 'offer' | 'answer';
  sdp: string;
}

const SIGNAL_PREFIX = 'OFFLINEMESH1:';
const COMPACT_PREFIX = 'CO1:';
const PROPOSAL_APPLY_ORIGIN = 'offlinemesh:proposal-approved';
const PROPOSAL_REJECT_ORIGIN = 'offlinemesh:proposal-rejected';

type ProposalMessage = Extract<MeshMessage, { type: 'proposal' }>;
type ProposalDecisionMessage = Extract<MeshMessage, { type: 'proposal-decision' }>;

interface OutgoingProposal {
  proposalId: string;
  filePath: string;
  baseText: string;
  createdAt: number;
}

function isFileDocName(docName: string): boolean {
  return docName.includes(':file:');
}
/** Host / join codes are always exactly 6 uppercase letters (A-Z). */
const SHORT_CODE_RE = /^[A-Z]{6}$/;
const BROADCAST_CHANNEL = 'offlinemesh:workspace';
const COLLAB_SERVER_KEY = 'offlinemesh.collabServer';
const LOCAL_API_BASE = getApiBase();

/** True for localhost / LAN / .local addresses that guests in other cities cannot reach. */
export function isPrivateSignalingBase(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === 'offlinemesh.local') {
      return true;
    }
    if (host.endsWith('.local')) return true;
    if (host.startsWith('192.168.') || host.startsWith('10.')) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    return false;
  } catch {
    return true;
  }
}

/** Parses a 6-letter code or an invite URL (`...?join=CODE`) plus its origin. */
function parseInvite(input: string): { code: string; origin?: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (SHORT_CODE_RE.test(trimmed.toUpperCase())) {
    return { code: trimmed.toUpperCase() };
  }
  try {
    const url = new URL(trimmed);
    const join = url.searchParams.get('join')?.trim().toUpperCase();
    if (join && SHORT_CODE_RE.test(join)) {
      return { code: join, origin: url.origin };
    }
  } catch {
    // Not a URL.
  }
  const match = /[?&]join=([A-Za-z]{6})\b/i.exec(trimmed);
  if (!match) return null;
  return { code: match[1]!.toUpperCase() };
}

function defaultSignalingBase(): string {
  try {
    if (window.location.hostname === 'offlinemesh.local') return LOCAL_API_BASE;
    return window.location.origin;
  } catch {
    return LOCAL_API_BASE;
  }
}

function readStoredSignalingBase(): string {
  try {
    const stored = window.localStorage.getItem(COLLAB_SERVER_KEY)?.trim();
    if (stored) {
      const normalized = stored.replace(/\/+$/, '');
      // If the desktop shell moved to a fallback loopback port (or the stored
      // value is malformed), follow the current local API instead of a stale
      // localhost URL.
      if (isLoopbackUrl(normalized)) {
        if (normalized !== LOCAL_API_BASE) {
          window.localStorage.setItem(COLLAB_SERVER_KEY, LOCAL_API_BASE);
          return LOCAL_API_BASE;
        }
      }
      try {
        const parsed = new URL(normalized);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return normalized;
      } catch {
        // Invalid stored value: fall through to the default.
      }
    }
  } catch {
    // Ignore storage failures.
  }
  return defaultSignalingBase();
}

function isLoopbackUrl(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);
}

function toWebSocketUrl(base: string, path: string): string {
  const normalized = base.replace(/\/+$/, '');
  if (normalized.startsWith('https://')) return `wss://${normalized.slice(8)}${path}`;
  if (normalized.startsWith('http://')) return `ws://${normalized.slice(7)}${path}`;
  if (normalized.startsWith('wss://') || normalized.startsWith('ws://')) return `${normalized}${path}`;
  return `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${normalized}${path}`;
}

async function compressSdp(sdp: string): Promise<string> {
  if (typeof CompressionStream === 'undefined') {
    return encodeSignal({ v: 1, projectId: 'demo-project', kind: 'offer', sdp });
  }
  const stream = new Blob([sdp]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  return COMPACT_PREFIX + bytesToBase64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function decompressSdp(code: string): Promise<string> {
  const raw = code.slice(COMPACT_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
  const pad = raw.length % 4 === 0 ? '' : '='.repeat(4 - (raw.length % 4));
  const bytes = base64ToBytes(raw + pad);
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).text();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeSignal(payload: SignalingPayload): string {
  return SIGNAL_PREFIX + btoa(JSON.stringify(payload));
}

function decodeSignal(value: string, expectedKind: 'offer' | 'answer'): SignalingPayload {
  const trimmed = value.trim();
  if (!trimmed.startsWith(SIGNAL_PREFIX)) {
    throw new Error('This does not look like an OfflineMesh invite code.');
  }
  const raw = atob(trimmed.slice(SIGNAL_PREFIX.length));
  const parsed = JSON.parse(raw) as Partial<SignalingPayload>;
  if (
    parsed.v !== 1 ||
    parsed.kind !== expectedKind ||
    typeof parsed.sdp !== 'string' ||
    parsed.projectId !== 'demo-project'
  ) {
    throw new Error(`Invalid OfflineMesh ${expectedKind} code.`);
  }
  return parsed as SignalingPayload;
}

function isPersistenceOrigin(origin: unknown): boolean {
  if (typeof origin === 'string') {
    return /indexeddb|persistence|local-checkpoint/i.test(origin);
  }
  if (origin && typeof origin === 'object') {
    const name = (origin as { constructor?: { name?: string } }).constructor?.name ?? '';
    return /Indexeddb|Persistence/i.test(name);
  }
  return false;
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 6000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (timer) clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = (): void => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    pc.addEventListener('icegatheringstatechange', onChange);
    timer = setTimeout(finish, timeoutMs);
  });
}

/**
 * Local-first peer transport.
 *
 * Two paths are provided:
 * - Same-browser tabs auto-connect through BroadcastChannel.
 * - Other devices on the same Wi-Fi/Ethernet/Bluetooth-tethered LAN connect
 *   through WebRTC using a copy/paste offer and answer code. LAN mode gathers
 *   only host candidates so no internet STUN service is required.
 *
 * Documents are exchanged as Yjs updates and awareness states are mirrored into
 * each file's `LocalAwareness`, which feeds remote cursors and typing indicators.
 */
export class PeerMesh {
  private readonly store: WorkspaceStore;
  private readonly localId = crypto.randomUUID();
  private readonly docs = new Map<string, Y.Doc>();
  private readonly docListeners = new Map<string, (update: Uint8Array, origin: unknown) => void>();
  private readonly awarenessListeners = new Map<
    string,
    (delta: unknown, origin?: unknown) => void
  >();
  private readonly pendingUpdates = new Map<string, Uint8Array[]>();
  /** File docs: text last known to be shared with connected peers (offline base). */
  private readonly lastSharedText = new Map<string, string>();
  /** File docs whose offline edits are held back while a proposal awaits approval. */
  private readonly heldDocs = new Set<string>();
  private readonly outgoingProposals = new Map<string, OutgoingProposal>();
  private readonly incomingProposals = new Map<string, ProposalMessage>();
  private readonly pendingProposalMessages: ProposalMessage[] = [];
  private networkOffline =
    typeof navigator !== 'undefined' ? navigator.onLine === false : false;
  /** Timestamp of the last proof that at least one transport/link is alive. */
  private lastPeerActivityAt = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastWakeAt = 0;
  private readonly links = new Map<string, MeshLink>();
  private readonly remotePeers = new Map<string, RemotePeer>();
  private readonly peerConnections = new Map<string, RTCPeerConnection>();
  private readonly dataChannels = new Map<string, RTCDataChannel>();
  private readonly relaySockets = new Map<string, WebSocket>();
  private readonly relayTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly relayPollers = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout> | null;
      stopped: boolean;
      after: number;
      base: string | undefined;
      resync?: () => void;
    }
  >();

  private signalingBase: string = readStoredSignalingBase();
  private signalingIsOwnTunnel = false;
  private broadcastChannel: BroadcastChannel | null = null;
  private pendingHostPc: RTCPeerConnection | null = null;
  private pendingHostChannel: RTCDataChannel | null = null;
  private activeHostCode: string | null = null;
  private answerPollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private mode: PeerNetworkMode;
  private role: PeerRole = null;
  private state: PeerMeshState = 'idle';
  private message = 'Local tab sync is ready';
  private started = false;

  private readonly onPresence?: (peers: PeerPresence[]) => void;
  private readonly onStatus?: (status: PeerMeshStatus) => void;
  private readonly onProposal?: (proposal: ChangeProposal) => void;
  private readonly onProposalResolved?: (
    proposalId: string,
    approved: boolean,
    info: { filePath: string; by: string },
  ) => void;
  private readonly onVoicePacket?: (
    from: string,
    user: WorkspaceUser,
    packet: VoicePacket,
  ) => void;

  constructor(store: WorkspaceStore, options: PeerMeshOptions = {}) {
    this.store = store;
    this.mode = options.mode ?? 'lan';
    this.onPresence = options.onPresence;
    this.onStatus = options.onStatus;
    this.onProposal = options.onProposal;
    this.onProposalResolved = options.onProposalResolved;
    this.onVoicePacket = options.onVoicePacket;
  }

  /** Sends a voice-chat audio/state packet to every connected collaborator. */
  sendVoicePacket(packet: VoicePacket): void {
    this.postToAll({
      v: 1,
      type: 'voice',
      from: this.localId,
      user: this.store.user,
      voice: packet,
    });
  }

  getLocalId(): string {
    return this.localId;
  }

  getMode(): PeerNetworkMode {
    return this.mode;
  }

  setMode(mode: PeerNetworkMode): void {
    this.mode = mode;
    this.emitStatus();
  }

  getSignalingBase(): string {
    return this.signalingBase;
  }

  setSignalingBase(url: string, ownTunnel = false): void {
    const normalized = url.trim().replace(/\/+$/, '') || defaultSignalingBase();
    this.signalingBase = normalized;
    this.signalingIsOwnTunnel = ownTunnel && normalized.length > 0;
    try {
      window.localStorage.setItem(COLLAB_SERVER_KEY, normalized);
    } catch {
      // Best-effort persistence.
    }
  }

  /**
   * Calls a signaling/relay endpoint on the configured collaboration server.
   * When the app is served over HTTPS (desktop virtual host) and the target is
   * a plain-HTTP LAN address, the request is tunneled through the local desktop
   * API server to avoid mixed-content blocking.
   */
  private async signalFetch(
    path: string,
    init?: RequestInit,
    baseOverride?: string,
  ): Promise<Response> {
    const base = (baseOverride ?? this.signalingBase).replace(/\/+$/, '');
    const target = `${base}${path}`;
    // In the HTTPS desktop shell, browser fetch() to public HTTPS tunnels can
    // fail with a generic "Failed to fetch" (CORS preflight / WebView network
    // policy). Route every non-loopback signaling request through the desktop
    // API proxy, which makes the HTTP call from .NET instead.
    const insideDesktopShell =
      typeof window !== 'undefined' && window.location.hostname === 'offlinemesh.local';
    const useDesktopProxy = insideDesktopShell && !isLoopbackUrl(target);
    if (useDesktopProxy) {
      try {
        const proxyPath = `/api/v1/collab/proxy?url=${encodeURIComponent(target)}`;
        return await apiFetch(proxyPath, init);
      } catch {
        // Local desktop API unavailable: try a direct fetch below.
      }
    }
    return fetch(target, init);
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    this.refreshDocs();
    this.unsubscribeStore = this.store.subscribe(() => {
      this.refreshDocs();
      this.emitPresence();
    });

    if (typeof BroadcastChannel !== 'undefined') {
      this.broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL);
      const broadcastLink: MeshLink = {
        id: 'broadcast',
        transport: 'local-tab',
        send: (message) => {
          try {
            this.broadcastChannel?.postMessage(message);
          } catch {
            // A closing tab can race channel teardown.
          }
        },
        close: () => {
          // The channel is closed centrally in dispose().
        },
      };
      this.links.set(broadcastLink.id, broadcastLink);
      this.broadcastChannel.onmessage = (event: MessageEvent<MeshMessage>) => {
        if (this.networkOffline) return;
        this.handleMessage(event.data, broadcastLink);
      };
      this.postToAll({
        v: 1,
        type: 'hello',
        from: this.localId,
        user: this.store.user,
      });
      this.setState('connected', 'Local tab sync is active');
    } else {
      this.setState('idle', 'WebRTC pairing is available');
    }

    window.addEventListener('beforeunload', this.handleBeforeUnload);
    window.addEventListener('online', this.handleOnline);
    window.addEventListener('offline', this.handleOffline);
    window.addEventListener('focus', this.handleWake);
    document.addEventListener('visibilitychange', this.handleWake);
    // Fast watchdog: retries pending offline proposals and probes link
    // liveness so the review capsule shows up almost immediately when the
    // other peer reconnects (even if no `online` event fires).
    this.watchdogTimer = setInterval(() => this.handleWake(), 900);
    this.emitPresence();
  }

  /**
   * Creates a WebRTC offer and registers it on the signaling server. Always
   * returns a 6-letter host code; throws a clear error when no signaling
   * server is reachable (instead of falling back to a long offline code).
   */
  async createHostInvite(_offlineOnly = false): Promise<string> {
    void _offlineOnly;
    this.role = 'host';
    if (this.activeHostCode) {
      this.closeRelayLink(this.activeHostCode);
      this.activeHostCode = null;
    }
    this.closePendingHost();
    this.setState('waiting', 'Waiting for a guest answer');

    const pc = this.createPeerConnection('host');
    const channel = pc.createDataChannel('offlinemesh', { ordered: true });
    this.pendingHostPc = pc;
    this.pendingHostChannel = channel;
    this.attachDataChannel(pc, channel);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    if (!pc.localDescription) {
      throw new Error('Could not create a WebRTC offer.');
    }

    let res: Response;
    try {
      res = await this.signalFetch('/api/v1/collab/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerSdp: pc.localDescription.sdp }),
      });
    } catch (err) {
      this.closePendingHost();
      throw new Error(
        `Could not reach the signaling server (${this.signalingBase}): ${
          err instanceof Error ? err.message : String(err)
        }. Start the Internet Tunnel or enter a reachable relay server, then try again.`,
      );
    }
    if (res.status === 429) {
      this.closePendingHost();
      throw new Error('Too many invite attempts — wait a minute and try again.');
    }
    if (!res.ok) {
      this.closePendingHost();
      const body = await res.text().catch(() => '');
      throw new Error(
        `Could not create host code on ${this.signalingBase} (HTTP ${res.status}) ${
          body ? body.slice(0, 120) : ''
        }`.trim(),
      );
    }
    const { code } = (await res.json()) as { code: string };
    const normalizedCode = String(code ?? '').trim().toUpperCase();
    if (!SHORT_CODE_RE.test(normalizedCode)) {
      this.closePendingHost();
      throw new Error('Signaling server returned an invalid host code (expected 6 letters).');
    }
    this.activeHostCode = normalizedCode;
    this.startAnswerPolling(normalizedCode, pc);
    this.scheduleRelayFallback(normalizedCode, pc);
    return normalizedCode;
  }

  /** Revokes a 6-letter host code on the signaling server immediately. */
  async revokeHostInvite(code: string): Promise<boolean> {
    const normalized = code.trim().toUpperCase();
    if (!SHORT_CODE_RE.test(normalized)) return false;
    try {
      if (this.answerPollTimer) {
        clearInterval(this.answerPollTimer);
        this.answerPollTimer = null;
      }
      this.pendingHostPc = null;
      this.pendingHostChannel = null;
      this.closeRelayLink(normalized);
      if (this.activeHostCode === normalized) this.activeHostCode = null;
      const res = await this.signalFetch(`/api/v1/collab/invites/${normalized}`, {
        method: 'DELETE',
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private startAnswerPolling(code: string, pc: RTCPeerConnection): void {
    if (this.answerPollTimer) {
      clearInterval(this.answerPollTimer);
      this.answerPollTimer = null;
    }
    const startedAt = Date.now();
    this.answerPollTimer = setInterval(async () => {
      if (Date.now() - startedAt > 15 * 60_000 || this.pendingHostPc !== pc) {
        if (this.answerPollTimer) {
          clearInterval(this.answerPollTimer);
          this.answerPollTimer = null;
        }
        return;
      }
      try {
        const res = await this.signalFetch(`/api/v1/collab/invites/${code}/answer`);
        if (!res.ok) return;
        const data = (await res.json()) as { ready: boolean; answerSdp: string | null };
        if (data.ready && data.answerSdp) {
          if (this.answerPollTimer) {
            clearInterval(this.answerPollTimer);
            this.answerPollTimer = null;
          }
          if (pc.signalingState === 'have-local-offer') {
            await pc.setRemoteDescription({ type: 'answer', sdp: data.answerSdp });
            this.pendingHostPc = null;
            this.pendingHostChannel = null;
            this.setState('connecting', 'Guest joined — connecting over WebRTC');
          }
        }
      } catch {
        // Ignore transient poll errors.
      }
    }, 800);
  }

  /**
   * Joins a host using either a 6-character code / ?join=CODE link (auto-connects)
   * or an offline CO1:/OFFLINEMESH1: code.
   */
  async acceptInvite(invite: string): Promise<string> {
    this.role = 'guest';
    this.setState('connecting', 'Connecting to host…');

    const parsedInvite = parseInvite(invite);
    const shortCode = parsedInvite?.code ?? null;
    if (parsedInvite?.origin) {
      // An invite link points at the host's own signaling server (LAN IP or
      // shared relay). Remember it so subsequent signaling and relay calls hit
      // the same server, not this device's localhost.
      this.setSignalingBase(parsedInvite.origin);
    }
    let offerSdp: string;

    if (shortCode) {
      let res: Response;
      try {
        res = await this.signalFetch(`/api/v1/collab/invites/${shortCode}`);
      } catch (err) {
        throw new Error(
          `Could not reach collaboration server ${this.signalingBase}: ${err instanceof Error ? err.message : String(err)}. ` +
            'Ask the host for the full invite link (it contains the tunnel address) or set the same relay server.',
        );
      }
      if (!res.ok) {
        throw new Error(
          `Join code "${shortCode}" was not found on ${this.signalingBase}. Codes expire in 15 minutes — paste the full invite link from the host, or make sure both sides use the same relay server/tunnel.`,
        );
      }
      const data = (await res.json()) as { offerSdp: string };
      offerSdp = data.offerSdp;
    } else if (invite.trim().startsWith(COMPACT_PREFIX)) {
      offerSdp = await decompressSdp(invite.trim());
    } else {
      offerSdp = decodeSignal(invite, 'offer').sdp;
    }

    const pc = this.createPeerConnection('guest');

    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGathering(pc);

    if (!pc.localDescription) {
      throw new Error('Could not create a WebRTC answer.');
    }

    if (shortCode) {
      const postRes = await this.signalFetch(`/api/v1/collab/invites/${shortCode}/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answerSdp: pc.localDescription.sdp }),
      });
      if (!postRes.ok) {
        throw new Error('Failed to send WebRTC answer to host.');
      }
      this.scheduleRelayFallback(shortCode, pc);
      this.setState('connecting', 'Negotiating peer connection…');
      return '';
    }

    return encodeSignal({
      v: 1,
      projectId: 'demo-project',
      kind: 'answer',
      sdp: pc.localDescription.sdp,
    });
  }

  /**
   * Completes the host side of the copy/paste pairing flow.
   */
  async acceptAnswer(answer: string): Promise<void> {
    const payload = decodeSignal(answer, 'answer');
    const pc = this.pendingHostPc;
    if (!pc) {
      throw new Error('Create a new invite before accepting an answer.');
    }
    if (pc.signalingState === 'stable') {
      // Answer was already applied on this peer connection; treat as idempotent.
      this.pendingHostPc = null;
      this.pendingHostChannel = null;
      return;
    }
    if (pc.signalingState !== 'have-local-offer') {
      throw new Error('Invite is no longer active. Create a new invite and try again.');
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
    this.pendingHostPc = null;
    this.pendingHostChannel = null;
    this.setState('connecting', 'Negotiating the peer connection');
  }

  dispose(): void {
    if (!this.started) return;
    this.started = false;
    window.removeEventListener('beforeunload', this.handleBeforeUnload);
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('offline', this.handleOffline);
    window.removeEventListener('focus', this.handleWake);
    document.removeEventListener('visibilitychange', this.handleWake);
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;

    this.postToAll({ v: 1, type: 'bye', from: this.localId });
    this.broadcastChannel?.close();
    this.broadcastChannel = null;
    this.links.clear();
    this.remotePeers.clear();

    this.closePendingHost();
    for (const timer of this.relayTimers.values()) {
      clearTimeout(timer);
    }
    this.relayTimers.clear();
    for (const poller of this.relayPollers.values()) {
      poller.stopped = true;
      if (poller.timer) clearTimeout(poller.timer);
      poller.timer = null;
    }
    this.relayPollers.clear();
    for (const ws of this.relaySockets.values()) {
      try {
        ws.close();
      } catch {
        // Ignore teardown races.
      }
    }
    this.relaySockets.clear();
    for (const pc of this.peerConnections.values()) {
      try {
        pc.close();
      } catch {
        // Ignore teardown races.
      }
    }
    this.peerConnections.clear();
    this.dataChannels.clear();

    for (const [docName, doc] of this.docs) {
      const handler = this.docListeners.get(docName);
      if (handler) doc.off('update', handler);
    }
    for (const session of this.store.getSessions()) {
      const handler = this.awarenessListeners.get(session.docName);
      if (handler) session.awareness.off('change', handler);
      clearRemoteAwareness(session, 'peer-mesh');
    }
    this.docs.clear();
    this.docListeners.clear();
    this.awarenessListeners.clear();
    this.pendingUpdates.clear();
    this.emitPresence();
  }

  private refreshDocs(): void {
    const manifestDocName = `offlinemesh:manifest:${this.store.manifest.meta.get('projectId')}`;
    const activeSessions = this.store.getSessions();
    const activeNames = new Set<string>([manifestDocName, ...activeSessions.map((s) => s.docName)]);

    // Drop listeners for files that were deleted or tombstoned in the manifest.
    for (const [docName, doc] of Array.from(this.docs.entries())) {
      if (activeNames.has(docName)) continue;
      const handler = this.docListeners.get(docName);
      if (handler) doc.off('update', handler);
      this.docs.delete(docName);
      this.docListeners.delete(docName);
      const awarenessHandler = this.awarenessListeners.get(docName);
      if (awarenessHandler) {
        // The session is gone, so its awareness instance is already destroyed.
        this.awarenessListeners.delete(docName);
      }
      this.pendingUpdates.delete(docName);
      this.lastSharedText.delete(docName);
      this.heldDocs.delete(docName);
      this.outgoingProposals.delete(docName);
      for (const [proposalId, proposal] of Array.from(this.incomingProposals.entries())) {
        if (proposal.docName === docName) this.incomingProposals.delete(proposalId);
      }
    }

    this.registerDoc(manifestDocName, this.store.getManifestDoc());
    for (const session of activeSessions) {
      this.registerDoc(session.docName, session.doc);
      this.registerAwareness(session.docName, session);
    }
    this.applyAllRemoteAwareness(activeSessions);
    this.emitPresence();
  }

  private registerDoc(docName: string, doc: Y.Doc): void {
    if (this.docs.get(docName) === doc) return;
    this.docs.set(docName, doc);
    if (isFileDocName(docName) && !this.lastSharedText.has(docName)) {
      this.lastSharedText.set(docName, getFileText(doc).toString());
    }

    const handler = (update: Uint8Array, origin: unknown): void => {
      if (origin === this.store.remoteOrigin) return;
      if (isPersistenceOrigin(origin)) return;
      if (!isFileDocName(docName)) {
        this.postToAll({
          v: 1,
          type: 'doc-update',
          from: this.localId,
          docName,
          update: bytesToBase64(update),
        });
        return;
      }
      const text = getFileText(doc).toString();
      if (this.networkOffline) return;
      if (this.heldDocs.has(docName)) {
        // Still waiting for the other side to approve our offline proposal:
        // refresh the proposal preview with the latest text, but do not leak
        // the edits into the shared doc yet.
        this.broadcastProposal(docName, doc);
        return;
      }
      this.postToAll({
        v: 1,
        type: 'doc-update',
        from: this.localId,
        docName,
        update: bytesToBase64(update),
      });
      // Only track the shared base while at least one peer is actually
      // connected (and the link proved itself alive recently). Solo/offline or
      // silently-dropped-network edits stay relative to the last shared
      // snapshot so they become a review capsule on reconnect.
      if (
        this.remotePeers.size > 0 &&
        Date.now() - this.lastPeerActivityAt < 5000
      ) {
        this.lastSharedText.set(docName, text);
      }
    };
    doc.on('update', handler);
    this.docListeners.set(docName, handler);

    const pending = this.pendingUpdates.get(docName);
    if (pending) {
      for (const update of pending) {
        Y.applyUpdate(doc, update, this.store.remoteOrigin);
      }
      this.pendingUpdates.delete(docName);
    }
    const queuedProposals = this.pendingProposalMessages.filter((p) => p.docName === docName);
    if (queuedProposals.length > 0) {
      for (let i = this.pendingProposalMessages.length - 1; i >= 0; i--) {
        if (this.pendingProposalMessages[i]!.docName === docName) {
          this.pendingProposalMessages.splice(i, 1);
        }
      }
      for (const proposal of queuedProposals) {
        this.handleProposal(proposal, doc);
      }
    }
  }

  private registerAwareness(
    docName: string,
    session: ReturnType<WorkspaceStore['getSessions']>[number],
  ): void {
    if (this.awarenessListeners.has(docName)) return;
    const handler = (_delta: unknown, origin?: unknown): void => {
      if (origin === 'remote') return;
      const state = session.awareness.getLocalState();
      this.postToAll({
        v: 1,
        type: 'awareness',
        from: this.localId,
        docName,
        clientId: session.awareness.clientID,
        state,
      });
    };
    session.awareness.on('change', handler);
    this.awarenessListeners.set(docName, handler);
  }

  private createPeerConnection(role: 'host' | 'guest'): RTCPeerConnection {
    const useStun =
      this.mode === 'internet' || (typeof navigator !== 'undefined' && navigator.onLine);
    const pc = new RTCPeerConnection({
      iceServers: useStun
        ? [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
          ]
        : [],
      iceCandidatePoolSize: 4,
    });
    const id = `${role}:${crypto.randomUUID()}`;
    this.peerConnections.set(id, pc);
    this.attachPeerConnection(pc, id);
    return pc;
  }

  private scheduleRelayFallback(code: string, pc: RTCPeerConnection): void {
    const existingTimer = this.relayTimers.get(code);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      this.relayTimers.delete(code);
      if (!this.started) return;
      // Always join the HTTP relay room, even if WebRTC is already connected:
      // the relay room is what lets 3+ participants join the same invite and
      // keeps offline edits recoverable.
      void pc;
      this.connectRelayLink(code);
    }, 800);
    this.relayTimers.set(code, timer);
  }

  /**
   * Reliable fallback when WebRTC cannot connect directly: HTTP polling relay.
   * Works through tunnels because desktop signaling requests are proxied via
   * the local .NET API (which resolves fresh trycloudflare DNS via DoH).
   */
  private connectRelayLink(code: string): void {
    if (this.relayPollers.has(code)) return;
    const insideDesktopShell =
      typeof window !== 'undefined' && window.location.hostname === 'offlinemesh.local';
    const baseOverride = insideDesktopShell && this.signalingIsOwnTunnel ? LOCAL_API_BASE : undefined;
    const clientId = this.localId;
    const poller: {
      timer: ReturnType<typeof setTimeout> | null;
      stopped: boolean;
      after: number;
      base: string | undefined;
      resync?: () => void;
    } = {
      timer: null,
      stopped: false,
      after: 0,
      base: baseOverride,
    };
    this.relayPollers.set(code, poller);
    let relayConnected = false;
    let resyncNeeded = false;
    let pollInFlight = false;

    const linkId = `relay:${code}`;
    const link: MeshLink = {
      id: linkId,
      transport: 'webrtc',
      send: (message) => {
        if (poller.stopped) return;
        void this.postHttpRelay(code, clientId, message, baseOverride).then((ok) => {
          if (!ok) resyncNeeded = true;
        });
      },
      close: () => {
        poller.stopped = true;
        if (poller.timer) clearTimeout(poller.timer);
        poller.timer = null;
        this.relayPollers.delete(code);
        this.links.delete(linkId);
        this.emitPresence();
      },
    };
    this.links.set(linkId, link);

    const sendHelloAndState = (): void => {
      link.send({ v: 1, type: 'hello', from: clientId, user: this.store.user });
      this.sendFullStateTo(link);
    };

    // Stored inbox semantics: these messages are delivered even if the other
    // side joins the room a few seconds (or minutes) later.
    sendHelloAndState();

    const poll = async (): Promise<void> => {
      if (poller.stopped || !this.started || pollInFlight) return;
      pollInFlight = true;
      let pollOk = false;
      try {
        const res = await this.relayFetch(
          `/api/v1/collab/relay-http/${encodeURIComponent(code)}/poll?clientId=${encodeURIComponent(
            clientId,
          )}&after=${poller.after}`,
          undefined,
          baseOverride,
          1500,
        );
        if (res.ok && !poller.stopped) {
          pollOk = true;
          this.lastPeerActivityAt = Date.now();
          const data = (await res.json()) as {
            messages?: Array<{ seq: number; clientId: string; data: string }>;
            nextSeq?: number;
          };
          const incoming = data.messages ?? [];
          let highestSeq = poller.after;
          for (const item of incoming) {
            if (typeof item.seq === 'number' && item.seq > highestSeq) {
              highestSeq = item.seq;
            }
            try {
              const parsed = JSON.parse(item.data) as MeshMessage;
              this.handleMessage(parsed, link);
              if (!relayConnected && parsed && parsed.v === 1 && parsed.type !== 'bye') {
                relayConnected = true;
                this.setState('connected', 'Peer connected (relay fallback)');
              }
            } catch {
              // Ignore malformed peer relay payloads.
            }
          }
          if (incoming.length > 0) {
            // Advance only past what was actually delivered. Servers cap each
            // poll page (120 messages), so jumping straight to nextSeq could
            // skip messages that are still queued.
            poller.after = highestSeq;
          } else if (typeof data.nextSeq === 'number' && data.nextSeq > poller.after) {
            poller.after = data.nextSeq;
          }
        } else {
          resyncNeeded = true;
        }
      } catch {
        // Network dropped, timed out or proxy unavailable: retry and resync when back.
        resyncNeeded = true;
      }
      // After any failed send/poll (offline period, dropped connection), resend
      // the full Yjs doc state once the link is healthy again. This restores
      // edits made while disconnected.
      if (pollOk && resyncNeeded && !poller.stopped) {
        resyncNeeded = false;
        sendHelloAndState();
      }
      pollInFlight = false;
      if (poller.stopped || !this.started) return;
      if (poller.timer) clearTimeout(poller.timer);
      poller.timer = setTimeout(() => void poll(), 160);
    };

    poller.resync = () => {
      resyncNeeded = true;
      if (!pollInFlight && !poller.stopped) {
        if (poller.timer) {
          clearTimeout(poller.timer);
          poller.timer = null;
        }
        void poll();
      }
    };
    void poll();
  }

  private closeRelayLink(code: string): void {
    const poller = this.relayPollers.get(code);
    if (poller) {
      poller.stopped = true;
      if (poller.timer) clearTimeout(poller.timer);
      poller.timer = null;
      this.relayPollers.delete(code);
    }
    const linkId = `relay:${code}`;
    const link = this.links.get(linkId);
    if (link) {
      this.links.delete(linkId);
      this.removePeerForLink(link);
      this.emitPresence();
    }
  }

  private async relayFetch(
    path: string,
    init: RequestInit | undefined,
    baseOverride: string | undefined,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.signalFetch(
        path,
        { ...(init ?? {}), signal: controller.signal },
        baseOverride,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async postHttpRelay(
    code: string,
    clientId: string,
    message: MeshMessage,
    baseOverride?: string,
  ): Promise<boolean> {
    try {
      const res = await this.relayFetch(
        `/api/v1/collab/relay-http/${encodeURIComponent(code)}/send`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId, data: JSON.stringify(message) }),
        },
        baseOverride,
        8000,
      );
      return res.ok;
    } catch {
      return false;
    }
  }
  private attachPeerConnection(pc: RTCPeerConnection, id?: string): void {
    const connectionId = id ?? this.findConnectionId(pc);
    if (connectionId) {
      this.peerConnections.set(connectionId, pc);
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.removeConnection(pc);
        this.setState('error', 'Peer connection was lost');
      }
    };
    pc.ondatachannel = (event) => {
      this.attachDataChannel(pc, event.channel);
    };
  }

  private attachDataChannel(pc: RTCPeerConnection, channel: RTCDataChannel): void {
    const linkId = `webrtc:${crypto.randomUUID()}`;
    const link: MeshLink = {
      id: linkId,
      transport: 'webrtc',
      send: (message) => {
        if (channel.readyState === 'open') {
          try {
            channel.send(JSON.stringify(message));
          } catch {
            // A channel can close between the readyState check and send.
          }
        }
      },
      close: () => {
        try {
          channel.close();
        } catch {
          // Ignore already-closed channel.
        }
        this.links.delete(linkId);
        this.emitPresence();
      },
    };
    this.links.set(linkId, link);
    this.dataChannels.set(linkId, channel);

    channel.onopen = () => {
      this.role = this.role ?? 'guest';
      this.setState('connected', 'Peer connected over WebRTC');
      link.send({
        v: 1,
        type: 'hello',
        from: this.localId,
        user: this.store.user,
      });
      this.sendFullStateTo(link);
    };
    channel.onmessage = (event) => {
      try {
        this.handleMessage(JSON.parse(String(event.data)) as MeshMessage, link);
      } catch {
        // Ignore malformed peer messages.
      }
    };
    channel.onclose = () => {
      this.links.delete(linkId);
      this.removePeerForLink(link);
      this.emitPresence();
      this.setState(
        this.remotePeers.size > 0 ? 'connected' : 'idle',
        this.remotePeers.size > 0 ? 'Other peers are still connected' : 'Peer disconnected',
      );
    };
    channel.onerror = () => {
      this.setState('error', 'WebRTC data channel error');
    };

    if (channel.readyState === 'open') {
      channel.onopen(new Event('open'));
    }
    this.pendingHostChannel = null;
  }

  private handleMessage(message: MeshMessage, link: MeshLink): void {
    if (!message || message.v !== 1) return;
    if (this.networkOffline) return;
    if (message.to && message.to !== this.localId) return;
    if (message.from === this.localId) return;
    this.lastPeerActivityAt = Date.now();
    if (message.type === 'ping') return;
    if (message.type === 'voice') {
      this.onVoicePacket?.(message.from, message.user, message.voice);
      return;
    }

    if (message.type === 'bye') {
      if (link.peerIds) link.peerIds.delete(message.from);
      this.removePeer(message.from);
      if (!link.peerIds || link.peerIds.size === 0) {
        this.removePeerForLink(link);
      }
      this.emitPresence();
      return;
    }

    if (message.type === 'hello' || message.type === 'hello-ack') {
      link.peerId = message.from;
      if (!link.peerIds) link.peerIds = new Set();
      link.peerIds.add(message.from);
      this.ensureRemotePeer(message.from, message.user);
      if (message.type === 'hello') {
        link.send({
          v: 1,
          type: 'hello-ack',
          from: this.localId,
          to: message.from,
          user: this.store.user,
        });
      }
      // Both sides send their full state once per handshake, so whichever tab
      // joined second still receives the existing workspace and presence.
      this.sendFullStateTo(link, message.from);
      this.emitPresence();
      return;
    }

    if (message.type === 'proposal') {
      const doc = this.docs.get(message.docName);
      if (!doc) {
        this.pendingProposalMessages.push(message);
        return;
      }
      this.handleProposal(message, doc);
      return;
    }

    if (message.type === 'proposal-decision') {
      this.handleProposalDecision(message);
      return;
    }

    if (message.type === 'doc-full' || message.type === 'doc-update') {
      const doc = this.docs.get(message.docName);
      const update = base64ToBytes(message.update);
      // While our own offline proposal is held for approval, ignore incoming
      // document states so the local file stays at the offline version until
      // the decision arrives (the decision carries the merged state).
      if (doc && isFileDocName(message.docName) && this.heldDocs.has(message.docName)) {
        return;
      }
      if (!doc) {
        const pending = this.pendingUpdates.get(message.docName) ?? [];
        pending.push(update);
        this.pendingUpdates.set(message.docName, pending);
        return;
      }
      try {
        Y.applyUpdate(doc, update, this.store.remoteOrigin);
        if (isFileDocName(message.docName) && this.remotePeers.size > 0) {
          this.lastSharedText.set(message.docName, getFileText(doc).toString());
        }
      } catch {
        // A malformed or stale update must not break local editing.
      }
      return;
    }

    if (message.type === 'awareness') {
      const peer = this.ensureRemotePeer(message.from, this.store.user);
      if (message.state === null) {
        peer.states.delete(message.docName);
      } else {
        const user = message.state.user as WorkspaceUser | undefined;
        if (user && typeof user.name === 'string') {
          peer.user = {
            id: typeof user.id === 'string' ? user.id : message.from,
            name: user.name,
            color: typeof user.color === 'string' ? user.color : '#38bdf8',
          };
        }
        peer.states.set(message.docName, {
          clientId: message.clientId,
          state: message.state,
        });
      }
      this.applyAllRemoteAwareness();
      this.emitPresence();
    }
  }

  /** Sends the full Yjs state to every peer on the link, or only to `to` when given. */
  private sendFullStateTo(link: MeshLink, to?: string): void {
    for (const [docName, doc] of this.docs) {
      if (isFileDocName(docName)) {
        const text = getFileText(doc).toString();
        const base = this.lastSharedText.get(docName) ?? text;
        if (text !== base || this.heldDocs.has(docName)) {
          this.sendOrRefreshProposal(link, to, docName, doc);
          continue;
        }
      }
      const update = Y.encodeStateAsUpdate(doc);
      link.send({
        v: 1,
        type: 'doc-full',
        from: this.localId,
        to,
        docName,
        update: bytesToBase64(update),
      });
    }
    for (const session of this.store.getSessions()) {
      const state = session.awareness.getLocalState();
      if (!state) continue;
      link.send({
        v: 1,
        type: 'awareness',
        from: this.localId,
        to,
        docName: session.docName,
        clientId: session.awareness.clientID,
        state,
      });
    }
  }

  private filePathForDoc(docName: string): string {
    const session = this.store.getSessions().find((s) => s.docName === docName);
    if (session) return session.path;
    const outgoing = this.outgoingProposals.get(docName);
    if (outgoing) return outgoing.filePath;
    return 'workspace file';
  }

  private buildProposalMessage(docName: string, doc: Y.Doc, entry: OutgoingProposal): ProposalMessage {
    const text = getFileText(doc).toString();
    return {
      v: 1,
      type: 'proposal',
      from: this.localId,
      proposalId: entry.proposalId,
      docName,
      filePath: this.filePathForDoc(docName),
      author: { ...this.store.user },
      baseText: entry.baseText,
      proposedText: text,
      update: bytesToBase64(Y.encodeStateAsUpdate(doc)),
      createdAt: entry.createdAt,
    };
  }

  private sendOrRefreshProposal(link: MeshLink, to: string | undefined, docName: string, doc: Y.Doc): void {
    const text = getFileText(doc).toString();
    let entry = this.outgoingProposals.get(docName);
    if (!entry) {
      entry = {
        proposalId: crypto.randomUUID(),
        filePath: this.filePathForDoc(docName),
        baseText: this.lastSharedText.get(docName) ?? text,
        createdAt: Date.now(),
      };
      this.outgoingProposals.set(docName, entry);
    }
    if (text === entry.baseText) {
      // Offline edits were undone; release the hold and sync normally.
      this.outgoingProposals.delete(docName);
      this.heldDocs.delete(docName);
      link.send({
        v: 1,
        type: 'doc-full',
        from: this.localId,
        to,
        docName,
        update: bytesToBase64(Y.encodeStateAsUpdate(doc)),
      });
      return;
    }
    this.heldDocs.add(docName);
    const message = this.buildProposalMessage(docName, doc, entry);
    message.to = to;
    link.send(message);
  }

  /** Broadcasts held/pending offline edits immediately (without waiting for handshake). */
  private announceOfflineChanges(): void {
    if (this.networkOffline) return;
    for (const [docName, doc] of this.docs) {
      if (!isFileDocName(docName)) continue;
      const text = getFileText(doc).toString();
      const base = this.lastSharedText.get(docName) ?? text;
      if (text === base && !this.heldDocs.has(docName)) continue;
      let entry = this.outgoingProposals.get(docName);
      if (!entry) {
        if (text === base) continue;
        entry = {
          proposalId: crypto.randomUUID(),
          filePath: this.filePathForDoc(docName),
          baseText: base,
          createdAt: Date.now(),
        };
        this.outgoingProposals.set(docName, entry);
      }
      if (text === entry.baseText) {
        this.outgoingProposals.delete(docName);
        this.heldDocs.delete(docName);
        continue;
      }
      this.heldDocs.add(docName);
      this.postToAll(this.buildProposalMessage(docName, doc, entry));
    }
  }

  private broadcastProposal(docName: string, doc: Y.Doc): void {
    const entry = this.outgoingProposals.get(docName);
    if (!entry) return;
    this.postToAll(this.buildProposalMessage(docName, doc, entry));
  }

  private toPublicProposal(message: ProposalMessage): ChangeProposal {
    return {
      id: message.proposalId,
      docName: message.docName,
      filePath: message.filePath,
      author: message.author,
      baseText: message.baseText,
      proposedText: message.proposedText,
      createdAt: message.createdAt,
      summary: buildProposalSummary(message.baseText, message.proposedText),
    };
  }

  private handleProposal(message: ProposalMessage, doc: Y.Doc): void {
    const existing = this.incomingProposals.get(message.proposalId);
    if (existing) {
      const changed =
        existing.proposedText !== message.proposedText ||
        existing.baseText !== message.baseText ||
        existing.update !== message.update ||
        existing.filePath !== message.filePath;
      if (changed) {
        this.incomingProposals.set(message.proposalId, message);
        this.onProposal?.(this.toPublicProposal(message));
      }
      return;
    }
    const localText = getFileText(doc).toString();
    if (message.proposedText === localText) {
      // Both sides already have identical content: release the sender's hold.
      this.sendProposalDecision(message.proposalId, message.docName, true, doc, undefined);
      return;
    }
    if (localText === message.baseText || localText === '') {
      // No local edits on this file since the sender's base: merge silently.
      try {
        Y.applyUpdate(doc, base64ToBytes(message.update), PROPOSAL_APPLY_ORIGIN);
      } catch {
        // Malformed proposal update: ask sender to keep its hold.
        return;
      }
      this.lastSharedText.set(message.docName, getFileText(doc).toString());
      this.sendProposalDecision(message.proposalId, message.docName, true, doc, undefined);
      return;
    }
    // Both peers edited the same file -> show the review capsule and hold.
    this.incomingProposals.set(message.proposalId, message);
    this.onProposal?.(this.toPublicProposal(message));
  }

  private sendProposalDecision(
    proposalId: string,
    docName: string,
    approved: boolean,
    doc: Y.Doc,
    fallbackFilePath: string | undefined,
  ): void {
    const decision: ProposalDecisionMessage = {
      v: 1,
      type: 'proposal-decision',
      from: this.localId,
      proposalId,
      docName,
      approved,
      by: this.store.user.name,
      update: bytesToBase64(Y.encodeStateAsUpdate(doc)),
      text: getFileText(doc).toString(),
    };
    if (!approved && fallbackFilePath) {
      // filePath is only used for local logging callbacks.
    }
    this.postToAll(decision);
  }

  private handleProposalDecision(message: ProposalDecisionMessage): void {
    const outgoing = Array.from(this.outgoingProposals.entries()).find(
      ([, entry]) => entry.proposalId === message.proposalId,
    );
    if (outgoing) {
      const [docName, entry] = outgoing;
      this.outgoingProposals.delete(docName);
      this.heldDocs.delete(docName);
      const doc = this.docs.get(docName);
      if (doc) {
        if (message.approved) {
          if (message.update) {
            try {
              Y.applyUpdate(doc, base64ToBytes(message.update), this.store.remoteOrigin);
            } catch {
              // Ignore stale decision updates.
            }
          }
        } else if (typeof message.text === 'string') {
          const ytext = getFileText(doc);
          if (ytext.toString() !== message.text) {
            doc.transact(() => {
              ytext.delete(0, ytext.length);
              ytext.insert(0, message.text!);
            }, PROPOSAL_REJECT_ORIGIN);
          }
        }
        this.lastSharedText.set(docName, getFileText(doc).toString());
      }
      this.onProposalResolved?.(message.proposalId, message.approved, {
        filePath: entry.filePath,
        by: message.by || 'Peer',
      });
      return;
    }

    const pending = this.incomingProposals.get(message.proposalId);
    if (!pending) return;
    this.incomingProposals.delete(message.proposalId);
    const doc = this.docs.get(pending.docName);
    if (doc && message.update) {
      try {
        Y.applyUpdate(doc, base64ToBytes(message.update), this.store.remoteOrigin);
        this.lastSharedText.set(pending.docName, getFileText(doc).toString());
      } catch {
        // Ignore stale decision updates.
      }
    }
    this.onProposalResolved?.(message.proposalId, message.approved, {
      filePath: pending.filePath,
      by: message.by || 'Peer',
    });
  }

  /** Approve a pending proposal on the online peer: merge the offline code into the file. */
  approveProposal(proposalId: string): boolean {
    const proposal = this.incomingProposals.get(proposalId);
    if (!proposal) return false;
    const doc = this.docs.get(proposal.docName);
    if (!doc) return false;
    this.incomingProposals.delete(proposalId);
    try {
      Y.applyUpdate(doc, base64ToBytes(proposal.update), PROPOSAL_APPLY_ORIGIN);
    } catch {
      this.incomingProposals.set(proposalId, proposal);
      return false;
    }
    const mergedText = getFileText(doc).toString();
    this.lastSharedText.set(proposal.docName, mergedText);
    this.sendProposalDecision(proposal.proposalId, proposal.docName, true, doc, proposal.filePath);
    this.onProposalResolved?.(proposal.proposalId, true, {
      filePath: proposal.filePath,
      by: this.store.user.name,
    });
    return true;
  }

  /** Reject a pending proposal: keep the online file and tell the peer to drop its edits. */
  rejectProposal(proposalId: string): boolean {
    const proposal = this.incomingProposals.get(proposalId);
    if (!proposal) return false;
    const doc = this.docs.get(proposal.docName);
    if (!doc) return false;
    this.incomingProposals.delete(proposalId);
    this.sendProposalDecision(proposal.proposalId, proposal.docName, false, doc, proposal.filePath);
    this.onProposalResolved?.(proposal.proposalId, false, {
      filePath: proposal.filePath,
      by: this.store.user.name,
    });
    return true;
  }

  private postToAll(message: MeshMessage): void {
    if (this.networkOffline) return;
    for (const link of this.links.values()) {
      try {
        link.send(message);
      } catch {
        // Individual link failures should not break the mesh.
      }
    }
  }

  private ensureRemotePeer(peerId: string, fallbackUser: WorkspaceUser): RemotePeer {
    const existing = this.remotePeers.get(peerId);
    if (existing) return existing;
    const peer: RemotePeer = {
      user: {
        id: peerId,
        name: fallbackUser.name,
        color: fallbackUser.color,
      },
      states: new Map(),
    };
    this.remotePeers.set(peerId, peer);
    return peer;
  }

  private removePeer(peerId: string): void {
    if (!this.remotePeers.delete(peerId)) return;
    this.applyAllRemoteAwareness();
  }

  private removePeerForLink(link: MeshLink): void {
    const ids: string[] = link.peerIds ? Array.from(link.peerIds) : link.peerId ? [link.peerId] : [];
    for (const peerId of ids) {
      const stillConnected = Array.from(this.links.values()).some(
        (candidate) =>
          candidate !== link &&
          (candidate.peerIds?.has(peerId) || candidate.peerId === peerId),
      );
      if (!stillConnected) this.removePeer(peerId);
    }
  }

  private applyAllRemoteAwareness(
    sessions: ReturnType<WorkspaceStore['getSessions']> = this.store.getSessions(),
  ): void {
    for (const session of sessions) {
      const states = new Map<number, Record<string, unknown>>();
      for (const peer of this.remotePeers.values()) {
        const entry = peer.states.get(session.docName);
        if (entry) states.set(entry.clientId, entry.state);
      }
      updateRemoteAwareness(session, 'peer-mesh', states);
    }
  }

  private emitPresence(): void {
    if (!this.onPresence) return;
    const peers: PeerPresence[] = [];
    for (const [peerId, peer] of this.remotePeers) {
      let typing = false;
      let activeFileId: string | undefined;
      for (const entry of peer.states.values()) {
        if (entry.state.typing === true) typing = true;
        if (typeof entry.state.activeFileId === 'string') {
          activeFileId = entry.state.activeFileId;
        }
      }
      peers.push({
        id: peerId,
        name: peer.user.name,
        color: peer.user.color,
        typing,
        activeFileId,
        transport: 'webrtc',
      });
    }
    this.onPresence(peers);
  }

  private setState(state: PeerMeshState, message: string): void {
    this.state = state;
    this.message = message;
    this.emitStatus();
  }

  private emitStatus(): void {
    this.onStatus?.({
      state: this.state,
      mode: this.mode,
      role: this.role,
      peerCount: this.remotePeers.size,
      message: this.message,
    });
  }

  private findConnectionId(pc: RTCPeerConnection): string | undefined {
    for (const [id, candidate] of this.peerConnections) {
      if (candidate === pc) return id;
    }
    return undefined;
  }

  private removeConnection(pc: RTCPeerConnection): void {
    for (const [id, candidate] of this.peerConnections) {
      if (candidate === pc) {
        this.peerConnections.delete(id);
        break;
      }
    }
    for (const [id, channel] of this.dataChannels) {
      if (channel.readyState === 'closed') {
        this.dataChannels.delete(id);
      }
    }
  }

  private closePendingHost(): void {
    if (this.answerPollTimer) {
      clearInterval(this.answerPollTimer);
      this.answerPollTimer = null;
    }
    if (this.pendingHostChannel) {
      this.closeDataChannel(this.pendingHostChannel);
      this.pendingHostChannel = null;
    }
    if (this.pendingHostPc) {
      try {
        this.pendingHostPc.close();
      } catch {
        // Ignore already-closed connection.
      }
      this.pendingHostPc = null;
    }
  }

  private closeDataChannel(channel: RTCDataChannel): void {
    for (const [linkId, candidate] of Array.from(this.dataChannels.entries())) {
      if (candidate === channel) {
        this.dataChannels.delete(linkId);
        this.links.delete(linkId);
      }
    }
    channel.onopen = null;
    channel.onmessage = null;
    channel.onclose = null;
    channel.onerror = null;
    try {
      channel.close();
    } catch {
      // Ignore already-closed channel.
    }
  }

  private handleOffline = (): void => {
    this.networkOffline = true;
    this.lastPeerActivityAt = 0;
  };

  private handleOnline = (): void => {
    this.networkOffline = false;
    const announce = (): void => {
      if (!this.started || this.networkOffline) return;
      // Immediate proposal push + handshake; no waiting for poll timers.
      this.postToAll({ v: 1, type: 'hello', from: this.localId, user: this.store.user });
      this.announceOfflineChanges();
      for (const poller of this.relayPollers.values()) {
        try {
          poller.resync?.();
        } catch {
          // Ignore individual relay resync errors.
        }
      }
    };
    announce();
    // Retry twice in case transports/tunnels take a moment to settle.
    window.setTimeout(announce, 180);
    window.setTimeout(announce, 650);
  };

  private handleWake = (): void => {
    if (!this.started || this.networkOffline) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (now - this.lastWakeAt < 650) return;
    this.lastWakeAt = now;
    // Heartbeat so silent network drops are noticed within a few seconds and
    // any held offline proposal is retried until the capsule appears.
    this.postToAll({ v: 1, type: 'ping', from: this.localId });
    this.announceOfflineChanges();
  };

  private handleBeforeUnload = (): void => {
    this.postToAll({ v: 1, type: 'bye', from: this.localId });
  };
}
