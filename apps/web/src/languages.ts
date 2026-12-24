import { RangeSetBuilder, Extension } from '@codemirror/state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
} from '@codemirror/view';

export type LanguageId =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'c'
  | 'cpp'
  | 'java'
  | 'ruby'
  | 'dart'
  | 'kotlin'
  | 'go'
  | 'plaintext';

export interface LanguageDefinition {
  id: LanguageId;
  label: string;
  color: string;
  extensions: string[];
  keywords: string[];
  types: string[];
  lineComments: string[];
  blockComments?: [string, string];
  stringQuotes: string[];
  tripleQuotes?: boolean;
  caseInsensitive?: boolean;
}

const COMMON_C_KEYWORDS = [
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break',
  'continue', 'return', 'goto', 'sizeof', 'struct', 'union', 'enum', 'typedef',
  'const', 'static', 'extern', 'volatile', 'inline', 'register', 'auto',
];

const COMMON_C_TYPES = [
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed',
  'unsigned', 'bool', 'size_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'FILE',
];

export const LANGUAGES: LanguageDefinition[] = [
  {
    id: 'typescript',
    label: 'TypeScript',
    color: '#3178c6',
    extensions: ['ts', 'tsx'],
    keywords: [
      'import', 'export', 'from', 'default', 'const', 'let', 'var', 'function',
      'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
      'continue', 'class', 'extends', 'implements', 'interface', 'type', 'enum',
      'new', 'this', 'super', 'async', 'await', 'try', 'catch', 'finally',
      'throw', 'typeof', 'instanceof', 'in', 'of', 'as', 'readonly', 'public',
      'private', 'protected', 'static', 'abstract', 'declare', 'namespace',
      'yield', 'void', 'keyof', 'satisfies',
    ],
    types: [
      'string', 'number', 'boolean', 'any', 'unknown', 'never', 'object',
      'undefined', 'null', 'bigint', 'symbol', 'Array', 'Record', 'Map', 'Set',
      'Promise', 'Partial', 'Readonly',
    ],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'", '`'],
  },
  {
    id: 'javascript',
    label: 'JavaScript',
    color: '#f7df1e',
    extensions: ['js', 'jsx', 'mjs', 'cjs'],
    keywords: [
      'import', 'export', 'from', 'default', 'const', 'let', 'var', 'function',
      'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
      'continue', 'class', 'extends', 'new', 'this', 'super', 'async', 'await',
      'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'in', 'of',
      'delete', 'yield', 'void', 'with', 'debugger',
    ],
    types: [
      'true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'Array', 'Object',
      'String', 'Number', 'Boolean', 'Map', 'Set', 'Promise', 'Date', 'Math', 'JSON',
    ],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'", '`'],
  },
  {
    id: 'python',
    label: 'Python',
    color: '#3776ab',
    extensions: ['py', 'pyw'],
    keywords: [
      'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
      'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global',
      'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass',
      'raise', 'return', 'try', 'while', 'with', 'yield', 'match', 'case',
    ],
    types: [
      'True', 'False', 'None', 'int', 'float', 'str', 'bool', 'list', 'dict',
      'set', 'tuple', 'bytes', 'object', 'self', 'cls', 'Exception', 'print',
      'len', 'range', 'enumerate', 'zip', 'map', 'filter', 'open', 'type',
    ],
    lineComments: ['#'],
    stringQuotes: ['"', "'"],
    tripleQuotes: true,
  },
  {
    id: 'c',
    label: 'C',
    color: '#5c6bc0',
    extensions: ['c', 'h'],
    keywords: [...COMMON_C_KEYWORDS, 'restrict', '_Bool'],
    types: [...COMMON_C_TYPES, 'printf', 'scanf', 'malloc', 'free', 'memcpy', 'memset'],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'"],
  },
  {
    id: 'cpp',
    label: 'C++',
    color: '#00599c',
    extensions: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'],
    keywords: [
      ...COMMON_C_KEYWORDS,
      'class', 'public', 'private', 'protected', 'virtual', 'override', 'final',
      'template', 'typename', 'namespace', 'using', 'new', 'delete', 'this',
      'try', 'catch', 'throw', 'noexcept', 'constexpr', 'nullptr', 'true', 'false',
      'friend', 'operator', 'explicit', 'mutable', 'thread_local', 'co_await',
      'co_return', 'co_yield', 'concept', 'requires',
    ],
    types: [
      ...COMMON_C_TYPES,
      'std', 'string', 'vector', 'map', 'unordered_map', 'set', 'unique_ptr',
      'shared_ptr', 'auto', 'decltype', 'wchar_t', 'char8_t', 'char16_t', 'char32_t',
    ],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'"],
  },
  {
    id: 'java',
    label: 'Java',
    color: '#b07219',
    extensions: ['java'],
    keywords: [
      'abstract', 'assert', 'break', 'case', 'catch', 'class', 'const', 'continue',
      'default', 'do', 'else', 'enum', 'extends', 'final', 'finally', 'for', 'goto',
      'if', 'implements', 'import', 'instanceof', 'interface', 'native', 'new',
      'package', 'private', 'protected', 'public', 'return', 'static', 'strictfp',
      'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient',
      'try', 'volatile', 'while', 'var', 'record', 'sealed', 'permits', 'yield',
    ],
    types: [
      'boolean', 'byte', 'char', 'double', 'float', 'int', 'long', 'short', 'void',
      'String', 'Object', 'List', 'Map', 'Set', 'ArrayList', 'HashMap', 'Integer',
      'Double', 'Boolean', 'System', 'Math', 'Exception', 'RuntimeException',
      'true', 'false', 'null',
    ],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'"],
  },
  {
    id: 'ruby',
    label: 'Ruby',
    color: '#cc342d',
    extensions: ['rb', 'erb', 'rake', 'gemspec'],
    keywords: [
      'BEGIN', 'END', 'alias', 'and', 'begin', 'break', 'case', 'class', 'def',
      'defined?', 'do', 'else', 'elsif', 'end', 'ensure', 'false', 'for', 'if',
      'in', 'module', 'next', 'nil', 'not', 'or', 'redo', 'rescue', 'retry',
      'return', 'self', 'super', 'then', 'true', 'undef', 'unless', 'until',
      'when', 'while', 'yield', 'require', 'require_relative', 'attr_accessor',
      'attr_reader', 'attr_writer',
    ],
    types: [
      'String', 'Integer', 'Float', 'Array', 'Hash', 'Symbol', 'Object', 'Class',
      'Module', 'Proc', 'Lambda', 'puts', 'print', 'p', 'each', 'map', 'select',
    ],
    lineComments: ['#'],
    stringQuotes: ['"', "'"],
  },
  {
    id: 'dart',
    label: 'Flutter / Dart',
    color: '#0175c2',
    extensions: ['dart'],
    keywords: [
      'abstract', 'as', 'assert', 'async', 'await', 'base', 'break', 'case',
      'catch', 'class', 'const', 'continue', 'covariant', 'default', 'deferred',
      'do', 'dynamic', 'else', 'enum', 'export', 'extends', 'extension', 'external',
      'factory', 'false', 'final', 'finally', 'for', 'Function', 'get', 'hide',
      'if', 'implements', 'import', 'in', 'interface', 'is', 'late', 'library',
      'mixin', 'new', 'null', 'on', 'operator', 'part', 'required', 'rethrow',
      'return', 'sealed', 'set', 'show', 'static', 'super', 'switch', 'sync',
      'this', 'throw', 'true', 'try', 'typedef', 'var', 'void', 'when', 'while',
      'with', 'yield',
    ],
    types: [
      'String', 'int', 'double', 'num', 'bool', 'List', 'Map', 'Set', 'Future',
      'Stream', 'Widget', 'BuildContext', 'StatelessWidget', 'StatefulWidget',
      'State', 'Scaffold', 'Text', 'Container', 'Column', 'Row', 'Center',
      'ElevatedButton', 'TextField', 'ThemeData', 'MaterialApp', 'runApp',
    ],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'"],
    tripleQuotes: true,
  },
  {
    id: 'kotlin',
    label: 'Kotlin',
    color: '#7f52ff',
    extensions: ['kt', 'kts'],
    keywords: [
      'as', 'break', 'class', 'continue', 'do', 'else', 'false', 'for', 'fun',
      'if', 'in', 'interface', 'is', 'null', 'object', 'package', 'return',
      'super', 'this', 'throw', 'true', 'try', 'typealias', 'typeof', 'val',
      'var', 'when', 'while', 'by', 'catch', 'constructor', 'delegate', 'dynamic',
      'field', 'file', 'finally', 'get', 'import', 'init', 'param', 'property',
      'receiver', 'set', 'setparam', 'where', 'actual', 'abstract', 'annotation',
      'companion', 'const', 'crossinline', 'data', 'enum', 'expect', 'external',
      'final', 'infix', 'inline', 'inner', 'internal', 'lateinit', 'noinline',
      'open', 'operator', 'out', 'override', 'private', 'protected', 'public',
      'reified', 'sealed', 'suspend', 'tailrec', 'vararg',
    ],
    types: [
      'Int', 'Long', 'Short', 'Byte', 'Float', 'Double', 'Boolean', 'Char', 'String',
      'Unit', 'Any', 'Nothing', 'List', 'MutableList', 'Map', 'MutableMap', 'Set',
      'Array', 'Pair', 'Triple', 'Sequence', 'Flow', 'CoroutineScope', 'launch',
      'async', 'runBlocking',
    ],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'"],
    tripleQuotes: true,
  },
  {
    id: 'go',
    label: 'Go',
    color: '#00add8',
    extensions: ['go'],
    keywords: [
      'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
      'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface',
      'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type',
      'var',
    ],
    types: [
      'bool', 'byte', 'complex64', 'complex128', 'error', 'float32', 'float64',
      'int', 'int8', 'int16', 'int32', 'int64', 'rune', 'string', 'uint',
      'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'any', 'true', 'false',
      'nil', 'append', 'cap', 'close', 'complex', 'copy', 'delete', 'imag',
      'len', 'make', 'new', 'panic', 'print', 'println', 'real', 'recover',
      'fmt', 'Println', 'Printf',
    ],
    lineComments: ['//'],
    blockComments: ['/*', '*/'],
    stringQuotes: ['"', "'", '`'],
  },
  {
    id: 'plaintext',
    label: 'Plain Text',
    color: '#94a3b8',
    extensions: [],
    keywords: [],
    types: [],
    lineComments: [],
    stringQuotes: [],
  },
];

