import React from 'react';
import { THEMES, ThemeOption, getTheme } from '../themes';

export interface ThemePickerProps {
  themeId: string;
  onChange: (themeId: string) => void;
}

function ThemeSwatch({ theme }: { theme: ThemeOption }): React.ReactElement {
  return (
    <span className="theme-swatch" aria-hidden="true">
      {theme.swatch.map((color) => (
        <span key={color} style={{ background: color }} />
      ))}
    </span>
  );
}

export const ThemePicker: React.FC<ThemePickerProps> = ({ themeId, onChange }) => {
  const active = getTheme(themeId);

  return (
    <details className="theme-picker">
      <summary className="theme-picker__trigger" title="Change color theme">
        <ThemeSwatch theme={active} />
        <span>{active.name}</span>
        <span className="theme-picker__chevron">▾</span>
      </summary>
      <div className="theme-picker__menu" role="menu" aria-label="Color themes">
        <div className="theme-picker__eyebrow">Color theme</div>
        {THEMES.map((theme) => (
          <button
            key={theme.id}
            type="button"
            role="menuitemradio"
            aria-checked={theme.id === themeId}
            className={`theme-picker__option ${theme.id === themeId ? 'is-active' : ''}`}
            onClick={(event) => {
              onChange(theme.id);
              const details = event.currentTarget.closest('details');
              if (details) details.open = false;
            }}
          >
            <ThemeSwatch theme={theme} />
            <span className="theme-picker__name">{theme.name}</span>
            <span className="theme-picker__mode">{theme.dark ? 'Dark' : 'Light'}</span>
            {theme.id === themeId && <span className="theme-picker__check">✓</span>}
          </button>
        ))}
      </div>
    </details>
  );
};
