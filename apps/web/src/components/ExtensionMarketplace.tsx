import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EXTENSION_CATALOG,
  InstalledRemoteExtension,
  MarketplaceExtension,
  OpenVsxExtensionDetails,
  OpenVsxSort,
  RemoteExtension,
  CompatibilityReport,
  classifyExtension,
  extensionSearchService,
  extractScreenshotUrls,
  fetchOpenVsxDetails,
  formatDownloadCount,
  getDisabledExtensionIds,
  getInstalledExtensionIds,
  getInstalledRemoteExtensions,
  installLocalVsix,
  installOpenVsxExtension,
  isExtensionEnabled,
  isNewerVersion,
  openVsxClient,
  remoteFromInstalled,
  remoteFromOpenVsxDetails,
  setExtensionEnabled,
  subscribeExtensions,
  toggleExtension,
  uninstallExtension,
  uninstallOpenVsxExtension,
  type DiscoverSections,
} from '../extensions/marketplace';
import { getExtensionThemes } from '../themes';
import {
  ExtensionRuntimeStatus,
  getAllRuntimeStatuses,
  retryExtensionActivation,
  subscribeExtensionHost,
} from '../extensions/host';

export interface ExtensionMarketplaceProps {
  onLog: (source: string, message: string) => void;
  activeThemeId?: string;
  onThemeChange?: (themeId: string) => void;
}

type MainTab = 'discover' | 'search' | 'installed' | 'offline';

const OFFLINE_CATEGORIES: Array<'All' | MarketplaceExtension['category']> = [
  'All',
  'Languages',
  'Snippets',
  'Tools',
  'Collaboration',
  'Themes',
];

export const OPEN_VSX_CATEGORIES = [
  'All',
  'Programming Languages',
  'Snippets',
  'Themes',
  'Formatters',
  'Linters',
  'Debuggers',
  'Education',
  'Other',
] as const;

const DISCOVER_CATEGORIES = OPEN_VSX_CATEGORIES.filter((item) => item !== 'All');

const SORT_OPTIONS: Array<{ value: OpenVsxSort; label: string }> = [
  { value: 'downloadCount', label: 'Most downloads' },
  { value: 'rating', label: 'Top rated' },
  { value: 'timestamp', label: 'Recently updated' },
  { value: 'name', label: 'Name (A–Z)' },
];

const CAP_FILTERS = [
  { value: 'all', label: 'All extensions' },
  { value: 'usable', label: 'Runnable in OfflineMesh' },
  { value: 'full', label: 'Fully compatible' },
  { value: 'partial', label: 'Partially compatible' },
  { value: 'snippets', label: 'Snippets' },
  { value: 'themes', label: 'Themes' },
  { value: 'unsupported', label: 'Runs only in VS Code' },
] as const;

type CapFilter = (typeof CAP_FILTERS)[number]['value'];

const PAGE_SIZE = 20;

function CapabilityBadges({ cap }: { cap: CompatibilityReport }): React.ReactElement {
  return (
    <div className="extension-card__caps" aria-label="Works in OfflineMesh">
      <span className={`cap-badge is-level-${cap.level}`}>
        {cap.level === 'full'
          ? '✓ Fully compatible'
          : cap.level === 'partial'
            ? '◐ Partially compatible'
            : cap.level === 'runtime-only'
              ? '◌ VS Code runtime only'
              : '✕ Not runnable here'}
      </span>
      {cap.prettier && <span className="cap-badge is-ok">✓ Formatter (Prettier)</span>}
      {cap.snippets && <span className="cap-badge is-ok">✓ Snippets</span>}
      {cap.themes && <span className="cap-badge is-ok">✓ Themes</span>}
      {cap.runtime && <span className="cap-badge is-ok">✓ Extension runtime</span>}
    </div>
  );
}

function ExtensionIcon({ ext }: { ext: Pick<RemoteExtension, 'displayName' | 'iconUrl'> }): React.ReactElement {
  return (
    <div className="extension-card__icon" aria-hidden="true">
      {ext.iconUrl ? (
        <img
          src={ext.iconUrl}
          alt=""
          loading="lazy"
          onError={(event) => {
            event.currentTarget.style.display = 'none';
            const parent = event.currentTarget.parentElement;
            if (parent) parent.textContent = ext.displayName.slice(0, 1).toUpperCase();
          }}
        />
      ) : (
        ext.displayName.slice(0, 1).toUpperCase()
      )}
    </div>
  );
}

interface ExtensionCardProps {
  ext: RemoteExtension;
  installedRecord?: InstalledRemoteExtension;
  enabled: boolean;
  installing: boolean;
  progress: string;
  runtimeStatus?: ExtensionRuntimeStatus;
  activeThemeId?: string;
  updateVersion?: string;
  updating?: boolean;
  mode?: 'browse' | 'installed';
  confirmingUninstall: boolean;
  onOpenDetails: () => void;
  onInstall: () => void;
  onUninstall: () => void;
  onUpdate?: () => void;
  onToggleEnabled?: () => void;
  onConfirmUninstall: () => void;
  onCancelUninstall: () => void;
  onRetryRuntime?: () => void;
  onThemeChange?: (themeId: string, themeName: string) => void;
}

