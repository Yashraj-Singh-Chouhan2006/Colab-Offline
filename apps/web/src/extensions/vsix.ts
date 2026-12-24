/**
 * Minimal VSIX (ZIP) reader for the Open VSX extension marketplace.
 *
 * VSIX files are ordinary ZIP archives. We only read the entries we need
 * (`extension/package.json` and the snippet files it references) so installing
 * a real extension stays fast and does not balloon localStorage. Inflate uses
 * the browser's built-in DecompressionStream('deflate-raw') (Chromium/WebView2
 * 103+, Firefox 113+, Safari 16.4+), so no third-party unzip dependency is
 * needed and installation keeps working offline after the VSIX is downloaded.
 */

export interface ParsedSnippet {
  label: string;
  template: string;
  description: string;
  languages: string[];
}

export interface ParsedTheme {
  label: string;
  uiTheme: string;
  dark: boolean;
  /** CSS custom property name -> color, mapped from VS Code workbench colors. */
  vars: Record<string, string>;
}

export interface ParsedCommandContribution {
  command: string;
  title: string;
  category?: string;
}

export interface ParsedLanguageContribution {
  id: string;
  extensions?: string[];
  aliases?: string[];
}

export interface ParsedVsix {
  snippets: ParsedSnippet[];
  themes: ParsedTheme[];
  languageCount: number;
  sizeBytes: number;
  /** Manifest identity (used when installing a local VSIX file). */
  publisher?: string;
  name?: string;
  displayName?: string;
  version?: string;
  description?: string;
  /** Entry point of the extension's JS code (relative to the extension/ root). */
  main?: string;
  /** Preferred module format when package.json declares "type": "module". */
  moduleType?: 'cjs' | 'esm';
  activationEvents?: string[];
  commands: ParsedCommandContribution[];
  languages: ParsedLanguageContribution[];
  /** Extension icon extracted from the VSIX as a data URL (local installs). */
  iconDataUrl?: string;
}

export interface VsixArchive {
  list(): string[];
  has(name: string): boolean;
  readText(name: string): Promise<string | null>;
}

