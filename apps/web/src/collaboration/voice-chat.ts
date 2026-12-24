/**
 * Live voice chat for collaboration sessions.
 *
 * Microphone audio is captured with Web Audio, downsampled to 16 kHz mono
 * PCM16, gated on silence and sent in ~300 ms packets through the existing
 * PeerMesh transport (WebRTC data channel, BroadcastChannel or HTTP relay).
 * Remote packets are played back through a smoothly scheduled AudioContext
 * queue, so it works across browsers/devices wherever text collaboration works.
 */

export interface VoiceUser {
  id: string;
  name: string;
  color: string;
}

export interface VoicePacket {
  kind: 'audio' | 'state';
  seq?: number;
  /** Sample rate of the PCM payload (always 16000 for outgoing audio). */
  sampleRate?: number;
  /** Base64-encoded little-endian Int16 mono PCM samples. */
  pcm?: string;
  /** For `state` packets: whether the sender's microphone is active. */
  active?: boolean;
}

export interface RemoteVoicePeer {
  id: string;
  name: string;
  color: string;
  active: boolean;
  speaking: boolean;
}

export interface VoiceChatOptions {
  sendPacket: (packet: VoicePacket) => void;
  onLocalChange?: (active: boolean) => void;
  onRemotePeersChange?: (peers: RemoteVoicePeer[]) => void;
}

export const VOICE_SAMPLE_RATE = 16000;
const CHUNK_MS = 300;
const CHUNK_SAMPLES = Math.floor((VOICE_SAMPLE_RATE * CHUNK_MS) / 1000);
const SPEAKING_HOLD_MS = 700;
const PLAYBACK_LEAD_SECONDS = 0.06;
const MAX_SCHEDULE_AHEAD_SECONDS = 1.1;

export function downsamplePcm(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate <= 0 || toRate <= 0 || input.length === 0) return new Float32Array(0);
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j]!;
      count++;
    }
    out[i] = count > 0 ? sum / count : 0;
  }
  return out;
}

export function encodePcm16Base64(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function decodePcm16Base64(base64: string): Float32Array {
  const binary = atob(base64);
  const length = Math.floor(binary.length / 2);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let value = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8);
    if (value & 0x8000) value -= 0x10000;
    out[i] = value / 0x8000;
  }
  return out;
}

function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext;
}

function friendlyMicError(err: unknown): Error {
  if (err instanceof DOMException) {
    switch (err.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return new Error(
          'Microphone permission was denied. Allow microphone access for this app in browser/Windows settings and try again.',
        );
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return new Error('No microphone was found. Connect a mic and try again.');
      case 'NotReadableError':
      case 'TrackStartError':
        return new Error('Your microphone is busy in another app. Close it and try again.');
      default:
        break;
    }
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return new Error('Microphone access needs a secure context (https/localhost) and a modern browser.');
  }
  return new Error(err instanceof Error ? err.message : String(err));
}

export class VoiceChat {
  private readonly sendPacket: (packet: VoicePacket) => void;
  private readonly onLocalChange?: (active: boolean) => void;
  private readonly onRemotePeersChange?: (peers: RemoteVoicePeer[]) => void;

  private active = false;
  private sequence = 0;
  private captureCtx: AudioContext | null = null;
  private captureStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private muteGainNode: GainNode | null = null;
  private pendingSamples: number[] = [];
  private stateTimer: ReturnType<typeof setInterval> | null = null;

  private playbackCtx: AudioContext | null = null;
  private readonly nextPlayAt = new Map<string, number>();
  private readonly remotePeers = new Map<
    string,
    {
      user: VoiceUser;
      active: boolean;
      speaking: boolean;
      silenceTimer: ReturnType<typeof setTimeout> | null;
    }
  >();

  constructor(options: VoiceChatOptions) {
    this.sendPacket = options.sendPacket;
    this.onLocalChange = options.onLocalChange;
    this.onRemotePeersChange = options.onRemotePeersChange;
  }

  isActive(): boolean {
    return this.active;
  }

  private ensurePlaybackContext(): AudioContext | null {
    if (this.playbackCtx) return this.playbackCtx;
    const Ctor = getAudioContextConstructor();
    if (!Ctor) return null;
    try {
      this.playbackCtx = new Ctor();
    } catch {
      this.playbackCtx = null;
    }
    return this.playbackCtx;
  }

  async start(): Promise<void> {
    if (this.active) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw friendlyMicError(new Error('getUserMedia unavailable'));
    }
    // Unlock playback inside the click gesture so remote audio is audible.
    const playback = this.ensurePlaybackContext();
    if (playback && playback.state === 'suspended') {
      void playback.resume().catch(() => undefined);
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
    } catch (err) {
      throw friendlyMicError(err);
    }