const ExtensionCard: React.FC<ExtensionCardProps> = ({
  ext,
  installedRecord,
  enabled,
  installing,
  progress,
  runtimeStatus,
  activeThemeId,
  updateVersion,
  updating,
  mode = 'browse',
  confirmingUninstall,
  onOpenDetails,
  onInstall,
  onUninstall,
  onUpdate,
  onToggleEnabled,
  onConfirmUninstall,
  onCancelUninstall,
  onRetryRuntime,
  onThemeChange,
}) => {
  const isInstalled = Boolean(installedRecord);
  const cap = classifyExtension(ext, installedRecord);
  const installedThemes = isInstalled
    ? getExtensionThemes().filter((theme) => theme.extensionId === ext.id)
    : [];
  const snippetCount = installedRecord?.snippets.length ?? 0;

  return (
    <article
      className={`extension-card ${isInstalled ? 'is-installed' : ''} ${
        !enabled && isInstalled ? 'is-disabled' : ''
      } ${!cap.usable && !isInstalled ? 'is-runtime-only' : ''}`}
      data-extension-id={ext.id}
    >
      <div className="extension-card__head">
        <ExtensionIcon ext={ext} />
        <button
          type="button"
          className="extension-card__title extension-card__title--btn"
          onClick={onOpenDetails}
          title={`Open details for ${ext.displayName}`}
        >
          <strong>{ext.displayName}</strong>
          <small>
            {ext.namespace} · v{installedRecord?.version ?? ext.version}
            {updateVersion ? ` → v${updateVersion}` : ''}
          </small>
        </button>
        {mode === 'installed' && isInstalled ? (
          <div className="extension-card__installed-actions">
            {updateVersion && onUpdate && (
              <button
                type="button"
                className="primary-button extension-card__update-btn"
                disabled={updating || installing}
                onClick={onUpdate}
              >
                {updating ? 'Updating…' : `Update to v${updateVersion}`}
              </button>
            )}
            {onToggleEnabled && (
              <label className="extension-enable-toggle" title={enabled ? 'Disable extension' : 'Enable extension'}>
                <input type="checkbox" checked={enabled} onChange={onToggleEnabled} />
                <span>{enabled ? 'Enabled' : 'Disabled'}</span>
              </label>
            )}
            {confirmingUninstall ? (
              <span className="extension-card__confirm">
                <button type="button" className="danger-button" onClick={onConfirmUninstall}>
                  Confirm
                </button>
                <button type="button" className="secondary-button" onClick={onCancelUninstall}>
                  Cancel
                </button>
              </span>
            ) : (
              <button type="button" className="secondary-button" onClick={onUninstall}>
                Uninstall
              </button>
            )}
          </div>
        ) : mode === 'installed' ? (
          // Bundled offline pack rows are rendered separately; this branch is unused.
          <span />
        ) : isInstalled ? (
          <span className="extension-card__installed-tag">Installed</span>
        ) : (
          <button
            type="button"
            className="primary-button"
            disabled={installing}
            onClick={onInstall}
            title={cap.summary}
          >
            {installing ? 'Installing…' : 'Install'}
          </button>
        )}
      </div>

      {installing && (
        <div className="marketplace-progress" aria-live="polite">
          <span className="marketplace-progress__bar" aria-hidden="true" />
          <span>{progress || 'Installing…'}</span>
        </div>
      )}

      <CapabilityBadges cap={cap} />

      {installedRecord?.hasRuntime && runtimeStatus && (
        <div className="extension-card__runtime">
          <span
            className={`cap-badge ${
              !enabled
                ? 'is-warn'
                : runtimeStatus.state === 'active'
                  ? 'is-ok'
                  : runtimeStatus.state === 'error'
                    ? 'is-error'
                    : 'is-warn'
            }`}
            title={runtimeStatus.message ?? ''}
          >
            {!enabled
              ? 'Runtime disabled'
              : runtimeStatus.state === 'active'
                ? '✓ Runtime active'
                : runtimeStatus.state === 'activating'
                  ? 'Activating runtime…'
                  : runtimeStatus.state === 'error'
                    ? 'Runtime error'
                    : 'Runtime inactive'}
          </span>
          {runtimeStatus.state === 'error' && enabled && onRetryRuntime && (
            <button type="button" className="extension-card__details-link" onClick={onRetryRuntime}>
              Retry
            </button>
          )}
        </div>
      )}

      {installedThemes.length > 0 && enabled && (
        <div className="extension-card__themes">
          {installedThemes.map((theme) => (
            <button
              key={theme.id}
              type="button"
              className={`secondary-button ${activeThemeId === theme.id ? 'is-active' : ''}`}
              onClick={() => onThemeChange?.(theme.id, theme.name)}
            >
              {activeThemeId === theme.id ? `✓ ${theme.name}` : `Apply theme: ${theme.name}`}
            </button>
          ))}
        </div>
      )}

      {ext.description && <p className="extension-card__desc">{ext.description}</p>}

      <div className="extension-card__meta">
        {ext.deprecated && <span className="extension-card__chip is-warn">Deprecated</span>}
        {!enabled && isInstalled && <span className="extension-card__chip is-warn">Disabled</span>}
        {ext.categories.slice(0, 2).map((cat) => (
          <span key={cat} className="extension-card__chip">
            {cat}
          </span>
        ))}
        {snippetCount > 0 && <span className="extension-card__chip">{snippetCount} snippets ready</span>}
        {installedThemes.length > 0 && (
          <span className="extension-card__chip">{installedThemes.length} theme(s)</span>
        )}
        {ext.rating > 0 && <span className="extension-card__stat">★ {ext.rating.toFixed(1)}</span>}
        {ext.downloads > 0 && (
          <span className="extension-card__stat">↓ {formatDownloadCount(ext.downloads)}</span>
        )}
        <button type="button" className="extension-card__details-link" onClick={onOpenDetails}>
          Details
        </button>
      </div>
    </article>
  );
};

interface MiniExtensionCardProps {
  ext: RemoteExtension;
  installed: boolean;
  disabled: boolean;
  installing: boolean;
  onOpenDetails: () => void;
  onInstall: () => void;
}

const MiniExtensionCard: React.FC<MiniExtensionCardProps> = ({
  ext,
  installed,
  disabled,
  installing,
  onOpenDetails,
  onInstall,
}) => {
  const cap = classifyExtension(ext);
  return (
    <article className="discover-card" onClick={onOpenDetails}>
      <div className="discover-card__top">
        <ExtensionIcon ext={ext} />
        <div className="discover-card__title">
          <strong title={ext.displayName}>{ext.displayName}</strong>
          <small>
            {ext.namespace} · v{ext.version}
          </small>
        </div>
      </div>
      <p className="discover-card__desc">{ext.description || 'No description provided.'}</p>
      <div className="discover-card__meta">
        {ext.rating > 0 && <span>★ {ext.rating.toFixed(1)}</span>}
        <span>↓ {formatDownloadCount(ext.downloads)}</span>
      </div>
      <div className="discover-card__footer">
        <span className={`cap-badge is-level-${cap.level}`} title={cap.summary}>
          {cap.level === 'full'
            ? 'Compatible'
            : cap.level === 'partial'
              ? 'Partial'
              : cap.level === 'runtime-only'
                ? 'Runtime only'
                : 'Not runnable'}
        </span>
        {installed ? (
          <span className="discover-card__installed">{disabled ? 'Disabled' : 'Installed'}</span>
        ) : (
          <button
            type="button"
            className="primary-button discover-card__install"
            disabled={installing}
            onClick={(event) => {
              event.stopPropagation();
              onInstall();
            }}
          >
            {installing ? 'Installing…' : 'Install'}
          </button>
        )}
      </div>
    </article>
  );
};

interface DiscoverRowProps {
  title: string;
  subtitle: string;
  items: RemoteExtension[];
  installedIds: string[];
  disabledIds: string[];
  installingId: string | null;
  onOpenDetails: (ext: RemoteExtension) => void;
  onInstall: (ext: RemoteExtension) => void;
}

const DiscoverRow: React.FC<DiscoverRowProps> = ({
  title,
  subtitle,
  items,
  installedIds,
  disabledIds,
  installingId,
  onOpenDetails,
  onInstall,
}) => {
  if (items.length === 0) return null;
  return (
    <section className="discover-section" aria-label={title}>
      <div className="discover-section__header">
        <div>
          <h4>{title}</h4>
          <small>{subtitle}</small>
        </div>
        <span className="discover-section__count">{items.length}</span>
      </div>
      <div className="discover-track">
        {items.map((ext) => (
          <MiniExtensionCard
            key={`${title}:${ext.id}`}
            ext={ext}
            installed={installedIds.includes(ext.id)}
            disabled={disabledIds.includes(ext.id)}
            installing={installingId === ext.id}
            onOpenDetails={() => onOpenDetails(ext)}
            onInstall={() => onInstall(ext)}
          />
        ))}
      </div>
    </section>
  );
};

function LoadingSkeleton({ count = 3 }: { count?: number }): React.ReactElement {
  return (
    <div className="marketplace-skeletons" aria-live="polite" aria-label="Loading extensions">
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} className="marketplace-skeleton">
          <span className="marketplace-skeleton__icon" />
          <div className="marketplace-skeleton__lines">
            <span className="marketplace-skeleton__line" />
            <span className="marketplace-skeleton__line marketplace-skeleton__line--short" />
            <span className="marketplace-skeleton__line marketplace-skeleton__line--long" />
          </div>
        </div>
      ))}
    </div>
  );
}

interface DetailModalProps {
  ext: RemoteExtension;
  installedRecord?: InstalledRemoteExtension;
  enabled: boolean;
  latestVersion?: string;
  activeThemeId?: string;
  installedIds: string[];
  onClose: () => void;
  onInstall: (ext: RemoteExtension) => void;
  onUninstall: (ext: RemoteExtension) => void;
  onUpdate?: (ext: RemoteExtension) => void;
  onToggleEnabled?: () => void;
  onThemeChange?: (themeId: string, themeName: string) => void;
  installing: boolean;
  updating: boolean;
  progress: string;
  runtimeStatus?: ExtensionRuntimeStatus;
  onRetryRuntime?: () => void;
}

