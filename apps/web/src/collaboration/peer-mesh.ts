import * as Y from 'yjs';
import { WorkspaceStore, WorkspaceUser } from '../workspace/store';
import { clearRemoteAwareness, updateRemoteAwareness } from './remote-awareness';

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

export interface PeerDivergenceEvent {
  docName: string;
  fileId: string;
  peerId: string;
  peerName: string;
  localContent: string;
  remoteContent: string;
  mergedContent: string;
}

export interface PeerVoiceState {
  micEnabled: boolean;
  remoteActive: boolean;
  error?: string;
}

export interface PeerMeshOptions {
  mode?: PeerNetworkMode;
  onPresence?: (peers: PeerPresence[]) => void;
  onStatus?: (status: PeerMeshStatus) => void;
  onDivergence?: (event: PeerDivergenceEvent) => boolean;
  onVoiceChange?: (voice: PeerVoiceState) => void;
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
      hasEdits?: boolean;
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
      type: 'bye';
      from: string;
      to?: string;
    }
  | {
      v: 1;
      type: 'voice-pcm';
      from: string;
      to?: string;
      sampleRate: number;
      pcm: string;
    };

interface SignalingPayload {
  v: 1;
  projectId: string;
  kind: 'offer' | 'answer';
  sdp: string;
}

const SIGNAL_PREFIX = 'OFFLINEMESH1:';
const COMPACT_PREFIX = 'CO1:';
const SHORT_CODE_RE = /^[A-Z0-9]{6}$/;
const BROADCAST_CHANNEL = 'offlinemesh:workspace';

