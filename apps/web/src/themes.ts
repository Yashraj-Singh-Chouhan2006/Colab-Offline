export interface ThemeOption {
  id: string;
  name: string;
  dark: boolean;
  swatch: [string, string, string];
}

export interface ExtensionThemeOption extends ThemeOption {
  extensionId: string;
  extensionName: string;
  vars: Record<string, string>;
  /** Imported VS Code themes only map a subset of workbench/token colors. */
  partial?: boolean;
}

export interface ExtensionThemeInput {
  label: string;
  dark: boolean;
  vars: Record<string, string>;
}

export const THEMES: ThemeOption[] = [
  {
    id: 'midnight',
    name: 'Midnight (Default Dark)',
    dark: true,
    swatch: ['#0b1220', '#1e293b', '#60a5fa'],
  },
  {
    id: 'dracula',
    name: 'Dracula',
    dark: true,
    swatch: ['#282a36', '#44475a', '#ff79c6'],
  },
  {
    id: 'nord',
    name: 'Nord',
    dark: true,
    swatch: ['#2e3440', '#3b4252', '#88c0d0'],
  },
  {
    id: 'monokai',
    name: 'Monokai',
    dark: true,
    swatch: ['#272822', '#3e3d32', '#a6e22e'],
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    dark: true,
    swatch: ['#1a1b26', '#24283b', '#7aa2f7'],
  },
  {
    id: 'one-dark',
    name: 'One Dark Pro',
    dark: true,
    swatch: ['#282c34', '#3e4451', '#61afef'],
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    dark: true,
    swatch: ['#1e1e2e', '#313244', '#cba6f7'],
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    dark: true,
    swatch: ['#282828', '#3c3836', '#fabd2f'],
  },
  {
    id: 'ayu-mirage',
    name: 'Ayu Mirage',
    dark: true,
    swatch: ['#1f2430', '#2d3441', '#ffcc66'],
  },
  {
    id: 'rose-pine',
    name: 'Rosé Pine',
    dark: true,
    swatch: ['#191724', '#26233a', '#ebbcba'],
  },
  {
    id: 'synthwave-84',
    name: "Synthwave '84",
    dark: true,
    swatch: ['#262335', '#3c355a', '#ff7edb'],
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    dark: true,
    swatch: ['#002b36', '#073642', '#268bd2'],
  },
  {
    id: 'github-dark',
    name: 'GitHub Dark',
    dark: true,
    swatch: ['#0d1117', '#21262d', '#58a6ff'],
  },
  {
    id: 'github-light',
    name: 'GitHub Light',
    dark: false,
    swatch: ['#ffffff', '#f6f8fa', '#0969da'],
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    dark: false,
    swatch: ['#fdf6e3', '#eee8d5', '#268bd2'],
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    dark: false,
    swatch: ['#eff1f5', '#dce0e8', '#8839ef'],
  },
  {
    id: 'min-light',
    name: 'Min Light',
    dark: false,
    swatch: ['#ffffff', '#e8e8e8', '#2f6feb'],
  },
];

export const DEFAULT_THEME_ID = 'midnight';
export const DEFAULT_LIGHT_THEME_ID = 'github-light';

const EXTENSION_THEMES_KEY = 'offlinemesh.extensionThemes.v1';

/** All CSS custom properties an imported VS Code theme is allowed to override. */
export const EXTENSION_THEME_PROPS: string[] = [
  '--bg',
  '--surface',
  '--surface-raised',
  '--surface-hover',
  '--border-subtle',
  '--border-strong',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--accent',
  '--accent-strong',
  '--accent-soft',
  '--success',
  '--danger',
  '--warning',
  '--editor-bg',
  '--editor-text',
  '--editor-gutter',
  '--editor-gutter-text',
  '--editor-caret',
  '--editor-selection',
  '--editor-active-line',
  '--editor-bracket-match',
  '--syn-keyword',
  '--syn-string',
  '--syn-number',
  '--syn-comment',
  '--syn-type',
  '--syn-function',
  '--syn-operator',
  '--statusbar-bg',
  '--statusbar-text',
];

const themeListeners = new Set<() => void>();

function notifyThemeListeners(): void {
  themeListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Ignore subscriber failures.
    }
  });
}

export function subscribeThemes(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
}

export function getExtensionThemes(): ExtensionThemeOption[] {
  try {
    const raw = window.localStorage.getItem(EXTENSION_THEMES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ExtensionThemeOption =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as ExtensionThemeOption).id === 'string' &&
        typeof (item as ExtensionThemeOption).name === 'string' &&
        Boolean((item as ExtensionThemeOption).vars) &&
        typeof (item as ExtensionThemeOption).vars === 'object',
    );
  } catch {
    return [];
  }
}

function persistExtensionThemes(themes: ExtensionThemeOption[]): void {
  try {
    window.localStorage.setItem(EXTENSION_THEMES_KEY, JSON.stringify(themes));
  } catch {
    // Storage full: themes stay active for the current session via DOM styles.
  }
  notifyThemeListeners();
}

/** Registers the themes unpacked from an installed marketplace extension. */
export function registerExtensionThemes(
  extensionId: string,
  extensionName: string,
  themes: ExtensionThemeInput[],
): ExtensionThemeOption[] {
  const existing = getExtensionThemes().filter((theme) => theme.extensionId !== extensionId);
  const added: ExtensionThemeOption[] = themes.map((theme, index) => {
    const bg = theme.vars['--editor-bg'] ?? theme.vars['--bg'] ?? (theme.dark ? '#0b1220' : '#ffffff');
    const surface = theme.vars['--surface'] ?? (theme.dark ? '#1e293b' : '#f6f8fa');
    const accent = theme.vars['--accent'] ?? (theme.dark ? '#60a5fa' : '#0969da');
    return {
      id: `ext:${extensionId}:${index}`,
      extensionId,
      extensionName,
      name: theme.label,
      dark: theme.dark,
      swatch: [bg, surface, accent],
      vars: theme.vars,
      partial: true,
    };
  });
  persistExtensionThemes([...existing, ...added]);
  return added;
}

export function removeExtensionThemes(extensionId: string): void {
  const existing = getExtensionThemes();
  const next = existing.filter((theme) => theme.extensionId !== extensionId);
  if (next.length !== existing.length) persistExtensionThemes(next);
}

export function getTheme(themeId: string): ThemeOption {
  const custom = getExtensionThemes().find((theme) => theme.id === themeId);
  if (custom) {
    return {
      id: custom.id,
      name: custom.name,
      dark: custom.dark,
      swatch: custom.swatch,
    };
  }
  return THEMES.find((theme) => theme.id === themeId) ?? THEMES[0]!;
}

export function applyTheme(themeId: string, root: HTMLElement = document.documentElement): void {
  const custom = getExtensionThemes().find((theme) => theme.id === themeId);
  for (const prop of EXTENSION_THEME_PROPS) root.style.removeProperty(prop);
  if (custom) {
    root.dataset.theme = custom.dark ? DEFAULT_THEME_ID : DEFAULT_LIGHT_THEME_ID;
    root.style.colorScheme = custom.dark ? 'dark' : 'light';
    for (const [prop, value] of Object.entries(custom.vars)) {
      if (EXTENSION_THEME_PROPS.includes(prop)) root.style.setProperty(prop, value);
    }
    return;
  }
  const theme = THEMES.find((item) => item.id === themeId) ?? THEMES[0]!;
  root.dataset.theme = theme.id;
  root.style.colorScheme = theme.dark ? 'dark' : 'light';
}
