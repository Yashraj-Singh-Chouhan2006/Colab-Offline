/**
 * Prettier config discovery for OfflineMesh.
 *
 * Reads workspace-level formatting configuration (.prettierrc*, .editorconfig,
 * EditorSettings tabSize) so Format Document respects the project's style,
 * not hardcoded defaults.
 */

import { getApiBase } from '../lib/api-client';

export interface ResolvedPrettierConfig {
  parser: string;
  loadPlugins: Array<() => Promise<unknown>>;
  options: Record<string, unknown>;
}

const babel = () => import('prettier/plugins/babel');
const estree = () => import('prettier/plugins/estree');
const typescript = () => import('prettier/plugins/typescript');
const postcss = () => import('prettier/plugins/postcss');
const html = () => import('prettier/plugins/html');
const markdown = () => import('prettier/plugins/markdown');
const yaml = () => import('prettier/plugins/yaml');

/** Resolve parser + plugins + base options from file extension + workspace config. */
export function resolvePrettierConfig(
  filePath: string,
  workspaceOptions: Record<string, unknown> = {},
): ResolvedPrettierConfig | null {
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath;
  const lower = fileName.toLowerCase();
  const ext = lower.includes('.') ? lower.split('.').pop()! : '';

  const babelConfig: ResolvedPrettierConfig = {
    parser: 'babel',
    loadPlugins: [babel, estree],
    options: { ...workspaceOptions },
  };
  const tsConfig: ResolvedPrettierConfig = {
    parser: 'typescript',
    loadPlugins: [typescript, estree],
    options: { ...workspaceOptions },
  };

  switch (ext) {
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return babelConfig;
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      return tsConfig;
    case 'json':
    case 'jsonc':
      return {
        parser: 'json',
        loadPlugins: [babel, estree],
        options: { ...workspaceOptions },
      };
    case 'css':
      return { parser: 'css', loadPlugins: [postcss], options: { ...workspaceOptions } };
    case 'scss':
      return { parser: 'scss', loadPlugins: [postcss], options: { ...workspaceOptions } };
    case 'less':
      return { parser: 'less', loadPlugins: [postcss], options: { ...workspaceOptions } };
    case 'html':
    case 'htm':
    case 'vue':
      return {
        parser: 'html',
        loadPlugins: [html, babel, estree, postcss],
        options: { ...workspaceOptions },
      };
    case 'md':
    case 'markdown':
    case 'mdx':
      return {
        parser: 'markdown',
        loadPlugins: [markdown, babel, estree, postcss, html],
        options: { ...workspaceOptions },
      };
    case 'yml':
    case 'yaml':
      return { parser: 'yaml', loadPlugins: [yaml], options: { ...workspaceOptions } };
    default:
      return null;
  }
}

/**
 * Reads .prettierrc / .prettierrc.json / .prettierrc.yaml / prettier.config.js
 * from the workspace file listing (which already includes real disk contents).
 * Returns {} when not available so callers fall back to defaults.
 */
export async function loadWorkspacePrettierConfig(): Promise<Record<string, unknown>> {
  const files = await fetchWorkspaceFiles();
  if (!files) return {};

  const candidates = [
    '.prettierrc',
    '.prettierrc.json',
    '.prettierrc.yaml',
    '.prettierrc.yml',
    '.prettierrc.toml',
    'prettier.config.js',
    'prettier.config.cjs',
  ];
  for (const name of candidates) {
    const match = files.find(
      (file) => file.path.replace(/\\/g, '/') === name || file.path.endsWith(`/${name}`),
    );
    if (!match) continue;
    if (name.endsWith('.yaml') || name.endsWith('.yml')) {
      const parsed = parseSimpleYaml(match.content);
      if (parsed) return parsed;
      continue;
    }
    if (name.endsWith('.js') || name.endsWith('.cjs')) {
      const js = parsePrettierConfigJS(match.content);
      if (js) return js;
      continue;
    }
    const parsed = parsePrettierConfigFile(match.content, match.path);
    if (parsed) return parsed;
  }
  return {};
}

interface WorkspaceFileEntry {
  path: string;
  content: string;
}

async function fetchWorkspaceFiles(): Promise<WorkspaceFileEntry[] | null> {
  try {
    const res = await fetch(`${getApiBase()}/api/v1/workspace/files`, {
      cache: 'no-cache',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { files?: WorkspaceFileEntry[] };
    return Array.isArray(data.files) ? data.files : null;
  } catch {
    return null;
  }
}

/** Minimal top-level key: value YAML parser for .prettierrc.yaml. */
function parseSimpleYaml(text: string): Record<string, unknown> | null {
  const result: Record<string, unknown> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line || line.startsWith('-')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const raw = line.slice(idx + 1).trim();
    if (!raw) continue;
    if (raw === 'true') result[key] = true;
    else if (raw === 'false') result[key] = false;
    else if (/^-?\d+(\.\d+)?$/.test(raw)) result[key] = Number(raw);
    else if (
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
    ) {
      result[key] = raw.slice(1, -1);
    } else {
      result[key] = raw;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

function parsePrettierConfigFile(text: string, path: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // .prettierrc without .json may still be JSON; try stripping comments.
    try {
      const stripped = trimmed
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(stripped);
    } catch {
      return null;
    }
  }
}

function parsePrettierConfigJS(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // Very conservative: only handle `module.exports = { ... }` object literals.
  const m = trimmed.match(/module\.exports\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
  if (!m) return null;
  try {
    // Safe-ish eval of a plain object literal using Function constructor.
    const fn = new Function(`return ${m[1]};`);
    const result = fn();
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      return result as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed config.
  }
  return null;
}
