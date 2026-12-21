import React from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';
import { EditorTab } from '../types/ide';
import { getBaseName } from '../utils/fileTree';
import { FileCodeIcon, XIcon } from './Icons';

export interface EditorTabsProps {
  tabs: EditorTab[];
  files: FileRecord[];
  activeFileId: FileId | null;
  onSelectTab: (fileId: FileId) => void;
  onCloseTab: (fileId: FileId) => void;
  onTogglePinTab?: (fileId: FileId) => void;
}

export const EditorTabs: React.FC<EditorTabsProps> = ({
  tabs,
  files,
  activeFileId,
  onSelectTab,
  onCloseTab,
  onTogglePinTab,
}) => {
  if (tabs.length === 0) return null;

  const fileMap = new Map(files.map((f) => [f.fileId, f]));

  return (
    <div className="editor-tabs" role="tablist" aria-label="Open files">
      {tabs.map((tab) => {
        const file = fileMap.get(tab.fileId);
        if (!file) return null;
        const isActive = tab.fileId === activeFileId;
        const label = getBaseName(file.path);

        return (
          <div
            key={tab.fileId}
            className={`editor-tab ${isActive ? 'is-active' : ''} ${tab.isPinned ? 'is-pinned' : ''}`}
            role="tab"
            aria-selected={isActive}
          >
            <button
              type="button"
              className="editor-tab__btn"
              onClick={() => onSelectTab(tab.fileId)}
              onDoubleClick={() => onTogglePinTab?.(tab.fileId)}
              title={`${file.path}${tab.isDirty ? ' (unsaved changes)' : ''}`}
            >
              <FileCodeIcon size={13} className="editor-tab__icon" />
              <span className="editor-tab__label">{label}</span>
              {file.status === 'collision' && (
                <span className="editor-tab__collision" title="Path collision">
                  !
                </span>
              )}
              {tab.isDirty && (
                <span className="editor-tab__dirty" aria-label="Unsaved changes" />
              )}
            </button>
            <button
              type="button"
              className="editor-tab__close"
              onClick={() => onCloseTab(tab.fileId)}
              aria-label={`Close ${label}`}
              title={`Close ${label}`}
            >
              <XIcon size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
