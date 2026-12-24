import React, { useEffect, useRef, useState } from 'react';
import { CloudCollabConfig, CloudCollabStatus } from '../collaboration/cloud-collab';
import {
  PeerMesh,
  PeerMeshStatus,
  PeerNetworkMode,
  isPrivateSignalingBase,
} from '../collaboration/peer-mesh';
import { PresencePeer } from '../collaboration/presence';
import { RemoteVoicePeer } from '../collaboration/voice-chat';
import { apiFetch, getApiBase } from '../lib/api-client';
import { QrCode } from './QrCode';

export interface CollaborationPanelProps {
  open: boolean;
  onClose: () => void;
  mesh: PeerMesh | null;
  peerStatus: PeerMeshStatus;
  peers: PresencePeer[];
  localUser: { name: string; color: string };
  onUserNameChange?: (name: string) => void;
  activeFilePath: string | null;
  activeDocumentName: string;
  cloudStatus: CloudCollabStatus;
  onCloudConnect: (config: CloudCollabConfig) => void;
  onCloudDisconnect: () => void;
  voiceActive: boolean;
  voiceBusy: boolean;
  voiceError: string;
  voicePeers: RemoteVoicePeer[];
  onToggleVoice: () => void;
}

type PairingRole = 'host' | 'guest';

/** Hides noisy cloudflared log lines and only shows human-friendly tunnel status. */
function friendlyTunnelMessage(state: string, raw: string): string {
  const message = raw.trim();
  if (state === 'idle') return '';
  if (state === 'error') {
    return message.startsWith('Tunnel ') || message.startsWith('Internet tunnel')
      ? message
      : 'Tunnel failed to start. Check your internet connection and try again.';
  }
  if (state === 'running') return 'Internet tunnel active';
  if (/downloading/i.test(message)) return 'Downloading cloudflared (~55 MB, one-time)…';
  if (/opening|preparing/i.test(message)) return 'Opening secure internet tunnel…';
  return 'Preparing secure tunnel (first run downloads cloudflared once)…';
}

const copyToClipboard = async (text: string): Promise<boolean> => {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea fallback.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
};