function extractShortCode(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (SHORT_CODE_RE.test(trimmed.toUpperCase())) {
    return trimmed.toUpperCase();
  }
  try {
    const url = new URL(trimmed);
    const join = url.searchParams.get('join')?.trim().toUpperCase();
    if (join && SHORT_CODE_RE.test(join)) return join;
  } catch {
    // Not a URL.
  }
  const match = /[?&]join=([A-Za-z0-9]{6})\b/i.exec(trimmed);
  return match ? match[1].toUpperCase() : null;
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
  private readonly locallyEditedDocs = new Set<string>(
    (() => {
      try {
        const raw = window.localStorage.getItem('colab-offline:edited-docs');
        return raw ? (JSON.parse(raw) as string[]) : [];
      } catch {
        return [];
      }
    })(),
  );
  private readonly links = new Map<string, MeshLink>();
  private readonly remotePeers = new Map<string, RemotePeer>();
  private readonly peerConnections = new Map<string, RTCPeerConnection>();
  private readonly dataChannels = new Map<string, RTCDataChannel>();
  private readonly relaySockets = new Map<string, WebSocket>();
  private readonly relayTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private activeRelayCode: string | null = null;
  private relayReconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private broadcastChannel: BroadcastChannel | null = null;
  private pendingHostPc: RTCPeerConnection | null = null;
  private pendingHostChannel: RTCDataChannel | null = null;
  private answerPollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private mode: PeerNetworkMode;
  private role: PeerRole = null;
  private state: PeerMeshState = 'idle';
  private message = 'Local tab sync is ready';
  private started = false;

  private readonly onPresence?: (peers: PeerPresence[]) => void;
  private readonly onStatus?: (status: PeerMeshStatus) => void;
  private readonly onDivergence?: (event: PeerDivergenceEvent) => boolean;
  private readonly onVoiceChange?: (voice: PeerVoiceState) => void;
  private localAudioStream: MediaStream | null = null;
  private micEnabled = false;
  private captureAudioCtx: AudioContext | null = null;
  private captureProcessor: ScriptProcessorNode | null = null;
  private playbackAudioCtx: AudioContext | null = null;
  private readonly peerPlayCursors = new Map<string, number>();
  private remoteVoiceTimer: ReturnType<typeof setTimeout> | null = null;
  private remoteVoiceActive = false;

  constructor(store: WorkspaceStore, options: PeerMeshOptions = {}) {
    this.store = store;
    this.mode = options.mode ?? 'lan';
    this.onPresence = options.onPresence;
    this.onStatus = options.onStatus;
    this.onDivergence = options.onDivergence;
    this.onVoiceChange = options.onVoiceChange;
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
    window.addEventListener('online', this.handleWindowOnline);
    this.emitPresence();
  }

  /**
   * Creates a WebRTC offer. Paste the returned code into the other device,
   * then paste that device's answer into `acceptAnswer`.
   */
  async createHostInvite(): Promise<string> {
    this.role = 'host';
    this.closePendingHost();
    if (this.captureProcessor) {
      this.captureProcessor.disconnect();
      this.captureProcessor.onaudioprocess = null;
      this.captureProcessor = null;
    }
    if (this.captureAudioCtx) {
      void this.captureAudioCtx.close().catch(() => undefined);
      this.captureAudioCtx = null;
    }
    if (this.playbackAudioCtx) {
      void this.playbackAudioCtx.close().catch(() => undefined);
      this.playbackAudioCtx = null;
    }
    if (this.remoteVoiceTimer) {
      clearTimeout(this.remoteVoiceTimer);
      this.remoteVoiceTimer = null;
    }
    if (this.localAudioStream) {
      for (const track of this.localAudioStream.getTracks()) {
        track.stop();
      }
      this.localAudioStream = null;
    }
    this.micEnabled = false;
    this.remoteVoiceActive = false;
    this.peerPlayCursors.clear();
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

    // Try server signaling relay for a 6-character code & auto-connect.
    try {
      const res = await fetch('/api/v1/collab/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerSdp: pc.localDescription.sdp }),
      });
      if (res.ok) {
        const { code } = (await res.json()) as { code: string };
        this.startAnswerPolling(code, pc);
        this.scheduleRelayFallback(code, pc);
        return code;
      }
    } catch {
      // Offline fallback: return compact compressed offline code.
    }

    return compressSdp(pc.localDescription.sdp);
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
        const res = await fetch(`/api/v1/collab/invites/${code}/answer`);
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

    const shortCode = extractShortCode(invite);
    let offerSdp: string;

    if (shortCode) {
      const res = await fetch(`/api/v1/collab/invites/${shortCode}`);
      if (!res.ok) {
        throw new Error(`Invite code "${shortCode}" was not found or expired.`);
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
      const postRes = await fetch(`/api/v1/collab/invites/${shortCode}/answer`, {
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

  public unlockAudioPlayback(): void {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!this.playbackAudioCtx) {
      this.playbackAudioCtx = new AudioCtx();
    }
    if (this.playbackAudioCtx.state === 'suspended') {
      void this.playbackAudioCtx.resume().catch(() => undefined);
    }
  }

  public async toggleMic(): Promise<boolean> {
    this.unlockAudioPlayback();
    if (this.micEnabled) {
      this.micEnabled = false;
      if (this.localAudioStream) {
        for (const track of this.localAudioStream.getAudioTracks()) {
          track.enabled = false;
        }
      }
      this.emitVoice();
      return false;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      this.emitVoice('Microphone is not supported in this browser (HTTPS required).');
      return false;
    }

    try {
      if (!this.localAudioStream) {
        this.localAudioStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      }
      for (const track of this.localAudioStream.getAudioTracks()) {
        track.enabled = true;
      }

      if (!this.captureAudioCtx) {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) {
          throw new Error('Web Audio API unavailable in this browser');
        }
        const ctx = new AudioCtx();
        if (ctx.state === 'suspended') {
          await ctx.resume();
        }
        const source = ctx.createMediaStreamSource(this.localAudioStream);
        const processor = ctx.createScriptProcessor(2048, 1, 1);
        const silentGain = ctx.createGain();
        silentGain.gain.value = 0;

        const targetRate = 16000;
        processor.onaudioprocess = (event) => {
          if (!this.micEnabled || !this.started) return;
          const input = event.inputBuffer.getChannelData(0);
          const inputRate = ctx.sampleRate;
          const ratio = inputRate / targetRate;
          const outLen = Math.max(1, Math.floor(input.length / ratio));
          const pcm16 = new Int16Array(outLen);
          let sumSq = 0;
          for (let i = 0; i < outLen; i += 1) {
            const sample = input[Math.min(input.length - 1, Math.floor(i * ratio))];
            sumSq += sample * sample;
            const clamped = Math.max(-1, Math.min(1, sample));
            pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
          }
          const rms = Math.sqrt(sumSq / outLen);
          if (rms < 0.003) return;
          this.postToAll({
            v: 1,
            type: 'voice-pcm',
            from: this.localId,
            sampleRate: targetRate,
            pcm: bytesToBase64(new Uint8Array(pcm16.buffer)),
          });
        };

        source.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(ctx.destination);
        this.captureAudioCtx = ctx;
        this.captureProcessor = processor;
      } else if (this.captureAudioCtx.state === 'suspended') {
        await this.captureAudioCtx.resume();
      }

      this.micEnabled = true;
      this.emitVoice();
      return true;
    } catch (err) {
      this.micEnabled = false;
      const msg = err instanceof Error ? err.message : 'Microphone permission denied';
      this.emitVoice(msg);
      return false;
    }
  }

  private emitVoice(error?: string): void {
    this.onVoiceChange?.({
      micEnabled: this.micEnabled,
      remoteActive: this.remoteVoiceActive,
      error,
    });
  }

  private playRemotePcm(fromPeerId: string, sampleRate: number, b64: string): void {
    this.unlockAudioPlayback();
    const ctx = this.playbackAudioCtx;
    if (!ctx || ctx.state === 'suspended') return;

    const bytes = base64ToBytes(b64);
    const pcm16 = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    if (pcm16.length === 0) return;

    const buffer = ctx.createBuffer(1, pcm16.length, sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm16.length; i += 1) {
      channel[i] = pcm16[i] / 0x8000;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const prev = this.peerPlayCursors.get(fromPeerId) ?? now;
    const startAt = prev < now ? now + 0.02 : prev;
    source.start(startAt);
    this.peerPlayCursors.set(fromPeerId, startAt + buffer.duration);

    if (!this.remoteVoiceActive) {
      this.remoteVoiceActive = true;
      this.emitVoice();
    }
    if (this.remoteVoiceTimer) clearTimeout(this.remoteVoiceTimer);
    this.remoteVoiceTimer = setTimeout(() => {
      this.remoteVoiceActive = false;
      this.emitVoice();
    }, 600);
  }

  dispose(): void {
    if (!this.started) return;
    this.started = false;
    window.removeEventListener('beforeunload', this.handleBeforeUnload);
    window.removeEventListener('online', this.handleWindowOnline);
    this.activeRelayCode = null;
    if (this.relayReconnectTimer) {
      clearTimeout(this.relayReconnectTimer);
      this.relayReconnectTimer = null;
    }
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;

    this.postToAll({ v: 1, type: 'bye', from: this.localId });
    this.broadcastChannel?.close();
    this.broadcastChannel = null;
    this.links.clear();
    this.remotePeers.clear();

    this.closePendingHost();
    if (this.captureProcessor) {
      this.captureProcessor.disconnect();
      this.captureProcessor.onaudioprocess = null;
      this.captureProcessor = null;
    }
    if (this.captureAudioCtx) {
      void this.captureAudioCtx.close().catch(() => undefined);
      this.captureAudioCtx = null;
    }
    if (this.playbackAudioCtx) {
      void this.playbackAudioCtx.close().catch(() => undefined);
      this.playbackAudioCtx = null;
    }
    if (this.remoteVoiceTimer) {
      clearTimeout(this.remoteVoiceTimer);
      this.remoteVoiceTimer = null;
    }
    if (this.localAudioStream) {
      for (const track of this.localAudioStream.getTracks()) {
        track.stop();
      }
      this.localAudioStream = null;
    }
    this.micEnabled = false;
    this.remoteVoiceActive = false;
    this.peerPlayCursors.clear();
    for (const timer of this.relayTimers.values()) {
      clearTimeout(timer);
    }
    this.relayTimers.clear();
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

    const handler = (update: Uint8Array, origin: unknown): void => {
      if (origin === this.store.remoteOrigin) return;
      if (isPersistenceOrigin(origin)) return;
      if (!this.locallyEditedDocs.has(docName)) {
        this.locallyEditedDocs.add(docName);
        try {
          window.localStorage.setItem(
            'colab-offline:edited-docs',
            JSON.stringify([...this.locallyEditedDocs]),
          );
        } catch {
          // Ignore storage quota errors.
        }
      }
      this.postToAll({
        v: 1,
        type: 'doc-update',
        from: this.localId,
        docName,
        update: bytesToBase64(update),
      });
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
      // If WebRTC data channel is already open, no relay needed.
      if (this.dataChannels.size > 0 && pc.connectionState === 'connected') {
        return;
      }
      this.connectRelayLink(code);
    }, 2000);
    this.relayTimers.set(code, timer);
  }

  private readonly handleWindowOnline = (): void => {
    if (this.started && this.activeRelayCode && !this.relaySockets.has(this.activeRelayCode)) {
      this.connectRelayLink(this.activeRelayCode);
    }
  };

  private connectRelayLink(code: string): void {
    this.activeRelayCode = code;
    if (this.relaySockets.has(code) || typeof WebSocket === 'undefined') return;
    const envApiUrl = (import.meta as { env?: Record<string, string> }).env?.VITE_API_URL?.trim();
    let wsUrl: string;
    if (envApiUrl) {
      wsUrl = `${envApiUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/v1/collab/relay/${code}`;
    } else if (window.location.hostname.endsWith('.vercel.app')) {
      wsUrl = `wss://colab-offline.onrender.com/api/v1/collab/relay/${code}`;
    } else {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${proto}//${window.location.host}/api/v1/collab/relay/${code}`;
    }
    const ws = new WebSocket(wsUrl);
    this.relaySockets.set(code, ws);

    const linkId = `relay:${code}`;
    const link: MeshLink = {
      id: linkId,
      transport: 'webrtc',
      send: (message) => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify(message));
          } catch {
            // Ignore send races.
          }
        }
      },
      close: () => {
        try {
          ws.close();
        } catch {
          // Ignore already-closed socket.
        }
        this.relaySockets.delete(code);
        this.links.delete(linkId);
        this.emitPresence();
      },
    };
    this.links.set(linkId, link);

    ws.onopen = () => {
      this.role = this.role ?? 'guest';
      this.setState('connected', 'Peer connected (relay)');
      link.send({
        v: 1,
        type: 'hello',
        from: this.localId,
        user: this.store.user,
      });
      this.sendFullStateTo(link, this.localId);
    };
    ws.onmessage = (event) => {
      try {
        this.handleMessage(JSON.parse(String(event.data)) as MeshMessage, link);
      } catch {
        // Ignore malformed messages.
      }
    };
    ws.onclose = () => {
      this.relaySockets.delete(code);
      this.links.delete(linkId);
      this.removePeerForLink(link);
      this.emitPresence();
      if (this.started && this.activeRelayCode === code && !this.relayReconnectTimer) {
        this.relayReconnectTimer = setTimeout(() => {
          this.relayReconnectTimer = null;
          if (this.started && this.activeRelayCode === code) {
            this.connectRelayLink(code);
          }
        }, 1500);
      }
    };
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
      this.sendFullStateTo(link, this.localId);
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
    if (message.to && message.to !== this.localId) return;
    if (message.from === this.localId) return;

    if (message.type === 'bye') {
      this.removePeerForLink(link);
      this.removePeer(message.from);
      this.emitPresence();
      return;
    }

    if (message.type === 'voice-pcm') {
      this.playRemotePcm(message.from, message.sampleRate, message.pcm);
      return;
    }

    if (message.type === 'hello' || message.type === 'hello-ack') {
      link.peerId = message.from;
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

    if (message.type === 'doc-full' || message.type === 'doc-update') {
      const doc = this.docs.get(message.docName);
      const update = base64ToBytes(message.update);
      if (!doc) {
        const pending = this.pendingUpdates.get(message.docName) ?? [];
        pending.push(update);
        this.pendingUpdates.set(message.docName, pending);
        return;
      }
      if (message.type === 'doc-full') {
        const fileMatch = /:file:([^:]+)$/.exec(message.docName);
        if (fileMatch) {
          const localHasEdits = this.locallyEditedDocs.has(message.docName);
          const remoteHasEdits = Boolean(message.hasEdits);

          if (!remoteHasEdits) {
            // Remote peer just joined with unedited default/seed state; never overwrite or pop a capsule.
            return;
          }

          const localContent = doc.getText('content').toString();
          const remoteDoc = new Y.Doc();
          Y.applyUpdate(remoteDoc, update);
          const remoteContent = remoteDoc.getText('content').toString();
          remoteDoc.destroy();

          if (!localHasEdits) {
            // Local peer hasn't edited this file yet; fast-forward cleanly without showing a capsule.
            if (localContent !== remoteContent) {
              const text = doc.getText('content');
              doc.transact(() => {
                text.delete(0, text.length);
                text.insert(0, remoteContent);
              }, this.store.remoteOrigin);
            }
            return;
          }

          if (this.onDivergence && localContent.trim() && remoteContent.trim() && localContent !== remoteContent) {
            const mergedDoc = new Y.Doc();
            Y.applyUpdate(mergedDoc, Y.encodeStateAsUpdate(doc));
            Y.applyUpdate(mergedDoc, update);
            const mergedContent = mergedDoc.getText('content').toString();
            mergedDoc.destroy();

            const peerName = this.remotePeers.get(message.from)?.user.name ?? 'Remote Peer';
            const held = this.onDivergence({
              docName: message.docName,
              fileId: fileMatch[1],
              peerId: message.from,
              peerName,
              localContent,
              remoteContent,
              mergedContent,
            });
            if (held) {
              return;
            }
          }
        }
      }
      try {
        Y.applyUpdate(doc, update, this.store.remoteOrigin);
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

  private sendFullStateTo(link: MeshLink, to: string): void {
    for (const [docName, doc] of this.docs) {
      const update = Y.encodeStateAsUpdate(doc);
      link.send({
        v: 1,
        type: 'doc-full',
        from: this.localId,
        to,
        docName,
        update: bytesToBase64(update),
        hasEdits: this.locallyEditedDocs.has(docName),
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

  private postToAll(message: MeshMessage): void {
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
    if (!link.peerId) return;
    const stillConnected = Array.from(this.links.values()).some(
      (candidate) => candidate !== link && candidate.peerId === link.peerId,
    );
    if (!stillConnected) this.removePeer(link.peerId);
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

  private handleBeforeUnload = (): void => {
    this.postToAll({ v: 1, type: 'bye', from: this.localId });
  };
}
