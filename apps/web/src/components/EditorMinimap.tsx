import React, { useMemo } from 'react';

export interface EditorMinimapProps {
  content: string;
  activeLine: number;
  visible: boolean;
  onJumpToLine: (line: number) => void;
}

export const EditorMinimap: React.FC<EditorMinimapProps> = ({
  content,
  activeLine,
  visible,
  onJumpToLine,
}) => {
  const lines = useMemo(() => content.split('\n').slice(0, 260), [content]);

  if (!visible) return null;

  return (
    <aside className="editor-minimap" aria-label="Code Minimap">
      {lines.map((lineText, idx) => {
        const lineNum = idx + 1;
        const trimmed = lineText.trim();
        const widthPct = Math.min(100, Math.max(8, Math.round((trimmed.length / 80) * 100)));
        const isComment = trimmed.startsWith('//') || trimmed.startsWith('#');
        const isActive = lineNum === activeLine;

        return (
          <button
            key={lineNum}
            type="button"
            className={`editor-minimap__line ${isActive ? 'is-active' : ''}`}
            onClick={() => onJumpToLine(lineNum)}
            title={`Line ${lineNum}`}
          >
            <span
              className={`editor-minimap__bar ${isComment ? 'is-comment' : ''}`}
              style={{ width: trimmed.length === 0 ? '0%' : `${widthPct}%` }}
            />
          </button>
        );
      })}
    </aside>
  );
};
