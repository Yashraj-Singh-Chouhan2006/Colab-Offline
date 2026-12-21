import React, { useEffect, useRef } from 'react';
import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { yCollab } from 'y-codemirror.next';
import { EditorState } from '@codemirror/state';
import { EditorView, basicSetup } from 'codemirror';
import { javascript } from '@codemirror/lang-javascript';

export interface CodeEditorProps {
  docName: string;
  doc: Y.Doc;
  onLocalPersisted?: () => void;
  onLocalError?: (error: unknown) => void;
}

export const CodeEditor: React.FC<CodeEditorProps> = ({
  docName,
  doc,
  onLocalPersisted,
  onLocalError,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let view: EditorView | null = null;
    let persistence: IndexeddbPersistence | null = null;

    try {
      persistence = new IndexeddbPersistence(docName, doc);
      persistence.on('synced', () => {
        onLocalPersisted?.();
      });
    } catch (err) {
      onLocalError?.(err);
    }

    const yText = doc.getText('content');
    const state = EditorState.create({
      doc: yText.toString(),
      extensions: [basicSetup, javascript({ typescript: true }), yCollab(yText, null)],
    });

    view = new EditorView({
      state,
      parent: el,
    });

    return () => {
      view?.destroy();
      void persistence?.destroy();
    };
  }, [docName, doc, onLocalPersisted, onLocalError]);

  return <div ref={containerRef} className="editor-host" />;
};