/** Opens a VSIX for on-demand entry reads (used by the extension runtime host). */
export function openVsixArchive(buffer: ArrayBuffer): VsixArchive {
  const reader = new ZipReader(new Uint8Array(buffer));
  return {
    list: () => reader.list(),
    has: (name) => reader.has(name),
    readText: async (name) => {
      const bytes = await reader.read(name);
      return bytes ? readText(bytes) : null;
    },
  };
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const MAX_SNIPPET_FILES = 80;
const MAX_SNIPPETS = 500;
const MAX_TEMPLATE_CHARS = 2400;

const TEXT_DECODER = new TextDecoder('utf-8');

function readText(bytes: Uint8Array): string {
  return TEXT_DECODER.decode(bytes).replace(/^\uFEFF/, '');
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const DecompressionCtor = (
    globalThis as unknown as { DecompressionStream?: new (format: string) => TransformStream }
  ).DecompressionStream;
  if (!DecompressionCtor) {
    throw new Error('This browser cannot unpack VSIX files (DecompressionStream unavailable).');
  }
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionCtor('deflate-raw') as unknown as ReadableWritablePair);
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

class ZipReader {
  private readonly entries = new Map<string, ZipEntry>();

  constructor(private readonly bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // End of central directory record is at the end (optionally followed by a
    // comment up to 64 KiB).
    let eocd = -1;
    const scanStart = Math.max(0, bytes.length - 22 - 65535);
    for (let i = bytes.length - 22; i >= scanStart; i -= 1) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('Invalid VSIX archive (missing ZIP directory).');

    const totalEntries = view.getUint16(eocd + 10, true);
    const centralOffset = view.getUint32(eocd + 16, true);
    let cursor = centralOffset;
    for (let i = 0; i < totalEntries; i += 1) {
      if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) break;
      const method = view.getUint16(cursor + 10, true);
      const compressedSize = view.getUint32(cursor + 20, true);
      const uncompressedSize = view.getUint32(cursor + 24, true);
      const nameLen = view.getUint16(cursor + 28, true);
      const extraLen = view.getUint16(cursor + 30, true);
      const commentLen = view.getUint16(cursor + 32, true);
      const localHeaderOffset = view.getUint32(cursor + 42, true);
      const name = TEXT_DECODER.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
      this.entries.set(name, {
        name,
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      cursor += 46 + nameLen + extraLen + commentLen;
    }
    if (this.entries.size === 0) throw new Error('Invalid VSIX archive (no files).');
  }

  list(): string[] {
    return Array.from(this.entries.keys());
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  async read(name: string): Promise<Uint8Array | null> {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if (entry.uncompressedSize > 64 * 1024 * 1024) {
      throw new Error(`VSIX entry too large to unpack: ${name}`);
    }
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    const header = entry.localHeaderOffset;
    if (header + 30 > this.bytes.length || view.getUint32(header, true) !== 0x04034b50) {
      throw new Error(`Corrupt VSIX entry: ${name}`);
    }
    const nameLen = view.getUint16(header + 26, true);
    const extraLen = view.getUint16(header + 28, true);
    const start = header + 30 + nameLen + extraLen;
    const compressed = this.bytes.subarray(start, start + entry.compressedSize);
    if (entry.method === 0) return compressed.slice();
    if (entry.method === 8) return inflateRaw(compressed);
    throw new Error(`Unsupported VSIX compression method ${entry.method} for ${name}`);
  }
}

/** Maps VS Code language ids / scopes to ids understood by this IDE. */
const LANGUAGE_ALIASES: Record<string, string> = {
  python: 'python',
  javascript: 'javascript',
  javascriptreact: 'javascript',
  typescript: 'typescript',
  typescriptreact: 'typescript',
  js: 'javascript',
  ts: 'typescript',
  c: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  java: 'java',
  ruby: 'ruby',
  dart: 'dart',
  kotlin: 'kotlin',
  html: 'plaintext',
  css: 'plaintext',
  scss: 'plaintext',
  less: 'plaintext',
  json: 'plaintext',
  jsonc: 'plaintext',
  markdown: 'plaintext',
  plaintext: 'plaintext',
  text: 'plaintext',
  shellscript: 'plaintext',
  bash: 'plaintext',
  yaml: 'plaintext',
  xml: 'plaintext',
  sql: 'plaintext',
};

function mapLanguageToken(token: string): string | null {
  const trimmed = token.trim().toLowerCase();
  if (!trimmed) return null;
  const tail = trimmed.includes('.') ? trimmed.slice(trimmed.lastIndexOf('.') + 1) : trimmed;
  if (LANGUAGE_ALIASES[trimmed]) return LANGUAGE_ALIASES[trimmed]!;
  if (LANGUAGE_ALIASES[tail]) return LANGUAGE_ALIASES[tail]!;
  if (trimmed.startsWith('source.')) {
    const sub = trimmed.slice('source.'.length);
    if (LANGUAGE_ALIASES[sub]) return LANGUAGE_ALIASES[sub]!;
  }
  return null;
}

function mapLanguages(languageField: string | undefined, scopeField: string | undefined): string[] {
  const result = new Set<string>();
  const raw = [languageField ?? '', scopeField ?? ''].join(',');
  for (const part of raw.split(/[,\s]+/)) {
    if (!part || part === '*') continue;
    const mapped = mapLanguageToken(part);
    if (mapped) result.add(mapped);
  }
  if (result.size === 0) return ['*'];
  return Array.from(result);
}

/** Converts VS Code snippet body syntax into a plain template with one `$0` cursor marker. */
function normalizeTemplate(rawBody: unknown): string {
  let body = '';
  if (Array.isArray(rawBody)) {
    body = rawBody.map((line) => (typeof line === 'string' ? line : String(line ?? ''))).join('\n');
  } else if (typeof rawBody === 'string') {
    body = rawBody;
  }
  if (!body) return '';

  let out = body.replace(/\r\n/g, '\n').replace(/\\\$/g, '\u0000DOLLAR\u0000');
  // ${1:placeholder} / ${1|a,b|} / ${0}
  out = out.replace(/\$\{\d+\|([^,|}]*)[^}]*\}/g, '$1');
  out = out.replace(/\$\{\d+:([^}]*)\}/g, '$1');
  out = out.replace(/\$\{(\d+)\}/g, (match, index: string) => (index === '0' ? '$0' : ''));
  // ${TM_FILENAME} and friends become empty rather than leaking syntax.
  out = out.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '');
  // $1..$9 (but keep $0).
  out = out.replace(/\$[1-9]/g, '');
  out = out.replace(/\u0000DOLLAR\u0000/g, '$');
  if (!out.includes('$0')) out = out.includes('$0') ? out : out;
  if (out.length > MAX_TEMPLATE_CHARS) out = out.slice(0, MAX_TEMPLATE_CHARS);
  return out;
}

