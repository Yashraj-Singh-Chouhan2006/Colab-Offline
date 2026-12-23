import React, { useEffect, useRef } from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';
import { detectLanguage } from '../languages';

export interface EditorTabsProps {
  files: FileRecord[];
  activeFileId: FileId | null;
  onSelectFile: (fileId: FileId) => void;
  onCloseTab?: (fileId: FileId) => void;
}

export const EditorTabs: React.FC<EditorTabsProps> = ({
  files,
  activeFileId,
  onSelectFile,
  onCloseTab,
}) => {
  const activeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeFileId]);

  return (
    <div className="tabs" role="tablist" aria-label="Open files">
      {files.map((file) => {
        const language = detectLanguage(file.path);
        const active = file.fileId === activeFileId;
        const name = file.path.split('/').pop() ?? file.path;
        return (
          <div
            key={file.fileId}
            ref={active ? activeRef : undefined}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            className={`tab ${active ? 'is-active' : ''}`}
            onClick={() => onSelectFile(file.fileId)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectFile(file.fileId);
              }
            }}
            title={file.path}
          >
            <span
              className="tab__dot"
              style={{ background: language.color }}
              aria-hidden="true"
            />
            <span className="tab__name">{name}</span>
            {onCloseTab && (
              <button
                type="button"
                className="tab__close"
                aria-label={`Close ${name}`}
                title={`Close ${name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(file.fileId);
                }}
              >
                ×
              </button>
            )}
            {active && <span className="tab__active-mark" aria-hidden="true" />}
          </div>
        );
      })}
    </div>
  );
};
