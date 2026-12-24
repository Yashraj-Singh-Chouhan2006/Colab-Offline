import React, { useEffect, useState } from 'react';
import {
  THEMES,
  ThemeOption,
  getExtensionThemes,
  getTheme,
  subscribeThemes,
} from '../themes';

export interface ThemePickerProps {
  themeId: string;
  onChange: (themeId: string) => void;
}

function ThemeSwatch({ theme }: { theme: ThemeOption }): React.ReactElement {
  return (
    <span className="theme-swatch" aria-hidden="true">
      {theme.swatch.map((color, index) => (
        <span key={`${color}-${index}`} style={{ background: color }} />
      ))}
    </span>
  );
}

interface ThemeMenuItemProps {
  theme: ThemeOption;
  active: boolean;
  note?: string;
  onSelect: (themeId: string) => void;
}

const ThemeMenuItem: React.FC<ThemeMenuItemProps> = ({ theme, active, note, onSelect }) => (
  <button
    type="button"
    role="menuitemradio"
    aria-checked={active}
    className={`theme-picker__option ${active ? 'is-active' : ''}`}
    onClick={(event) => {
      onSelect(theme.id);
      const details = event.currentTarget.closest('details');
      if (details) details.open = false;
    }}
  >
    <ThemeSwatch theme={theme} />
    <span className="theme-picker__name">
      {theme.name}
      {note && <small className="theme-picker__source">{note}</small>}
    </span>
    <span className="theme-picker__mode">{theme.dark ? 'Dark' : 'Light'}</span>
    {active && <span className="theme-picker__check">✓</span>}
  </button>
);

export const ThemePicker: React.FC<ThemePickerProps> = ({ themeId, onChange }) => {
  const [extensionThemes, setExtensionThemes] = useState(() => getExtensionThemes());
  useEffect(() => subscribeThemes(() => setExtensionThemes(getExtensionThemes())), []);

  const active = getTheme(themeId);
  const activeIsCustom = extensionThemes.some((theme) => theme.id === themeId);
  const darkThemes = THEMES.filter((theme) => theme.dark);
  const lightThemes = THEMES.filter((theme) => !theme.dark);
  const partialActive = extensionThemes.find((theme) => theme.id === themeId)?.partial;

  return (
    <details className="theme-picker">
      <summary className="theme-picker__trigger" title="Change color theme">
        <ThemeSwatch theme={active} />
        <span>{active.name}</span>
        <span className="theme-picker__chevron">▾</span>
      </summary>
      <div className="theme-picker__menu" role="menu" aria-label="Color themes">
        {partialActive && (
          <div className="theme-picker__notice">
            Imported theme — only workbench + syntax colors mapped from the extension are shown.
          </div>
        )}
        {extensionThemes.length > 0 && (
          <>
            <div className="theme-picker__eyebrow">
              Imported ({extensionThemes.length})
            </div>
            {extensionThemes.map((theme) => (
              <ThemeMenuItem
                key={theme.id}
                theme={theme}
                active={theme.id === themeId}
                note={theme.partial ? `${theme.extensionName} · partial mapping` : theme.extensionName}
                onSelect={onChange}
              />
            ))}
          </>
        )}
        <div className="theme-picker__eyebrow">Dark themes ({darkThemes.length})</div>
        {darkThemes.map((theme) => (
          <ThemeMenuItem
            key={theme.id}
            theme={theme}
            active={!activeIsCustom && theme.id === themeId}
            onSelect={onChange}
          />
        ))}
        <div className="theme-picker__eyebrow">Light themes ({lightThemes.length})</div>
        {lightThemes.map((theme) => (
          <ThemeMenuItem
            key={theme.id}
            theme={theme}
            active={!activeIsCustom && theme.id === themeId}
            onSelect={onChange}
          />
        ))}
      </div>
    </details>
  );
};