function expandContributionPaths(pattern: string, entryNames: Set<string>): string[] {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.?\//, '');
  const full = normalized.startsWith('extension/') ? normalized : `extension/${normalized}`;
  if (!full.includes('*') && !full.includes('?')) {
    return entryNames.has(full) ? [full] : [];
  }
  const regexSource = full
    .split('')
    .map((ch) => {
      if (ch === '*') return '.*';
      if (ch === '?') return '.';
      return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  const regex = new RegExp(`^${regexSource}$`, 'i');
  return Array.from(entryNames).filter((name) => regex.test(name)).slice(0, MAX_SNIPPET_FILES);
}

interface SnippetContribution {
  language?: string;
  path?: string;
}

interface SnippetFileEntry {
  prefix?: string | string[];
  body?: string | string[];
  description?: string;
  scope?: string;
}

function parseSnippetFile(
  jsonText: string,
  contributionLanguage: string | undefined,
  out: ParsedSnippet[],
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    // Some extensions allow // comments or trailing commas in snippet files.
    try {
      const stripped = jsonText
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/,\s*([}\]])/g, '$1');
      parsed = JSON.parse(stripped);
    } catch {
      return;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

  for (const value of Object.values(parsed as Record<string, unknown>)) {
    if (out.length >= MAX_SNIPPETS) return;
    if (!value || typeof value !== 'object') continue;
    const snippet = value as SnippetFileEntry;
    const template = normalizeTemplate(snippet.body);
    if (!template) continue;
    const prefixes = (Array.isArray(snippet.prefix) ? snippet.prefix : [snippet.prefix])
      .filter((prefix): prefix is string => typeof prefix === 'string' && prefix.trim().length > 0)
      .map((prefix) => prefix.trim())
      .slice(0, 3);
    if (prefixes.length === 0) continue;
    const languages = mapLanguages(contributionLanguage, snippet.scope);
    const description =
      typeof snippet.description === 'string' && snippet.description.trim()
        ? snippet.description.trim()
        : '';
    for (const prefix of prefixes) {
      if (out.length >= MAX_SNIPPETS) break;
      out.push({
        label: prefix,
        template,
        description: description || prefix,
        languages,
      });
    }
  }
}

const MAX_THEMES = 8;

