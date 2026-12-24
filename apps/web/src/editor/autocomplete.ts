import { EditorState, Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { detectLanguage } from '../languages';
import { getInstalledExtensionSnippets } from '../extensions/marketplace';
import { getExtensionCompletions } from '../extensions/host';

interface CompletionOption {
  label: string;
  type?: string;
  detail?: string;
  info?: string;
  boost?: number;
  apply?: string | ((view: EditorView, completion: CompletionOption, from: number, to: number) => void);
}

interface CompletionContextLike {
  state: EditorState;
  pos: number;
  explicit: boolean;
  matchBefore(expr: RegExp): { from: number; to: number; text: string } | null;
}

interface SnippetSpec {
  label: string;
  detail: string;
  info: string;
  template: string;
  cursorMarker?: string;
}

function makeSnippetOption(spec: SnippetSpec): CompletionOption {
  const marker = spec.cursorMarker ?? '$0';
  return {
    label: spec.label,
    type: 'snippet',
    detail: spec.detail,
    info: spec.info,
    boost: 2,
    apply: (view, _completion, from, to) => {
      const markerIdx = spec.template.indexOf(marker);
      const cleanText =
        markerIdx >= 0
          ? spec.template.slice(0, markerIdx) + spec.template.slice(markerIdx + marker.length)
          : spec.template;
      const cursorPos = markerIdx >= 0 ? from + markerIdx : from + cleanText.length;
      view.dispatch({
        changes: { from, to, insert: cleanText },
        selection: { anchor: cursorPos },
      });
    },
  };
}

const TS_JS_SNIPPETS: SnippetSpec[] = [
  {
    label: 'log',
    detail: 'console.log(...)',
    info: 'Log output to console',
    template: 'console.log($0);',
  },
  {
    label: 'asyncfn',
    detail: 'async function',
    info: 'Create an async function',
    template: 'async function $0() {\n  \n}',
  },
  {
    label: 'trycatch',
    detail: 'try / catch block',
    info: 'Handle errors with try/catch',
    template: 'try {\n  $0\n} catch (error) {\n  console.error(error);\n}',
  },
  {
    label: 'if',
    detail: 'if statement',
    info: 'Conditional block',
    template: 'if ($0) {\n  \n}',
  },
  {
    label: 'forof',
    detail: 'for...of loop',
    info: 'Iterate over an iterable',
    template: 'for (const item of $0) {\n  \n}',
  },
  {
    label: 'interface',
    detail: 'TS interface',
    info: 'Define a TypeScript interface',
    template: 'export interface $0 {\n  \n}',
  },
  {
    label: 'type',
    detail: 'TS type alias',
    info: 'Define a TypeScript type alias',
    template: 'export type $0 = ',
  },
  {
    label: 'useState',
    detail: 'React useState hook',
    info: 'Declare React state hook',
    template: 'const [$0, setState] = React.useState();',
  },
  {
    label: 'useEffect',
    detail: 'React useEffect hook',
    info: 'Side-effect hook',
    template: 'React.useEffect(() => {\n  $0\n}, []);',
  },
  {
    label: 'rafce',
    detail: 'React component',
    info: 'Exported React functional component',
    template:
      "import React from 'react';\n\nexport const $0: React.FC = () => {\n  return <div></div>;\n};\n",
  },
  {
    label: 'fetchjson',
    detail: 'fetch + JSON',
    info: 'Async fetch helper with response check',
    template:
      'const res = await fetch($0);\nif (!res.ok) throw new Error(`Request failed: ${res.status}`);\nconst data = await res.json();',
  },
];

const PYTHON_SNIPPETS: SnippetSpec[] = [
  {
    label: 'def',
    detail: 'Python function',
    info: 'Define a function',
    template: 'def $0():\n    pass',
  },
  {
    label: 'asyncdef',
    detail: 'Async function',
    info: 'Define an async function',
    template: 'async def $0():\n    pass',
  },
  {
    label: 'class',
    detail: 'Python class',
    info: 'Define a class with __init__',
    template: 'class $0:\n    def __init__(self) -> None:\n        pass',
  },
  {
    label: 'ifmain',
    detail: '__main__ guard',
    info: 'Entrypoint guard',
    template: 'if __name__ == "__main__":\n    $0',
  },
  {
    label: 'tryexcept',
    detail: 'try / except',
    info: 'Exception handling block',
    template: 'try:\n    $0\nexcept Exception as err:\n    print(err)',
  },
];

const ENV_COMPLETIONS: CompletionOption[] = [
  { label: 'NODE_ENV=development', type: 'constant', detail: 'Runtime environment', boost: 3 },
  { label: 'API_PORT=4000', type: 'constant', detail: 'Fastify API port', boost: 3 },
  { label: 'SYNC_PORT=4001', type: 'constant', detail: 'Hocuspocus WebSocket port', boost: 3 },
  { label: 'JWT_SECRET=change-me-in-production', type: 'constant', detail: 'JWT signing secret', boost: 3 },
  { label: 'DATABASE_URL=postgres://postgres:postgres@localhost:5432/offlinemesh', type: 'constant', detail: 'PostgreSQL connection string', boost: 3 },
  { label: 'VITE_API_URL=http://localhost:4000', type: 'constant', detail: 'Frontend API base URL', boost: 3 },
  { label: 'VITE_SYNC_URL=ws://localhost:4001', type: 'constant', detail: 'Frontend WebSocket sync URL', boost: 3 },
  { label: 'ALLOWED_ORIGINS=http://localhost:5173', type: 'constant', detail: 'CORS / WS allowed origins', boost: 2 },
];

function collectDocumentIdentifiers(state: EditorState, exclude: string): CompletionOption[] {
  const text = state.doc.toString();
  const seen = new Set<string>();
  const matches = text.match(/\b[A-Za-z_][A-Za-z0-9_]{1,40}\b/g) ?? [];
  const options: CompletionOption[] = [];

  for (const word of matches) {
    if (word === exclude || seen.has(word)) continue;
    seen.add(word);
    options.push({
      label: word,
      type: 'variable',
      detail: 'in file',
      boost: 0,
    });
    if (options.length >= 80) break;
  }
  return options;
}

export interface WorkspaceSymbolItem {
  label: string;
  type: 'function' | 'class' | 'interface' | 'type' | 'variable';
  filePath: string;
}

export type WorkspaceSymbolProvider = () => WorkspaceSymbolItem[];

/**
 * Extracts declared/exported symbols from a project file for offline cross-file recommendations.
 */
export function extractFileSymbols(filePath: string, content: string): WorkspaceSymbolItem[] {
  const results: WorkspaceSymbolItem[] = [];
  const seen = new Set<string>();
  const add = (label: string, type: WorkspaceSymbolItem['type']) => {
    if (!label || seen.has(label)) return;
    seen.add(label);
    results.push({ label, type, filePath });
  };

  const lang = detectLanguage(filePath);
  if (lang.id === 'python') {
    for (const m of content.matchAll(/^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)) {
      add(m[1], 'function');
    }
    for (const m of content.matchAll(/^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
      add(m[1], 'class');
    }
    return results;
  }

  for (const m of content.matchAll(/\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
    add(m[1], 'function');
  }
  for (const m of content.matchAll(/\b(?:export\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    add(m[1], 'class');
  }
  for (const m of content.matchAll(/\b(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    add(m[1], 'interface');
  }
  for (const m of content.matchAll(/\b(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) {
    add(m[1], 'type');
  }
  for (const m of content.matchAll(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    add(m[1], 'variable');
  }
  return results;
}

/**
 * Provides VS Code-style IntelliSense suggestions (snippets, language keywords,
 * types, .env keys, cross-file workspace symbols, and document identifiers) via
 * CodeMirror's built-in `autocompletion()` extension included in `basicSetup`.
 */
export function createSmartAutocomplete(
  filePath: string,
  getWorkspaceSymbols?: WorkspaceSymbolProvider,
): Extension {
  const normalized = filePath.toLowerCase();
  const isEnvFile = normalized.endsWith('.env') || normalized.includes('.env.');
  const lang = detectLanguage(filePath);

  // Important: the completion source function must keep a stable identity across
  // languageData lookups. Creating a fresh function inside of() makes CodeMirror
  // treat it as a brand-new source on every update (and restart async queries).
  const autocompleteSource = async (context: CompletionContextLike) => {
        const word = context.matchBefore(/[A-Za-z_$][A-Za-z0-9_$.]*/);
        const afterTrigger = !word ? context.matchBefore(/[.(]$/) : null;
        if (!word && !afterTrigger && !context.explicit) return null;

        const from = word ? word.from : context.pos;
        const typed = word ? word.text : '';
        if (!context.explicit && !afterTrigger && typed.length < 1) return null;

        const options: CompletionOption[] = [];
        const seenLabels = new Set<string>();

        const pushUnique = (opt: CompletionOption): void => {
          if (seenLabels.has(opt.label)) return;
          seenLabels.add(opt.label);
          options.push(opt);
        };

        if (isEnvFile) {
          ENV_COMPLETIONS.forEach(pushUnique);
        }

        if (lang.id === 'typescript' || lang.id === 'javascript') {
          TS_JS_SNIPPETS.map(makeSnippetOption).forEach(pushUnique);
        } else if (lang.id === 'python') {
          PYTHON_SNIPPETS.map(makeSnippetOption).forEach(pushUnique);
        }
        for (const extensionSnippet of getInstalledExtensionSnippets(lang.id)) {
          pushUnique({
            ...makeSnippetOption(extensionSnippet),
            info: `${extensionSnippet.info} — ${extensionSnippet.extensionName}`,
            boost: 2.5,
          });
        }

        for (const kw of lang.keywords) {
          pushUnique({ label: kw, type: 'keyword', detail: lang.label, boost: 1 });
        }
        for (const t of lang.types) {
          pushUnique({ label: t, type: 'type', detail: `${lang.label} type`, boost: 1 });
        }
        if (getWorkspaceSymbols) {
          for (const sym of getWorkspaceSymbols()) {
            if (sym.filePath === filePath) continue;
            pushUnique({
              label: sym.label,
              type: sym.type,
              detail: `from ${sym.filePath}`,
              boost: 1.5,
            });
          }
        }
        for (const idOpt of collectDocumentIdentifiers(context.state, typed)) {
          pushUnique(idOpt);
        }

        // Extension host providers (real VS Code extension completion APIs).
        try {
          const line = context.state.doc.lineAt(context.pos);
          const extItems = await getExtensionCompletions({
            text: context.state.doc.toString(),
            path: filePath,
            languageId: lang.id,
            line: line.number - 1,
            character: context.pos - line.from,
          });
          for (const item of extItems) {
            pushUnique({
              label: item.label,
              type: item.type,
              detail: item.detail,
              info: item.documentation ?? item.detail,
              boost: item.boost ?? 3,
              apply: item.insertText,
            });
          }
        } catch {
          // Extension provider failures must never break built-in IntelliSense.
        }

        return {
          from,
          options,
          validFor: /^[A-Za-z0-9_$.]*$/,
        };
      };

  return EditorState.languageData.of(() => [{ autocomplete: autocompleteSource }]);
}