    const Ctor = getAudioContextConstructor();
    if (!Ctor) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Web Audio is not available in this browser.');
    }

    try {
      const ctx = new Ctor();
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const muteGain = ctx.createGain();
      muteGain.gain.value = 0; // process mic input without playing it back locally
      processor.onaudioprocess = this.handleAudioProcess;
      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(ctx.destination);

      this.captureCtx = ctx;
      this.captureStream = stream;
      this.sourceNode = source;
      this.processorNode = processor;
      this.muteGainNode = muteGain;
    } catch (err) {
      stream.getTracks().forEach((track) => track.stop());
      throw friendlyMicError(err);
    }

    this.active = true;
    this.sequence = 0;
    this.pendingSamples = [];
    this.sendPacket({ kind: 'state', active: true });
    this.stateTimer = setInterval(() => {
      if (this.active) this.sendPacket({ kind: 'state', active: true });
    }, 2500);
    this.onLocalChange?.(true);
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.stateTimer) {
      clearInterval(this.stateTimer);
      this.stateTimer = null;
    }
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try {
        this.processorNode.disconnect();
      } catch {
        // Ignore teardown races.
      }
      this.processorNode = null;
    }
    for (const node of [this.sourceNode, this.muteGainNode]) {
      try {
        node?.disconnect();
      } catch {
        // Ignore teardown races.
      }
    }
    this.sourceNode = null;
    this.muteGainNode = null;
    if (this.captureStream) {
      this.captureStream.getTracks().forEach((track) => track.stop());
      this.captureStream = null;
    }
    if (this.captureCtx) {
      void this.captureCtx.close().catch(() => undefined);
      this.captureCtx = null;
    }
    this.pendingSamples = [];
    try {
      this.sendPacket({ kind: 'state', active: false });
    } catch {
      // PeerMesh may already be disposed.
    }
    this.onLocalChange?.(false);
  }

  dispose(): void {
    this.stop();
    for (const peer of this.remotePeers.values()) {
      if (peer.silenceTimer) clearTimeout(peer.silenceTimer);
    }
    this.remotePeers.clear();
    this.nextPlayAt.clear();
    if (this.playbackCtx) {
      void this.playbackCtx.close().catch(() => undefined);
      this.playbackCtx = null;
    }
  }

  private handleAudioProcess = (event: AudioProcessingEvent): void => {
    if (!this.active || !this.captureCtx) return;
    const input = event.inputBuffer.getChannelData(0);
    const down = downsamplePcm(input, this.captureCtx.sampleRate, VOICE_SAMPLE_RATE);
    for (let i = 0; i < down.length; i++) this.pendingSamples.push(down[i]!);
    while (this.pendingSamples.length >= CHUNK_SAMPLES) {
      const chunk = this.pendingSamples.splice(0, CHUNK_SAMPLES);
      let sumSquares = 0;
      let peak = 0;
      for (let i = 0; i < chunk.length; i++) {
        const value = chunk[i]!;
        sumSquares += value * value;
        if (Math.abs(value) > peak) peak = Math.abs(value);
      }
      const rms = Math.sqrt(sumSquares / chunk.length);
      if (rms < 0.008 && peak < 0.03) continue; // silence gate saves bandwidth
      const pcm = encodePcm16Base64(Float32Array.from(chunk));
      this.sendPacket({
        kind: 'audio',
        seq: this.sequence++,
        sampleRate: VOICE_SAMPLE_RATE,
        pcm,
      });
    }
  };

  handleRemotePacket(from: string, user: VoiceUser, packet: VoicePacket): void {
    if (!packet) return;
    const existing = this.remotePeers.get(from) ?? {
      user: { id: from, name: user.name, color: user.color },
      active: false,
      speaking: false,
      silenceTimer: null,
    };
    existing.user = { id: from, name: user.name, color: user.color };

    if (packet.kind === 'state') {
      const active = packet.active === true;
      if (existing.active !== active || (!active && existing.speaking)) {
        existing.active = active;
        if (!active) {
          existing.speaking = false;
          if (existing.silenceTimer) {
            clearTimeout(existing.silenceTimer);
            existing.silenceTimer = null;
          }
        }
        this.remotePeers.set(from, existing);
        this.emitRemotePeers();
      } else {
        this.remotePeers.set(from, existing);
      }
      return;
    }

    if (packet.kind !== 'audio' || !packet.pcm) return;

    existing.active = true;
    const wasSpeaking = existing.speaking;
    existing.speaking = true;
    if (existing.silenceTimer) clearTimeout(existing.silenceTimer);
    existing.silenceTimer = setTimeout(() => {
      const peer = this.remotePeers.get(from);
      if (!peer) return;
      peer.speaking = false;
      peer.silenceTimer = null;
      this.emitRemotePeers();
    }, SPEAKING_HOLD_MS);
    this.remotePeers.set(from, existing);
    if (!wasSpeaking || !existing.active) this.emitRemotePeers();

    this.playAudioPacket(from, packet);
  }

  private playAudioPacket(from: string, packet: VoicePacket): void {
    const ctx = this.ensurePlaybackContext();
    if (!ctx || !packet.pcm) return;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    let samples: Float32Array;
    try {
      samples = decodePcm16Base64(packet.pcm);
    } catch {
      return;
    }
    if (samples.length === 0) return;
    try {
      const buffer = ctx.createBuffer(1, samples.length, packet.sampleRate ?? VOICE_SAMPLE_RATE);
      buffer.getChannelData(0).set(samples);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const now = ctx.currentTime;
      let startAt = this.nextPlayAt.get(from) ?? 0;
      if (startAt < now + 0.015 || startAt > now + MAX_SCHEDULE_AHEAD_SECONDS) {
        startAt = now + PLAYBACK_LEAD_SECONDS;
      }
      source.start(startAt);
      this.nextPlayAt.set(from, startAt + buffer.duration);
    } catch {
      // A playback failure must never break the collaboration session.
    }
  }

  private emitRemotePeers(): void {
    if (!this.onRemotePeersChange) return;
    const peers: RemoteVoicePeer[] = Array.from(this.remotePeers.entries()).map(
      ([id, peer]) => ({
        id,
        name: peer.user.name,
        color: peer.user.color,
        active: peer.active,
        speaking: peer.speaking,
      }),
    );
    peers.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    this.onRemotePeersChange(peers);
  }
}