const THEME_COLOR_VARS: Array<[string, string[]]> = [
  ['editor.background', ['--editor-bg', '--bg']],
  ['editor.foreground', ['--editor-text', '--text-primary']],
  ['sideBar.background', ['--surface']],
  ['sideBar.foreground', ['--text-secondary']],
  ['sideBar.border', ['--border-subtle']],
  ['activityBar.background', ['--surface-raised']],
  ['activityBar.foreground', ['--text-primary']],
  ['statusBar.background', ['--statusbar-bg']],
  ['statusBar.foreground', ['--statusbar-text']],
  ['button.background', ['--accent', '--accent-strong']],
  ['focusBorder', ['--accent']],
  ['input.background', ['--surface-raised']],
  ['input.border', ['--border-subtle']],
  ['panel.border', ['--border-subtle']],
  ['editorLineNumber.foreground', ['--editor-gutter-text']],
  ['editorLineNumber.activeForeground', ['--text-secondary']],
  ['editorCursor.foreground', ['--editor-caret']],
  ['list.hoverBackground', ['--surface-hover']],
  ['list.activeSelectionBackground', ['--accent-soft']],
  ['editor.selectionBackground', ['--editor-selection']],
  ['editor.lineHighlightBackground', ['--editor-active-line']],
  ['editorGutter.background', ['--editor-gutter']],
  ['editorError.foreground', ['--danger']],
  ['editorWarning.foreground', ['--warning']],
  ['gitDecoration.addedResourceForeground', ['--success']],
  ['terminal.foreground', ['--text-primary']],
  ['tab.activeForeground', ['--text-primary']],
  ['tab.inactiveForeground', ['--text-muted']],
  ['sideBarSectionHeader.background', ['--surface-raised']],
  ['dropdown.background', ['--surface-raised']],
  ['badge.background', ['--accent-strong']],
  ['textLink.foreground', ['--accent']],
  ['panelTitle.activeForeground', ['--text-primary']],
  ['input.foreground', ['--text-primary']],
];

const TOKEN_SCOPE_VARS: Array<[RegExp, string]> = [
  [/^(keyword\.operator|punctuation|meta\.tag)/, '--syn-operator'],
  [/^(keyword|storage(\.|$))/, '--syn-keyword'],
  [/^string/, '--syn-string'],
  [/^constant/, '--syn-number'],
  [/^comment/, '--syn-comment'],
  [/^(entity\.name\.(class|type)|support\.(type|class)|entity\.other\.inherited-class)/, '--syn-type'],
  [/^(entity\.name\.function|support\.function|meta\.function-call)/, '--syn-function'],
];

function validColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  if (/^(rgb|rgba|hsl|hsla)\(/.test(trimmed)) return trimmed;
  return null;
}

function hexLuminance(color: string): number | null {
  const match = /^#([0-9a-fA-F]{6})/.exec(color);
  if (!match) return null;
  const value = parseInt(match[1]!, 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function parseThemeJson(
  jsonText: string,
  contribution: { label?: string; uiTheme?: string },
): ParsedTheme | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    try {
      const stripped = jsonText
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/,\s*([}\]])/g, '$1');
      parsed = JSON.parse(stripped);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const theme = parsed as {
    name?: string;
    type?: string;
    colors?: Record<string, unknown>;
    tokenColors?: Array<{ scope?: string | string[]; settings?: { foreground?: unknown } | string }>;
  };
  const vars: Record<string, string> = {};
  const colors = theme.colors && typeof theme.colors === 'object' ? theme.colors : {};
  for (const [vscodeKey, cssVars] of THEME_COLOR_VARS) {
    const color = validColor(colors[vscodeKey]);
    if (!color) continue;
    for (const cssVar of cssVars) vars[cssVar] = color;
  }

  if (Array.isArray(theme.tokenColors)) {
    for (const rule of theme.tokenColors) {
      if (!rule || typeof rule !== 'object') continue;
      const foreground =
        typeof rule.settings === 'string'
          ? validColor(rule.settings)
          : validColor(rule.settings?.foreground);
      if (!foreground) continue;
      const scopes = (Array.isArray(rule.scope) ? rule.scope : [rule.scope]).filter(
        (scope): scope is string => typeof scope === 'string',
      );
      for (const scope of scopes) {
        const normalized = scope.trim().toLowerCase();
        if (!normalized || normalized === '*') continue;
        for (const [pattern, cssVar] of TOKEN_SCOPE_VARS) {
          if (vars[cssVar]) continue;
          if (pattern.test(normalized)) {
            vars[cssVar] = foreground;
            break;
          }
        }
      }
    }
  }

  if (Object.keys(vars).length === 0) return null;
  const uiTheme = (contribution.uiTheme ?? theme.type ?? 'vs-dark').toLowerCase();
  const background = vars['--editor-bg'] ?? vars['--bg'] ?? '';
  const luminance = hexLuminance(background);
  const dark = uiTheme.includes('light')
    ? false
    : uiTheme.includes('dark')
      ? true
      : luminance !== null
        ? luminance < 0.5
        : true;
  const label =
    (typeof contribution.label === 'string' && contribution.label.trim()) ||
    (typeof theme.name === 'string' && theme.name.trim()) ||
    'Imported Theme';
  return { label, uiTheme, dark, vars };
}