const ExtensionDetailModal: React.FC<DetailModalProps> = ({
  ext,
  installedRecord,
  enabled,
  latestVersion,
  activeThemeId,
  installedIds,
  onClose,
  onInstall,
  onUninstall,
  onUpdate,
  onToggleEnabled,
  onThemeChange,
  installing,
  updating,
  progress,
  runtimeStatus,
  onRetryRuntime,
}) => {
  const [details, setDetails] = useState<OpenVsxExtensionDetails | null>(null);
  const [detailError, setDetailError] = useState('');
  const [loading, setLoading] = useState(true);
  const [changelog, setChangelog] = useState('');
  const [changelogState, setChangelogState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [screenshots, setScreenshots] = useState<string[]>([]);
  const [screenshotsLoading, setScreenshotsLoading] = useState(false);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const cap = classifyExtension(ext, installedRecord, { details, installedIds });
  const installedThemes = installedRecord
    ? getExtensionThemes().filter((theme) => theme.extensionId === ext.id)
    : [];
  const hasUpdate = Boolean(
    installedRecord &&
      (latestVersion ?? details?.version) &&
      isNewerVersion(latestVersion ?? details?.version ?? '', installedRecord.version),
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setDetailError('');
    setDetails(null);
    setScreenshots([]);
    fetchOpenVsxDetails(ext.namespace, ext.name, controller.signal)
      .then((data) => setDetails(data))
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setDetailError(err instanceof Error ? err.message : 'Could not load details.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [ext.namespace, ext.name]);

  useEffect(() => {
    if (!details?.changelogUrl) {
      setChangelog('');
      setChangelogState('idle');
      return;
    }
    const controller = new AbortController();
    setChangelogState('loading');
    openVsxClient
      .fetchText(details.changelogUrl, controller.signal)
      .then((text) => {
        setChangelog(text);
        setChangelogState('ready');
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setChangelogState('error');
      });
    return () => controller.abort();
  }, [details?.changelogUrl]);

  useEffect(() => {
    if (!details?.readmeUrl) {
      setScreenshots(details?.screenshots ?? []);
      return;
    }
    const controller = new AbortController();
    setScreenshotsLoading(true);
    openVsxClient
      .fetchText(details.readmeUrl, controller.signal)
      .then((markdown) => {
        setScreenshots(extractScreenshotUrls(markdown, details.readmeUrl));
      })
      .catch(() => {
        setScreenshots(details.screenshots ?? []);
      })
      .finally(() => {
        if (!controller.signal.aborted) setScreenshotsLoading(false);
      });
    return () => controller.abort();
  }, [details?.readmeUrl, details?.screenshots]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const published = details?.timestamp ? new Date(details.timestamp).toLocaleDateString() : null;
  const displayVersion = details?.version ?? ext.version;

  return (
    <div
      className="modal-backdrop extension-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="extension-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`${ext.displayName} details`}
      >
        <div className="extension-modal__header">
          <div className="extension-card__icon extension-modal__icon" aria-hidden="true">
            {ext.iconUrl ? (
              <img
                src={ext.iconUrl}
                alt=""
                onError={(event) => {
                  event.currentTarget.style.display = 'none';
                  const parent = event.currentTarget.parentElement;
                  if (parent) parent.textContent = ext.displayName.slice(0, 1).toUpperCase();
                }}
              />
            ) : (
              ext.displayName.slice(0, 1).toUpperCase()
            )}
          </div>
          <div className="extension-modal__title">
            <h3>{ext.displayName}</h3>
            <small>
              {details?.publisher || ext.namespace} · v{displayVersion}
              {ext.deprecated || details?.deprecated ? ' · Deprecated' : ''}
            </small>
            <div className="extension-modal__badges">
              {details?.verified && <span className="extension-card__chip is-ok">Verified</span>}
              {details?.preview && <span className="extension-card__chip is-warn">Preview</span>}
              {installedRecord && (
                <span className="extension-card__chip is-ok">
                  Installed v{installedRecord.version}
                </span>
              )}
              {hasUpdate && <span className="extension-card__chip is-update">Update available</span>}
            </div>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close extension details">
            ✕
          </button>
        </div>

        <div className="extension-modal__body">
          <div className="extension-modal__actions">
            {installedRecord ? (
              <>
                {hasUpdate && onUpdate && (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={updating || installing}
                    onClick={() => onUpdate(ext)}
                  >
                    {updating ? 'Updating…' : `Update to v${latestVersion ?? displayVersion}`}
                  </button>
                )}
                {onToggleEnabled && (
                  <button type="button" className="secondary-button" onClick={onToggleEnabled}>
                    {enabled ? 'Disable' : 'Enable'}
                  </button>
                )}
                {confirmUninstall ? (
                  <span className="extension-card__confirm">
                    <button
                      type="button"
                      className="danger-button"
                      onClick={() => {
                        setConfirmUninstall(false);
                        onUninstall(ext);
                      }}
                    >
                      Confirm uninstall
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => setConfirmUninstall(false)}
                    >
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setConfirmUninstall(true)}
                  >
                    Uninstall
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="primary-button"
                disabled={installing}
                onClick={() => onInstall(ext)}
              >
                {installing ? 'Installing…' : 'Install extension'}
              </button>
            )}
            <a
              className="secondary-button extension-modal__link"
              href={
                details?.openVsxUrl ??
                `https://open-vsx.org/extension/${ext.namespace}/${ext.name}`
              }
              target="_blank"
              rel="noreferrer noopener"
            >
              View on Open VSX ↗
            </a>
          </div>

          {(installing || updating) && progress && (
            <div className="marketplace-progress" aria-live="polite">
              <span className="marketplace-progress__bar" aria-hidden="true" />
              <span>{progress}</span>
            </div>
          )}

          <section className="extension-modal__section extension-modal__section--caps">
            <h4>Compatibility &amp; what works in OfflineMesh</h4>
            <CapabilityBadges cap={cap} />
            <ul className="extension-modal__list">
              {cap.prettier && (
                <li>✓ Shift+Alt+F runs the bundled Prettier engine when this extension is installed.</li>
              )}
              {cap.snippets && (
                <li>
                  ✓ Real snippet contributions are unpacked from the VSIX into IntelliSense
                  {installedRecord ? ` (${installedRecord.snippets.length} loaded).` : '.'}
                </li>
              )}
              {cap.themes && (
                <li>
                  ✓ Color themes are imported and appear in the theme picker
                  {installedRecord ? ` (${installedRecord.themeCount} imported).` : '.'}
                </li>
              )}
              {cap.runtime && (
                <li>
                  ✓ Real extension JS is executed by the in-app extension host (commands,
                  completion/formatting providers, configuration, workspace.fs).
                </li>
              )}
              {cap.runtimeNotExecuted && (
                <li>
                  ⚠ Language servers, native binaries, webviews and Node-only code from this
                  extension are <strong>not executed</strong> in the browser extension host.
                </li>
              )}
              {cap.engineCompatible === false && (
                <li>
                  ⚠ Declares VS Code engine <strong>{cap.requiredEngine}</strong>; OfflineMesh targets{' '}
                  {cap.installedEngine}. Basic APIs may still work.
                </li>
              )}
              {cap.missingDependencies.length > 0 && (
                <li>
                  ⚠ Missing dependencies: {cap.missingDependencies.join(', ')}.
                </li>
              )}
              {cap.level === 'incompatible' && (
                <li>✕ Nothing in this extension can run here right now.</li>
              )}
            </ul>
          </section>

          {installedRecord?.hasRuntime && runtimeStatus && (
            <section className="extension-modal__section">
              <h4>Extension runtime host</h4>
              <div className="extension-card__runtime">
                <span
                  className={`cap-badge ${
                    !enabled
                      ? 'is-warn'
                      : runtimeStatus.state === 'active'
                        ? 'is-ok'
                        : runtimeStatus.state === 'error'
                          ? 'is-error'
                          : 'is-warn'
                  }`}
                >
                  {!enabled
                    ? 'Extension disabled'
                    : runtimeStatus.state === 'active'
                      ? '✓ Runtime active'
                      : runtimeStatus.state === 'activating'
                        ? 'Activating runtime…'
                        : runtimeStatus.state === 'error'
                          ? 'Runtime error'
                          : 'Runtime inactive'}
                </span>
                {runtimeStatus.state === 'error' && enabled && onRetryRuntime && (
                  <button type="button" className="secondary-button" onClick={onRetryRuntime}>
                    Retry activation
                  </button>
                )}
              </div>
              <p className="extension-modal__muted">
                {runtimeStatus.message ??
                  'Runs extension JS with the OfflineMesh VS Code API shim (CJS + ESM, commands, completion and formatting providers, configuration, workspace.fs, child_process).'}
              </p>
              <p className="extension-modal__muted">
                Browser-host limits: native Node modules, language-server binaries and webviews are not
                executed; such code fails gracefully with an error above.
              </p>
            </section>
          )}

          {installedThemes.length > 0 && (
            <section className="extension-modal__section">
              <h4>Installed themes</h4>
              <div className="extension-card__themes">
                {installedThemes.map((theme) => (
                  <button
                    key={theme.id}
                    type="button"
                    className={`secondary-button ${activeThemeId === theme.id ? 'is-active' : ''}`}
                    disabled={!enabled}
                    onClick={() => onThemeChange?.(theme.id, theme.name)}
                  >
                    {activeThemeId === theme.id ? `✓ ${theme.name}` : `Apply theme: ${theme.name}`}
                  </button>
                ))}
              </div>
              <p className="extension-modal__muted">
                Imported VS Code themes map workbench + syntax colors; some UI colors keep the base
                palette.
              </p>
            </section>
          )}

          {(details?.description || ext.description) && (
            <section className="extension-modal__section">
              <h4>Description</h4>
              <p className="extension-modal__desc">{details?.description || ext.description}</p>
            </section>
          )}

          {screenshotsLoading && <LoadingSkeleton count={1} />}
          {screenshots.length > 0 && (
            <section className="extension-modal__section">
              <h4>Screenshots &amp; previews</h4>
              <div className="extension-modal__screenshots">
                {screenshots.map((url) => (
                  <a key={url} href={url} target="_blank" rel="noreferrer noopener">
                    <img
                      src={url}
                      alt=""
                      loading="lazy"
                      onError={(event) => {
                        const parent = event.currentTarget.closest('a');
                        if (parent) parent.remove();
                      }}
                    />
                  </a>
                ))}
              </div>
              <p className="extension-modal__muted">
                Images discovered from the extension README published on Open VSX.
              </p>
            </section>
          )}

          <section className="extension-modal__section">
            <h4>Changelog</h4>
            {changelogState === 'loading' && <p className="extension-modal__muted">Loading changelog…</p>}
            {changelogState === 'ready' && changelog.trim() && (
              <pre className="extension-modal__changelog">{changelog.slice(0, 12000)}</pre>
            )}
            {changelogState === 'ready' && !changelog.trim() && (
              <p className="extension-modal__muted">Changelog file is empty.</p>
            )}
            {changelogState === 'error' && (
              <p className="extension-modal__muted">Could not load the changelog from Open VSX.</p>
            )}
            {changelogState === 'idle' && !loading && (
              <p className="extension-modal__muted">No changelog published on Open VSX.</p>
            )}
          </section>

          {detailError && <p className="extension-modal__muted extension-modal__muted--warn">{detailError}</p>}
          {loading && <p className="extension-modal__muted">Loading extra metadata from Open VSX…</p>}

          <section className="extension-modal__section">
            <h4>Marketplace metadata</h4>
            <dl className="extension-modal__meta">
              <div>
                <dt>Downloads</dt>
                <dd>↓ {formatDownloadCount(details?.downloads ?? ext.downloads)}</dd>
              </div>
              <div>
                <dt>Rating</dt>
                <dd>
                  {(details?.rating ?? ext.rating) > 0
                    ? `★ ${(details?.rating ?? ext.rating).toFixed(1)}${
                        (details?.reviewCount ?? ext.reviewCount) > 0
                          ? ` (${details?.reviewCount ?? ext.reviewCount})`
                          : ''
                      }`
                    : 'No ratings yet'}
                </dd>
              </div>
              <div>
                <dt>Publisher</dt>
                <dd>{details?.publisher ?? ext.namespace}</dd>
              </div>
              <div>
                <dt>Latest version</dt>
                <dd>{displayVersion}</dd>
              </div>
              <div>
                <dt>Published</dt>
                <dd>{published ?? '—'}</dd>
              </div>
              <div>
                <dt>License</dt>
                <dd>{details?.license ?? '—'}</dd>
              </div>
              <div>
                <dt>Categories</dt>
                <dd>{ext.categories.length > 0 ? ext.categories.join(', ') : '—'}</dd>
              </div>
              {details?.engines?.vscode && (
                <div>
                  <dt>VS Code engine</dt>
                  <dd>{details.engines.vscode}</dd>
                </div>
              )}
              {details?.extensionDependencies && details.extensionDependencies.length > 0 && (
                <div>
                  <dt>Dependencies</dt>
                  <dd>{details.extensionDependencies.join(', ')}</dd>
                </div>
              )}
              {details?.repositoryUrl && (
                <div>
                  <dt>Repository</dt>
                  <dd>
                    <a href={details.repositoryUrl} target="_blank" rel="noreferrer noopener">
                      {details.repositoryUrl.replace(/^https?:\/\//, '').slice(0, 42)}
                    </a>
                  </dd>
                </div>
              )}
              {installedRecord && (
                <div>
                  <dt>Installed size</dt>
                  <dd>
                    {Math.max(1, Math.round(installedRecord.sizeBytes / 1024))} KB ·{' '}
                    {installedRecord.source === 'local' ? 'local VSIX' : 'Open VSX'}
                  </dd>
                </div>
              )}
            </dl>
            {details && details.allVersions.length > 1 && (
              <p className="extension-modal__muted">
                {details.allVersions.length} versions published on Open VSX. OfflineMesh installs the
                latest version.
              </p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

export const ExtensionMarketplace: React.FC<ExtensionMarketplaceProps> = ({
  onLog,
  activeThemeId,
  onThemeChange,
}) => {
  const [tab, setTab] = useState<MainTab>('discover');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [offlineCategory, setOfflineCategory] =
    useState<(typeof OFFLINE_CATEGORIES)[number]>('All');
  const [remoteCategory, setRemoteCategory] =
    useState<(typeof OPEN_VSX_CATEGORIES)[number]>('All');
  const [capFilter, setCapFilter] = useState<CapFilter>('all');
  const [sortBy, setSortBy] = useState<OpenVsxSort>('downloadCount');
  const [filtersOpen, setFiltersOpen] = useState(true);
  const [installed, setInstalled] = useState<string[]>(() => getInstalledExtensionIds());
  const [remoteInstalled, setRemoteInstalled] = useState<InstalledRemoteExtension[]>(() =>
    getInstalledRemoteExtensions(),
  );
  const [disabledIds, setDisabledIds] = useState<string[]>(() => getDisabledExtensionIds());

  const [discover, setDiscover] = useState<DiscoverSections | null>(null);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [discoverError, setDiscoverError] = useState('');
  const [remote, setRemote] = useState<RemoteExtension[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [progress, setProgress] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [detailExt, setDetailExt] = useState<RemoteExtension | null>(null);
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null);
  const [hostRevision, setHostRevision] = useState(0);
  const [updates, setUpdates] = useState<Record<string, string>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);

  const showNotice = useCallback((kind: 'ok' | 'error', message: string): void => {
    setNotice({ kind, message });
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 6000);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  useEffect(
    () =>
      subscribeExtensions(() => {
        setInstalled(getInstalledExtensionIds());
        setRemoteInstalled(getInstalledRemoteExtensions());
        setDisabledIds(getDisabledExtensionIds());
      }),
    [],
  );

  useEffect(() => subscribeExtensionHost(() => setHostRevision((value) => value + 1)), []);

  const runtimeStatuses = useMemo(() => getAllRuntimeStatuses(), [hostRevision]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 280);
    return () => window.clearTimeout(timer);
  }, [query]);

  // Discover feeds (real Open VSX data: top-rated, popular, recently updated, recommended).
  useEffect(() => {
    if (tab !== 'discover') return;
    const controller = new AbortController();
    let cancelled = false;
    setDiscoverLoading(true);
    setDiscoverError('');
    extensionSearchService
      .fetchDiscoverSections(controller.signal)
      .then((sections) => {
        if (cancelled) return;
        setDiscover(sections);
      })
      .catch((err) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        setDiscoverError(err instanceof Error ? err.message : 'Could not load marketplace. You can still use search or Offline Packs.');
      })
      .finally(() => {
        if (!cancelled) setDiscoverLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [tab, reloadToken]);

  // Search results (loading deps + live search).
  useEffect(() => {
    if (tab !== 'search') return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    setError('');
    void (async () => {
      try {
        const result = await extensionSearchService.search(debouncedQuery, {
          category: remoteCategory === 'All' ? undefined : remoteCategory,
          sortBy,
          size: PAGE_SIZE,
          offset: 0,
          signal: controller.signal,
        });
        if (cancelled) return;
        setRemote(result.extensions);
        setTotal(result.totalSize);
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        setRemote([]);
        setTotal(0);
        setError(err instanceof Error ? err.message : 'Marketplace search failed.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [debouncedQuery, reloadToken, remoteCategory, sortBy, tab]);

  const checkUpdates = useCallback(async (): Promise<void> => {
    const records = getInstalledRemoteExtensions().filter((record) => record.source !== 'local');
    if (records.length === 0) {
      setUpdates({});
      return;
    }
    setCheckingUpdates(true);
    try {
      const entries = await Promise.all(
        records.map(async (record) => {
          const latest = await openVsxClient.fetchLatestVersion(record.namespace, record.name);
          return [record.id, latest] as const;
        }),
      );
      const next: Record<string, string> = {};
      for (const [id, latest] of entries) {
        const record = records.find((item) => item.id === id);
        if (record && latest && isNewerVersion(latest, record.version)) next[id] = latest;
      }
      setUpdates(next);
    } finally {
      setCheckingUpdates(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'installed') void checkUpdates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, remoteInstalled.map((record) => `${record.id}@${record.version}`).join(',')]);

  const filteredOffline = useMemo(() => {
    const q = query.trim().toLowerCase();
    return EXTENSION_CATALOG.filter((ext) => {
      const isOfflineInstalled = installed.includes(ext.id);
      if (tab === 'installed' && !isOfflineInstalled) return false;
      if (tab === 'offline' && offlineCategory !== 'All' && ext.category !== offlineCategory) return false;
      if (!q) return true;
      return (
        ext.name.toLowerCase().includes(q) ||
        ext.description.toLowerCase().includes(q) ||
        ext.publisher.toLowerCase().includes(q) ||
        ext.tags.some((tag) => tag.includes(q))
      );
    });
  }, [installed, offlineCategory, query, tab]);

  const visibleRemote = useMemo(() => {
    const q = debouncedQuery.toLowerCase();
    return remote.filter((ext) => {
      if (capFilter !== 'all') {
        const cap = classifyExtension(
          ext,
          remoteInstalled.find((record) => record.id === ext.id),
          { installedIds: installed },
        );
        if (capFilter === 'usable' && !cap.usable) return false;
        if (capFilter === 'full' && cap.level !== 'full') return false;
        if (capFilter === 'partial' && cap.level !== 'partial') return false;
        if (capFilter === 'snippets' && !cap.snippets) return false;
        if (capFilter === 'themes' && !cap.themes) return false;
        if (capFilter === 'unsupported' && !cap.runtimeNotExecuted) return false;
      }
      if (!q) return true;
      return (
        ext.displayName.toLowerCase().includes(q) ||
        ext.namespace.toLowerCase().includes(q) ||
        ext.name.toLowerCase().includes(q) ||
        ext.id.toLowerCase().includes(q) ||
        ext.description.toLowerCase().includes(q) ||
        ext.categories.some((cat) => cat.toLowerCase().includes(q)) ||
        ext.tags.some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [capFilter, debouncedQuery, installed, remote, remoteInstalled]);

  const handleInstallRemote = async (ext: RemoteExtension): Promise<void> => {
    setInstallingId(ext.id);
    setProgress('Starting install…');
    setActionError('');
    setNotice(null);
    try {
      const record = await installOpenVsxExtension(ext, {
        installDependencies: true,
        onProgress: (p) => setProgress(p.message),
      });
      onLog(
        'Extensions',
        `Installed ${ext.displayName} v${ext.version} from Open VSX — ${record.snippets.length} snippets${
          record.themeCount > 0 ? `, ${record.themeCount} theme(s)` : ''
        }${record.hasRuntime ? ', runtime activating' : ''}`,
      );
      if (record.themeCount > 0) {
        const installedThemes = getExtensionThemes().filter((theme) => theme.extensionId === ext.id);
        const firstTheme = installedThemes[0];
        if (firstTheme && onThemeChange) {
          onThemeChange(firstTheme.id);
          onLog('Themes', `Applied imported theme "${firstTheme.name}" from ${ext.displayName}`);
        }
      }
      const cap = classifyExtension(ext, record);
      showNotice(
        'ok',
        `${ext.displayName} v${ext.version} installed${cap.level === 'full' ? '' : ` (${cap.summary})`}.`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Extension install failed.';
      setActionError(message);
      showNotice('error', `Install failed: ${message}`);
      onLog('Extensions', `Install failed for ${ext.displayName}: ${message}`);
    } finally {
      setInstallingId(null);
      setProgress('');
    }
  };

  const handleUpdateRemote = async (ext: RemoteExtension, current?: InstalledRemoteExtension): Promise<void> => {
    setUpdatingId(ext.id);
    setInstallingId(ext.id);
    setProgress('Checking latest version…');
    setActionError('');
    try {
      const details = await openVsxClient.fetchDetails(ext.namespace, ext.name);
      if (!details.downloadUrl) throw new Error('Latest version has no downloadable VSIX.');
      const wasEnabled = current ? isExtensionEnabled(current.id) : true;
      const target = remoteFromOpenVsxDetails(details);
      const record = await installOpenVsxExtension(target, {
        installDependencies: true,
        onProgress: (p) => setProgress(p.message),
      });
      if (!wasEnabled) setExtensionEnabled(record.id, false);
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[ext.id];
        return next;
      });
      showNotice('ok', `Updated ${ext.displayName} to v${record.version}.`);
      onLog('Extensions', `Updated ${ext.displayName} to v${record.version}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Update failed.';
      setActionError(message);
      showNotice('error', `Update failed: ${message}`);
      onLog('Extensions', `Update failed for ${ext.displayName}: ${message}`);
    } finally {
      setUpdatingId(null);
      setInstallingId(null);
      setProgress('');
    }
  };

  const handleUninstallAny = (ext: RemoteExtension): void => {
    const appliesToActiveTheme = Boolean(activeThemeId && activeThemeId.startsWith(`ext:${ext.id}:`));
    if (remoteInstalled.some((record) => record.id === ext.id)) {
      uninstallOpenVsxExtension(ext.id);
    } else if (EXTENSION_CATALOG.some((item) => item.id === ext.id)) {
      uninstallExtension(ext.id);
    }
    if (appliesToActiveTheme && onThemeChange) onThemeChange('midnight');
    setConfirmUninstallId(null);
    setDetailExt(null);
    setUpdates((prev) => {
      const next = { ...prev };
      delete next[ext.id];
      return next;
    });
    showNotice('ok', `Uninstalled ${ext.displayName}.`);
    onLog('Extensions', `Uninstalled ${ext.displayName} (${ext.id})`);
  };

  const handleUninstallById = (id: string, displayName: string): void => {
    if (remoteInstalled.some((record) => record.id === id)) {
      uninstallOpenVsxExtension(id);
    } else {
      uninstallExtension(id);
    }
    setConfirmUninstallId(null);
    setUpdates((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    showNotice('ok', `Uninstalled ${displayName}.`);
    onLog('Extensions', `Uninstalled ${displayName} (${id})`);
  };

  const handleToggleEnabled = (id: string, displayName: string, enabled: boolean): void => {
    setExtensionEnabled(id, enabled);
    const message = enabled ? `Enabled ${displayName}` : `Disabled ${displayName}`;
    showNotice('ok', `${message}.`);
    onLog('Extensions', message);
  };

  const handleInstallLocalFile = async (file: File): Promise<void> => {
    setActionError('');
    setInstallingId(`local:${file.name}`);
    setProgress(`Reading ${file.name}…`);
    try {
      const buffer = await file.arrayBuffer();
      const record = await installLocalVsix(buffer, file.name);
      onLog(
        'Extensions',
        `Installed local VSIX ${record.displayName} v${record.version} — ${record.snippets.length} snippets${
          record.themeCount > 0 ? `, ${record.themeCount} theme(s)` : ''
        }${record.hasRuntime ? ', runtime host activating' : ''}`,
      );
      if (record.themeCount > 0) {
        const installedThemes = getExtensionThemes().filter((theme) => theme.extensionId === record.id);
        if (installedThemes[0] && onThemeChange) onThemeChange(installedThemes[0].id);
      }
      showNotice('ok', `Installed local VSIX: ${record.displayName} v${record.version}.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Local VSIX install failed.';
      setActionError(message);
      showNotice('error', `VSIX install failed: ${message}`);
      onLog('Extensions', `Local VSIX install failed: ${message}`);
    } finally {
      setInstallingId(null);
      setProgress('');
    }
  };

  const handleLoadMore = async (): Promise<void> => {
    setLoadingMore(true);
    setActionError('');
    try {
      const result = await extensionSearchService.search(debouncedQuery, {
        category: remoteCategory === 'All' ? undefined : remoteCategory,
        sortBy,
        size: PAGE_SIZE,
        offset: remote.length,
      });
      setRemote((previous) => {
        const seen = new Set(previous.map((item) => item.id));
        return [...previous, ...result.extensions.filter((item) => !seen.has(item.id))];
      });
      setTotal(result.totalSize);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not load more extensions.');
    } finally {
      setLoadingMore(false);
    }
  };

  const selectTab = (next: MainTab): void => {
    setTab(next);
    setActionError('');
    setNotice(null);
    if (next === 'discover' || next === 'offline') setQuery('');
    if (next === 'discover') setRemoteCategory('All');
  };

  const handleSearchChange = (value: string): void => {
    setQuery(value);
    if (value.trim() && tab !== 'search' && tab !== 'installed') setTab('search');
  };

  const openCategory = (category: (typeof OPEN_VSX_CATEGORIES)[number]): void => {
    setRemoteCategory(category);
    setTab('search');
    setActionError('');
  };

  const detailInstalledRecord = detailExt
    ? remoteInstalled.find((record) => record.id === detailExt.id)
    : undefined;
  const detailEnabled = detailExt ? (detailInstalledRecord ? isExtensionEnabled(detailExt.id) : false) : false;

  const installedRemoteRecords = remoteInstalled;
  const installedBundled = EXTENSION_CATALOG.filter((ext) => installed.includes(ext.id));
  const totalInstalled = installedRemoteRecords.length + installedBundled.length;
  const visibleInstalledRemote = installedRemoteRecords.filter((record) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      record.displayName.toLowerCase().includes(q) ||
      record.namespace.toLowerCase().includes(q) ||
      record.description.toLowerCase().includes(q) ||
      record.categories.some((cat) => cat.toLowerCase().includes(q))
    );
  });
  const visibleInstalledBundled = filteredOffline.filter(
    (ext) => installed.includes(ext.id) && tab === 'installed',
  );

  return (
    <aside className="explorer navigator-pane extensions-panel" aria-label="Extensions Marketplace">
      <div className="explorer__header">
        <span className="eyebrow">EXTENSIONS MARKETPLACE</span>
        <span className="collab-count" title="Installed extensions">
          {totalInstalled}
        </span>
      </div>

      <div className="segmented marketplace-tabs" role="tablist" aria-label="Marketplace sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'discover'}
          className={tab === 'discover' ? 'is-active' : ''}
          onClick={() => selectTab('discover')}
        >
          Discover
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'search'}
          className={tab === 'search' ? 'is-active' : ''}
          onClick={() => selectTab('search')}
        >
          Search
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'installed'}
          className={tab === 'installed' ? 'is-active' : ''}
          onClick={() => selectTab('installed')}
        >
          Installed {totalInstalled > 0 ? `(${totalInstalled})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'offline'}
          className={tab === 'offline' ? 'is-active' : ''}
          onClick={() => selectTab('offline')}
        >
          Offline
        </button>
      </div>

      <div className="extensions-toolbar">
        <div className="extensions-vsix-row">
          <label
            className="secondary-button extensions-vsix-btn"
            title="Install an extension from a .vsix file on your computer (works offline)"
          >
            {installingId?.startsWith('local:') ? 'Installing VSIX…' : 'Install from VSIX file…'}
            <input
              type="file"
              accept=".vsix"
              className="extensions-vsix-input"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void handleInstallLocalFile(file);
              }}
            />
          </label>
          {tab === 'installed' && (
            <button
              type="button"
              className="secondary-button extensions-check-updates"
              disabled={checkingUpdates}
              onClick={() => void checkUpdates()}
              title="Check Open VSX for newer versions of installed extensions"
            >
              {checkingUpdates ? 'Checking…' : 'Check updates'}
            </button>
          )}
        </div>
        <div className="extensions-search-row">
          <input
            type="text"
            className="text-input text-input--compact"
            placeholder={
              tab === 'installed'
                ? 'Filter installed extensions…'
                : tab === 'offline'
                  ? 'Search bundled offline packs…'
                  : 'Search Open VSX (python, prettier, theme… )'
            }
            value={query}
            aria-label="Search extensions"
            onChange={(event) => handleSearchChange(event.target.value)}
          />
          {tab === 'search' && (
            <button
              type="button"
              className={`secondary-button extensions-filter-toggle ${filtersOpen ? 'is-active' : ''}`}
              onClick={() => setFiltersOpen((open) => !open)}
              aria-expanded={filtersOpen}
              title="Show or hide marketplace filters"
            >
              Filters{(capFilter !== 'all' || remoteCategory !== 'All') ? ' •' : ''}
            </button>
          )}
        </div>

        {tab === 'search' && (
          <div className={`extensions-filters ${filtersOpen ? 'is-open' : ''}`}>
            <div className="extensions-selects">
              <select
                className="text-input text-input--compact"
                aria-label="Extension category"
                value={remoteCategory}
                onChange={(event) =>
                  setRemoteCategory(event.target.value as (typeof OPEN_VSX_CATEGORIES)[number])
                }
              >
                {OPEN_VSX_CATEGORIES.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
              <select
                className="text-input text-input--compact"
                aria-label="Sort extensions"
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value as OpenVsxSort)}
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <select
              className="text-input text-input--compact"
              aria-label="Filter by compatibility"
              value={capFilter}
              onChange={(event) => setCapFilter(event.target.value as CapFilter)}
            >
              {CAP_FILTERS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {tab === 'offline' && (
          <div className="extensions-filters is-open">
            <select
              className="text-input text-input--compact"
              aria-label="Offline pack category"
              value={offlineCategory}
              onChange={(event) =>
                setOfflineCategory(event.target.value as (typeof OFFLINE_CATEGORIES)[number])
              }
            >
              {OFFLINE_CATEGORIES.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {notice && (
        <div
          className={`marketplace-notice ${notice.kind === 'ok' ? 'is-ok' : 'is-error'}`}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          <span>{notice.message}</span>
          <button type="button" className="secondary-button" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {actionError && (
        <div className="marketplace-error" role="alert">
          <span>{actionError}</span>
          <button type="button" className="secondary-button" onClick={() => setActionError('')}>
            Dismiss
          </button>
        </div>
      )}

      {tab === 'discover' && (
        <div className="extensions-list discover-panel">
          <div className="discover-intro">
            <strong>Discover real extensions from Open VSX</strong>
            <small>Live metadata, real ratings and downloads — no placeholder data.</small>
          </div>

          <div className="discover-categories" aria-label="Browse by category">
            {DISCOVER_CATEGORIES.map((category) => (
              <button
                key={category}
                type="button"
                className="discover-category-chip"
                onClick={() => openCategory(category)}
              >
                {category}
              </button>
            ))}
          </div>

          {discoverLoading && !discover && <LoadingSkeleton count={4} />}
          {discoverError && (
            <div className="git-empty">
              <span>{discoverError}</span>
              <div className="git-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    extensionSearchService.invalidateCache();
                    setDiscover(null);
                    setReloadToken((value) => value + 1);
                  }}
                >
                  Retry
                </button>
                <button type="button" className="secondary-button" onClick={() => selectTab('offline')}>
                  Use Offline Pack
                </button>
              </div>
            </div>
          )}
          {discover && (
            <>
              <DiscoverRow
                title="Featured"
                subtitle="Top-rated extensions on Open VSX"
                items={discover.featured}
                installedIds={installed}
                disabledIds={disabledIds}
                installingId={installingId}
                onOpenDetails={setDetailExt}
                onInstall={(ext) => void handleInstallRemote(ext)}
              />
              <DiscoverRow
                title="Popular"
                subtitle="Most downloaded on Open VSX"
                items={discover.popular}
                installedIds={installed}
                disabledIds={disabledIds}
                installingId={installingId}
                onOpenDetails={setDetailExt}
                onInstall={(ext) => void handleInstallRemote(ext)}
              />
              <DiscoverRow
                title="Recently updated"
                subtitle="Fresh releases from Open VSX"
                items={discover.recentlyUpdated}
                installedIds={installed}
                disabledIds={disabledIds}
                installingId={installingId}
                onOpenDetails={setDetailExt}
                onInstall={(ext) => void handleInstallRemote(ext)}
              />
              <DiscoverRow
                title="Recommended"
                subtitle="Snippets, themes and formatters that work in OfflineMesh"
                items={discover.recommended}
                installedIds={installed}
                disabledIds={disabledIds}
                installingId={installingId}
                onOpenDetails={setDetailExt}
                onInstall={(ext) => void handleInstallRemote(ext)}
              />
              {discover.errors.length > 0 && (
                <p className="extension-modal__muted">
                  Some feeds could not refresh: {discover.errors[0]}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'search' && (
        <div className="extensions-list">
          <div className="marketplace-live-meta">
            <span className="marketplace-live-dot" />
            {loading
              ? 'Searching open-vsx.org…'
              : error
                ? 'Open VSX unavailable'
                : `${total.toLocaleString()} extensions on Open VSX`}
          </div>

          {error && (
            <div className="git-empty">
              <span>{error}</span>
              <div className="git-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    extensionSearchService.invalidateCache();
                    setError('');
                    setReloadToken((value) => value + 1);
                  }}
                >
                  Retry
                </button>
                <button type="button" className="secondary-button" onClick={() => selectTab('offline')}>
                  Use Offline Pack
                </button>
              </div>
            </div>
          )}

          {loading && remote.length === 0 && <LoadingSkeleton count={4} />}

          {!loading && !error && visibleRemote.length === 0 && (
            <div className="git-empty">
              No Open VSX extensions match “{query.trim() || 'your filters'}”.
              {capFilter !== 'all' && ' Try switching the compatibility filter to All extensions.'}
            </div>
          )}

          {visibleRemote.map((ext) => {
            const installedRecord = remoteInstalled.find((record) => record.id === ext.id);
            const isInstalled = Boolean(installedRecord);
            return (
              <ExtensionCard
                key={ext.id}
                ext={ext}
                installedRecord={installedRecord}
                enabled={isInstalled ? isExtensionEnabled(ext.id) : false}
                installing={installingId === ext.id}
                progress={progress}
                runtimeStatus={runtimeStatuses[ext.id]}
                activeThemeId={activeThemeId}
                updateVersion={updates[ext.id]}
                updating={updatingId === ext.id}
                confirmingUninstall={confirmUninstallId === ext.id}
                onOpenDetails={() => setDetailExt(ext)}
                onInstall={() => void handleInstallRemote(ext)}
                onUninstall={() => setConfirmUninstallId(ext.id)}
                onConfirmUninstall={() => handleUninstallAny(ext)}
                onCancelUninstall={() => setConfirmUninstallId(null)}
                onRetryRuntime={() => void retryExtensionActivation(ext.id)}
                onThemeChange={(themeId, themeName) => {
                  onThemeChange?.(themeId);
                  onLog('Themes', `Applied imported theme "${themeName}" from ${ext.displayName}`);
                }}
              />
            );
          })}

          {!loading && !error && remote.length < total && visibleRemote.length > 0 && (
            <button
              type="button"
              className="secondary-button marketplace-load-more"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? 'Loading…' : `Load more (${formatDownloadCount(total - remote.length)} left)`}
            </button>
          )}
        </div>
      )}

      {tab === 'installed' && (
        <div className="extensions-list installed-marketplace">
          <div className="marketplace-live-meta">
            <span className="marketplace-live-dot" />
            {totalInstalled} installed · {disabledIds.length} disabled
            {Object.keys(updates).length > 0
              ? ` · ${Object.keys(updates).length} update(s) available`
              : checkingUpdates
                ? ' · checking updates…'
                : ''}
          </div>

          {totalInstalled === 0 && (
            <div className="git-empty">
              No extensions installed yet. Browse Discover or Search to install from Open VSX, or use
              Offline Packs.
            </div>
          )}

          {visibleInstalledRemote.length === 0 && visibleInstalledBundled.length === 0 && totalInstalled > 0 && (
            <div className="git-empty">No installed extensions match “{query.trim()}”.</div>
          )}

          {visibleInstalledRemote.map((record) => {
            const ext = remoteFromInstalled(record);
            const enabled = isExtensionEnabled(record.id);
            const latest = updates[record.id];
            return (
              <ExtensionCard
                key={record.id}
                ext={ext}
                installedRecord={record}
                enabled={enabled}
                installing={installingId === record.id}
                progress={progress}
                runtimeStatus={runtimeStatuses[record.id]}
                activeThemeId={activeThemeId}
                updateVersion={latest}
                updating={updatingId === record.id}
                mode="installed"
                confirmingUninstall={confirmUninstallId === record.id}
                onOpenDetails={() => setDetailExt(ext)}
                onInstall={() => void handleInstallRemote(ext)}
                onUninstall={() => setConfirmUninstallId(record.id)}
                onUpdate={() => void handleUpdateRemote(ext, record)}
                onToggleEnabled={() => handleToggleEnabled(record.id, record.displayName, !enabled)}
                onConfirmUninstall={() => handleUninstallById(record.id, record.displayName)}
                onCancelUninstall={() => setConfirmUninstallId(null)}
                onRetryRuntime={() => void retryExtensionActivation(record.id)}
                onThemeChange={(themeId, themeName) => {
                  onThemeChange?.(themeId);
                  onLog('Themes', `Applied imported theme "${themeName}" from ${record.displayName}`);
                }}
              />
            );
          })}

          {visibleInstalledBundled.map((ext) => {
            const enabled = isExtensionEnabled(ext.id);
            const confirming = confirmUninstallId === ext.id;
            return (
              <article
                key={ext.id}
                className={`extension-card is-installed ${!enabled ? 'is-disabled' : ''}`}
              >
                <div className="extension-card__head">
                  <div className="extension-card__icon" aria-hidden="true">
                    {ext.name.slice(0, 1).toUpperCase()}
                  </div>
                  <div className="extension-card__title">
                    <strong>{ext.name}</strong>
                    <small>
                      {ext.publisher} · v{ext.version} · Offline pack
                    </small>
                  </div>
                  <div className="extension-card__installed-actions">
                    <label className="extension-enable-toggle" title={enabled ? 'Disable extension' : 'Enable extension'}>
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={() => handleToggleEnabled(ext.id, ext.name, !enabled)}
                      />
                      <span>{enabled ? 'Enabled' : 'Disabled'}</span>
                    </label>
                    {confirming ? (
                      <span className="extension-card__confirm">
                        <button
                          type="button"
                          className="danger-button"
                          onClick={() => handleUninstallById(ext.id, ext.name)}
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          className="secondary-button"
                          onClick={() => setConfirmUninstallId(null)}
                        >
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => setConfirmUninstallId(ext.id)}
                      >
                        Uninstall
                      </button>
                    )}
                  </div>
                </div>
                <div className="extension-card__caps">
                  <span className={`cap-badge ${enabled ? 'is-ok' : 'is-warn'}`}>
                    {enabled ? '✓ Enabled' : 'Disabled'}
                  </span>
                  <span className="cap-badge is-ok">
                    ✓ {ext.contributes.snippets?.length ?? 0} snippets
                  </span>
                </div>
                <p className="extension-card__desc">{ext.description}</p>
                <div className="extension-card__meta">
                  <span className="extension-card__chip">{ext.category}</span>
                  {!enabled && <span className="extension-card__chip is-warn">Disabled</span>}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {tab === 'offline' && (
        <div className="extensions-list">
          {filteredOffline.length === 0 && (
            <div className="git-empty">No offline packs match “{query.trim()}”.</div>
          )}
          {filteredOffline.map((ext) => {
            const isInstalled = installed.includes(ext.id);
            const enabled = isExtensionEnabled(ext.id);
            const snippetCount = ext.contributes.snippets?.length ?? 0;
            return (
              <article key={ext.id} className={`extension-card ${isInstalled ? 'is-installed' : ''}`}>
                <div className="extension-card__head">
                  <div className="extension-card__icon" aria-hidden="true">
                    {ext.name.slice(0, 1).toUpperCase()}
                  </div>
                  <div className="extension-card__title">
                    <strong>{ext.name}</strong>
                    <small>
                      {ext.publisher} · v{ext.version}
                    </small>
                  </div>
                  <button
                    type="button"
                    className={isInstalled ? 'secondary-button' : 'primary-button'}
                    onClick={() => {
                      const wasInstalled = installed.includes(ext.id);
                      toggleExtension(ext.id);
                      onLog('Extensions', `${wasInstalled ? 'Uninstalled' : 'Installed'} ${ext.name}`);
                      showNotice('ok', `${wasInstalled ? 'Uninstalled' : 'Installed'} ${ext.name}.`);
                    }}
                  >
                    {isInstalled ? 'Uninstall' : 'Install'}
                  </button>
                </div>
                <div className="extension-card__caps">
                  <span className="cap-badge is-ok">✓ Offline snippets</span>
                  {isInstalled && (
                    <span className={`cap-badge ${enabled ? 'is-ok' : 'is-warn'}`}>
                      {enabled ? 'Enabled' : 'Disabled'}
                    </span>
                  )}
                </div>
                <p className="extension-card__desc">{ext.description}</p>
                <div className="extension-card__meta">
                  <span className="extension-card__chip">{ext.category}</span>
                  {snippetCount > 0 && (
                    <span className="extension-card__chip">{snippetCount} snippets</span>
                  )}
                  <span className="extension-card__stat">★ {ext.rating.toFixed(1)}</span>
                  <span className="extension-card__stat">↓ {ext.downloads}</span>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <div className="collab-hint collab-hint--soft extensions-footnote">
        {tab === 'offline'
          ? 'Bundled snippet packs work offline with no internet. Installed snippets appear instantly in IntelliSense.'
          : 'Live Open VSX marketplace: real search, metadata, ratings, VSIX downloads, compatibility checks, enable/disable, updates and uninstall. Snippets, themes, Prettier and compatible extension JS run in OfflineMesh.'}
      </div>

      {detailExt && (
        <ExtensionDetailModal
          ext={detailExt}
          installedRecord={detailInstalledRecord}
          enabled={detailEnabled}
          latestVersion={detailInstalledRecord ? updates[detailExt.id] : undefined}
          activeThemeId={activeThemeId}
          installedIds={installed}
          onClose={() => setDetailExt(null)}
          onInstall={(ext) => void handleInstallRemote(ext)}
          onUninstall={(ext) => handleUninstallAny(ext)}
          onUpdate={(ext) => void handleUpdateRemote(ext, detailInstalledRecord)}
          onToggleEnabled={() => {
            if (detailInstalledRecord) {
              handleToggleEnabled(
                detailInstalledRecord.id,
                detailInstalledRecord.displayName,
                !isExtensionEnabled(detailInstalledRecord.id),
              );
            }
          }}
          onThemeChange={(themeId, themeName) => {
            onThemeChange?.(themeId);
            onLog('Themes', `Applied imported theme "${themeName}" from ${detailExt.displayName}`);
          }}
          installing={installingId === detailExt.id}
          updating={updatingId === detailExt.id}
          progress={progress}
          runtimeStatus={runtimeStatuses[detailExt.id]}
          onRetryRuntime={() => void retryExtensionActivation(detailExt.id)}
        />
      )}
    </aside>
  );
};
