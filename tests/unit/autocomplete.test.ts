import { describe, expect, it } from 'vitest';
import {
  collectCompletionOptions,
  getMemberCompletionOptions,
} from '../../apps/web/src/editor/autocomplete';
import { computeInlineSuggestion } from '../../apps/web/src/editor/inlineSuggest';

const labelsFor = (path: string, doc = '', typed = '') =>
  collectCompletionOptions(path, doc, typed).map((option) => option.label);

describe('VS Code-style smart autocomplete', () => {
  it('suggests Python builtins, local functions with params and snippets', () => {
    const doc = 'def calculate_total(items, tax):\n    return sum(items) * tax\n';
    const options = collectCompletionOptions('main.py', doc, 'cal');
    const local = options.find((option) => option.label === 'calculate_total');
    expect(local).toBeDefined();
    expect(local?.type).toBe('function');
    expect(local?.detail).toContain('items, tax');

    const labels = options.map((option) => option.label);
    expect(labels).toEqual(expect.arrayContaining(['print', 'len', 'enumerate', 'def', 'ifmain', 'sorted']));
    const print = options.find((option) => option.label === 'print');
    expect(print?.type).toBe('function');
    expect(print?.detail).toContain('sep');
  });

  it('suggests JavaScript/TypeScript builtins, local symbols and React snippets', () => {
    const jsLabels = labelsFor('src/index.js', 'function greet(name) { return name; }\nconst answer = 42;\n');
    expect(jsLabels).toEqual(expect.arrayContaining(['console.log', 'JSON.stringify', 'setTimeout', 'greet', 'answer']));

    const tsLabels = labelsFor('src/api.ts', 'export interface User { id: number }\nexport async function fetchUser(id: string) {}\n');
    expect(tsLabels).toEqual(expect.arrayContaining(['fetchUser', 'User', 'useState', 'useEffect', 'fetch', 'Promise.all']));
  });

  it('provides built-in functions for C, C++, Java, Ruby, Dart and Kotlin', () => {
    expect(labelsFor('src/hash.c')).toEqual(expect.arrayContaining(['printf', 'malloc', 'strlen', 'fopen', 'main']));
    expect(labelsFor('src/engine.cpp')).toEqual(expect.arrayContaining(['std::cout', 'std::vector', 'std::sort', 'std::string', 'main']));
    expect(labelsFor('src/Main.java')).toEqual(expect.arrayContaining(['System.out.println', 'ArrayList', 'Arrays.sort', 'Math.max', 'main']));
    expect(labelsFor('src/app.rb')).toEqual(expect.arrayContaining(['puts', 'gets', 'attr_accessor', 'def', 'class']));
    expect(labelsFor('lib/widget.dart')).toEqual(expect.arrayContaining(['StatelessWidget', 'Scaffold', 'setState', 'listview', 'print']));
    expect(labelsFor('src/Main.kt')).toEqual(expect.arrayContaining(['println', 'listOf', 'mutableMapOf', 'dataclass', 'Pair']));
  });

  it('suggests members after a dot for member-capable languages', () => {
    expect(getMemberCompletionOptions('main.py').map((o) => o.label)).toEqual(
      expect.arrayContaining(['append', 'extend', 'items', 'split', 'strip']),
    );
    expect(getMemberCompletionOptions('src/index.js').map((o) => o.label)).toEqual(
      expect.arrayContaining(['map', 'filter', 'push', 'length', 'toUpperCase']),
    );
    expect(getMemberCompletionOptions('src/Main.java').map((o) => o.label)).toEqual(
      expect.arrayContaining(['length', 'charAt', 'add', 'put', 'stream']),
    );
    expect(getMemberCompletionOptions('src/engine.cpp').map((o) => o.label)).toEqual(
      expect.arrayContaining(['push_back', 'size', 'begin', 'substr']),
    );
    expect(getMemberCompletionOptions('src/main.kt').map((o) => o.label)).toEqual(
      expect.arrayContaining(['let', 'also', 'filter', 'joinToString', 'toIntOrNull']),
    );
    expect(getMemberCompletionOptions('src/app.rb').map((o) => o.label)).toEqual(
      expect.arrayContaining(['each', 'map', 'select', 'upcase', 'gsub']),
    );
    expect(getMemberCompletionOptions('lib/widget.dart').map((o) => o.label)).toEqual(
      expect.arrayContaining(['add', 'where', 'toList', 'toUpperCase']),
    );
  });

  it('keeps .env completions focused on environment keys', () => {
    const options = collectCompletionOptions('.env', 'API_PORT=4000\n', '');
    expect(options.map((o) => o.label)).toEqual(
      expect.arrayContaining(['NODE_ENV=development', 'API_PORT=4000', 'DATABASE_URL=postgres://postgres:postgres@localhost:5432/offlinemesh']),
    );
    expect(options.map((o) => o.label)).not.toContain('print');
  });

  it('computes inline ghost-text line suggestions for common patterns and symbols', () => {
    expect(computeInlineSuggestion('main.py', '', 'if __name__', 11)).toBe(' == "__main__":');
    expect(computeInlineSuggestion('src/app.ts', '', 'console.l', 9)).toBe('og();');
    expect(
      computeInlineSuggestion(
        'src/app.ts',
        'const helperResult = computeScore(items);\nconst h',
        'const h',
        7,
        1,
      ),
    ).toBe('elperResult = computeScore(items);');
    // Does not suggest when cursor is in the middle of non-empty text
    expect(computeInlineSuggestion('src/app.ts', '', 'console.l // comment', 9)).toBeNull();
  });
});
