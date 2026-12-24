import React, { useEffect, useState } from 'react';
import { CloudCollabConfig, CloudCollabStatus } from '../collaboration/cloud-collab';
import { PeerMesh, PeerMeshStatus, PeerNetworkMode } from '../collaboration/peer-mesh';
import { PresencePeer } from '../collaboration/presence';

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
}

type PairingRole = 'host' | 'guest';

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
}) => {
  const [tab, setTab] = useState<'p2p' | 'cloud'>('p2p');
  const [role, setRole] = useState<PairingRole>('host');
  const [inviteCode, setInviteCode] = useState('');
  const [answerCode, setAnswerCode] = useState('');
  const [joinInvite, setJoinInvite] = useState('');
  const [joinAnswer, setJoinAnswer] = useState('');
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

  useEffect(() => {
    setCloudDocumentName(activeDocumentName);
  }, [activeDocumentName]);

  useEffect(() => {
    setNameDraft(localUser.name);
  }, [localUser.name]);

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

  const [lanOrigin, setLanOrigin] = useState<string>('');

  useEffect(() => {
    const host = window.location.hostname;
    if (host !== 'localhost' && host !== '127.0.0.1') return;
    fetch('/api/v1/network/info')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { lanIp?: string | null } | null) => {
        if (data?.lanIp) {
          const port = window.location.port ? `:${window.location.port}` : '';
          setLanOrigin(`${window.location.protocol}//${data.lanIp}${port}`);
        }
      })
      .catch(() => {
        // Ignore when API is offline.
      });
  }, []);

  const isShortRelayCode = /^[A-Z0-9]{6}$/.test(inviteCode.trim());
  const shareOrigin = lanOrigin || window.location.origin;
  const inviteLink = isShortRelayCode
    ? `${shareOrigin}/?join=${inviteCode.trim()}`
    : '';

  useEffect(() => {
    if (!mesh) return;
    const params = new URLSearchParams(window.location.search);
    const joinParam = params.get('join')?.trim().toUpperCase();
    if (joinParam && /^[A-Z0-9]{6}$/.test(joinParam)) {
      setRole('guest');
      setJoinInvite(joinParam);
      window.history.replaceState({}, '', window.location.pathname);
      setBusy(true);
      mesh
        .acceptInvite(joinParam)
        .then((code) => setJoinAnswer(code))
        .catch((err) => showError(err))
        .finally(() => setBusy(false));
    }
  }, [mesh]);

  if (!open) return null;

  const showError = (err: unknown): void => {
    setError(err instanceof Error ? err.message : String(err));
  };

  const handleCreateInvite = async (): Promise<void> => {
    if (!mesh) return;
    setBusy(true);
    setError('');
    setAnswerCode('');
    try {
      const code = await mesh.createHostInvite();
      setInviteCode(code);
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleAcceptInvite = async (): Promise<void> => {
    if (!mesh) return;
    setBusy(true);
    setError('');
    setJoinAnswer('');
    try {
      const code = await mesh.acceptInvite(joinInvite);
      setJoinAnswer(code);
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleAcceptAnswer = async (): Promise<void> => {
    if (!mesh) return;
    setBusy(true);
    setError('');
    try {
      await mesh.acceptAnswer(answerCode);
      setAnswerCode('');
      setInviteCode('');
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
          <span className="collab-count">{peers.length + 1}</span>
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
          {peers.map((peer) => (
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
                  {peer.typing ? (
                    <span className="inline-typing">
                      typing<span className="typing-dots"><i /><i /><i /></span>
                    </span>
                  ) : (
                    'connected'
                  )}
                </small>
              </span>
              <span className="presence-online" title="Online" />
            </li>
          ))}
        </ul>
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
                  {busy ? 'Preparing…' : inviteCode ? 'New invite code' : 'Create invite code'}
                </button>
                {inviteCode && isShortRelayCode && (
                  <>
                    <label className="field-label" htmlFor="host-invite-link">
                      Share this short invite link (auto-connects)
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
                    <div className="code-box">
                      <input
                        aria-label="6-character invite code"
                        className="text-input"
                        readOnly
                        value={`Code: ${inviteCode}`}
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
                  </>
                )}
                {inviteCode && !isShortRelayCode && (
                  <>
                    <label className="field-label" htmlFor="host-invite">
                      1. Send this offline invite code to the guest
                    </label>
                    <div className="code-box">
                      <textarea
                        id="host-invite"
                        readOnly
                        value={inviteCode}
                        rows={3}
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void handleCopy('invite', inviteCode)}
                      >
                        {copied === 'invite' ? 'Copied ✓' : 'Copy'}
                      </button>
                    </div>
                    <label className="field-label" htmlFor="host-answer">
                      2. Paste the guest's answer code
                    </label>
                    <div className="code-box">
                      <textarea
                        id="host-answer"
                        value={answerCode}
                        onChange={(event) => setAnswerCode(event.target.value)}
                        placeholder="OFFLINEMESH1:…"
                        rows={3}
                      />
                      <button
                        type="button"
                        className="primary-button"
                        disabled={!answerCode.trim() || busy}
                        onClick={() => void handleAcceptAnswer()}
                      >
                        Connect guest
                      </button>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="pairing-flow">
                <label className="field-label" htmlFor="guest-invite">
                  Paste invite link or 6-character code
                </label>
                <input
                  id="guest-invite"
                  className="text-input"
                  value={joinInvite}
                  onChange={(event) => setJoinInvite(event.target.value)}
                  placeholder="http://…/?join=K7P9MX or K7P9MX"
                />
                <button
                  type="button"
                  className="primary-button"
                  disabled={!mesh || !joinInvite.trim() || busy}
                  onClick={() => void handleAcceptInvite()}
                >
                  {busy ? 'Connecting…' : 'Connect to host'}
                </button>
                {joinAnswer && (
                  <>
                    <label className="field-label" htmlFor="guest-answer">
                      2. Send this answer code back to the host
                    </label>
                    <div className="code-box">
                      <textarea
                        id="guest-answer"
                        readOnly
                        value={joinAnswer}
                        rows={3}
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void handleCopy('answer', joinAnswer)}
                      >
                        {copied === 'answer' ? 'Copied ✓' : 'Copy'}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {error && <div className="collab-error" role="alert">{error}</div>}
            <p className="collab-hint collab-hint--soft">
              Tabs in the same browser connect automatically over BroadcastChannel. Use the codes
              above for another laptop, phone, or tablet on the same network.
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