/**
 * Parses a VSIX archive and extracts real snippet + theme contributions plus a
 * small amount of metadata. Unsupported runtime code (Node language servers,
 * etc.) is intentionally ignored; snippet and theme contributions work natively
 * in the IDE.
 */
export async function parseVsix(buffer: ArrayBuffer): Promise<ParsedVsix> {
  const reader = new ZipReader(new Uint8Array(buffer));
  const packageJson = await reader.read('extension/package.json');
  if (!packageJson) throw new Error('VSIX does not contain extension/package.json.');
  let manifest: {
    publisher?: string;
    name?: string;
    displayName?: string;
    version?: string;
    description?: string;
    main?: string;
    browser?: string;
    type?: string;
    icon?: string;
    activationEvents?: string[];
    contributes?: {
      snippets?: SnippetContribution[];
      themes?: Array<{ label?: string; uiTheme?: string; path?: string }>;
      languages?: unknown[];
      commands?: Array<{ command?: string; title?: unknown; category?: unknown }>;
    };
  };
  try {
    manifest = JSON.parse(readText(packageJson)) as typeof manifest;
  } catch {
    throw new Error('VSIX package.json is not valid JSON.');
  }

  const commands: ParsedCommandContribution[] = [];
  const rawCommands = Array.isArray(manifest.contributes?.commands)
    ? manifest.contributes!.commands!
    : [];
  for (const item of rawCommands.slice(0, 60)) {
    if (!item || typeof item.command !== 'string' || !item.command.trim()) continue;
    let title = '';
    if (typeof item.title === 'string') {
      title = item.title.trim();
    } else if (item.title && typeof item.title === 'object') {
      const localized = item.title as Record<string, unknown>;
      if (typeof localized.value === 'string') title = localized.value.trim();
      else if (typeof localized.default === 'string') title = localized.default.trim();
    }
    const category = typeof item.category === 'string' ? item.category.trim() : undefined;
    commands.push({
      command: item.command.trim(),
      title: title || item.command.trim(),
      ...(category ? { category } : {}),
    });
  }

  const languages: ParsedLanguageContribution[] = [];
  const rawLanguages = Array.isArray(manifest.contributes?.languages)
    ? manifest.contributes!.languages!
    : [];
  for (const item of rawLanguages.slice(0, 40)) {
    if (!item || typeof item !== 'object') continue;
    const lang = item as { id?: unknown; extensions?: unknown; aliases?: unknown };
    if (typeof lang.id !== 'string' || !lang.id.trim()) continue;
    const extensions = Array.isArray(lang.extensions)
      ? lang.extensions.filter((ext): ext is string => typeof ext === 'string')
      : undefined;
    const aliases = Array.isArray(lang.aliases)
      ? lang.aliases.filter((alias): alias is string => typeof alias === 'string')
      : undefined;
    languages.push({ id: lang.id.trim(), extensions, aliases });
  }

  const snippets: ParsedSnippet[] = [];
  const entryNames = new Set(reader.list());
  const contributions = Array.isArray(manifest.contributes?.snippets)
    ? manifest.contributes!.snippets!
    : [];

  const snippetPaths: Array<{ path: string; language?: string }> = [];
  for (const contribution of contributions.slice(0, MAX_SNIPPET_FILES)) {
    if (contribution && typeof contribution.path === 'string' && contribution.path.trim()) {
      snippetPaths.push({ path: contribution.path, language: contribution.language });
    }
  }

  for (const item of snippetPaths) {
    if (snippets.length >= MAX_SNIPPETS) break;
    const matches = expandContributionPaths(item.path, entryNames);
    for (const entryName of matches) {
      if (snippets.length >= MAX_SNIPPETS) break;
      if (!entryName.toLowerCase().endsWith('.json')) continue;
      try {
        const bytes = await reader.read(entryName);
        if (!bytes) continue;
        parseSnippetFile(readText(bytes), item.language, snippets);
      } catch {
        // Skip unreadable / oversized snippet files instead of failing install.
      }
    }
  }

  const themes: ParsedTheme[] = [];
  const themeContributions = Array.isArray(manifest.contributes?.themes)
    ? manifest.contributes!.themes!
    : [];
  for (const contribution of themeContributions.slice(0, MAX_THEMES)) {
    if (themes.length >= MAX_THEMES) break;
    if (!contribution || typeof contribution.path !== 'string' || !contribution.path.trim()) continue;
    const matches = expandContributionPaths(contribution.path, entryNames);
    for (const entryName of matches) {
      if (themes.length >= MAX_THEMES) break;
      if (!entryName.toLowerCase().endsWith('.json')) continue;
      try {
        const bytes = await reader.read(entryName);
        if (!bytes) continue;
        const parsedTheme = parseThemeJson(readText(bytes), contribution);
        if (parsedTheme) themes.push(parsedTheme);
      } catch {
        // Skip unreadable / oversized theme files instead of failing install.
      }
    }
  }

  // Extract the extension icon (package.json "icon") as a small data URL so
  // locally installed VSIX files also show their real logo in the UI.
  let iconDataUrl: string | undefined;
  if (typeof manifest.icon === 'string' && manifest.icon.trim()) {
    try {
      const rel = manifest.icon.trim().replace(/\\/g, '/').replace(/^\.?\//, '');
      const entryName = rel.startsWith('extension/') ? rel : `extension/${rel}`;
      if (entryNames.has(entryName)) {
        const bytes = await reader.read(entryName);
        if (bytes && bytes.byteLength > 0 && bytes.byteLength <= 160 * 1024) {
          const lower = entryName.toLowerCase();
          const mime = lower.endsWith('.svg')
            ? 'image/svg+xml'
            : lower.endsWith('.jpg') || lower.endsWith('.jpeg')
              ? 'image/jpeg'
              : lower.endsWith('.webp')
                ? 'image/webp'
                : lower.endsWith('.gif')
                  ? 'image/gif'
                  : 'image/png';
          let binary = '';
          for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
          iconDataUrl = `data:${mime};base64,${btoa(binary)}`;
        }
      }
    } catch {
      // Ignore unreadable/oversized icons; the extension still installs.
    }
  }

  return {
    snippets,
    themes,
    languageCount: Array.isArray(manifest.contributes?.languages) ? manifest.contributes!.languages!.length : 0,
    sizeBytes: buffer.byteLength,
    iconDataUrl,
    publisher: typeof manifest.publisher === 'string' ? manifest.publisher : undefined,
    name: typeof manifest.name === 'string' ? manifest.name : undefined,
    displayName: typeof manifest.displayName === 'string' ? manifest.displayName : undefined,
    version: typeof manifest.version === 'string' ? manifest.version : undefined,
    description: typeof manifest.description === 'string' ? manifest.description : undefined,
    // Prefer the browser entry when an extension ships a web-compatible build;
    // otherwise fall back to the regular Node/CommonJS entry point.
    main:
      typeof manifest.browser === 'string' && manifest.browser.trim()
        ? manifest.browser.trim()
        : typeof manifest.main === 'string' && manifest.main.trim()
          ? manifest.main.trim()
          : undefined,
    moduleType: manifest.type === 'module' ? 'esm' : undefined,
    activationEvents: Array.isArray(manifest.activationEvents)
      ? manifest.activationEvents.filter((event): event is string => typeof event === 'string')
      : undefined,
    commands,
    languages,
  };
}
