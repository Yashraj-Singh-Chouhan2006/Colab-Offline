import { Extension, RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
} from '@codemirror/view';
import { javascript } from '@codemirror/lang-javascript';

export type SupportedLanguageId =
  | 'javascript'
  | 'typescript'
  | 'python'
  | 'json'
  | 'html'
  | 'css'
  | 'markdown'
  | 'plaintext';

export const SUPPORTED_LANGUAGES: readonly SupportedLanguageId[] = [
  'javascript',
  'typescript',
  'python',
  'json',
  'html',
  'css',
  'markdown',
  'plaintext',
] as const;

const LANGUAGE_LABELS: Record<SupportedLanguageId, string> = {
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  python: 'Python',
  json: 'JSON',
  html: 'HTML',
  css: 'CSS',
  markdown: 'Markdown',
  plaintext: 'Plain Text',
};

export function detectLanguageId(filePath: string): SupportedLanguageId {
  const lower = filePath.toLowerCase();
  const ext = lower.includes('.') ? lower.split('.').pop() : '';

  switch (ext) {
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      return 'typescript';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'py':
    case 'pyi':
      return 'python';
    case 'json':
    case 'jsonc':
      return 'json';
    case 'html':
    case 'htm':
      return 'html';
    case 'css':
    case 'scss':
    case 'less':
      return 'css';
    case 'md':
    case 'mdx':
      return 'markdown';
    default:
      return 'plaintext';
  }
}

export function getLanguageLabel(languageId: string): string {
  return LANGUAGE_LABELS[languageId as SupportedLanguageId] ?? languageId.toUpperCase();
}

interface TokenRule {
  pattern: RegExp;
  className: string;
}

/**
 * Lightweight regex-based CodeMirror 6 ViewPlugin highlighter for languages
 * whose `@codemirror/lang-*` packages are not yet in `pnpm-lock.yaml`.
 * JavaScript & TypeScript use the official `@codemirror/lang-javascript` parser.
 *
 * Integration note (Developer 3):
 * Adding `@codemirror/lang-python`, `@codemirror/lang-json`, `@codemirror/lang-html`,
 * and `@codemirror/lang-css` to `apps/web/package.json` + `pnpm-lock.yaml` lets us
 * swap these helpers to full Lezer grammars without changing any UI component.
 */
function createRegexHighlightPlugin(rules: TokenRule[]): Extension {
  const decorationCache = new Map<string, Decoration>();
  const getMark = (className: string) => {
    let dec = decorationCache.get(className);
    if (!dec) {
      dec = Decoration.mark({ class: className });
      decorationCache.set(className, dec);
    }
    return dec;
  };

  const combinedSource = rules.map((r, i) => `(?<g${i}>${r.pattern.source})`).join('|');

  function buildDecorations(view: EditorView): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    const doc = view.state.doc;

    for (const { from, to } of view.visibleRanges) {
      const text = doc.sliceString(from, to);
      const regex = new RegExp(combinedSource, 'gm');
      let match: RegExpExecArray | null;

      while ((match = regex.exec(text)) !== null) {
        if (match[0].length === 0) {
          regex.lastIndex += 1;
          continue;
        }
        const groups = match.groups;
        if (!groups) continue;

        for (let i = 0; i < rules.length; i++) {
          if (groups[`g${i}`] !== undefined) {
            builder.add(from + match.index, from + match.index + match[0].length, getMark(rules[i].className));
            break;
          }
        }
      }
    }

    return builder.finish();
  }

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildDecorations(update.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}

const PYTHON_RULES: TokenRule[] = [
  { pattern: /#[^\n]*/, className: 'cm-om-comment' },
  { pattern: /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/, className: 'cm-om-string' },
  { pattern: /\b(?:def|class|return|import|from|as|if|elif|else|for|while|break|continue|pass|try|except|finally|with|lambda|yield|async|await|raise|and|or|not|in|is|None|True|False|global|nonlocal)\b/, className: 'cm-om-keyword' },
  { pattern: /@[A-Za-z_]\w*/, className: 'cm-om-decorator' },
  { pattern: /\b\d+(?:\.\d+)?\b/, className: 'cm-om-number' },
];

const JSON_RULES: TokenRule[] = [
  { pattern: /"(?:\\.|[^"\\])*"(?=\s*:)/, className: 'cm-om-property' },
  { pattern: /"(?:\\.|[^"\\])*"/, className: 'cm-om-string' },
  { pattern: /\b(?:true|false|null)\b/, className: 'cm-om-keyword' },
  { pattern: /-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/, className: 'cm-om-number' },
];

const HTML_RULES: TokenRule[] = [
  { pattern: /<!--[\s\S]*?-->/, className: 'cm-om-comment' },
  { pattern: /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/, className: 'cm-om-string' },
  { pattern: /<\/?[A-Za-z][\w-]*/, className: 'cm-om-tag' },
  { pattern: /\b[A-Za-z-]+(?==)/, className: 'cm-om-attr' },
  { pattern: /\/?>/, className: 'cm-om-tag' },
];

const CSS_RULES: TokenRule[] = [
  { pattern: /\/\*[\s\S]*?\*\//, className: 'cm-om-comment' },
  { pattern: /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/, className: 'cm-om-string' },
  { pattern: /@[a-z-]+/, className: 'cm-om-keyword' },
  { pattern: /#[0-9a-fA-F]{3,8}\b/, className: 'cm-om-number' },
  { pattern: /[a-z-]+(?=\s*:)/, className: 'cm-om-property' },
  { pattern: /\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms)?\b/, className: 'cm-om-number' },
];

/**
 * Builds the appropriate CodeMirror 6 language extension for a file.
 */
export function createLanguageExtension(languageId: string, filePath?: string): Extension {
  const resolved = (languageId && languageId !== 'plaintext'
    ? languageId
    : filePath
      ? detectLanguageId(filePath)
      : 'plaintext') as SupportedLanguageId;

  const isJsx = filePath ? /\.[jt]sx$/i.test(filePath) : true;

  switch (resolved) {
    case 'typescript':
      return javascript({ typescript: true, jsx: isJsx });
    case 'javascript':
      return javascript({ typescript: false, jsx: isJsx });
    case 'python':
      return createRegexHighlightPlugin(PYTHON_RULES);
    case 'json':
      return createRegexHighlightPlugin(JSON_RULES);
    case 'html':
      return createRegexHighlightPlugin(HTML_RULES);
    case 'css':
      return createRegexHighlightPlugin(CSS_RULES);
    default:
      return [];
  }
}
