import React, { useEffect, useMemo, useState } from 'react';
import {
  EXTENSION_CATALOG,
  getInstalledExtensionIds,
  getInstalledRemoteExtensions,
  isExtensionEnabled,
  subscribeExtensions,
} from '../extensions/marketplace';
import { getAllRuntimeStatuses, subscribeExtensionHost } from '../extensions/host';

export interface InstalledExtensionsSectionProps {
  onOpenExtensions?: () => void;
}

/**
 * Tiny rail of installed extension logos for the left Activity Bar so a newly
 * installed extension's logo appears immediately in the left palette.
 */
export const InstalledExtensionLogos: React.FC<{ onOpenExtensions?: () => void }> = ({
  onOpenExtensions,
}) => {
  const [revision, setRevision] = useState(0);
  useEffect(() => subscribeExtensions(() => setRevision((value) => value + 1)), []);
  const remote = useMemo(() => getInstalledRemoteExtensions(), [revision]);
  if (remote.length === 0) return null;
  return (
    <div className="activity-ext-logos" aria-label="Installed extensions">
      {remote.slice(0, 8).map((record) => (
        <button
          key={record.id}
          type="button"
          className="activity-ext-logo-btn"
          title={`${record.displayName} v${record.version} â€” open Extensions`}
          aria-label={`Open extension ${record.displayName}`}
          onClick={() => onOpenExtensions?.()}
        >
          <span className="activity-ext-logo-fallback">{record.displayName.slice(0, 1).toUpperCase()}</span>
          {record.iconUrl && (
            <img
              src={record.iconUrl}
              alt=""
              loading="lazy"
              onError={(event) => {
                event.currentTarget.style.display = 'none';
              }}
            />
          )}
        </button>
      ))}
    </div>
  );
};

/**
 * Compact installed-extensions list shown in the left sidebar (Explorer) with
 * each extension's real marketplace logo so newly installed extensions are
 * immediately visible in the left panel.
 */
export const InstalledExtensionsSection: React.FC<InstalledExtensionsSectionProps> = ({
  onOpenExtensions,
}) => {
  const [revision, setRevision] = useState(0);
  useEffect(() => subscribeExtensions(() => setRevision((value) => value + 1)), []);
  useEffect(() => subscribeExtensionHost(() => setRevision((value) => value + 1)), []);

  const { remote, bundled } = useMemo(() => {
    const remoteRecords = getInstalledRemoteExtensions();
    const installedIds = getInstalledExtensionIds();
    const remoteIds = new Set(remoteRecords.map((record) => record.id));
    const bundledRecords = EXTENSION_CATALOG.filter(
      (ext) => installedIds.includes(ext.id) && !remoteIds.has(ext.id),
    );
    return { remote: remoteRecords, bundled: bundledRecords };
    // revision triggers refresh from the stores
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);

  const runtimeStatuses = useMemo(() => getAllRuntimeStatuses(), [revision]);
  const total = remote.length + bundled.length;

  return (
    <section className="explorer__installed" aria-label="Installed extensions">
      <div className="explorer__section-title">
        <span>INSTALLED EXTENSIONS</span>
        <span className="explorer__count">{total}</span>
        {onOpenExtensions && (
          <button
            type="button"
            className="explorer__section-action"
            onClick={onOpenExtensions}
            title="Open Extensions Marketplace"
          >
            Manage
          </button>
        )}
      </div>
      {total === 0 ? (
        <div className="explorer__installed-empty">
          No extensions installed yet. Open Extensions to install from Open VSX or a VSIX file.
        </div>
      ) : (
        <ul className="explorer__installed-list">
          {remote.map((record) => {
            const status = runtimeStatuses[record.id];
            const runtimeActive = status?.state === 'active';
            const runtimeError = status?.state === 'error';
            const enabled = isExtensionEnabled(record.id);
            const letter = record.displayName.slice(0, 1).toUpperCase();
            const subtitleParts = [`${record.namespace} · v${record.version}`];
            if (!enabled) subtitleParts.push('disabled');
            if (record.snippets.length > 0) subtitleParts.push(`${record.snippets.length} snippets`);
            if (record.themeCount > 0) subtitleParts.push(`${record.themeCount} theme${record.themeCount > 1 ? 's' : ''}`);
            if (record.hasRuntime) {
              subtitleParts.push(
                runtimeActive ? 'runtime active' : runtimeError ? 'runtime error' : 'runtime idle',
              );
            }
            return (
              <li key={record.id}>
                <button
                  type="button"
                  className={`installed-ext-row ${!enabled ? 'is-disabled' : ''}`}
                  onClick={() => onOpenExtensions?.()}
                  title={`${record.displayName}${record.description ? ` — ${record.description}` : ''}`}
                >
                  <span className="installed-ext-logo">
                    <span className="installed-ext-letter">{letter}</span>
                    {record.iconUrl && (
                      <img
                        src={record.iconUrl}
                        alt=""
                        loading="lazy"
                        onError={(event) => {
                          event.currentTarget.style.display = 'none';
                        }}
                      />
                    )}
                  </span>
                  <span className="installed-ext-meta">
                    <strong>{record.displayName}</strong>
                    <small>{subtitleParts.join(' · ')}</small>
                  </span>
                  <span
                    className={`installed-ext-dot ${
                      !enabled
                        ? 'is-off'
                        : runtimeError
                          ? 'is-err'
                          : record.hasRuntime && !runtimeActive
                            ? 'is-pending'
                            : 'is-ok'
                    }`}
                    title={!enabled ? 'Extension disabled' : runtimeError ? status?.message ?? 'Runtime error' : 'Ready'}
                  />
                </button>
              </li>
            );
          })}
          {bundled.map((ext) => {
            const enabled = isExtensionEnabled(ext.id);
            return (
              <li key={ext.id}>
                <button
                  type="button"
                  className={`installed-ext-row ${!enabled ? 'is-disabled' : ''}`}
                  onClick={() => onOpenExtensions?.()}
                  title={ext.description}
                >
                  <span className="installed-ext-logo">
                    <span className="installed-ext-letter">{ext.name.slice(0, 1).toUpperCase()}</span>
                  </span>
                  <span className="installed-ext-meta">
                    <strong>{ext.name}</strong>
                    <small>
                      {ext.publisher} · v{ext.version}
                      {!enabled ? ' · disabled' : ''}
                      {ext.contributes.snippets?.length
                        ? ` · ${ext.contributes.snippets.length} snippets`
                        : ''}
                    </small>
                  </span>
                  <span
                    className={`installed-ext-dot ${enabled ? 'is-ok' : 'is-off'}`}
                    title={enabled ? 'Offline pack ready' : 'Extension disabled'}
                  />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
