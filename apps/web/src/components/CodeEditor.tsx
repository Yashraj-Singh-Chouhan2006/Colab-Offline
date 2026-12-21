import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FileId, ProjectId, TenantId, UserId } from '@offlinemesh/contracts';
import { yCollab } from 'y-codemirror.next';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, basicSetup } from 'codemirror';
import {
  CollaborativeAwareness,
  CollaborativeFileHandle,
  OpenCollaborativeFileFn,
  createLanguageExtension,
  detectLanguageId,
  offlineMeshEditorTheme,
} from '../adapters';
import { CursorPosition, SearchOptions } from '../types/ide';
import { findSearchMatches, replaceAllMatches } from '../utils/search';
import { SearchReplaceBar } from './SearchReplaceBar';
import { ErrorState, LoadingState } from './StateViews';

export interface CodeEditorProps {
  tenantId: TenantId;
  projectId: ProjectId;
  fileId: FileId;
  filePath: string;
  languageId?: string;
  user: { userId: UserId; name: string; color: string };
  openCollaborativeFile: OpenCollaborativeFileFn;
  onLocalPersisted?: () => void;
  onLocalError?: (error: unknown) => void;
  onDocumentEdited?: (fileId: FileId) => void;
  onCursorChange?: (pos: CursorPosition) => void;
  onAwarenessReady?: (awareness: CollaborativeAwareness | null) => void;
  searchBarOpen?: boolean;
  onSearchBarOpenChange?: (open: boolean) => void;
}

const INITIAL_SEARCH: SearchOptions = {
  query: '',
  replaceWith: '',
  caseSensitive: false,
  useRegex: false,
  wholeWord: false,
};