const LANGUAGE_BY_ID = new Map<string, LanguageDefinition>(
  LANGUAGES.map((language) => [language.id, language]),
);

export function getLanguageById(id: string): LanguageDefinition {
  return LANGUAGE_BY_ID.get(id) ?? LANGUAGES[LANGUAGES.length - 1]!;
}

export function detectLanguage(path: string): LanguageDefinition {
  const fileName = path.split('/').pop() ?? path;
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : '';
  return (
    LANGUAGES.find((language) => language.extensions.includes(ext)) ??
    LANGUAGES[LANGUAGES.length - 1]!
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FN_DECLARERS = new Set([
  'def', 'function', 'fn', 'fun', 'func', 'sub', 'proc', 'void',
]);

function isIdentifierStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentifierPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function buildDecorations(view: EditorView, language: LanguageDefinition): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  if (language.id === 'plaintext') return builder.finish();

  const text = view.state.doc.toString();
  const keywordMatcher = language.keywords.length
    ? new RegExp(`^(?:${language.keywords.map(escapeRegExp).join('|')})$`, language.caseInsensitive ? 'i' : '')
    : null;
  const typeMatcher = language.types.length
    ? new RegExp(`^(?:${language.types.map(escapeRegExp).join('|')})$`, language.caseInsensitive ? 'i' : '')
    : null;
  const blockStart = language.blockComments?.[0];
  const blockEnd = language.blockComments?.[1];
  let inBlockComment = false;
  let lastTokenWasFnDeclarer = false;

  const mark = (from: number, to: number, kind: string): void => {
    if (to <= from) return;
    builder.add(from, to, Decoration.mark({ class: `cm-syn-${kind}` }));
  };

  let i = 0;
  while (i < text.length) {
    if (inBlockComment && blockEnd) {
      const end = text.indexOf(blockEnd, i);
      const to = end === -1 ? text.length : end + blockEnd.length;
      mark(i, to, 'comment');
      i = to;
      if (end !== -1) inBlockComment = false;
      continue;
    }

    if (blockStart && blockEnd && text.startsWith(blockStart, i)) {
      const end = text.indexOf(blockEnd, i + blockStart.length);
      const to = end === -1 ? text.length : end + blockEnd.length;
      mark(i, to, 'comment');
      i = to;
      inBlockComment = end === -1;
      continue;
    }

    const lineComment = language.lineComments.find((marker) => text.startsWith(marker, i));
    if (lineComment) {
      const nl = text.indexOf('\n', i);
      const to = nl === -1 ? text.length : nl;
      mark(i, to, 'comment');
      i = to;
      continue;
    }

    const ch = text[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (language.stringQuotes.includes(ch)) {
      // Handle triple-quoted strings (Python, Dart, Kotlin).
      if (language.tripleQuotes && text.startsWith(ch + ch + ch, i)) {
        const delimiter = ch + ch + ch;
        const end = text.indexOf(delimiter, i + 3);
        const to = end === -1 ? text.length : end + 3;
        mark(i, to, 'string');
        i = to;
        lastTokenWasFnDeclarer = false;
        continue;
      }
      let to = i + 1;
      while (to < text.length) {
        const c = text[to]!;
        if (c === '\\') {
          to += 2;
          continue;
        }
        if (c === ch) {
          to += 1;
          break;
        }
        if (c === '\n' && ch !== '`') {
          break;
        }
        to += 1;
      }
      mark(i, Math.min(to, text.length), 'string');
      i = to;
      lastTokenWasFnDeclarer = false;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      let to = i + 1;
      while (to < text.length && /[0-9a-fA-FxXbBoO._]/.test(text[to]!)) {
        to += 1;
      }
      mark(i, to, 'number');
      i = to;
      lastTokenWasFnDeclarer = false;
      continue;
    }

    if (isIdentifierStart(ch)) {
      let to = i + 1;
      while (to < text.length && isIdentifierPart(text[to]!)) {
        to += 1;
      }
      const word = text.slice(i, to);
      const normalized = language.caseInsensitive ? word.toLowerCase() : word;
      const testWord = language.caseInsensitive ? normalized : word;

      if (keywordMatcher?.test(testWord)) {
        mark(i, to, 'keyword');
        lastTokenWasFnDeclarer = FN_DECLARERS.has(normalized);
      } else if (typeMatcher?.test(testWord)) {
        mark(i, to, 'type');
        lastTokenWasFnDeclarer = false;
      } else if (lastTokenWasFnDeclarer) {
        mark(i, to, 'function');
        lastTokenWasFnDeclarer = false;
      } else {
        // Function call or constructor-ish identifiers.
        const nextNonSpace = text.slice(to).match(/^\s*\(/);
        const prevCh = i > 0 ? text[i - 1] : '';
        if (nextNonSpace && prevCh !== '.') {
          mark(i, to, 'function');
        } else if (/^[A-Z]/.test(word) && word.length > 1) {
          mark(i, to, 'type');
        }
        lastTokenWasFnDeclarer = false;
      }
      i = to;
      continue;
    }

    if (/[+\-*/%=<>!&|^~?:]/.test(ch)) {
      let to = i + 1;
      while (to < text.length && /[+\-*/%=<>!&|^~?:]/.test(text[to]!)) {
        to += 1;
      }
      mark(i, to, 'operator');
      i = to;
      lastTokenWasFnDeclarer = false;
      continue;
    }

    if (!/\s/.test(ch)) {
      lastTokenWasFnDeclarer = false;
    }
    i += 1;
  }

  return builder.finish();
}

function createLanguageHighlighter(language: LanguageDefinition): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, language);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildDecorations(update.view, language);
        }
      }
    },
    { decorations: (value) => value.decorations },
  );
  return plugin;
}

export function getLanguageExtension(path: string): Extension {
  const language = detectLanguage(path);
  if (language.id === 'plaintext') return [];
  return createLanguageHighlighter(language);
}

export const README_LANGUAGES = LANGUAGES.filter((language) => language.id !== 'plaintext');
