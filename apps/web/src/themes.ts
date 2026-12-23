export interface ThemeOption {
  id: string;
  name: string;
  dark: boolean;
  swatch: [string, string, string];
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
];

export const DEFAULT_THEME_ID = 'midnight';

export function getTheme(themeId: string): ThemeOption {
  return THEMES.find((theme) => theme.id === themeId) ?? THEMES[0]!;
}

export function applyTheme(themeId: string, root: HTMLElement = document.documentElement): void {
  const theme = getTheme(themeId);
  root.dataset.theme = theme.id;
  root.style.colorScheme = theme.dark ? 'dark' : 'light';
}
