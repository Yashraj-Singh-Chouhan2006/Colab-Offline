import React, { useEffect, useImperativeHandle, useRef } from 'react';
import * as Y from 'yjs';
import { CollaborativeAwareness, getFileText } from '@offlinemesh/crdt-engine';
import { yCollab, ySyncAnnotation } from 'y-codemirror.next';
import { EditorState } from '@codemirror/state';
import { EditorView, basicSetup } from 'codemirror';
import { getLanguageExtension } from '../languages';
import { toCodeMirrorAwareness } from '../collaboration/awareness-adapter';
import { createSmartAutocomplete } from '../editor/autocomplete';
import { createTypingEffectsExtension } from '../editor/typingEffects';

export interface CursorPosition {
  line: number;
  column: number;
}

export interface CodeEditorHandle {
  jumpToLine: (line: number, column?: number) => void;
  selectAll: () => void;
  selectLine: () => void;
  duplicateLineDown: () => void;
  moveLine: (direction: 'up' | 'down') => void;
  toggleLineComment: (commentPrefix?: string) => void;
  indentSelection: (dir: 'in' | 'out') => void;
  formatDocument: () => void;
  undo: () => void;
  redo: () => void;
  triggerFind: () => void;
  focus: () => void;
}

export interface CodeEditorProps {
  docName: string;
  doc: Y.Doc;
  filePath: string;
  awareness: CollaborativeAwareness;
  typingEffectsEnabled?: boolean;
  fontSize?: number;
  tabSize?: 2 | 4;
  wordWrap?: boolean;
  onActivity?: () => void;
  onCursorChange?: (position: CursorPosition) => void;
}

const offlineMeshEditorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--editor-bg)',
    color: 'var(--editor-text)',
    fontSize: '13.5px',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.65',
    overflow: 'auto',
  },
  '.cm-content': {
    caretColor: 'var(--editor-caret)',
    padding: '12px 0',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--editor-gutter)',
    color: 'var(--editor-gutter-text)',
    border: 'none',
    borderRight: '1px solid var(--border-subtle)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--editor-active-line)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--editor-active-line)',
    color: 'var(--editor-text)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--editor-caret)',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--editor-selection)',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'var(--editor-bracket-match)',
    outline: '1px solid var(--editor-bracket-match)',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--surface-raised)',
    border: '1px solid var(--border-subtle)',
    color: 'var(--text-primary)',
  },
  '.cm-panels': {
    backgroundColor: 'var(--surface)',
    color: 'var(--text-primary)',
  },
});

