import { EditorState, Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { detectLanguage, LanguageId } from '../languages';

// ---------------------------------------------------------------------------
// VS Code-style IntelliSense data
// ---------------------------------------------------------------------------
// Each language gets:
//   • built-in functions / classes with signatures (type "function"/"class")
//   • snippets that expand with a cursor placeholder
//   • dot-triggered member suggestions (e.g. `myList.` or `str.`)
//   • local symbols parsed from the current document (functions/classes/vars)
//   • language keywords, types, .env keys and word-based fallbacks
// ---------------------------------------------------------------------------

type CompletionType =
  | 'function'
  | 'method'
  | 'class'
  | 'type'
  | 'keyword'
  | 'constant'
  | 'variable'
  | 'property'
  | 'namespace'
  | 'snippet';

interface CompletionOption {
  label: string;
  type?: CompletionType;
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
  type?: CompletionType;
}

interface BuiltinSpec {
  label: string;
  signature: string;
  info?: string;
  kind?: CompletionType;
  call?: boolean;
}

function callApply(name: string): (view: EditorView, completion: CompletionOption, from: number, to: number) => void {
  return (view, _completion, from, to) => {
    view.dispatch({
      changes: { from, to, insert: `${name}()` },
      selection: { anchor: from + name.length + 1 },
    });
  };
}

function makeFunctionOption(name: string, detail: string, info: string, boost = 1): CompletionOption {
  return {
    label: name,
    type: 'function',
    detail,
    info,
    boost,
    apply: callApply(name),
  };
}

function makeSnippetOption(spec: SnippetSpec): CompletionOption {
  const marker = spec.cursorMarker ?? '$0';
  return {
    label: spec.label,
    type: spec.type ?? 'snippet',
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

function makeBuiltinOption(spec: BuiltinSpec): CompletionOption {
  const kind = spec.kind ?? 'function';
  const isCall = spec.call ?? kind === 'function';
  return {
    label: spec.label,
    type: kind,
    detail: spec.signature,
    info: spec.info ?? spec.signature,
    boost: 1,
    apply: isCall ? callApply(spec.label) : undefined,
  };
}

function fn(label: string, signature: string, info?: string): BuiltinSpec {
  return { label, signature, info, kind: 'function', call: true };
}

function builtin(label: string, signature: string, kind: CompletionType, info?: string, call = false): BuiltinSpec {
  return { label, signature, info, kind, call };
}

// --- Built-in functions / classes -----------------------------------------

const JS_BUILTINS: BuiltinSpec[] = [
  fn('console.log', 'console.log(...values): void', 'Print values to the console'),
  fn('console.error', 'console.error(...values): void', 'Print an error to stderr'),
  fn('console.warn', 'console.warn(...values): void', 'Print a warning'),
  fn('console.table', 'console.table(data): void', 'Print tabular data'),
  fn('JSON.stringify', 'JSON.stringify(value, replacer?, space?): string', 'Serialize a value to JSON'),
  fn('JSON.parse', 'JSON.parse(text, reviver?): any', 'Parse a JSON string'),
  fn('Object.keys', 'Object.keys(obj): string[]', 'List own enumerable keys'),
  fn('Object.values', 'Object.values(obj): any[]', 'List own enumerable values'),
  fn('Object.entries', 'Object.entries(obj): [string, any][]', 'List [key, value] pairs'),
  fn('Object.assign', 'Object.assign(target, ...sources): object', 'Copy properties between objects'),
  fn('Object.freeze', 'Object.freeze(obj): object', 'Make an object immutable'),
  fn('Array.isArray', 'Array.isArray(value): boolean', 'Check whether a value is an array'),
  fn('Array.from', 'Array.from(iterable, mapFn?): any[]', 'Create an array from an iterable'),
  fn('Promise.all', 'Promise.all(iterable): Promise<any[]>', 'Wait for every promise'),
  fn('Promise.race', 'Promise.race(iterable): Promise<any>', 'Resolve with the first settled promise'),
  fn('Promise.resolve', 'Promise.resolve(value?): Promise', 'Create a resolved promise'),
  fn('setTimeout', 'setTimeout(callback, ms): number', 'Run a callback after a delay'),
  fn('setInterval', 'setInterval(callback, ms): number', 'Run a callback repeatedly'),
  fn('clearTimeout', 'clearTimeout(id): void', 'Cancel a timeout'),
  fn('clearInterval', 'clearInterval(id): void', 'Cancel an interval'),
  fn('fetch', 'fetch(url, init?): Promise<Response>', 'Make an HTTP request'),
  fn('parseInt', 'parseInt(text, radix?): number', 'Parse an integer'),
  fn('parseFloat', 'parseFloat(text): number', 'Parse a floating point number'),
  fn('encodeURIComponent', 'encodeURIComponent(value): string', 'Percent-encode a URI component'),
  fn('structuredClone', 'structuredClone(value): any', 'Deep clone a value'),
  builtin('Math', 'Math — built-in math object', 'class', 'Math.max, Math.min, Math.random, Math.floor…'),
  fn('Math.max', 'Math.max(...values): number', 'Largest number'),
  fn('Math.min', 'Math.min(...values): number', 'Smallest number'),
  fn('Math.round', 'Math.round(value): number', 'Round to nearest integer'),
  fn('Math.floor', 'Math.floor(value): number', 'Round down'),
  fn('Math.ceil', 'Math.ceil(value): number', 'Round up'),
  fn('Math.random', 'Math.random(): number', 'Random number in [0, 1)'),
  fn('Math.abs', 'Math.abs(value): number', 'Absolute value'),
  builtin('Date', 'Date — date and time', 'class', 'new Date(), Date.now()'),
  fn('Date.now', 'Date.now(): number', 'Current timestamp in ms'),
];

const PYTHON_BUILTINS: BuiltinSpec[] = [
  fn('print', 'print(*objects, sep=" ", end="\\n")', 'Print objects to stdout'),
  fn('len', 'len(obj) -> int', 'Return the number of items in a container'),
  fn('range', 'range(start, stop, step=1) -> range', 'Generate a sequence of numbers'),
  fn('input', 'input(prompt="") -> str', 'Read a line from stdin'),
  fn('open', 'open(file, mode="r", encoding=None) -> TextIOWrapper', 'Open a file'),
  fn('int', 'int(x, base=10) -> int', 'Convert to integer'),
  fn('float', 'float(x) -> float', 'Convert to floating point'),
  fn('str', 'str(object="") -> str', 'Convert to string'),
  fn('bool', 'bool(x) -> bool', 'Convert to boolean'),
  fn('list', 'list(iterable=()) -> list', 'Create a list'),
  fn('dict', 'dict(**kwargs) -> dict', 'Create a dictionary'),
  fn('set', 'set(iterable=()) -> set', 'Create a set'),
  fn('tuple', 'tuple(iterable=()) -> tuple', 'Create a tuple'),
  fn('enumerate', 'enumerate(iterable, start=0) -> enumerate', 'Yield (index, item) pairs'),
  fn('zip', 'zip(*iterables) -> zip', 'Combine iterables element-wise'),
  fn('map', 'map(func, iterable) -> map', 'Apply a function to every item'),
  fn('filter', 'filter(func, iterable) -> filter', 'Keep items where func returns true'),
  fn('sorted', 'sorted(iterable, key=None, reverse=False) -> list', 'Return a sorted list'),
  fn('sum', 'sum(iterable, start=0)', 'Sum items'),
  fn('min', 'min(iterable, *default, key=None)', 'Smallest item'),
  fn('max', 'max(iterable, *default, key=None)', 'Largest item'),
  fn('abs', 'abs(x) -> number', 'Absolute value'),
  fn('round', 'round(number, ndigits=None) -> number', 'Round a number'),
  fn('any', 'any(iterable) -> bool', 'True if any item is truthy'),
  fn('all', 'all(iterable) -> bool', 'True if every item is truthy'),
  fn('isinstance', 'isinstance(obj, classinfo) -> bool', 'Check an object type'),
  fn('type', 'type(obj) -> type', 'Return the type of an object'),
  fn('getattr', 'getattr(obj, name, default=None)', 'Read an attribute dynamically'),
  fn('hasattr', 'hasattr(obj, name) -> bool', 'Check an attribute exists'),
  fn('setattr', 'setattr(obj, name, value) -> None', 'Set an attribute dynamically'),
  fn('reversed', 'reversed(sequence) -> iterator', 'Iterate in reverse'),
  fn('repr', 'repr(obj) -> str', 'Developer-friendly string representation'),
  fn('format', 'format(value, spec="") -> str', 'Format a value'),
  fn('chr', 'chr(i) -> str', 'Unicode character from code point'),
  fn('ord', 'ord(c) -> int', 'Code point of a character'),
  fn('iter', 'iter(obj) -> iterator', 'Return an iterator'),
  fn('next', 'next(iterator, default=None)', 'Next item from an iterator'),
  fn('hex', 'hex(x) -> str', 'Hexadecimal string'),
  fn('bin', 'bin(x) -> str', 'Binary string'),
  fn('pow', 'pow(base, exp, mod=None)', 'Raise to a power'),
  fn('divmod', 'divmod(a, b) -> tuple[int, int]', 'Quotient and remainder'),
  fn('super', 'super() -> proxy', 'Access parent class methods'),
  fn('help', 'help(obj=None)', 'Show interactive help'),
];

const C_BUILTINS: BuiltinSpec[] = [
  fn('printf', 'int printf(const char *format, ...)', 'Formatted output to stdout'),
  fn('scanf', 'int scanf(const char *format, ...)', 'Formatted input from stdin'),
  fn('sprintf', 'int sprintf(char *str, const char *format, ...)', 'Format into a string buffer'),
  fn('snprintf', 'int snprintf(char *str, size_t size, const char *format, ...)', 'Safe formatted output'),
  fn('fprintf', 'int fprintf(FILE *stream, const char *format, ...)', 'Formatted output to a stream'),
  fn('malloc', 'void *malloc(size_t size)', 'Allocate uninitialized memory'),
  fn('calloc', 'void *calloc(size_t count, size_t size)', 'Allocate zero-initialized memory'),
  fn('realloc', 'void *realloc(void *ptr, size_t size)', 'Resize an allocation'),
  fn('free', 'void free(void *ptr)', 'Release heap memory'),
  fn('strlen', 'size_t strlen(const char *s)', 'Length of a string'),
  fn('strcpy', 'char *strcpy(char *dest, const char *src)', 'Copy a string'),
  fn('strncpy', 'char *strncpy(char *dest, const char *src, size_t n)', 'Copy at most n characters'),
  fn('strcmp', 'int strcmp(const char *a, const char *b)', 'Compare two strings'),
  fn('strncmp', 'int strncmp(const char *a, const char *b, size_t n)', 'Compare prefixes'),
  fn('strcat', 'char *strcat(char *dest, const char *src)', 'Append a string'),
  fn('strchr', 'char *strchr(const char *s, int c)', 'Find first occurrence of a character'),
  fn('strstr', 'char *strstr(const char *haystack, const char *needle)', 'Find a substring'),
  fn('memcpy', 'void *memcpy(void *dest, const void *src, size_t n)', 'Copy memory'),
  fn('memmove', 'void *memmove(void *dest, const void *src, size_t n)', 'Copy overlapping memory safely'),
  fn('memset', 'void *memset(void *s, int c, size_t n)', 'Fill memory with a byte'),
  fn('memcmp', 'int memcmp(const void *a, const void *b, size_t n)', 'Compare memory blocks'),
  fn('fopen', 'FILE *fopen(const char *path, const char *mode)', 'Open a file'),
  fn('fclose', 'int fclose(FILE *stream)', 'Close a file'),
  fn('fgets', 'char *fgets(char *s, int size, FILE *stream)', 'Read a line from a stream'),
  fn('fputs', 'int fputs(const char *s, FILE *stream)', 'Write a string to a stream'),
  fn('fread', 'size_t fread(void *ptr, size_t size, size_t count, FILE *stream)', 'Read binary data'),
  fn('fwrite', 'size_t fwrite(const void *ptr, size_t size, size_t count, FILE *stream)', 'Write binary data'),
  fn('qsort', 'void qsort(void *base, size_t nmemb, size_t size, cmp)', 'Sort an array'),
  fn('atoi', 'int atoi(const char *s)', 'Parse an integer'),
  fn('atof', 'double atof(const char *s)', 'Parse a double'),
  fn('exit', 'void exit(int status)', 'Terminate the program'),
  fn('abs', 'int abs(int x)', 'Absolute value'),
  fn('rand', 'int rand(void)', 'Pseudo-random number'),
  fn('srand', 'void srand(unsigned int seed)', 'Seed the RNG'),
  fn('assert', 'void assert(int expression)', 'Abort when expression is false'),
  builtin('sizeof', 'sizeof(type / expression)', 'keyword', 'Size in bytes (operator)'),
];

const CPP_BUILTINS: BuiltinSpec[] = [
  builtin('std::cout', 'std::cout << value', 'variable', 'Standard output stream', false),
  builtin('std::cin', 'std::cin >> variable', 'variable', 'Standard input stream', false),
  builtin('std::cerr', 'std::cerr << value', 'variable', 'Standard error stream', false),
  builtin('std::endl', 'std::endl', 'constant', 'Newline + flush', false),
  builtin('std::string', 'std::string', 'class', 'Growable string'),
  builtin('std::vector', 'std::vector<T>', 'class', 'Dynamic array'),
  builtin('std::map', 'std::map<K, V>', 'class', 'Ordered key/value map'),
  builtin('std::unordered_map', 'std::unordered_map<K, V>', 'class', 'Hash map'),
  builtin('std::set', 'std::set<T>', 'class', 'Ordered unique set'),
  builtin('std::pair', 'std::pair<A, B>', 'class', 'Two-value tuple'),
  fn('std::sort', 'std::sort(first, last)', 'Sort a range in place'),
  fn('std::find', 'std::find(first, last, value)', 'Find a value in a range'),
  fn('std::reverse', 'std::reverse(first, last)', 'Reverse a range'),
  fn('std::max', 'std::max(a, b)', 'Larger of two values'),
  fn('std::min', 'std::min(a, b)', 'Smaller of two values'),
  fn('std::abs', 'std::abs(x)', 'Absolute value'),
  fn('std::to_string', 'std::to_string(value)', 'Convert a number to string'),
  fn('std::stoi', 'std::stoi(str)', 'Parse an integer'),
  fn('std::stod', 'std::stod(str)', 'Parse a double'),
  fn('std::getline', 'std::getline(stream, str)', 'Read a full line'),
  fn('std::move', 'std::move(value)', 'Cast to an rvalue reference'),
  builtin('std::unique_ptr', 'std::unique_ptr<T>', 'class', 'Exclusive-ownership smart pointer'),
  builtin('std::shared_ptr', 'std::shared_ptr<T>', 'class', 'Shared-ownership smart pointer'),
  builtin('size_t', 'size_t', 'type', 'Unsigned size type'),
  builtin('auto', 'auto', 'type', 'Deduced type'),
];

const JAVA_BUILTINS: BuiltinSpec[] = [
  fn('System.out.println', 'System.out.println(value): void', 'Print a line to stdout'),
  fn('System.out.print', 'System.out.print(value): void', 'Print without a newline'),
  fn('System.out.printf', 'System.out.printf(format, args...): PrintStream', 'Formatted output'),
  fn('System.err.println', 'System.err.println(value): void', 'Print a line to stderr'),
  fn('String.valueOf', 'String.valueOf(value): String', 'Convert a value to string'),
  fn('String.format', 'String.format(format, args...): String', 'Format a string'),
  fn('Integer.parseInt', 'Integer.parseInt(s): int', 'Parse a base-10 integer'),
  fn('Integer.valueOf', 'Integer.valueOf(s): Integer', 'Box an integer'),
  fn('Double.parseDouble', 'Double.parseDouble(s): double', 'Parse a double'),
  fn('Math.max', 'Math.max(a, b): number', 'Larger of two values'),
  fn('Math.min', 'Math.min(a, b): number', 'Smaller of two values'),
  fn('Math.abs', 'Math.abs(x): number', 'Absolute value'),
  fn('Math.sqrt', 'Math.sqrt(x): double', 'Square root'),
  fn('Math.pow', 'Math.pow(a, b): double', 'Raise to a power'),
  fn('Math.random', 'Math.random(): double', 'Random number in [0, 1)'),
  fn('Arrays.sort', 'Arrays.sort(array)', 'Sort an array in place'),
  fn('Arrays.toString', 'Arrays.toString(array): String', 'Render an array as text'),
  fn('Arrays.asList', 'Arrays.asList(elements...): List<T>', 'Wrap values in a fixed-size list'),
  fn('Collections.sort', 'Collections.sort(list)', 'Sort a list in place'),
  fn('List.of', 'List.of(elements...): List<T>', 'Immutable list'),
  fn('Map.of', 'Map.of(k1, v1, ...): Map<K, V>', 'Immutable map'),
  fn('Set.of', 'Set.of(elements...): Set<T>', 'Immutable set'),
  builtin('String', 'String — immutable text', 'class', 'String methods: length(), charAt(), split()…'),
  builtin('StringBuilder', 'StringBuilder — mutable text buffer', 'class', 'append(), reverse(), toString()'),
  builtin('ArrayList', 'ArrayList<T> — resizable list', 'class', 'add(), get(), remove(), size()'),
  builtin('HashMap', 'HashMap<K, V> — hash map', 'class', 'put(), get(), containsKey()'),
  builtin('HashSet', 'HashSet<T> — hash set', 'class', 'add(), contains(), remove()'),
  builtin('Scanner', 'Scanner — tokenized input', 'class', 'new Scanner(System.in)'),
  fn('Objects.requireNonNull', 'Objects.requireNonNull(obj): T', 'Throw if a value is null'),
];

const RUBY_BUILTINS: BuiltinSpec[] = [
  fn('puts', 'puts(*objects)', 'Print objects with a trailing newline'),
  fn('print', 'print(*objects)', 'Print without a newline'),
  fn('p', 'p(object)', 'Inspect and print an object'),
  fn('gets', 'gets(sep=$/) -> String', 'Read a line from stdin'),
  fn('require', 'require(name) -> bool', 'Load a library'),
  fn('require_relative', 'require_relative(path) -> bool', 'Load a file relative to this one'),
  fn('raise', 'raise(exception, message)', 'Raise an exception'),
  fn('loop', 'loop { ... }', 'Repeat a block forever'),
  fn('rand', 'rand(max = nil)', 'Random number'),
  fn('sleep', 'sleep(seconds)', 'Pause execution'),
  fn('format', 'format(template, *args) -> String', 'Format a string'),
  fn('attr_accessor', 'attr_accessor(*names)', 'Define getter and setter methods'),
  fn('attr_reader', 'attr_reader(*names)', 'Define getter methods'),
  fn('attr_writer', 'attr_writer(*names)', 'Define setter methods'),
  builtin('Array', 'Array — ordered collection', 'class', 'Array.new, map, select, each'),
  builtin('Hash', 'Hash — key/value map', 'class', 'Hash.new, each, keys, values'),
  builtin('String', 'String — text', 'class', 'upcase, split, gsub, strip'),
  builtin('Integer', 'Integer — whole number', 'class', 'to_s, times, even?'),
  builtin('Float', 'Float — decimal number', 'class', 'round, floor, ceil'),
];

const DART_BUILTINS: BuiltinSpec[] = [
  fn('print', 'print(Object? object)', 'Print a line to the console'),
  fn('debugPrint', 'debugPrint(String? message)', 'Print without truncation'),
  fn('main', 'void main()', 'Application entry point'),
  fn('setState', 'setState(VoidCallback fn)', 'Rebuild a StatefulWidget'),
  fn('initState', 'void initState()', 'State initialization lifecycle hook'),
  fn('dispose', 'void dispose()', 'Cleanup lifecycle hook'),
  builtin('Widget', 'Widget — base UI element', 'class'),
  builtin('StatelessWidget', 'StatelessWidget', 'class', 'Immutable widget'),
  builtin('StatefulWidget', 'StatefulWidget', 'class', 'Widget with mutable state'),
  builtin('State', 'State<T extends StatefulWidget>', 'class', 'Mutable state for a StatefulWidget'),
  builtin('BuildContext', 'BuildContext', 'class', 'Widget location in the tree'),
  builtin('Scaffold', 'Scaffold', 'class', 'Material app layout skeleton'),
  builtin('AppBar', 'AppBar', 'class', 'Top app bar'),
  builtin('Container', 'Container', 'class', 'Box with styling'),
  builtin('Center', 'Center', 'class', 'Center a child'),
  builtin('Column', 'Column', 'class', 'Vertical layout'),
  builtin('Row', 'Row', 'class', 'Horizontal layout'),
  builtin('Expanded', 'Expanded', 'class', 'Fill remaining flex space'),
  builtin('Padding', 'Padding', 'class', 'Add space around a child'),
  builtin('SizedBox', 'SizedBox', 'class', 'Fixed-size box'),
  builtin('Text', 'Text', 'class', 'Text widget'),
  builtin('TextStyle', 'TextStyle', 'class', 'Text styling'),
  builtin('Icon', 'Icon', 'class', 'Material icon'),
  builtin('ElevatedButton', 'ElevatedButton', 'class', 'Raised material button'),
  builtin('TextButton', 'TextButton', 'class', 'Flat text button'),
  builtin('TextField', 'TextField', 'class', 'Text input field'),
  builtin('TextEditingController', 'TextEditingController', 'class', 'Controller for text fields'),
  builtin('ListView', 'ListView', 'class', 'Scrollable list'),
  builtin('Stack', 'Stack', 'class', 'Overlay children'),
  builtin('Card', 'Card', 'class', 'Material card'),
  builtin('Image', 'Image', 'class', 'Image widget'),
  builtin('Navigator', 'Navigator', 'class', 'Screen navigation'),
  builtin('MaterialPageRoute', 'MaterialPageRoute', 'class', 'Material page transition'),
  builtin('Colors', 'Colors', 'class', 'Material color palette'),
  builtin('Icons', 'Icons', 'class', 'Material icon set'),
  builtin('Future', 'Future<T>', 'class', 'Async result'),
  builtin('Stream', 'Stream<T>', 'class', 'Async event sequence'),
  fn('jsonDecode', 'jsonDecode(String source) -> dynamic', 'Parse JSON'),
  fn('jsonEncode', 'jsonEncode(Object? value) -> String', 'Serialize to JSON'),
  builtin('DateTime', 'DateTime', 'class', 'Date and time'),
  builtin('Duration', 'Duration', 'class', 'Time span'),
  builtin('List', 'List<E>', 'class', 'Ordered collection'),
  builtin('Map', 'Map<K, V>', 'class', 'Key/value collection'),
  builtin('Set', 'Set<E>', 'class', 'Unique collection'),
];

const KOTLIN_BUILTINS: BuiltinSpec[] = [
  fn('println', 'println(message: Any?)', 'Print a line to stdout'),
  fn('print', 'print(message: Any?)', 'Print without a newline'),
  fn('readLine', 'readLine(): String?', 'Read a line from stdin'),
  fn('readln', 'readln(): String', 'Read a non-null line from stdin'),
  fn('listOf', 'listOf(vararg elements): List<T>', 'Immutable list'),
  fn('mutableListOf', 'mutableListOf(vararg elements): MutableList<T>', 'Mutable list'),
  fn('mapOf', 'mapOf(vararg pairs): Map<K, V>', 'Immutable map'),
  fn('mutableMapOf', 'mutableMapOf(vararg pairs): MutableMap<K, V>', 'Mutable map'),
  fn('setOf', 'setOf(vararg elements): Set<T>', 'Immutable set'),
  fn('mutableSetOf', 'mutableSetOf(vararg elements): MutableSet<T>', 'Mutable set'),
  fn('arrayOf', 'arrayOf(vararg elements): Array<T>', 'Create an array'),
  fn('emptyList', 'emptyList(): List<T>', 'Empty immutable list'),
  fn('require', 'require(value: Boolean) { message }', 'Throw IllegalArgumentException if false'),
  fn('check', 'check(value: Boolean) { message }', 'Throw IllegalStateException if false'),
  fn('error', 'error(message: Any): Nothing', 'Throw IllegalStateException'),
  fn('TODO', 'TODO(reason: String = "Not yet implemented"): Nothing', 'Mark unimplemented code'),
  fn('maxOf', 'maxOf(a, b): T', 'Maximum of values'),
  fn('minOf', 'minOf(a, b): T', 'Minimum of values'),
  fn('abs', 'abs(x): T', 'Absolute value'),
  fn('sqrt', 'sqrt(x: Double): Double', 'Square root'),
  builtin('Pair', 'Pair<A, B>', 'class', 'Two values (first, second)'),
  builtin('Triple', 'Triple<A, B, C>', 'class', 'Three values'),
  builtin('StringBuilder', 'StringBuilder', 'class', 'Mutable string buffer'),
  builtin('Regex', 'Regex(pattern: String)', 'class', 'Regular expression'),
  builtin('Sequence', 'Sequence<T>', 'class', 'Lazy collection'),
];

// --- Dot-triggered member suggestions --------------------------------------

function member(label: string, signature: string, kind: CompletionType = 'method'): BuiltinSpec {
  return { label, signature, kind, call: kind === 'method' };
}

const JS_MEMBERS: BuiltinSpec[] = [
  member('log', 'log(...values): void'),
  member('error', 'error(...values): void'),
  member('warn', 'warn(...values): void'),
  member('table', 'table(data): void'),
  member('stringify', 'stringify(value, replacer?, space?): string'),
  member('parse', 'parse(text): any'),
  member('length', 'length: number', 'property'),
  member('map', 'map(callback): any[]'),
  member('filter', 'filter(callback): any[]'),
  member('reduce', 'reduce(callback, initialValue)'),
  member('forEach', 'forEach(callback): void'),
  member('find', 'find(callback)'),
  member('findIndex', 'findIndex(callback): number'),
  member('some', 'some(callback): boolean'),
  member('every', 'every(callback): boolean'),
  member('includes', 'includes(value): boolean'),
  member('indexOf', 'indexOf(value): number'),
  member('push', 'push(...items): number'),
  member('pop', 'pop(): any'),
  member('shift', 'shift(): any'),
  member('unshift', 'unshift(...items): number'),
  member('slice', 'slice(start?, end?): any[]'),
  member('splice', 'splice(start, deleteCount?, ...items)'),
  member('join', 'join(separator?): string'),
  member('split', 'split(separator): string[]'),
  member('trim', 'trim(): string'),
  member('toUpperCase', 'toUpperCase(): string'),
  member('toLowerCase', 'toLowerCase(): string'),
  member('startsWith', 'startsWith(search): boolean'),
  member('endsWith', 'endsWith(search): boolean'),
  member('replace', 'replace(search, replacement): string'),
  member('replaceAll', 'replaceAll(search, replacement): string'),
  member('substring', 'substring(start, end?): string'),
  member('charAt', 'charAt(index): string'),
  member('padStart', 'padStart(length, fill?): string'),
  member('padEnd', 'padEnd(length, fill?): string'),
  member('repeat', 'repeat(count): string'),
  member('concat', 'concat(...items): any[]'),
  member('sort', 'sort(compareFn?): any[]'),
  member('reverse', 'reverse(): any[]'),
  member('flat', 'flat(depth?): any[]'),
  member('flatMap', 'flatMap(callback): any[]'),
  member('keys', 'keys(): IterableIterator'),
  member('values', 'values(): IterableIterator'),
  member('entries', 'entries(): IterableIterator'),
  member('then', 'then(onFulfilled, onRejected?): Promise'),
  member('catch', 'catch(onRejected): Promise'),
  member('finally', 'finally(onFinally): Promise'),
  member('toString', 'toString(): string'),
  member('hasOwnProperty', 'hasOwnProperty(key): boolean'),
];

const PYTHON_MEMBERS: BuiltinSpec[] = [
  member('append', 'append(x) -> None', 'method'),
  member('extend', 'extend(iterable) -> None'),
  member('insert', 'insert(index, x) -> None'),
  member('remove', 'remove(x) -> None'),
  member('pop', 'pop(index=-1) -> item'),
  member('clear', 'clear() -> None'),
  member('index', 'index(x) -> int'),
  member('count', 'count(x) -> int'),
  member('sort', 'sort(key=None, reverse=False) -> None'),
  member('reverse', 'reverse() -> None'),
  member('copy', 'copy() -> copy'),
  member('keys', 'keys() -> dict_keys'),
  member('values', 'values() -> dict_values'),
  member('items', 'items() -> dict_items'),
  member('get', 'get(key, default=None)'),
  member('update', 'update(other) -> None'),
  member('setdefault', 'setdefault(key, default=None)'),
  member('split', 'split(sep=None, maxsplit=-1) -> list[str]'),
  member('join', 'join(iterable) -> str'),
  member('strip', 'strip(chars=None) -> str'),
  member('lstrip', 'lstrip(chars=None) -> str'),
  member('rstrip', 'rstrip(chars=None) -> str'),
  member('replace', 'replace(old, new, count=-1) -> str'),
  member('find', 'find(sub) -> int'),
  member('startswith', 'startswith(prefix) -> bool'),
  member('endswith', 'endswith(suffix) -> bool'),
  member('lower', 'lower() -> str'),
  member('upper', 'upper() -> str'),
  member('title', 'title() -> str'),
  member('capitalize', 'capitalize() -> str'),
  member('format', 'format(*args, **kwargs) -> str'),
  member('isdigit', 'isdigit() -> bool'),
  member('isalpha', 'isalpha() -> bool'),
  member('isalnum', 'isalnum() -> bool'),
  member('read', 'read(size=-1) -> str'),
  member('readline', 'readline() -> str'),
  member('readlines', 'readlines() -> list[str]'),
  member('write', 'write(text) -> int'),
  member('writelines', 'writelines(lines) -> None'),
  member('close', 'close() -> None'),
];

const CPP_MEMBERS: BuiltinSpec[] = [
  member('push_back', 'push_back(value)'),
  member('pop_back', 'pop_back()'),
  member('size', 'size(): size_t'),
  member('empty', 'empty(): bool'),
  member('begin', 'begin(): iterator'),
  member('end', 'end(): iterator'),
  member('clear', 'clear()'),
  member('resize', 'resize(n)'),
  member('at', 'at(index)'),
  member('front', 'front()'),
  member('back', 'back()'),
  member('insert', 'insert(pos, value)'),
  member('erase', 'erase(pos)'),
  member('find', 'find(key)'),
  member('count', 'count(key): size_t'),
  member('substr', 'substr(pos, count)'),
  member('length', 'length(): size_t'),
  member('c_str', 'c_str(): const char*'),
  member('append', 'append(str)'),
  member('compare', 'compare(other)'),
  member('first', 'first', 'property'),
  member('second', 'second', 'property'),
];

const JAVA_MEMBERS: BuiltinSpec[] = [
  member('length', 'length(): int'),
  member('charAt', 'charAt(index): char'),
  member('substring', 'substring(start, end?): String'),
  member('equals', 'equals(other): boolean'),
  member('equalsIgnoreCase', 'equalsIgnoreCase(other): boolean'),
  member('contains', 'contains(value): boolean'),
  member('startsWith', 'startsWith(prefix): boolean'),
  member('endsWith', 'endsWith(suffix): boolean'),
  member('toLowerCase', 'toLowerCase(): String'),
  member('toUpperCase', 'toUpperCase(): String'),
  member('trim', 'trim(): String'),
  member('replace', 'replace(old, replacement): String'),
  member('split', 'split(regex): String[]'),
  member('indexOf', 'indexOf(value): int'),
  member('isEmpty', 'isEmpty(): boolean'),
  member('add', 'add(value): boolean'),
  member('get', 'get(index): T'),
  member('set', 'set(index, value): T'),
  member('remove', 'remove(index): T'),
  member('size', 'size(): int'),
  member('clear', 'clear(): void'),
  member('put', 'put(key, value): V'),
  member('containsKey', 'containsKey(key): boolean'),
  member('keySet', 'keySet(): Set<K>'),
  member('values', 'values(): Collection<V>'),
  member('entrySet', 'entrySet(): Set<Entry<K, V>>'),
  member('stream', 'stream(): Stream<T>'),
  member('forEach', 'forEach(action): void'),
  member('toString', 'toString(): String'),
  member('append', 'append(value): StringBuilder'),
  member('compareTo', 'compareTo(other): int'),
];

const RUBY_MEMBERS: BuiltinSpec[] = [
  member('each', 'each { |item| ... }'),
  member('each_with_index', 'each_with_index { |item, i| ... }'),
  member('map', 'map { |item| ... }'),
  member('select', 'select { |item| ... }'),
  member('reject', 'reject { |item| ... }'),
  member('reduce', 'reduce(initial) { |acc, item| ... }'),
  member('inject', 'inject(initial) { |acc, item| ... }'),
  member('find', 'find { |item| ... }'),
  member('sort', 'sort'),
  member('sort_by', 'sort_by { |item| ... }'),
  member('uniq', 'uniq'),
  member('compact', 'compact'),
  member('flatten', 'flatten'),
  member('first', 'first'),
  member('last', 'last'),
  member('length', 'length'),
  member('size', 'size'),
  member('empty?', 'empty?: bool'),
  member('include?', 'include?(item): bool'),
  member('push', 'push(item)'),
  member('pop', 'pop'),
  member('shift', 'shift'),
  member('join', 'join(separator = "")'),
  member('split', 'split(pattern)'),
  member('strip', 'strip'),
  member('chomp', 'chomp'),
  member('upcase', 'upcase'),
  member('downcase', 'downcase'),
  member('capitalize', 'capitalize'),
  member('gsub', 'gsub(pattern, replacement)'),
  member('sub', 'sub(pattern, replacement)'),
  member('start_with?', 'start_with?(prefix): bool'),
  member('end_with?', 'end_with?(suffix): bool'),
  member('nil?', 'nil?: bool'),
  member('to_s', 'to_s: String'),
  member('to_i', 'to_i: Integer'),
  member('to_f', 'to_f: Float'),
  member('to_sym', 'to_sym: Symbol'),
  member('keys', 'keys'),
  member('values', 'values'),
  member('merge', 'merge(other_hash)'),
];

const DART_MEMBERS: BuiltinSpec[] = [
  member('toString', 'toString(): String'),
  member('length', 'length', 'property'),
  member('isEmpty', 'isEmpty', 'property'),
  member('isNotEmpty', 'isNotEmpty', 'property'),
  member('add', 'add(value)'),
  member('addAll', 'addAll(iterable)'),
  member('remove', 'remove(value)'),
  member('removeAt', 'removeAt(index)'),
  member('insert', 'insert(index, value)'),
  member('clear', 'clear()'),
  member('contains', 'contains(value): bool'),
  member('map', 'map<R>(fn): Iterable<R>'),
  member('where', 'where(fn): Iterable<T>'),
  member('forEach', 'forEach(fn)'),
  member('reduce', 'reduce(fn)'),
  member('fold', 'fold(initial, fn)'),
  member('first', 'first', 'property'),
  member('last', 'last', 'property'),
  member('join', 'join(separator = "")'),
  member('split', 'split(pattern)'),
  member('substring', 'substring(start, end?)'),
  member('toUpperCase', 'toUpperCase()'),
  member('toLowerCase', 'toLowerCase()'),
  member('trim', 'trim()'),
  member('replaceAll', 'replaceAll(from, to)'),
  member('indexOf', 'indexOf(value): int'),
  member('then', 'then(fn): Future'),
  member('catchError', 'catchError(fn): Future'),
  member('toList', 'toList()'),
  member('toSet', 'toSet()'),
];

const KOTLIN_MEMBERS: BuiltinSpec[] = [
  member('let', 'let { value -> ... }'),
  member('also', 'also { value -> ... }'),
  member('apply', 'apply { ... }'),
  member('run', 'run { ... }'),
  member('takeIf', 'takeIf { ... }'),
  member('takeUnless', 'takeUnless { ... }'),
  member('forEach', 'forEach { item -> ... }'),
  member('map', 'map { item -> ... }'),
  member('filter', 'filter { item -> ... }'),
  member('flatMap', 'flatMap { item -> ... }'),
  member('reduce', 'reduce { acc, item -> ... }'),
  member('fold', 'fold(initial) { acc, item -> ... }'),
  member('find', 'find { item -> ... }'),
  member('first', 'first()'),
  member('last', 'last()'),
  member('any', 'any { item -> ... }'),
  member('all', 'all { item -> ... }'),
  member('none', 'none { item -> ... }'),
  member('count', 'count()'),
  member('sum', 'sum()'),
  member('sortedBy', 'sortedBy { item -> ... }'),
  member('joinToString', 'joinToString(separator = ", ")'),
  member('toList', 'toList()'),
  member('toMutableList', 'toMutableList()'),
  member('add', 'add(value)'),
  member('addAll', 'addAll(collection)'),
  member('remove', 'remove(value)'),
  member('removeAt', 'removeAt(index)'),
  member('clear', 'clear()'),
  member('contains', 'contains(value): Boolean'),
  member('isEmpty', 'isEmpty(): Boolean'),
  member('isNotEmpty', 'isNotEmpty(): Boolean'),
  member('size', 'size: Int', 'property'),
  member('get', 'get(key)'),
  member('set', 'set(key, value)'),
  member('put', 'put(key, value)'),
  member('keys', 'keys', 'property'),
  member('values', 'values', 'property'),
  member('getOrNull', 'getOrNull(index)'),
  member('toInt', 'toInt(): Int'),
  member('toIntOrNull', 'toIntOrNull(): Int?'),
  member('toDouble', 'toDouble(): Double'),
  member('toString', 'toString(): String'),
  member('trim', 'trim(): String'),
  member('split', 'split(delimiters): List<String>'),
  member('replace', 'replace(old, new): String'),
  member('lowercase', 'lowercase(): String'),
  member('uppercase', 'uppercase(): String'),
  member('startsWith', 'startsWith(prefix): Boolean'),
  member('endsWith', 'endsWith(suffix): Boolean'),
  member('substring', 'substring(start, end?): String'),
  member('padStart', 'padStart(length, pad?): String'),
  member('padEnd', 'padEnd(length, pad?): String'),
];

const MEMBERS_BY_LANGUAGE: Partial<Record<LanguageId, BuiltinSpec[]>> = {
  typescript: JS_MEMBERS,
  javascript: JS_MEMBERS,
  python: PYTHON_MEMBERS,
  cpp: CPP_MEMBERS,
  java: JAVA_MEMBERS,
  ruby: RUBY_MEMBERS,
  dart: DART_MEMBERS,
  kotlin: KOTLIN_MEMBERS,
};

const BUILTINS_BY_LANGUAGE: Partial<Record<LanguageId, BuiltinSpec[]>> = {
  typescript: JS_BUILTINS,
  javascript: JS_BUILTINS,
  python: PYTHON_BUILTINS,
  c: C_BUILTINS,
  cpp: CPP_BUILTINS,
  java: JAVA_BUILTINS,
  ruby: RUBY_BUILTINS,
  dart: DART_BUILTINS,
  kotlin: KOTLIN_BUILTINS,
};

// --- Snippets per language -------------------------------------------------

const TS_JS_SNIPPETS: SnippetSpec[] = [
  { label: 'log', detail: 'console.log(...)', info: 'Log output to console', template: 'console.log($0);' },
  { label: 'asyncfn', detail: 'async function', info: 'Create an async function', template: 'async function $0() {\n  \n}' },
  { label: 'fn', detail: 'function declaration', info: 'Create a function', template: 'function $0() {\n  \n}' },
  { label: 'arrow', detail: 'arrow function', info: 'Create an arrow function', template: 'const $0 = () => {\n  \n};' },
  { label: 'trycatch', detail: 'try / catch block', info: 'Handle errors with try/catch', template: 'try {\n  $0\n} catch (error) {\n  console.error(error);\n}' },
  { label: 'if', detail: 'if statement', info: 'Conditional block', template: 'if ($0) {\n  \n}' },
  { label: 'forof', detail: 'for...of loop', info: 'Iterate over an iterable', template: 'for (const item of $0) {\n  \n}' },
  { label: 'fori', detail: 'indexed for loop', info: 'Classic for loop', template: 'for (let i = 0; i < $0; i += 1) {\n  \n}' },
  { label: 'while', detail: 'while loop', info: 'While loop', template: 'while ($0) {\n  \n}' },
  { label: 'switch', detail: 'switch statement', info: 'Multi-way branch', template: 'switch ($0) {\n  case value:\n    break;\n  default:\n    break;\n}' },
  { label: 'class', detail: 'class declaration', info: 'Define a class', template: 'class $0 {\n  constructor() {\n    \n  }\n}' },
  { label: 'interface', detail: 'TS interface', info: 'Define a TypeScript interface', template: 'export interface $0 {\n  \n}' },
  { label: 'type', detail: 'TS type alias', info: 'Define a TypeScript type alias', template: 'export type $0 = ' },
  { label: 'useState', detail: 'React useState hook', info: 'Declare React state hook', template: 'const [$0, setState] = React.useState();' },
  { label: 'useEffect', detail: 'React useEffect hook', info: 'Side-effect hook', template: 'React.useEffect(() => {\n  $0\n}, []);' },
  { label: 'rafce', detail: 'React component', info: 'Exported React functional component', template: "import React from 'react';\n\nexport const $0: React.FC = () => {\n  return <div></div>;\n};\n" },
  { label: 'fetchjson', detail: 'fetch + JSON', info: 'Async fetch helper with response check', template: 'const res = await fetch($0);\nif (!res.ok) throw new Error(`Request failed: ${res.status}`);\nconst data = await res.json();' },
];

const PYTHON_SNIPPETS: SnippetSpec[] = [
  { label: 'def', detail: 'Python function', info: 'Define a function', template: 'def $0():\n    pass' },
  { label: 'asyncdef', detail: 'Async function', info: 'Define an async function', template: 'async def $0():\n    pass' },
  { label: 'class', detail: 'Python class', info: 'Define a class with __init__', template: 'class $0:\n    def __init__(self) -> None:\n        pass' },
  { label: 'ifmain', detail: '__main__ guard', info: 'Entrypoint guard', template: 'if __name__ == "__main__":\n    $0' },
  { label: 'tryexcept', detail: 'try / except', info: 'Exception handling block', template: 'try:\n    $0\nexcept Exception as err:\n    print(err)' },
  { label: 'forloop', detail: 'for loop', info: 'Iterate over a sequence', template: 'for item in $0:\n    pass' },
  { label: 'whileloop', detail: 'while loop', info: 'While loop', template: 'while $0:\n    pass' },
  { label: 'withopen', detail: 'with open(...)', info: 'Read a file safely', template: 'with open("$0", "r", encoding="utf-8") as f:\n    content = f.read()' },
  { label: 'listcomp', detail: 'list comprehension', info: 'Build a list inline', template: '[$0 for item in items]' },
  { label: 'lambda', detail: 'lambda function', info: 'Anonymous function', template: 'lambda $0: ' },
  { label: 'dataclass', detail: 'dataclass', info: 'Typed data class', template: 'from dataclasses import dataclass\n\n@dataclass\nclass $0:\n    name: str' },
  { label: 'unittest', detail: 'unit test', info: 'Simple test function', template: 'def test_$0():\n    assert True' },
];

const C_SNIPPETS: SnippetSpec[] = [
  { label: 'main', detail: 'int main(int argc, char** argv)', info: 'C program entry point', template: '#include <stdio.h>\n\nint main(void) {\n    $0\n    return 0;\n}' },
  { label: 'printf', detail: 'printf(...)', info: 'Formatted output', template: 'printf("$0\\n");' },
  { label: 'forloop', detail: 'for loop', info: 'Indexed loop', template: 'for (int i = 0; i < $0; i++) {\n    \n}' },
  { label: 'whileloop', detail: 'while loop', info: 'While loop', template: 'while ($0) {\n    \n}' },
  { label: 'if', detail: 'if statement', info: 'Conditional block', template: 'if ($0) {\n    \n}' },
  { label: 'struct', detail: 'struct definition', info: 'Define a struct', template: 'typedef struct {\n    $0\n} Name;' },
  { label: 'malloc', detail: 'malloc + null check', info: 'Allocate heap memory', template: 'int *ptr = malloc(sizeof(int) * $0);\nif (!ptr) return 1;' },
  { label: 'fileio', detail: 'open/read/close file', info: 'Read a text file', template: 'FILE *fp = fopen("$0", "r");\nif (!fp) return 1;\nchar buf[256];\nwhile (fgets(buf, sizeof(buf), fp)) {\n    printf("%s", buf);\n}\nfclose(fp);' },
];

const CPP_SNIPPETS: SnippetSpec[] = [
  { label: 'main', detail: 'int main()', info: 'C++ program entry point', template: '#include <iostream>\n\nint main() {\n    $0\n    return 0;\n}' },
  { label: 'class', detail: 'C++ class', info: 'Define a class with constructor', template: 'class $0 {\npublic:\n    \nprivate:\n    \n};' },
  { label: 'forloop', detail: 'for loop', info: 'Indexed loop', template: 'for (int i = 0; i < $0; i++) {\n    \n}' },
  { label: 'rangefor', detail: 'range-based for', info: 'Iterate over a container', template: 'for (const auto &item : $0) {\n    \n}' },
  { label: 'vector', detail: 'std::vector', info: 'Declare a vector', template: 'std::vector<int> $0;' },
  { label: 'struct', detail: 'struct definition', info: 'Define a struct', template: 'struct $0 {\n    \n};' },
  { label: 'include', detail: '#include <...>', info: 'Include a header', template: '#include <$0>' },
  { label: 'cout', detail: 'std::cout <<', info: 'Print to stdout', template: 'std::cout << $0 << std::endl;' },
];

const JAVA_SNIPPETS: SnippetSpec[] = [
  { label: 'main', detail: 'public static void main', info: 'Java entry point', template: 'public class $0 {\n    public static void main(String[] args) {\n        \n    }\n}' },
  { label: 'class', detail: 'Java class', info: 'Define a class', template: 'public class $0 {\n    \n}' },
  { label: 'sout', detail: 'System.out.println', info: 'Print a line', template: 'System.out.println($0);' },
  { label: 'trycatch', detail: 'try / catch', info: 'Handle exceptions', template: 'try {\n    $0\n} catch (Exception e) {\n    e.printStackTrace();\n}' },
  { label: 'forloop', detail: 'for loop', info: 'Indexed loop', template: 'for (int i = 0; i < $0; i++) {\n    \n}' },
  { label: 'foreach', detail: 'enhanced for loop', info: 'Iterate over a collection', template: 'for (var item : $0) {\n    \n}' },
  { label: 'scanner', detail: 'Scanner input', info: 'Read from stdin', template: 'Scanner scanner = new Scanner(System.in);\n$0' },
  { label: 'tostring', detail: 'toString override', info: 'Override toString()', template: '@Override\npublic String toString() {\n    return $0;\n}' },
];

const RUBY_SNIPPETS: SnippetSpec[] = [
  { label: 'def', detail: 'Ruby method', info: 'Define a method', template: 'def $0\n  \nend' },
  { label: 'class', detail: 'Ruby class', info: 'Define a class', template: 'class $0\n  def initialize\n    \n  end\nend' },
  { label: 'module', detail: 'Ruby module', info: 'Define a module', template: 'module $0\n  \nend' },
  { label: 'each', detail: 'each block', info: 'Iterate over a collection', template: 'items.each do |item|\n  $0\nend' },
  { label: 'beginrescue', detail: 'begin / rescue', info: 'Handle exceptions', template: 'begin\n  $0\nrescue => e\n  warn e.message\nend' },
  { label: 'if', detail: 'if / elsif / else', info: 'Conditional block', template: 'if $0\n  \nelse\n  \nend' },
  { label: 'case', detail: 'case / when', info: 'Multi-way branch', template: 'case $0\nwhen value\n  \nelse\n  \nend' },
  { label: 'puts', detail: 'puts', info: 'Print a line', template: 'puts $0' },
];

const DART_SNIPPETS: SnippetSpec[] = [
  { label: 'main', detail: 'void main()', info: 'Dart entry point', template: 'void main() {\n  $0\n}' },
  { label: 'stateless', detail: 'StatelessWidget', info: 'Create a stateless widget', template: 'class $0 extends StatelessWidget {\n  const $0({super.key});\n\n  @override\n  Widget build(BuildContext context) {\n    return Container();\n  }\n}' },
  { label: 'stateful', detail: 'StatefulWidget', info: 'Create a stateful widget', template: 'class $0 extends StatefulWidget {\n  const $0({super.key});\n\n  @override\n  State<$0> createState() => _$0State();\n}\n\nclass _$0State extends State<$0> {\n  @override\n  Widget build(BuildContext context) {\n    return Container();\n  }\n}' },
  { label: 'build', detail: 'Widget build method', info: 'Override build()', template: '@override\nWidget build(BuildContext context) {\n  return $0;\n}' },
  { label: 'setstate', detail: 'setState call', info: 'Trigger a rebuild', template: 'setState(() {\n  $0\n});' },
  { label: 'future', detail: 'Future function', info: 'Async function', template: 'Future<void> $0() async {\n  \n}' },
  { label: 'listview', detail: 'ListView.builder', info: 'Scrollable list', template: 'ListView.builder(\n  itemCount: $0,\n  itemBuilder: (context, index) => Text("$index"),\n)' },
];

const KOTLIN_SNIPPETS: SnippetSpec[] = [
  { label: 'main', detail: 'fun main()', info: 'Kotlin entry point', template: 'fun main() {\n    $0\n}' },
  { label: 'fun', detail: 'Kotlin function', info: 'Define a function', template: 'fun $0(): Unit {\n    \n}' },
  { label: 'dataclass', detail: 'data class', info: 'Define a data class', template: 'data class $0(val name: String)' },
  { label: 'when', detail: 'when expression', info: 'Multi-way branch', template: 'when ($0) {\n    else -> {}\n}' },
  { label: 'trycatch', detail: 'try / catch', info: 'Handle exceptions', template: 'try {\n    $0\n} catch (e: Exception) {\n    println(e.message)\n}' },
  { label: 'forloop', detail: 'for loop', info: 'Iterate over a range', template: 'for (i in 0 until $0) {\n    \n}' },
  { label: 'foreach', detail: 'for-each loop', info: 'Iterate over a collection', template: 'for (item in $0) {\n    \n}' },
  { label: 'companion', detail: 'companion object', info: 'Static-like members', template: 'companion object {\n    $0\n}' },
];

const SNIPPETS_BY_LANGUAGE: Partial<Record<LanguageId, SnippetSpec[]>> = {
  typescript: TS_JS_SNIPPETS,
  javascript: TS_JS_SNIPPETS,
  python: PYTHON_SNIPPETS,
  c: C_SNIPPETS,
  cpp: CPP_SNIPPETS,
  java: JAVA_SNIPPETS,
  ruby: RUBY_SNIPPETS,
  dart: DART_SNIPPETS,
  kotlin: KOTLIN_SNIPPETS,
};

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

// --- Local symbol parsing (functions, classes, variables in this file) -----

const CONTROL_WORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try', 'with',
  'when', 'function', 'synchronized', 'sizeof', 'typeof', 'new', 'throw', 'case',
]);

function formatParams(raw: string): string {
  const params = raw
    .replace(/\s+/g, ' ')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (params.length === 0) return '';
  return params.join(', ');
}

interface LocalSymbol {
  name: string;
  type: CompletionType;
  detail: string;
}

function parseLocalSymbols(languageId: LanguageId, text: string): LocalSymbol[] {
  const source = text.length > 60000 ? text.slice(0, 60000) : text;
  const out: LocalSymbol[] = [];
  const seen = new Set<string>();
  const add = (name: string, type: CompletionType, detail: string): void => {
    const clean = name.trim();
    if (!clean || CONTROL_WORDS.has(clean) || seen.has(clean)) return;
    // Ignore names already in the symbol list with an equal/higher quality entry.
    seen.add(clean);
    out.push({ name: clean, type, detail });
  };

  const scan = (re: RegExp, handler: (m: RegExpExecArray) => void): void => {
    re.lastIndex = 0;
    let match = re.exec(source);
    let guard = 0;
    while (match && guard < 400) {
      handler(match);
      guard += 1;
      match = re.exec(source);
    }
  };

  if (languageId === 'typescript' || languageId === 'javascript') {
    scan(/(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g, (m) => {
      const params = formatParams(m[2] ?? '');
      add(m[1]!, 'function', `fn ${m[1]}(${params})`);
    });
    scan(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|[A-Za-z_$][\w$]*)\s*=>/g, (m) => {
      const params = formatParams(m[2] ?? '');
      add(m[1]!, 'function', `const ${m[1]} = (${params}) => …`);
    });
    scan(/(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g, (m) => {
      add(m[1]!, 'class', `type ${m[1]}`);
    });
    scan(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=;\n]+)?=/g, (m) => {
      add(m[1]!, 'variable', `variable ${m[1]}`);
    });
  } else if (languageId === 'python') {
    scan(/^[ \t]*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/gm, (m) => {
      const params = formatParams(m[2] ?? '');
      add(m[1]!, 'function', `def ${m[1]}(${params})`);
    });
    scan(/^[ \t]*class\s+([A-Za-z_]\w*)/gm, (m) => {
      add(m[1]!, 'class', `class ${m[1]}`);
    });
  } else if (languageId === 'c' || languageId === 'cpp') {
    scan(/^(?!\s*(?:if|for|while|switch|return|else|catch|do)\b)[A-Za-z_][\w:<>,*&\s]*?\b([A-Za-z_]\w*)\s*\(([^;{}()]*)\)\s*(?:const\s*)?\{/gm, (m) => {
      const params = formatParams(m[2] ?? '');
      if (m[1] && !CONTROL_WORDS.has(m[1])) add(m[1], 'function', `${m[1]}(${params})`);
    });
    scan(/\b(?:struct|class|enum|union)\s+([A-Za-z_]\w*)/g, (m) => {
      add(m[1]!, 'class', `struct ${m[1]}`);
    });
    scan(/^[ \t]*#define\s+([A-Za-z_]\w*)/gm, (m) => {
      add(m[1]!, 'constant', `#define ${m[1]}`);
    });
  } else if (languageId === 'java') {
    scan(/(?:^|\n)\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)*(?:[\w<>\[\],.?]+\s+)?([A-Za-z_]\w*)\s*\(([^;{}()]*)\)\s*(?:throws\s+[\w,\s.]+\s*)?\{/g, (m) => {
      const name = m[1] ?? '';
      if (CONTROL_WORDS.has(name)) return;
      const params = formatParams(m[2] ?? '');
      add(name, 'function', `${name}(${params})`);
    });
    scan(/\b(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/g, (m) => {
      add(m[1]!, 'class', `class ${m[1]}`);
    });
  } else if (languageId === 'kotlin') {
    scan(/\bfun\s+(?:<[^>]+>\s+)?([A-Za-z_]\w*)\s*\(([^)]*)\)/g, (m) => {
      const params = formatParams(m[2] ?? '');
      add(m[1]!, 'function', `fun ${m[1]}(${params})`);
    });
    scan(/\b(?:(?:data|sealed|abstract|open|enum|inner|value)\s+)*(?:class|interface|object)\s+([A-Za-z_]\w*)/g, (m) => {
      add(m[1]!, 'class', `class ${m[1]}`);
    });
    scan(/\b(?:val|var)\s+([A-Za-z_]\w*)/g, (m) => {
      add(m[1]!, 'variable', `val ${m[1]}`);
    });
  } else if (languageId === 'ruby') {
    scan(/^[ \t]*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)\s*(?:\(([^)]*)\))?/gm, (m) => {
      const params = formatParams(m[2] ?? '');
      add(m[1]!, 'function', `def ${m[1]}${params ? `(${params})` : ''}`);
    });
    scan(/^[ \t]*(?:class|module)\s+([A-Z]\w*)/gm, (m) => {
      add(m[1]!, 'class', `class ${m[1]}`);
    });
  } else if (languageId === 'dart') {
    scan(/(?:^|\n)\s*(?:(?:static|abstract|external|factory|const)\s+)*(?:Future<[^>]+>|Stream<[^>]+>|void|[\w<>?]+)\s+([A-Za-z_]\w*)\s*\(([^;{}()]*)\)\s*(?:async\s*)?(?:\{|=>)/g, (m) => {
      const name = m[1] ?? '';
      if (CONTROL_WORDS.has(name)) return;
      const params = formatParams(m[2] ?? '');
      add(name, 'function', `${name}(${params})`);
    });
    scan(/\b(?:class|mixin|enum|extension)\s+([A-Za-z_]\w*)/g, (m) => {
      add(m[1]!, 'class', `class ${m[1]}`);
    });
  }

  return out.slice(0, 80);
}

