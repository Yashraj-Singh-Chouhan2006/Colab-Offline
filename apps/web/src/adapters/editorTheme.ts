import { EditorView } from '@codemirror/view';

/**
 * Dark developer IDE theme for CodeMirror 6, harmonized with OfflineMesh's shell tokens.
 */
export const offlineMeshEditorTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: '#0d1117',
      color: '#e6edf3',
      fontSize: '13.5px',
      fontFamily:
        "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    },
    '.cm-scroller': {
      overflow: 'auto',
      lineHeight: '1.6',
      fontFamily: 'inherit',
    },
    '.cm-content': {
      caretColor: '#60a5fa',
      padding: '12px 0',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#60a5fa',
      borderLeftWidth: '2px',
    },
    '.cm-selectionBackground, ::selection': {
      backgroundColor: 'rgba(59, 130, 246, 0.28) !important',
    },
    '&.cm-focused .cm-selectionBackground': {
      backgroundColor: 'rgba(59, 130, 246, 0.34) !important',
    },
    '.cm-activeLine': {
      backgroundColor: 'rgba(148, 163, 184, 0.06)',
    },
    '.cm-gutters': {
      backgroundColor: '#0d1117',
      color: '#64748b',
      borderRight: '1px solid #1e293b',
      minWidth: '48px',
      paddingRight: '6px',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(148, 163, 184, 0.08)',
      color: '#cbd5e1',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 8px 0 12px',
    },
    '.cm-matchingBracket': {
      backgroundColor: 'rgba(56, 189, 248, 0.22)',
      outline: '1px solid rgba(56, 189, 248, 0.45)',
    },
    '.cm-tooltip': {
      backgroundColor: '#161b22',
      border: '1px solid #30363d',
      color: '#e6edf3',
    },
    '.cm-ySelectionInfo': {
      padding: '2px 6px',
      borderRadius: '4px 4px 4px 0',
      fontSize: '11px',
      fontWeight: '600',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      opacity: '1',
      transition: 'opacity 0.2s ease',
    },
    '.cm-om-comment': { color: '#6e7681', fontStyle: 'italic' },
    '.cm-om-string': { color: '#a5d6ff' },
    '.cm-om-keyword': { color: '#ff7b72', fontWeight: '500' },
    '.cm-om-number': { color: '#79c0ff' },
    '.cm-om-property': { color: '#7ee787' },
    '.cm-om-tag': { color: '#7ee787' },
    '.cm-om-attr': { color: '#d2a8ff' },
    '.cm-om-decorator': { color: '#d2a8ff' },
    '.cm-om-search-match': {
      backgroundColor: 'rgba(234, 179, 8, 0.25)',
      outline: '1px solid rgba(234, 179, 8, 0.5)',
      borderRadius: '2px',
    },
    '.cm-om-search-match-active': {
      backgroundColor: 'rgba(249, 115, 22, 0.45)',
      outline: '1px solid #f97316',
      borderRadius: '2px',
    },
  },
  { dark: true },
);