export const CodeEditor = React.forwardRef<CodeEditorHandle, CodeEditorProps>(({
  docName,
  doc,
  filePath,
  awareness,
  typingEffectsEnabled = true,
  fontSize = 13.5,
  tabSize = 2,
  wordWrap = false,
  onActivity,
  onCursorChange,
}, ref) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const undoManagerRef = useRef<Y.UndoManager | null>(null);
  const onActivityRef = useRef(onActivity);
  const onCursorChangeRef = useRef(onCursorChange);

  useImperativeHandle(ref, () => ({
    jumpToLine: (lineNumber: number, column = 1) => {
      const view = viewRef.current;
      if (!view) return;
      const clampedLine = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
      const lineInfo = view.state.doc.line(clampedLine);
      const pos = Math.min(lineInfo.to, lineInfo.from + Math.max(0, column - 1));
      view.dispatch({
        selection: { anchor: pos },
        scrollIntoView: true,
      });
      view.focus();
    },
    selectAll: () => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        selection: { anchor: 0, head: view.state.doc.length },
      });
      view.focus();
    },
    selectLine: () => {
      const view = viewRef.current;
      if (!view) return;
      const line = view.state.doc.lineAt(view.state.selection.main.head);
      const to = Math.min(view.state.doc.length, line.to + 1);
      view.dispatch({ selection: { anchor: line.from, head: to } });
      view.focus();
    },
    duplicateLineDown: () => {
      const view = viewRef.current;
      if (!view) return;
      const line = view.state.doc.lineAt(view.state.selection.main.head);
      view.dispatch({
        changes: { from: line.to, insert: `\n${line.text}` },
        selection: { anchor: line.to + 1 + (view.state.selection.main.head - line.from) },
      });
      view.focus();
    },
    moveLine: (direction: 'up' | 'down') => {
      const view = viewRef.current;
      if (!view) return;
      const { doc } = view.state;
      const head = view.state.selection.main.head;
      const cur = doc.lineAt(head);
      const offset = head - cur.from;
      if (direction === 'up' && cur.number > 1) {
        const prev = doc.line(cur.number - 1);
        view.dispatch({
          changes: { from: prev.from, to: cur.to, insert: `${cur.text}\n${prev.text}` },
          selection: { anchor: prev.from + offset },
        });
      } else if (direction === 'down' && cur.number < doc.lines) {
        const next = doc.line(cur.number + 1);
        view.dispatch({
          changes: { from: cur.from, to: next.to, insert: `${next.text}\n${cur.text}` },
          selection: { anchor: cur.from + next.text.length + 1 + offset },
        });
      }
      view.focus();
    },
    toggleLineComment: (commentPrefix = '//') => {
      const view = viewRef.current;
      if (!view) return;
      const { doc } = view.state;
      const sel = view.state.selection.main;
      const startLine = doc.lineAt(sel.from).number;
      const endLine = doc.lineAt(sel.to).number;
      const changes: { from: number; to: number; insert: string }[] = [];
      let allCommented = true;
      for (let n = startLine; n <= endLine; n += 1) {
        const line = doc.line(n);
        if (!line.text.trimStart().startsWith(commentPrefix)) {
          allCommented = false;
          break;
        }
      }
      for (let n = startLine; n <= endLine; n += 1) {
        const line = doc.line(n);
        if (allCommented) {
          const idx = line.text.indexOf(commentPrefix);
          const removeLen = line.text[idx + commentPrefix.length] === ' ' ? commentPrefix.length + 1 : commentPrefix.length;
          changes.push({ from: line.from + idx, to: line.from + idx + removeLen, insert: '' });
        } else {
          changes.push({ from: line.from, to: line.from, insert: `${commentPrefix} ` });
        }
      }
      view.dispatch({ changes });
      view.focus();
    },
    indentSelection: (dir: 'in' | 'out') => {
      const view = viewRef.current;
      if (!view) return;
      const { doc } = view.state;
      const sel = view.state.selection.main;
      const startLine = doc.lineAt(sel.from).number;
      const endLine = doc.lineAt(sel.to).number;
      const spaces = ' '.repeat(tabSize);
      const changes: { from: number; to: number; insert: string }[] = [];
      for (let n = startLine; n <= endLine; n += 1) {
        const line = doc.line(n);
        if (dir === 'in') {
          changes.push({ from: line.from, to: line.from, insert: spaces });
        } else {
          const match = /^ {1,4}|\t/.exec(line.text);
          if (match) {
            changes.push({ from: line.from, to: line.from + Math.min(tabSize, match[0].length), insert: '' });
          }
        }
      }
      if (changes.length > 0) view.dispatch({ changes });
      view.focus();
    },
    formatDocument: () => {
      const view = viewRef.current;
      if (!view) return;
      const text = view.state.doc.toString();
      const formatted = text
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/g, ''))
        .join('\n');
      if (formatted !== text) {
        view.dispatch({ changes: { from: 0, to: text.length, insert: formatted } });
      }
      view.focus();
    },
    undo: () => {
      undoManagerRef.current?.undo();
      viewRef.current?.focus();
    },
    redo: () => {
      undoManagerRef.current?.redo();
      viewRef.current?.focus();
    },
    triggerFind: () => {
      const view = viewRef.current;
      if (!view) return;
      view.focus();
      view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    },
    focus: () => {
      viewRef.current?.focus();
    },
  }), [tabSize]);

  useEffect(() => {
    onActivityRef.current = onActivity;
  }, [onActivity]);

  useEffect(() => {
    onCursorChangeRef.current = onCursorChange;
  }, [onCursorChange]);

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [internalSearchOpen, setInternalSearchOpen] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [searchOptions, setSearchOptions] = useState<SearchOptions>(INITIAL_SEARCH);
  const [matchCount, setMatchCount] = useState(0);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [searchError, setSearchError] = useState<string | null>(null);

  const isSearchOpen = externalSearchOpen ?? internalSearchOpen;
  const setSearchOpen = useCallback(
    (open: boolean) => {
      setInternalSearchOpen(open);
      onSearchBarOpenChange?.(open);
    },
    [onSearchBarOpenChange],
  );

  // Bind CodeMirror 6 to Y.Text and awareness through Developer 2's openCollaborativeFile() API
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const yText = getFileText(doc);
    const undoManager = new Y.UndoManager(yText);
    undoManagerRef.current = undoManager;
    const codeMirrorAwareness = toCodeMirrorAwareness(awareness, doc);
    const state = EditorState.create({
      doc: yText.toString(),
      extensions: [
        offlineMeshEditorTheme,
        EditorView.theme({ '&': { fontSize: `${fontSize}px` } }),
        EditorState.tabSize.of(tabSize),
        ...(wordWrap ? [EditorView.lineWrapping] : []),
        basicSetup,
        getLanguageExtension(filePath),
        createSmartAutocomplete(filePath),
        createTypingEffectsExtension(typingEffectsEnabled),
        yCollab(yText, codeMirrorAwareness),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const isRemoteApply = update.transactions.some(
              (transaction) => transaction.annotation(ySyncAnnotation) !== undefined,
            );
            if (!isRemoteApply) {
              onActivityRef.current?.();
            }
          }
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            onCursorChangeRef.current?.({
              line: line.number,
              column: head - line.from + 1,
            });
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: el,
    });
    viewRef.current = view;

    const initialHead = state.selection.main.head;
    const initialLine = state.doc.lineAt(initialHead);
    onCursorChangeRef.current?.({
      line: initialLine.number,
      column: initialHead - initialLine.from + 1,
    });

    return () => {
      viewRef.current = null;
      undoManagerRef.current = null;
      undoManager.destroy();
      view.destroy();
    };
  }, [docName, doc, filePath, awareness, typingEffectsEnabled, fontSize, tabSize, wordWrap]);

  return <div ref={containerRef} className="editor-host" data-doc-name={docName} />;
});
