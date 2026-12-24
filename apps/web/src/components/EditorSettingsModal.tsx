import React, { useEffect, useState } from 'react';
import { THEMES, getExtensionThemes, subscribeThemes } from '../themes';

export interface EditorSettings {
  fontSize: number;
  tabSize: 2 | 4;
  wordWrap: boolean;
  minimap: boolean;
  typingEffects: boolean;
  autoRecommend: boolean;
  formatOnSave: boolean;
  groqApiKey: string;
  groqModel: string;
}

export interface EditorSettingsModalProps {
  open: boolean;
  onClose: () => void;
  settings: EditorSettings;
  themeId: string;
  onThemeChange: (id: string) => void;
  onUpdateSettings: (patch: Partial<EditorSettings>) => void;
}

export const EditorSettingsModal: React.FC<EditorSettingsModalProps> = ({
  open,
  onClose,
  settings,
  themeId,
  onThemeChange,
  onUpdateSettings,
}) => {
  const [importedThemes, setImportedThemes] = useState(() => getExtensionThemes());
  useEffect(() => subscribeThemes(() => setImportedThemes(getExtensionThemes())), []);
  if (!open) return null;

  return (
    <div
      className="command-palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Editor Settings"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="settings-modal">
        <div className="settings-modal__header">
          <h2>Editor Settings</h2>
          <button type="button" onClick={onClose} aria-label="Close Settings">
            ✕
          </button>
        </div>

        <div className="settings-modal__body">
          <label className="settings-row">
            <span>Color Theme</span>
            <select value={themeId} onChange={(e) => onThemeChange(e.target.value)}>
              {importedThemes.length > 0 && (
                <optgroup label="Imported from extensions">
                  {importedThemes.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.extensionName})
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Dark themes">
                {THEMES.filter((t) => t.dark).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Light themes">
                {THEMES.filter((t) => !t.dark).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>

          <label className="settings-row">
            <span>Font Size ({settings.fontSize}px)</span>
            <input
              type="range"
              min={12}
              max={18}
              value={settings.fontSize}
              onChange={(e) => onUpdateSettings({ fontSize: Number(e.target.value) })}
            />
          </label>

          <label className="settings-row">
            <span>Tab Size</span>
            <select
              value={settings.tabSize}
              onChange={(e) => onUpdateSettings({ tabSize: Number(e.target.value) as 2 | 4 })}
            >
              <option value={2}>2 spaces</option>
              <option value={4}>4 spaces</option>
            </select>
          </label>

          <label className="settings-row">
            <span>Word Wrap</span>
            <input
              type="checkbox"
              checked={settings.wordWrap}
              onChange={(e) => onUpdateSettings({ wordWrap: e.target.checked })}
            />
          </label>

          <label className="settings-row">
            <span>Code Minimap</span>
            <input
              type="checkbox"
              checked={settings.minimap}
              onChange={(e) => onUpdateSettings({ minimap: e.target.checked })}
            />
          </label>

          <label className="settings-row">
            <span>Typing Sparks &amp; Caret Pulse</span>
            <input
              type="checkbox"
              checked={settings.typingEffects}
              onChange={(e) => onUpdateSettings({ typingEffects: e.target.checked })}
            />
          </label>

          <label className="settings-row">
            <span>Auto Recommendations (IntelliSense)</span>
            <input
              type="checkbox"
              checked={settings.autoRecommend}
              onChange={(e) => onUpdateSettings({ autoRecommend: e.target.checked })}
            />
          </label>

          <label className="settings-row">
            <span>Format on Save (Prettier)</span>
            <input
              type="checkbox"
              checked={settings.formatOnSave}
              onChange={(e) => onUpdateSettings({ formatOnSave: e.target.checked })}
            />
          </label>

          <label className="settings-row">
            <span>Groq API Key (optional override)</span>
            <input
              type="password"
              placeholder="gsk_..."
              value={settings.groqApiKey}
              onChange={(e) => onUpdateSettings({ groqApiKey: e.target.value })}
            />
          </label>

          <label className="settings-row">
            <span>Groq Model</span>
            <select
              value={settings.groqModel}
              onChange={(e) => onUpdateSettings({ groqModel: e.target.value })}
            >
              <option value="openai/gpt-oss-20b">openai/gpt-oss-20b (Fast)</option>
              <option value="openai/gpt-oss-120b">openai/gpt-oss-120b</option>
              <option value="qwen/qwen3.8-27b">qwen/qwen3.8-27b</option>
            </select>
          </label>
          <p className="settings-hint">
            AI ghost text (Tab to accept) uses the provider, key and model selected in the AI Agent
            panel (TokenRouter, Groq, OpenRouter, OpenAI, Ollama, Custom). Leave the key above empty
            to use that provider; entering a Groq key here overrides it.
          </p>
        </div>
      </div>
    </div>
  );
};
