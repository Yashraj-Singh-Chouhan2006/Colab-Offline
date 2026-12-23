import { Extension, Prec } from '@codemirror/state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
  keymap,
} from '@codemirror/view';
import { detectLanguage, LanguageId } from '../languages';
import { extractFileSymbols } from './autocomplete';

interface LinePattern {
  prefix: RegExp;
  suffix: string | ((match: RegExpExecArray) => string);
}

const TS_JS_PATTERNS: LinePattern[] = [
  { prefix: /^import\s+R$/, suffix: "eact from 'react';" },
  { prefix: /^import\s+\{\s*$/, suffix: "useState, useEffect } from 'react';" },
  { prefix: /^export\s+default\s+$/, suffix: 'function App() {' },
  { prefix: /^export\s+interface\s+(\w+)$/, suffix: ' {\n  id: string;\n}' },
  { prefix: /^export\s+async\s+function\s+(\w+)$/, suffix: '(): Promise<void> {' },
  { prefix: /^async\s+function\s+(\w+)$/, suffix: '() {' },
  { prefix: /^function\s+(\w+)$/, suffix: '() {' },
  { prefix: /^const\s+\[(\w+),\s*set\w*\]$/, suffix: ' = useState(null);' },
  { prefix: /^useEffect\(\(\)\s*=>\s*\{$/, suffix: '  }, []);' },
  { prefix: /^console\.l$/, suffix: 'og();' },
  { prefix: /^console\.log\($/, suffix: ');' },
  { prefix: /^if\s*\(([^)]+)$/, suffix: ') {' },
  { prefix: /^for\s*\(const\s+(\w+)\s+of\s+$/, suffix: 'items) {' },
  { prefix: /^try\s*\{$/, suffix: ' } catch (error) { console.error(error); }' },
  { prefix: /^return\s+\($/, suffix: '<div></div>);' },
];

const PYTHON_PATTERNS: LinePattern[] = [
  { prefix: /^if\s+__name__/, suffix: ' == "__main__":' },
  { prefix: /^def\s+(\w+)$/, suffix: '():' },
  { prefix: /^async\s+def\s+(\w+)$/, suffix: '():' },
  { prefix: /^class\s+(\w+)$/, suffix: ':' },
  { prefix: /^for\s+(\w+)\s+in\s+$/, suffix: 'range(10):' },
  { prefix: /^with\s+open\($/, suffix: '"file.txt", "r", encoding="utf-8") as f:' },
  { prefix: /^try:$/, suffix: ' pass' },
  { prefix: /^import\s+os$/, suffix: '\nimport sys' },
  { prefix: /^print\($/, suffix: 'f"")' },
];

const GENERIC_PATTERNS: Record<string, LinePattern[]> = {
  c: [
    { prefix: /^#include\s+<s$/, suffix: 'tdio.h>' },
    { prefix: /^int\s+main$/, suffix: '(void) {' },
    { prefix: /^printf\($/, suffix: '"\\n");' },
  ],
  cpp: [
    { prefix: /^#include\s+<i$/, suffix: 'ostream>' },
    { prefix: /^std::c$/, suffix: 'out << "" << std::endl;' },
    { prefix: /^int\s+main$/, suffix: '() {' },
  ],
  java: [
    { prefix: /^public\s+static\s+void\s+m$/, suffix: 'ain(String[] args) {' },
    { prefix: /^System\.out\.p$/, suffix: 'rintln();' },
  ],
  kotlin: [
    { prefix: /^fun\s+m$/, suffix: 'ain() {' },
    { prefix: /^println\($/, suffix: '"");' },
  ],
  dart: [
    { prefix: /^void\s+m$/, suffix: 'ain() => runApp(const MyApp());' },
  ],
  ruby: [
    { prefix: /^def\s+(\w+)$/, suffix: '' },
    { prefix: /^puts\s+$/, suffix: '""' },
  ],
};

function findMatchingDocumentLineSuffix(docText: string, trimmedLine: string, currentLineIndex: number): string | null {
  if (trimmedLine.length < 3) return null;
  const lines = docText.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (i === currentLineIndex) continue;
    const candidate = lines[i]!.trim();
    if (
      candidate.length > trimmedLine.length &&
      candidate.startsWith(trimmedLine) &&
      candidate.length - trimmedLine.length <= 80
    ) {
      return candidate.slice(trimmedLine.length);
    }
  }
  return null;
}

/**
 * Computes an inline ghost-text suggestion for the current cursor line.
 * Returns only the remaining suffix to insert at the cursor, or `null`.
 */
export function computeInlineSuggestion(
  filePath: string,
  docText: string,
  lineText: string,
  columnOffset: number,
  currentLineIndex = -1,
): string | null {
  // Only suggest when cursor is at the end of the line (or only trailing whitespace after it).
  if (lineText.slice(columnOffset).trim().length > 0) return null;

  const beforeCursor = lineText.slice(0, columnOffset);
  const trimmed = beforeCursor.trimStart();
  if (trimmed.length < 2) return null;

  const langId: LanguageId = detectLanguage(filePath).id;
  const patterns: LinePattern[] =
    langId === 'typescript' || langId === 'javascript'
      ? TS_JS_PATTERNS
      : langId === 'python'
        ? PYTHON_PATTERNS
        : GENERIC_PATTERNS[langId] ?? [];

  for (const p of patterns) {
    const match = p.prefix.exec(trimmed);
    if (match) {
      const suffix = typeof p.suffix === 'function' ? p.suffix(match) : p.suffix;
      if (suffix) return suffix;
    }
  }

  // Try matching an earlier/other line in the same file with the same prefix.
  const lineMatch = findMatchingDocumentLineSuffix(docText, trimmed, currentLineIndex);
  if (lineMatch) return lineMatch;

  // Fall back to prefix-matching local symbols, language keywords, and types.
  const tokenMatch = /([A-Za-z_$][A-Za-z0-9_$.]{1,40})$/.exec(beforeCursor);
  if (!tokenMatch) return null;
  const typed = tokenMatch[1]!;
  if (typed.length < 2) return null;

  const lowerTyped = typed.toLowerCase();
  const symbols = extractFileSymbols(filePath, docText);
  const symbolMatch = symbols.find(
    (s) =>
      s.label.length > typed.length &&
      s.label.toLowerCase().startsWith(lowerTyped) &&
      s.label !== typed,
  );
  if (symbolMatch) {
    const remainder = symbolMatch.label.slice(typed.length);
    if (symbolMatch.type === 'function' && !remainder.endsWith(')')) {
      return `${remainder}()`;
    }
    return remainder;
  }

  const lang = detectLanguage(filePath);
  const kwMatch = [...lang.keywords, ...lang.types].find(
    (word) =>
      word.length > typed.length &&
      word.toLowerCase().startsWith(lowerTyped) &&
      word !== typed,
  );
  if (kwMatch) {
    return kwMatch.slice(typed.length);
  }
  return null;
}

class InlineGhostWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  eq(other: InlineGhostWidget): boolean {
    return other.text === this.text;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-inline-ghost';
    span.textContent = this.text.split('\n')[0] ?? this.text;
    span.title = 'Press Tab to accept suggestion';
    return span;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/**
 * Adds Copilot / VS Code-style inline ghost-text line suggestions to CodeMirror 6.
 * Press `Tab` (when autocomplete popup is closed) or `Alt+]` to accept, `Esc` to dismiss.
 */
export function createInlineSuggestExtension(filePath: string, enabled = true): Extension {
  if (!enabled) return [];

  let currentSuggestion: { pos: number; text: string } | null = null;
  let dismissedPos: number | null = null;

  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.selectionSet || update.focusChanged) {
          if (update.docChanged) {
            dismissedPos = null;
          }
          this.decorations = this.build(update.view);
        }
      }

      build(view: EditorView): DecorationSet {
        currentSuggestion = null;
        if (!view.hasFocus) return Decoration.none;

        const sel = view.state.selection.main;
        if (!sel.empty) return Decoration.none;
        if (dismissedPos === sel.head) return Decoration.none;

        const line = view.state.doc.lineAt(sel.head);
        const colOffset = sel.head - line.from;
        const suggestion = computeInlineSuggestion(
          filePath,
          view.state.doc.toString(),
          line.text,
          colOffset,
          line.number - 1,
        );
        if (!suggestion) return Decoration.none;

        currentSuggestion = { pos: sel.head, text: suggestion };
        return Decoration.set([
          Decoration.widget({
            widget: new InlineGhostWidget(suggestion),
            side: 1,
          }).range(sel.head),
        ]);
      }
    },
    { decorations: (v) => v.decorations },
  );

  const acceptSuggestion = (view: EditorView): boolean => {
    if (!currentSuggestion) return false;
    // Let CodeMirror's autocomplete popup handle Tab when it is visible.
    if (view.dom.ownerDocument.querySelector('.cm-tooltip-autocomplete')) {
      return false;
    }
    const { pos, text } = currentSuggestion;
    if (view.state.selection.main.head !== pos) return false;
    currentSuggestion = null;
    view.dispatch({
      changes: { from: pos, to: pos, insert: text },
      selection: { anchor: pos + text.length },
    });
    return true;
  };

  const dismissSuggestion = (view: EditorView): boolean => {
    if (!currentSuggestion) return false;
    dismissedPos = view.state.selection.main.head;
    currentSuggestion = null;
    view.dispatch({ selection: view.state.selection });
    return true;
  };

  return [
    plugin,
    Prec.high(
      keymap.of([
        { key: 'Tab', run: acceptSuggestion },
        { key: 'Alt-]', run: acceptSuggestion },
        { key: 'Escape', run: dismissSuggestion },
      ]),
    ),
  ];
}