export const CollaborationPanel: React.FC<CollaborationPanelProps> = ({
  open,
  onClose,
  mesh,
  peerStatus,
  peers,
  localUser,
  onUserNameChange,
  activeFilePath,
  activeDocumentName,
  cloudStatus,
  onCloudConnect,
  onCloudDisconnect,
  voiceActive,
  voiceBusy,
  voiceError,
  voicePeers,
  onToggleVoice,
}) => {
  const [tab, setTab] = useState<'p2p' | 'cloud'>('p2p');
  const [role, setRole] = useState<PairingRole>('host');
  const [inviteCode, setInviteCode] = useState('');
  const [joinInvite, setJoinInvite] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [cloudUrl, setCloudUrl] = useState(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  });
  const [cloudToken, setCloudToken] = useState('');
  const [cloudDocumentName, setCloudDocumentName] = useState(activeDocumentName);
  const [nameDraft, setNameDraft] = useState(localUser.name);
  const [lanUrl, setLanUrl] = useState<string>('');
  const [lanOrigin, setLanOrigin] = useState<string>('');
  const [serverDraft, setServerDraft] = useState<string>(mesh?.getSignalingBase() ?? '');
  const [tunnelState, setTunnelState] = useState<'idle' | 'starting' | 'running' | 'error'>('idle');
  const [tunnelUrl, setTunnelUrl] = useState<string>('');
  const [tunnelMessage, setTunnelMessage] = useState<string>('');
  const [tunnelBusy, setTunnelBusy] = useState<boolean>(false);
  const autoRejoinAttemptedRef = useRef(false);
  const autoRejoinFailedRef = useRef(false);
  const autoRejoinInFlightRef = useRef(false);
  const isLocalDesktopHost =
    window.location.hostname === 'offlinemesh.local' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1';

  const applyTunnelStatus = (data: {
    state?: string;
    publicUrl?: string;
    message?: string;
  }): void => {
    const state = (data.state ?? 'idle') as 'idle' | 'starting' | 'running' | 'error';
    setTunnelState(state);
    setTunnelMessage(data.message ?? '');
    const url = data.publicUrl ?? '';
    setTunnelUrl(url);
    if (state === 'running' && url) {
      setServerDraft(url);
      if (mesh && mesh.getSignalingBase() !== url) {
        mesh.setSignalingBase(url, true);
      }
    }
  };

  useEffect(() => {
    if (!isLocalDesktopHost) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/v1/tunnel/status');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { state?: string; publicUrl?: string; message?: string };
        if (!cancelled) {
          applyTunnelStatus(data);
          // If localStorage still holds a dead trycloudflare tunnel URL from a
          // previous session, reset to the local server so 6-letter codes work.
          if (mesh && mesh.getSignalingBase().includes('.trycloudflare.com')) {
            const alive = data.state === 'running' && data.publicUrl === mesh.getSignalingBase();
            if (!alive) {
              mesh.setSignalingBase('');
              setServerDraft(mesh.getSignalingBase());
            }
          }
        }
      } catch {
        // Tunnel backend not reachable (browser dev mode) — hide nothing.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isLocalDesktopHost, mesh]);

  useEffect(() => {
    if (tunnelState !== 'starting') return;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const res = await apiFetch('/api/v1/tunnel/status');
          if (!res.ok) return;
          const data = (await res.json()) as { state?: string; publicUrl?: string; message?: string };
          applyTunnelStatus(data);
        } catch {
          // Keep polling until the worker reports.
        }
      })();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [tunnelState, mesh]);

  useEffect(() => {
    if (mesh) setServerDraft(mesh.getSignalingBase());
  }, [mesh]);

  useEffect(() => {
    setCloudDocumentName(activeDocumentName);
  }, [activeDocumentName]);

  useEffect(() => {
    setNameDraft(localUser.name);
  }, [localUser.name]);

  useEffect(() => {
    let cancelled = false;
    const load = async (url: string): Promise<boolean> => {
      try {
        const response = await fetch(url);
        if (!response.ok) return false;
        const data = (await response.json()) as {
          lanIp?: string | null;
          lanUrl?: string | null;
          port?: number;
        };
        if (cancelled) return true;
        if (data.lanUrl) setLanUrl(data.lanUrl);
        if (data.lanIp) {
          const port = data.port ? `:${data.port}` : window.location.port ? `:${window.location.port}` : '';
          setLanOrigin(`${window.location.protocol}//${data.lanIp}${port}`);
        }
        return true;
      } catch {
        return false;
      }
    };
    void (async () => {
      const ok = await load(`${getApiBase()}/api/v1/network/info`);
      if (!ok) await load('/api/v1/network/info');
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const commitName = (): void => {
    const trimmed = nameDraft.trim().slice(0, 32);
    if (!trimmed) {
      setNameDraft(localUser.name);
      return;
    }
    if (trimmed !== localUser.name) {
      onUserNameChange?.(trimmed);
    }
  };

  const isShortRelayCode = /^[A-Z]{6}$/.test(inviteCode.trim());
  const activeServer = mesh?.getSignalingBase() ?? '';
  const serverIsPublic = Boolean(activeServer) && !isPrivateSignalingBase(activeServer);
  const shareOrigin = (serverIsPublic ? activeServer : '') || lanUrl || lanOrigin || window.location.origin;
  const inviteLink = isShortRelayCode
    ? `${shareOrigin}/?join=${inviteCode.trim()}`
    : '';
  const tunnelStatusText = friendlyTunnelMessage(tunnelState, tunnelMessage);
  // Guest input: accept a 6-letter code or a full invite link containing ?join=CODE.
  const normalizedJoinCode = (() => {
    const raw = joinInvite.trim();
    if (/^[A-Za-z]{6}$/.test(raw)) return raw.toUpperCase();
    try {
      const parsed = new URL(raw);
      const join = parsed.searchParams.get('join')?.trim() ?? '';
      if (/^[A-Za-z]{6}$/.test(join)) return join.toUpperCase();
    } catch {
      // Not a URL.
    }
    const match = /[?&]join=([A-Za-z]{6})\b/i.exec(raw);
    return match ? match[1]!.toUpperCase() : null;
  })();

  useEffect(() => {
    if (!open || !mesh) return;

    const clearPendingJoin = (): void => {
      try {
        window.sessionStorage.removeItem('offlinemesh.pendingJoin');
      } catch {
        // Ignore.
      }
    };

    const readPendingJoin = (): string | null => {
      try {
        const stored = window.sessionStorage.getItem('offlinemesh.pendingJoin')?.trim().toUpperCase();
        return stored && /^[A-Z]{6}$/.test(stored) ? stored : null;
      } catch {
        return null;
      }
    };

    const autoJoin = (candidate: string): void => {
      if (autoRejoinInFlightRef.current) return;
      autoRejoinInFlightRef.current = true;
      autoRejoinAttemptedRef.current = true;
      setRole('guest');
      setJoinInvite(candidate);
      setBusy(true);
      setError('');
      Promise.resolve()
        .then(() => mesh.acceptInvite(candidate))
        .then(() => {
          autoRejoinFailedRef.current = false;
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          setError(message);
          // Transient failures (offline reload, temporary network drop) keep the
          // room stored so the 'online' listener below can retry. Permanent
          // failures (expired/revoked/invalid code) forget it.
          const transient =
            /could not reach|failed to fetch|network|offline|timed? out|timeout|abort|load failed/i.test(
              message,
            );
          if (transient) {
            autoRejoinFailedRef.current = true;
          } else {
            autoRejoinFailedRef.current = false;
            clearPendingJoin();
          }
        })
        .finally(() => {
          autoRejoinInFlightRef.current = false;
          setBusy(false);
        });
    };

    const params = new URLSearchParams(window.location.search);
    const joinParam = params.get('join')?.trim().toUpperCase();
    if (joinParam && /^[A-Z]{6}$/.test(joinParam)) {
      try {
        window.sessionStorage.setItem('offlinemesh.pendingJoin', joinParam);
      } catch {
        // Storage may be unavailable.
      }
      window.history.replaceState({}, '', window.location.pathname);
      autoJoin(joinParam);
    } else if (!autoRejoinAttemptedRef.current) {
      // After a reload while offline/online, auto-rejoin the same room once so
      // pending browser edits reconnect without re-entering the link.
      const stored = readPendingJoin();
      if (stored) autoJoin(stored);
    }

    const handleOnline = (): void => {
      if (!autoRejoinFailedRef.current || autoRejoinInFlightRef.current) return;
      const pending = readPendingJoin();
      if (pending) autoJoin(pending);
    };
    window.addEventListener('online', handleOnline);
    // If the panel was closed when connectivity came back, retry on reopen.
    if (autoRejoinFailedRef.current && navigator.onLine && !autoRejoinInFlightRef.current) {
      const pending = readPendingJoin();
      if (pending) autoJoin(pending);
    }
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [mesh, open]);

  if (!open) return null;

  const showError = (err: unknown): void => {
    setError(err instanceof Error ? err.message : String(err));
  };

  /**
   * Starts the built-in cloudflared tunnel (desktop only) and waits until it
   * reports a public URL, so a 6-letter code works across any distance.
   */
  const startTunnelAndWait = async (): Promise<string> => {
    const res = await apiFetch('/api/v1/tunnel/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) throw new Error(`Tunnel API returned ${res.status}`);
    let data = (await res.json()) as { state?: string; publicUrl?: string; message?: string };
    applyTunnelStatus(data);
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (data.state === 'running' && data.publicUrl) return data.publicUrl;
      if (data.state === 'error') {
        throw new Error(
          friendlyTunnelMessage('error', data.message ?? '') || 'Internet tunnel failed to start.',
        );
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1500));
      const statusRes = await apiFetch('/api/v1/tunnel/status');
      if (statusRes.ok) {
        data = (await statusRes.json()) as typeof data;
        applyTunnelStatus(data);
      }
    }
    throw new Error(
      'Internet tunnel did not start in 90s. You can still share the 6-letter code on the same Wi‑Fi, or set a reachable relay server.',
    );
  };

  const handleCreateInvite = async (): Promise<void> => {
    if (!mesh) return;
    setBusy(true);
    setError('');
    setInviteCode('');
    try {
      // Always verify the tunnel with the desktop backend before using it:
      // cloudflared can exit between clicks (or another app window may have
      // written a dead trycloudflare URL into shared localStorage).
      let freshTunnelState = tunnelState;
      let freshTunnelUrl = tunnelUrl;
      if (isLocalDesktopHost) {
        try {
          const statusRes = await apiFetch('/api/v1/tunnel/status');
          if (statusRes.ok) {
            const data = (await statusRes.json()) as {
              state?: 'idle' | 'starting' | 'running' | 'error';
              publicUrl?: string;
              message?: string;
            };
            applyTunnelStatus(data);
            freshTunnelState = data.state ?? 'idle';
            freshTunnelUrl = data.publicUrl ?? '';
          }
        } catch {
          // Browser/dev mode without local API: keep current state.
        }
      }
      const baseBefore = mesh.getSignalingBase();
      const isStaleTunnel =
        baseBefore.includes('.trycloudflare.com') &&
        !(freshTunnelState === 'running' && freshTunnelUrl === baseBefore);
      if (isStaleTunnel) {
        mesh.setSignalingBase('');
        setServerDraft(mesh.getSignalingBase());
      }
      if (isLocalDesktopHost && isPrivateSignalingBase(mesh.getSignalingBase())) {
        try {
          setTunnelBusy(true);
          setTunnelState('starting');
          setTunnelMessage('Starting internet tunnel for a cross-city 6-letter code…');
          const publicUrl = await startTunnelAndWait();
          mesh.setSignalingBase(publicUrl, true);
          setServerDraft(publicUrl);
        } catch (tunnelErr) {
          // Tunnel unavailable (offline/blocked): keep local server, still 6 letters.
          setTunnelState('error');
          setTunnelMessage(tunnelErr instanceof Error ? tunnelErr.message : String(tunnelErr));
        } finally {
          setTunnelBusy(false);
        }
      }
      let code: string;
      try {
        code = await mesh.createHostInvite();
      } catch (firstErr) {
        // If the tunnel died right before the POST, start a fresh one and retry once.
        const canRetry =
          isLocalDesktopHost &&
          mesh.getSignalingBase().includes('.trycloudflare.com') &&
          /Failed to fetch|NetworkError|Load failed/i.test(
            firstErr instanceof Error ? firstErr.message : String(firstErr),
          );
        if (!canRetry) throw firstErr;
        mesh.setSignalingBase('');
        setTunnelBusy(true);
        setTunnelState('starting');
        setTunnelMessage('Tunnel expired — starting a fresh internet tunnel…');
        try {
          const publicUrl = await startTunnelAndWait();
          mesh.setSignalingBase(publicUrl, true);
          setServerDraft(publicUrl);
        } finally {
          setTunnelBusy(false);
        }
        code = await mesh.createHostInvite();
      }
      setInviteCode(code);
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (): Promise<void> => {
    if (!inviteCode) return;
    setBusy(true);
    setError('');
    try {
      if (isShortRelayCode && mesh) {
        const ok = await mesh.revokeHostInvite(inviteCode);
        if (!ok) {
          throw new Error('Could not revoke the invite on the server (it may already be expired).');
        }
      }
      setInviteCode('');
      setCopied('');
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleApplyServer = (): void => {
    if (!mesh) return;
    mesh.setSignalingBase(serverDraft);
    setServerDraft(mesh.getSignalingBase());
    setError('');
  };

  const handleStartTunnel = async (): Promise<void> => {
    setTunnelBusy(true);
    setError('');
    try {
      const res = await apiFetch('/api/v1/tunnel/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) throw new Error(`Tunnel API returned ${res.status}`);
      const data = (await res.json()) as { state?: string; publicUrl?: string; message?: string };
      applyTunnelStatus(data);
    } catch (err) {
      setTunnelState('error');
      setTunnelMessage(
        err instanceof Error
          ? err.message
          : 'Internet tunnel requires the OfflineMesh Desktop app.',
      );
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleStopTunnel = async (): Promise<void> => {
    setTunnelBusy(true);
    try {
      const res = await apiFetch('/api/v1/tunnel/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (res.ok) {
        const data = (await res.json()) as { state?: string; publicUrl?: string; message?: string };
        applyTunnelStatus(data);
      }
      if (mesh) {
        const base = mesh.getSignalingBase();
        if (base.includes('.trycloudflare.com')) {
          mesh.setSignalingBase('');
          setServerDraft(mesh.getSignalingBase());
        }
      }
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleAcceptInvite = async (): Promise<void> => {
    if (!mesh) return;
    setBusy(true);
    setError('');
    try {
      await mesh.acceptInvite(joinInvite);
      autoRejoinAttemptedRef.current = true;
      autoRejoinFailedRef.current = false;
      if (normalizedJoinCode) {
        try {
          window.sessionStorage.setItem('offlinemesh.pendingJoin', normalizedJoinCode);
        } catch {
          // Storage may be unavailable.
        }
      }
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (label: string, value: string): Promise<void> => {
    if (!value) return;
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopied(label);
      window.setTimeout(() => setCopied(''), 1600);
    } else {
      setError('Clipboard permission was blocked — select the code and copy manually.');
    }
  };

  const handleModeChange = (mode: PeerNetworkMode): void => {
    mesh?.setMode(mode);
  };

  return (
    <aside className="collab-panel" aria-label="Collaboration">
      <div className="collab-panel__header">
        <div>
          <div className="eyebrow">LIVE SESSION</div>
          <h2>Collaborate</h2>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={onClose}
          aria-label="Close collaboration panel"
          title="Close"
        >
          ×
        </button>
      </div>

      <div className="collab-tabs" role="tablist" aria-label="Collaboration transport">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'p2p'}
          className={tab === 'p2p' ? 'is-active' : ''}
          onClick={() => setTab('p2p')}
        >
          Peer / LAN
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'cloud'}
          className={tab === 'cloud' ? 'is-active' : ''}
          onClick={() => setTab('cloud')}
        >
          Remote server
        </button>
      </div>

      <section className="collab-section">
        <div className="collab-section__title">
          <span>In this file</span>
          <span className="collab-count" title={`${peers.length} remote peer(s) connected`}>
            {peers.length + 1} online
          </span>
        </div>
        {onUserNameChange && (
          <label className="name-field">
            <span className="name-field__label">Display name</span>
            <input
              className="text-input text-input--compact"
              value={nameDraft}
              maxLength={32}
              placeholder="Your name"
              aria-label="Your display name"
              onChange={(event) => setNameDraft(event.target.value)}
              onBlur={commitName}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  setNameDraft(localUser.name);
                  event.currentTarget.blur();
                }
              }}
            />
          </label>
        )}
        <ul className="presence-list">
          <li className="presence-row">
            <span
              className="presence-avatar"
              style={{ background: localUser.color }}
              aria-hidden="true"
            >
              {localUser.name.slice(0, 1).toUpperCase()}
            </span>
            <span className="presence-meta">
              <strong>{localUser.name} (you)</strong>
              <small>{activeFilePath ? `editing ${activeFilePath}` : 'no file selected'}</small>
            </span>
            <span className="presence-online" title="Online" />
          </li>
          {peers.map((peer) => {
            const voice = voicePeers.find((v) => v.id === peer.id);
            return (
              <li key={peer.id} className="presence-row">
                <span
                  className="presence-avatar"
                  style={{ background: peer.color }}
                  aria-hidden="true"
                >
                  {peer.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="presence-meta">
                  <strong>{peer.name}</strong>
                  <small>
                    {voice?.speaking ? (
                      <span className="inline-typing">
                        speaking<span className="typing-dots"><i /><i /><i /></span>
                      </span>
                    ) : peer.typing ? (
                      <span className="inline-typing">
                        typing<span className="typing-dots"><i /><i /><i /></span>
                      </span>
                    ) : voice?.active ? (
                      'mic on'
                    ) : (
                      'connected'
                    )}
                  </small>
                </span>
                {voice?.active && (
                  <span
                    className={`presence-mic ${voice.speaking ? 'is-speaking' : ''}`}
                    title={voice.speaking ? `${peer.name} is speaking` : `${peer.name} has mic on`}
                    aria-label={voice.speaking ? 'Speaking' : 'Microphone on'}
                  >
                    🎙
                  </span>
                )}
                <span className="presence-online" title="Online" />
              </li>
            );
          })}
        </ul>
      </section>

      <section className="collab-section collab-voice">
        <div className="collab-section__title">
          <span>Voice chat</span>
          <span className={`collab-badge ${voiceActive ? 'collab-badge--live' : ''}`}>
            {voiceActive ? 'MIC LIVE' : 'OFF'}
          </span>
        </div>
        <button
          type="button"
          className={`voice-mic-btn ${voiceActive ? 'is-live' : ''}`}
          onClick={onToggleVoice}
          disabled={voiceBusy}
          aria-pressed={voiceActive}
        >
          <span className="voice-mic-btn__icon" aria-hidden="true">
            {voiceActive ? '🎙' : '🎤'}
          </span>
          <span className="voice-mic-btn__text">
            <strong>
              {voiceBusy
                ? 'Starting microphone…'
                : voiceActive
                  ? 'Stop microphone'
                  : 'Start microphone'}
            </strong>
            <small>
              {voiceActive
                ? 'You are live — collaborators can hear you'
                : 'Talk live with everyone in this room'}
            </small>
          </span>
          {voiceActive && <span className="voice-live-dot" aria-hidden="true" />}
        </button>
        {voiceError && (
          <p className="collab-hint voice-error" role="alert">
            {voiceError}
          </p>
        )}
        {voicePeers.length > 0 && (
          <ul className="voice-peer-list" aria-label="Collaborator microphones">
            {voicePeers.map((peer) => (
              <li
                key={peer.id}
                className={`voice-peer ${peer.speaking ? 'is-speaking' : ''} ${
                  peer.active ? 'is-active' : ''
                }`}
              >
                <span
                  className="presence-avatar presence-avatar--sm"
                  style={{ background: peer.color }}
                  aria-hidden="true"
                >
                  {peer.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="voice-peer__name">{peer.name}</span>
                <span
                  className="voice-peer__bars"
                  title={peer.speaking ? 'Speaking' : peer.active ? 'Mic on' : 'Mic off'}
                  aria-label={peer.speaking ? 'Speaking' : peer.active ? 'Mic on' : 'Mic off'}
                >
                  <i /><i /><i />
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="collab-hint collab-hint--soft">
          Mic audio travels over the same peer/relay connection as collaboration. Everyone who
          wants to talk should press Start microphone — headphones reduce echo.
        </p>
      </section>

      {tab === 'p2p' ? (
        <>
          <section className="collab-section">
            <div className="collab-section__title">
              <span>Network path</span>
              <span className={`status-dot status-dot--${peerStatus.state}`} />
            </div>
            <div className="segmented" role="group" aria-label="Network mode">
              <button
                type="button"
                className={peerStatus.mode === 'lan' ? 'is-active' : ''}
                onClick={() => handleModeChange('lan')}
              >
                Wi-Fi / LAN
              </button>
              <button
                type="button"
                className={peerStatus.mode === 'internet' ? 'is-active' : ''}
                onClick={() => handleModeChange('internet')}
              >
                Internet P2P
              </button>
            </div>
            <p className="collab-hint">
              {peerStatus.mode === 'lan'
                ? 'Uses local WebRTC host candidates only. No cloud or STUN server is contacted.'
                : 'Uses STUN for NAT traversal so peers on different networks can connect directly.'}
            </p>
            <p className="collab-hint collab-hint--soft">
              Bluetooth? Enable Bluetooth tethering on one device, join that network on the other,
              then pair here in Wi-Fi / LAN mode.
            </p>
            <div className="collab-status-line">
              <span className={`status-dot status-dot--${peerStatus.state}`} />
              <span>{peerStatus.message}</span>
            </div>
          </section>

          <section className="collab-section">
            <div className="collab-section__title">
              <span>Signaling / relay server</span>
              <span className="collab-badge">{serverIsPublic ? 'REMOTE' : 'LOCAL'}</span>
            </div>
            <label className="field-label" htmlFor="collab-server">
              Reachable URL shared by both devices (optional for LAN / copy-paste pairing)
            </label>
            <div className="code-box">
              <input
                id="collab-server"
                className="text-input text-input--compact"
                value={serverDraft}
                onChange={(event) => setServerDraft(event.target.value)}
                placeholder="http://192.168.1.10:4000 or https://collab.example.com"
              />
              <button type="button" className="secondary-button" onClick={handleApplyServer}>
                Apply
              </button>
            </div>
            <p className="collab-hint collab-hint--soft">
              Works across the internet when both friends use the same reachable OfflineMesh relay server
              (or a tunnel to it). Localhost only works on this PC. Invite links automatically switch the
              guest to the host&apos;s server.
            </p>
            {isLocalDesktopHost && (
              <div className="tunnel-box">
                <div className="tunnel-box__actions">
                  <button
                    type="button"
                    className="primary-button"
                    disabled={tunnelBusy || tunnelState === 'starting' || tunnelState === 'running'}
                    onClick={() => void handleStartTunnel()}
                    title="Creates a free public HTTPS tunnel to this PC so a friend in another city can join from any browser"
                  >
                    {tunnelState === 'starting'
                      ? 'Opening internet tunnel…'
                      : tunnelState === 'running'
                        ? 'Internet tunnel active ✓'
                        : 'Start Internet Tunnel (different city)'}
                  </button>
                  {(tunnelState === 'running' || tunnelState === 'starting') && (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={tunnelBusy}
                      onClick={() => void handleStopTunnel()}
                    >
                      Stop
                    </button>
                  )}
                </div>
                {tunnelState === 'starting' && (
                  <p className="collab-hint collab-hint--soft" role="status" aria-live="polite">
                    <span className="tunnel-spinner" aria-hidden="true" />
                    {tunnelStatusText}
                  </p>
                )}
                {tunnelState === 'running' && tunnelUrl && (
                  <div className="tunnel-public">
                    <div className="tunnel-public__warning" role="alert">
                      <strong>Public on the internet.</strong> Anyone with this URL or an invite
                      link can open the IDE in a browser. Stop the tunnel when you are done.
                    </div>
                    <div className="code-box">
                      <input
                        aria-label="Public tunnel URL"
                        className="text-input text-input--compact"
                        readOnly
                        value={tunnelUrl}
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void handleCopy('tunnel', tunnelUrl)}
                      >
                        {copied === 'tunnel' ? 'Copied ✓' : 'Copy URL'}
                      </button>
                    </div>
                    <div className="tunnel-qr">
                      <QrCode value={tunnelUrl} size={128} label="Scan to open on phone" />
                    </div>
                    <p className="collab-hint collab-hint--soft">
                      Create an invite below and send the invite link. Your friend can open it in
                      Chrome/Edge from any city — no install needed.
                    </p>
                  </div>
                )}
                {tunnelState === 'error' && (
                  <div className="collab-error" role="alert">
                    <span>{tunnelStatusText}</span>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void handleStartTunnel()}
                    >
                      Retry
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="collab-section">
            <div className="collab-section__title">
              <span>Pair another device</span>
              <span className="collab-badge">WebRTC</span>
            </div>
            <div className="segmented segmented--small" role="group" aria-label="Pairing role">
              <button
                type="button"
                className={role === 'host' ? 'is-active' : ''}
                onClick={() => setRole('host')}
              >
                Host
              </button>
              <button
                type="button"
                className={role === 'guest' ? 'is-active' : ''}
                onClick={() => setRole('guest')}
              >
                Join
              </button>
            </div>

            {role === 'host' ? (
              <div className="pairing-flow">
                <button
                  type="button"
                  className="primary-button"
                  disabled={!mesh || busy}
                  onClick={() => void handleCreateInvite()}
                >
                  {busy
                    ? tunnelState === 'starting' || tunnelBusy
                      ? 'Starting tunnel & 6-letter code…'
                      : 'Preparing 6-letter code…'
                    : inviteCode
                      ? 'New 6-letter host code'
                      : 'Create 6-letter host code'}
                </button>
                {inviteCode && isShortRelayCode && (
                  <>
                    <label className="field-label" htmlFor="host-invite-code">
                      Host code (6 letters) — share with guest
                    </label>
                    <div className="code-box">
                      <input
                        id="host-invite-code"
                        aria-label="6-letter host code"
                        className="text-input"
                        readOnly
                        value={inviteCode}
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void handleCopy('invite', inviteCode)}
                      >
                        {copied === 'invite' ? 'Copied ✓' : 'Copy code'}
                      </button>
                    </div>
                    <label className="field-label" htmlFor="host-invite-link">
                      Invite link — auto-fills the 6-letter join code (works from any city when tunnel is active)
                    </label>
                    <div className="code-box">
                      <input
                        id="host-invite-link"
                        className="text-input"
                        readOnly
                        value={inviteLink}
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void handleCopy('link', inviteLink)}
                      >
                        {copied === 'link' ? 'Copied ✓' : 'Copy link'}
                      </button>
                    </div>
                    {!serverIsPublic && (
                      <p className="collab-hint collab-hint--soft">
                        Public tunnel is not active right now — this 6-letter code works on the same
                        Wi‑Fi. For different cities start the Internet Tunnel (or set a reachable
                        relay server) and create a new code.
                      </p>
                    )}
                    <div className="invite-qr-row">
                      <QrCode value={inviteLink} size={132} label="Scan to join from phone" />
                      <p className="collab-hint collab-hint--soft">
                        Code valid for 15 minutes. Only uppercase letters (A–Z). Revoke it when
                        everyone has joined.
                      </p>
                    </div>
                    <div className="invite-actions">
                      <button
                        type="button"
                        className="danger-button"
                        disabled={busy}
                        onClick={() => void handleRevokeInvite()}
                      >
                        Revoke invite
                      </button>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="pairing-flow">
                <label className="field-label" htmlFor="guest-invite">
                  Join code (6 letters) or invite link
                </label>
                <input
                  id="guest-invite"
                  className="text-input"
                  value={joinInvite}
                  onChange={(event) => setJoinInvite(event.target.value)}
                  placeholder="ABCXYZ or https://…/?join=ABCXYZ"
                  maxLength={500}
                />
                <button
                  type="button"
                  className="primary-button"
                  disabled={!mesh || !normalizedJoinCode || busy}
                  onClick={() => void handleAcceptInvite()}
                >
                  {busy
                    ? 'Connecting…'
                    : normalizedJoinCode
                      ? `Join with ${normalizedJoinCode}`
                      : 'Connect to host'}
                </button>
                {joinInvite.trim() && !normalizedJoinCode && (
                  <p className="collab-hint collab-hint--soft" role="status">
                    Enter exactly 6 letters (A–Z) or paste the full invite link.
                  </p>
                )}
                <p className="collab-hint collab-hint--soft">
                  Same Wi‑Fi: the 6-letter code is enough. Different city: paste the full invite
                  link from the host (it carries the tunnel address), or set the same relay server.
                </p>
              </div>
            )}

            {error && (
              <div className="collab-error" role="alert">
                <span>{error}</span>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setError('')}
                >
                  Dismiss
                </button>
              </div>
            )}
            <p className="collab-hint collab-hint--soft">
              Tabs in the same browser connect automatically over BroadcastChannel. Use the
              6-letter host code or invite link for another laptop, phone, or tablet on the same
              network or in a different city (with the internet tunnel active).
            </p>
          </section>
        </>
      ) : (
        <section className="collab-section">
          <div className="collab-section__title">
            <span>Hocuspocus sync server</span>
            <span className={`status-dot status-dot--${cloudStatus.state}`} />
          </div>
          <p className="collab-hint">
            Syncs the active file with the Colab Offline sync server. Get a room token from the API
            session endpoint or paste an existing token.
          </p>
          <label className="field-label" htmlFor="cloud-url">WebSocket URL</label>
          <input
            id="cloud-url"
            className="text-input"
            value={cloudUrl}
            onChange={(event) => setCloudUrl(event.target.value)}
            placeholder="ws://localhost:4001"
          />
          <label className="field-label" htmlFor="cloud-doc">Document name</label>
          <input
            id="cloud-doc"
            className="text-input"
            value={cloudDocumentName}
            onChange={(event) => setCloudDocumentName(event.target.value)}
            placeholder="offlinemesh:project:…"
          />
          <label className="field-label" htmlFor="cloud-token">Room token (optional for local dev)</label>
          <textarea
            id="cloud-token"
            className="code-input"
            value={cloudToken}
            onChange={(event) => setCloudToken(event.target.value)}
            placeholder="eyJhbGciOi…"
            rows={2}
          />
          <div className="collab-actions">
            <button
              type="button"
              className="primary-button"
              disabled={cloudStatus.state === 'connecting'}
              onClick={() =>
                onCloudConnect({
                  url: cloudUrl,
                  token: cloudToken,
                  documentName: cloudDocumentName,
                })
              }
            >
              {cloudStatus.state === 'connecting' ? 'Connecting…' : 'Connect remote'}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={cloudStatus.state === 'idle'}
              onClick={onCloudDisconnect}
            >
              Disconnect
            </button>
          </div>
          <div className="collab-status-line">
            <span className={`status-dot status-dot--${cloudStatus.state}`} />
            <span>{cloudStatus.message}</span>
          </div>
        </section>
      )}

      <footer className="collab-panel__footer">
        <span className="collab-footer-dot" />
        Changes stay on this device in IndexedDB first; peers exchange Yjs updates when connected.
      </footer>
    </aside>
  );
};