function collectDocumentIdentifiers(text: string, exclude: string): CompletionOption[] {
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

function localSymbolOption(symbol: LocalSymbol): CompletionOption {
  const base: CompletionOption = {
    label: symbol.name,
    type: symbol.type,
    detail: symbol.detail,
    info: `Defined in this file — ${symbol.detail}`,
    boost: 3,
  };
  if (symbol.type === 'function') {
    base.apply = callApply(symbol.name);
  }
  return base;
}

/**
 * Builds the full completion list for a file/typed prefix. Exported as a pure
 * helper so the behaviour can be tested without a live editor view.
 */
export function collectCompletionOptions(
  filePath: string,
  docText: string,
  typed: string,
  explicit = false,
): CompletionOption[] {
  const normalized = filePath.toLowerCase();
  const isEnvFile = normalized.endsWith('.env') || normalized.includes('.env.');
  const lang = detectLanguage(filePath);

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

  if (!isEnvFile) {
    const symbols = parseLocalSymbols(lang.id, docText);
    for (const symbol of symbols) {
      pushUnique(localSymbolOption(symbol));
    }

    (SNIPPETS_BY_LANGUAGE[lang.id] ?? []).map(makeSnippetOption).forEach(pushUnique);
    (BUILTINS_BY_LANGUAGE[lang.id] ?? []).map(makeBuiltinOption).forEach(pushUnique);
  }

  for (const kw of lang.keywords) {
    pushUnique({ label: kw, type: 'keyword', detail: lang.label, boost: 1 });
  }
  for (const t of lang.types) {
    pushUnique({ label: t, type: 'type', detail: `${lang.label} type`, boost: 1 });
  }

  if (explicit || typed.length > 0) {
    for (const idOpt of collectDocumentIdentifiers(docText, typed)) {
      pushUnique(idOpt);
    }
  }

  return options;
}

export function getMemberCompletionOptions(filePath: string): CompletionOption[] {
  const lang = detectLanguage(filePath);
  return (MEMBERS_BY_LANGUAGE[lang.id] ?? []).map(makeBuiltinOption);
}

/**
 * Provides VS Code-style IntelliSense suggestions (built-in functions with
 * signatures, language snippets, dot-triggered member suggestions, local
 * symbols with signatures, .env keys, keywords/types and identifiers) via
 * CodeMirror's `autocompletion()` extension included in `basicSetup`.
 */
export function createSmartAutocomplete(filePath: string): Extension {
  const normalized = filePath.toLowerCase();
  const isEnvFile = normalized.endsWith('.env') || normalized.includes('.env.');
  const lang = detectLanguage(filePath);

  // CodeMirror tracks completion sources by function identity across
  // transactions, so the source must be a stable reference — creating it
  // inside the languageData provider would reset results on every update.
  const autocompleteSource = (context: CompletionContextLike) => {
        // Member access (`object.` / `object.pre`) shows methods & properties.
        const memberMatch = context.matchBefore(/[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z0-9_$]*$/);
        if (memberMatch && !isEnvFile) {
          const dotIndex = memberMatch.text.indexOf('.');
          const options: CompletionOption[] = [];
          const seen = new Set<string>();
          const push = (opt: CompletionOption): void => {
            if (seen.has(opt.label)) return;
            seen.add(opt.label);
            options.push(opt);
          };
          getMemberCompletionOptions(filePath).forEach(push);
          // Local symbols can also hold members; include them as a fallback.
          for (const symbol of parseLocalSymbols(lang.id, context.state.doc.toString())) {
            push({
              label: symbol.name,
              type: symbol.type,
              detail: symbol.detail,
              boost: 1,
            });
          }
          if (options.length > 0) {
            return {
              from: memberMatch.from + dotIndex + 1,
              options,
              validFor: /^[A-Za-z0-9_$]*$/,
            };
          }
        }

        const word = context.matchBefore(/[A-Za-z_$][A-Za-z0-9_$]*/);
        if (!word && !context.explicit) return null;

        const from = word ? word.from : context.pos;
        const typed = word ? word.text : '';
        if (!context.explicit && typed.length < 1) return null;

        const options = collectCompletionOptions(
          filePath,
          context.state.doc.toString(),
          typed,
          context.explicit,
        );

        return {
          from,
          options,
          validFor: /^[A-Za-z0-9_$]*$/,
        };
  };
  const languageData = [{ autocomplete: autocompleteSource }];

  return EditorState.languageData.of(() => languageData);
}
