import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileId, FileRecord } from '@offlinemesh/contracts';

export interface CommandItem {
  id: string;
  category: string;
  label: string;
  description?: string;
  shortcut?: string;
  keywords?: string;
  run: () => void;
}

export interface TextSearchHit {
  fileId: FileId;
  filePath: string;
  line: number;
  preview: string;
}

export interface CommandPaletteProps {
  open: boolean;
  initialQuery?: string;
  onClose: () => void;
  commands: CommandItem[];
  files: FileRecord[];
  activeFileContent: string;
  onSelectFile: (fileId: FileId, line?: number) => void;
  onJumpToLine: (line: number) => void;
  onSearchText: (query: string) => TextSearchHit[];
  onQuickCreateFile?: (path: string) => void;
}

function matchesQuery(item: CommandItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = `${item.category} ${item.label} ${item.description ?? ''} ${item.keywords ?? ''}`.toLowerCase();
  return q.split(/\s+/).every((part) => hay.includes(part));
}

function extractSymbols(content: string): { name: string; kind: string; line: number }[] {
  const symbols: { name: string; kind: string; line: number }[] = [];
  const lines = content.split('\n');
  const pattern =
    /^\s*(?:export\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let|def)\s+([A-Za-z_][A-Za-z0-9_]*)/;

  lines.forEach((text, idx) => {
    const match = pattern.exec(text);
    if (match) {
      symbols.push({
        kind: match[1]!,
        name: match[2]!,
        line: idx + 1,
      });
    }
  });
  return symbols;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  initialQuery = '',
  onClose,
  commands,
  files,
  activeFileContent,
  onSelectFile,
  onJumpToLine,
  onSearchText,
  onQuickCreateFile,
}) => {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery(initialQuery);
    setSelectedIndex(0);
    const id = window.setTimeout(() => {
      const input = inputRef.current;
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }, 10);
    return () => window.clearTimeout(id);
  }, [open, initialQuery]);

  const items = useMemo<CommandItem[]>(() => {
    const trimmed = query.trim();

    // Mode 1: Command Palette (`>`)
    if (query.startsWith('>')) {
      const clean = query.slice(1).trim();
      const matched = commands.filter((c) => matchesQuery(c, clean));
      const recentSet = new Set(recentIds);
      return matched.sort((a, b) => {
        const aRecent = recentSet.has(a.id) ? recentIds.indexOf(a.id) : 9999;
        const bRecent = recentSet.has(b.id) ? recentIds.indexOf(b.id) : 9999;
        return aRecent - bRecent;
      });
    }

    // Mode 2: Go to Symbol (`@`)
    if (query.startsWith('@')) {
      const clean = query.slice(1).trim().toLowerCase();
      return extractSymbols(activeFileContent)
        .filter((s) => !clean || s.name.toLowerCase().includes(clean))
        .map((s) => ({
          id: `sym:${s.line}:${s.name}`,
          category: s.kind,
          label: s.name,
          description: `Line ${s.line}`,
          run: () => onJumpToLine(s.line),
        }));
    }

    // Mode 3: Search for Text (`%`)
    if (query.startsWith('%')) {
      const clean = query.slice(1).trim();
      if (!clean) {
        return [
          {
            id: 'hint-search-text',
            category: 'Search',
            label: 'Type text after % to search across all files…',
            run: () => {},
          },
        ];
      }
      return onSearchText(clean).map((hit, idx) => ({
        id: `hit:${hit.fileId}:${hit.line}:${idx}`,
        category: `${hit.filePath}:${hit.line}`,
        label: hit.preview.trim() || '(blank line)',
        run: () => onSelectFile(hit.fileId, hit.line),
      }));
    }

    // Mode 4: Empty Quick Open — show VS Code mode shortcuts + files
    if (!trimmed) {
      const modeHelpers: CommandItem[] = [
        {
          id: 'mode-commands',
          category: 'Mode',
          label: 'Show and Run Commands',
          description: 'Prefix with >',
          shortcut: 'Ctrl+Shift+P',
          run: () => setQuery('>'),
        },
        {
          id: 'mode-symbol',
          category: 'Mode',
          label: 'Go to Symbol in Editor',
          description: 'Prefix with @',
          shortcut: 'Ctrl+Shift+O',
          run: () => setQuery('@'),
        },
        {
          id: 'mode-text',
          category: 'Mode',
          label: 'Search for Text',
          description: 'Prefix with %',
          run: () => setQuery('%'),
        },
      ];
      const fileItems: CommandItem[] = files.map((f) => ({
        id: `open:${f.fileId}`,
        category: 'File',
        label: f.path,
        description: f.languageId,
        run: () => onSelectFile(f.fileId),
      }));
      return [...modeHelpers, ...fileItems];
    }

    // Mode 5: Quick Open search (files + commands + quick file creation)
    const fileItems: CommandItem[] = files
      .filter((f) => f.path.toLowerCase().includes(trimmed.toLowerCase()))
      .map((f) => ({
        id: `open:${f.fileId}`,
        category: 'File',
        label: f.path,
        description: f.languageId,
        run: () => onSelectFile(f.fileId),
      }));

    const cmdItems = commands.filter((c) => matchesQuery(c, trimmed));
    const list = [...fileItems, ...cmdItems];

    if (
      onQuickCreateFile &&
      (trimmed.includes('.') || trimmed.includes('/')) &&
      !trimmed.includes(' ')
    ) {
      list.unshift({
        id: `quick-create:${trimmed}`,
        category: 'Create',
        label: `Create "${trimmed}"`,
        description: 'New file in workspace',
        run: () => onQuickCreateFile(trimmed),
      });
    }
    return list;
  }, [query, commands, recentIds, activeFileContent, files, onJumpToLine, onSearchText, onSelectFile, onQuickCreateFile]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  if (!open) return null;

  const execute = (item: CommandItem | undefined): void => {
    if (!item) return;
    if (item.id.startsWith('mode-')) {
      item.run();
      return;
    }
    setRecentIds((prev) => [item.id, ...prev.filter((id) => id !== item.id)].slice(0, 8));
    onClose();
    item.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((idx) => (items.length === 0 ? 0 : (idx + 1) % items.length));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((idx) =>
        items.length === 0 ? 0 : (idx - 1 + items.length) % items.length,
      );
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      execute(items[selectedIndex]);
    }
  };

  return (
    <div
      className="command-palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick Open & Command Palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="command-palette">
        <div className="command-palette__input-wrap">
          <span className="command-palette__prompt" aria-hidden="true">⌘</span>
          <input
            ref={inputRef}
            type="text"
            className="command-palette__input"
            placeholder="Search files, or type > commands, @ symbols, % text…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <kbd className="command-palette__esc">ESC</kbd>
        </div>

        <div className="command-palette__list" role="listbox">
          {items.length === 0 ? (
            <div className="command-palette__empty">
              No matching results. Type a filename like <code>.env</code> to create it, or{' '}
              <code>&gt;</code> for commands.
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === selectedIndex}
                className={`command-palette__item ${idx === selectedIndex ? 'is-selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => execute(item)}
              >
                <span className="command-palette__badge">{item.category}</span>
                <span className="command-palette__text">
                  <span className="command-palette__label">{item.label}</span>
                  {item.description && (
                    <span className="command-palette__desc">{item.description}</span>
                  )}
                </span>
                {recentIds.includes(item.id) && query.startsWith('>') && (
                  <span className="command-palette__recent">recently used</span>
                )}
                {item.shortcut && (
                  <kbd className="command-palette__shortcut">{item.shortcut}</kbd>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
