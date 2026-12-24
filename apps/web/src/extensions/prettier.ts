import type { Plugin } from 'prettier';
import { isExtensionInstalled } from './marketplace';
import { resolvePrettierConfig, loadWorkspacePrettierConfig } from './formatter-config';

export const PRETTIER_EXTENSION_ID = 'esbenp.prettier-vscode';

export function isPrettierInstalled(): boolean {
  return isExtensionInstalled(PRETTIER_EXTENSION_ID);
}

export interface PrettierFormatResult {
  formatted: string | null;
  reason?: string;
  usedPrettier: boolean;
}

/**
 * Formats a document using the bundled Prettier standalone build when the
 * real `esbenp.prettier-vscode` marketplace extension is installed.
 *
 * Resolves per-file parser/plugins and merges workspace Prettier config
 * (.prettierrc*, prettier.config.js) with editor settings (tabWidth).
 */
export async function formatWithPrettier(
  source: string,
  filePath: string,
  options: { tabWidth?: number; printWidth?: number } = {},
): Promise<PrettierFormatResult> {
  if (!isPrettierInstalled()) {
    return {
      formatted: null,
      usedPrettier: false,
      reason:
        'Prettier extension not installed — trimmed whitespace only. Install "Prettier - Code formatter" from Extensions for full formatting.',
    };
  }

  const config = resolvePrettierConfig(filePath);
  if (!config) {
    const ext = filePath.includes('.') ? filePath.split('.').pop() : filePath;
    return {
      formatted: null,
      usedPrettier: false,
      reason: `Prettier does not support .${ext} files — trimmed whitespace only.`,
    };
  }

  // Merge workspace config (fetched once lazily) with editor overrides.
  const workspaceOptions = await loadWorkspacePrettierConfig();
  const mergedOptions: Record<string, unknown> = {
    ...workspaceOptions,
    ...config.options,
    tabWidth: options.tabWidth ?? 2,
    printWidth: options.printWidth ?? 100,
    filepath: filePath,
  };
  // Remove keys prettier doesn't accept as top-level format options.
  delete mergedOptions.filepath;

  try {
    const prettier = await import('prettier/standalone');
    const plugins = await Promise.all(config.loadPlugins.map((loader) => loader()));
    const formatted = await prettier.format(source, {
      parser: config.parser,
      plugins: plugins as Plugin[],
      ...mergedOptions,
    });
    return { formatted, usedPrettier: true };
  } catch (err) {
    return {
      formatted: null,
      usedPrettier: false,
      reason: `Prettier error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