export const CodeEditor: React.FC<CodeEditorProps> = ({
  tenantId,
  projectId,
  fileId,
  filePath,
  languageId,
  user,
  openCollaborativeFile,
  onLocalPersisted,
  onLocalError,
  onDocumentEdited,
  onCursorChange,
  onAwarenessReady,
  searchBarOpen: externalSearchOpen,
  onSearchBarOpenChange,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartmentRef = useRef<Compartment>(new Compartment());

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

    let disposed = false;
    let view: EditorView | null = null;
    let handle: CollaborativeFileHandle | null = null;

    setIsLoading(true);
    setLoadError(null);

    const mount = async () => {
      try {
        handle = await openCollaborativeFile({
          tenantId,
          projectId,
          fileId,
          user,
          onLocalPersisted,
          onLocalError,
        });

        if (disposed) {
          await handle.destroy();
          return;
        }

        onAwarenessReady?.(handle.awareness);

        const resolvedLang = languageId && languageId !== 'plaintext'
          ? languageId
          : detectLanguageId(filePath);

        const state = EditorState.create({
          doc: handle.yText.toString(),
          extensions: [
            basicSetup,
            offlineMeshEditorTheme,
            languageCompartmentRef.current.of(createLanguageExtension(resolvedLang, filePath)),
            // Verified y-codemirror.next@0.3.6 API: yCollab(ytext, awareness)
            yCollab(handle.yText, handle.awareness),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                onDocumentEdited?.(fileId);
              }
              if (update.selectionSet || update.docChanged) {
                const sel = update.state.selection.main;
                const line = update.state.doc.lineAt(sel.head);
                onCursorChange?.({
                  line: line.number,
                  column: sel.head - line.from + 1,
                  selectionLength: Math.abs(sel.to - sel.from),
                });
              }
            }),
          ],
        });

        view = new EditorView({ state, parent: el });
        viewRef.current = view;
        setIsLoading(false);
      } catch (err) {
        if (disposed) return;
        setLoadError(err instanceof Error ? err.message : 'Failed to open collaborative file.');
        setIsLoading(false);
        onLocalError?.(err);
      }
    };

    void mount();

    return () => {
      disposed = true;
      onAwarenessReady?.(null);
      viewRef.current = null;
      if (view) {
        view.destroy();
      }
      if (handle) {
        void handle.destroy();
      }
    };
  }, [tenantId, projectId, fileId]);

  // Dynamically reconfigure syntax highlighting when filePath/language changes (e.g. rename)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const resolvedLang = languageId && languageId !== 'plaintext'
      ? languageId
      : detectLanguageId(filePath);
    view.dispatch({
      effects: languageCompartmentRef.current.reconfigure(
        createLanguageExtension(resolvedLang, filePath),
      ),
    });
  }, [filePath, languageId]);

  // Keyboard shortcuts for Search & Replace (Ctrl/Cmd+F, Ctrl/Cmd+H)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
      } else if (e.key.toLowerCase() === 'h') {
        e.preventDefault();
        setSearchOpen(true);
        setShowReplace(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setSearchOpen]);

  // Compute search matches
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !isSearchOpen || !searchOptions.query) {
      setMatchCount(0);
      setSearchError(null);
      setActiveMatchIndex(0);
      return;
    }

    const result = findSearchMatches(view.state.doc.toString(), searchOptions);
    setMatchCount(result.matches.length);
    setSearchError(result.error);
    setActiveMatchIndex((prev) => (result.matches.length === 0 ? 0 : Math.min(prev, result.matches.length - 1)));
  }, [searchOptions, isSearchOpen]);

  const jumpToMatch = useCallback(
    (direction: 1 | -1) => {
      const view = viewRef.current;
      if (!view) return;
      const result = findSearchMatches(view.state.doc.toString(), searchOptions);
      if (result.matches.length === 0) return;

      const nextIndex = (activeMatchIndex + direction + result.matches.length) % result.matches.length;
      const match = result.matches[nextIndex];
      setActiveMatchIndex(nextIndex);
      view.dispatch({
        selection: { anchor: match.from, head: match.to },
        scrollIntoView: true,
      });
      view.focus();
    },
    [searchOptions, activeMatchIndex],
  );

  const handleReplaceOne = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    const result = findSearchMatches(view.state.doc.toString(), searchOptions);
    if (result.matches.length === 0) return;

    const target = result.matches[activeMatchIndex] ?? result.matches[0];
    view.dispatch({
      changes: { from: target.from, to: target.to, insert: searchOptions.replaceWith },
      selection: {
        anchor: target.from,
        head: target.from + searchOptions.replaceWith.length,
      },
      scrollIntoView: true,
    });

    const refreshed = findSearchMatches(view.state.doc.toString(), searchOptions);
    setMatchCount(refreshed.matches.length);
    setActiveMatchIndex((prev) =>
      refreshed.matches.length === 0 ? 0 : Math.min(prev, refreshed.matches.length - 1),
    );
  }, [searchOptions, activeMatchIndex]);

  const handleReplaceAll = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    const replaced = replaceAllMatches(current, searchOptions);
    if (replaced.error || replaced.count === 0) return;

    view.dispatch({
      changes: { from: 0, to: current.length, insert: replaced.text },
    });
    setMatchCount(0);
    setActiveMatchIndex(0);
  }, [searchOptions]);

  return (
    <div className="code-editor-wrapper">
      {isSearchOpen && (
        <SearchReplaceBar
          options={searchOptions}
          matchCount={matchCount}
          activeMatchIndex={activeMatchIndex}
          error={searchError}
          showReplace={showReplace}
          onChangeOptions={setSearchOptions}
          onToggleReplace={() => setShowReplace((v) => !v)}
          onFindNext={() => jumpToMatch(1)}
          onFindPrev={() => jumpToMatch(-1)}
          onReplaceOne={handleReplaceOne}
          onReplaceAll={handleReplaceAll}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {isLoading && <LoadingState compact label={`Opening ${filePath}…`} />}
      {loadError && (
        <ErrorState
          title="Unable to open file"
          message={loadError}
          onRetry={() => setLoadError(null)}
        />
      )}

      <div
        ref={containerRef}
        className={`editor-host ${isLoading || loadError ? 'is-hidden' : ''}`}
      />
    </div>
  );
};
