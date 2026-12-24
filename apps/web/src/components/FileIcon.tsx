import React from 'react';

export interface FileIconProps {
  /** File name or path; only the basename is used for detection. */
  name: string;
  kind?: 'file' | 'folder' | 'folder-open';
  size?: number;
  className?: string;
}

interface BadgeSpec {
  label: string;
  bg: string;
  fg: string;
  /** Optional custom font size for 1-3 character glyphs. */
  font?: number;
}

const EXT_ICONS: Record<string, BadgeSpec> = {
  py: { label: 'Py', bg: '#3776AB', fg: '#ffffff' },
  pyw: { label: 'Py', bg: '#3776AB', fg: '#ffffff' },
  pyi: { label: 'Py', bg: '#3776AB', fg: '#ffffff' },
  ipynb: { label: 'NB', bg: '#F37626', fg: '#ffffff' },
  js: { label: 'JS', bg: '#F7DF1E', fg: '#111827' },
  jsx: { label: 'JS', bg: '#F7DF1E', fg: '#111827' },
  mjs: { label: 'JS', bg: '#F7DF1E', fg: '#111827' },
  cjs: { label: 'JS', bg: '#F7DF1E', fg: '#111827' },
  ts: { label: 'TS', bg: '#3178C6', fg: '#ffffff' },
  tsx: { label: 'TS', bg: '#3178C6', fg: '#ffffff' },
  mts: { label: 'TS', bg: '#3178C6', fg: '#ffffff' },
  cts: { label: 'TS', bg: '#3178C6', fg: '#ffffff' },
  json: { label: '{}', bg: '#EAB308', fg: '#1f2937' },
  jsonc: { label: '{}', bg: '#EAB308', fg: '#1f2937' },
  html: { label: '<>', bg: '#E34F26', fg: '#ffffff' },
  htm: { label: '<>', bg: '#E34F26', fg: '#ffffff' },
  xml: { label: '<>', bg: '#8B5CF6', fg: '#ffffff' },
  svg: { label: 'SVG', bg: '#F59E0B', fg: '#ffffff', font: 3.3 },
  css: { label: '#', bg: '#1572B6', fg: '#ffffff' },
  scss: { label: '#', bg: '#C76494', fg: '#ffffff' },
  sass: { label: '#', bg: '#C76494', fg: '#ffffff' },
  less: { label: '#', bg: '#2A4E8C', fg: '#ffffff' },
  md: { label: 'MD', bg: '#519ABA', fg: '#ffffff', font: 4.3 },
  mdx: { label: 'MD', bg: '#519ABA', fg: '#ffffff', font: 4.3 },
  markdown: { label: 'MD', bg: '#519ABA', fg: '#ffffff', font: 4.3 },
  c: { label: 'C', bg: '#659AD2', fg: '#ffffff' },
  h: { label: 'H', bg: '#8E44AD', fg: '#ffffff' },
  cpp: { label: 'C+', bg: '#659AD2', fg: '#ffffff', font: 4.6 },
  cc: { label: 'C+', bg: '#659AD2', fg: '#ffffff', font: 4.6 },
  cxx: { label: 'C+', bg: '#659AD2', fg: '#ffffff', font: 4.6 },
  hpp: { label: 'H+', bg: '#8E44AD', fg: '#ffffff', font: 4.6 },
  cs: { label: 'C#', bg: '#68217A', fg: '#ffffff', font: 4.6 },
  java: { label: 'J', bg: '#E76F00', fg: '#ffffff' },
  class: { label: 'J', bg: '#E76F00', fg: '#ffffff' },
  kt: { label: 'K', bg: '#7F52FF', fg: '#ffffff' },
  kts: { label: 'K', bg: '#7F52FF', fg: '#ffffff' },
  rb: { label: 'Rb', bg: '#CC342D', fg: '#ffffff' },
  dart: { label: 'D', bg: '#0175C2', fg: '#ffffff' },
  go: { label: 'Go', bg: '#00ADD8', fg: '#ffffff' },
  rs: { label: 'Rs', bg: '#DEA584', fg: '#1f2937' },
  php: { label: 'Ph', bg: '#777BB4', fg: '#ffffff' },
  swift: { label: 'Sw', bg: '#F05138', fg: '#ffffff' },
  vue: { label: 'V', bg: '#41B883', fg: '#ffffff' },
  svelte: { label: 'S', bg: '#FF3E00', fg: '#ffffff' },
  sh: { label: '>_', bg: '#16A34A', fg: '#ffffff' },
  bash: { label: '>_', bg: '#16A34A', fg: '#ffffff' },
  zsh: { label: '>_', bg: '#16A34A', fg: '#ffffff' },
  ps1: { label: '>_', bg: '#2563EB', fg: '#ffffff' },
  cmd: { label: '>_', bg: '#2B2B2B', fg: '#ffffff' },
  bat: { label: '>_', bg: '#16A34A', fg: '#ffffff' },
  env: { label: 'ENV', bg: '#ECD53F', fg: '#111827', font: 3.0 },
  yml: { label: 'YML', bg: '#CB171E', fg: '#ffffff', font: 3.1 },
  yaml: { label: 'YML', bg: '#CB171E', fg: '#ffffff', font: 3.1 },
  toml: { label: 'TML', bg: '#9C4221', fg: '#ffffff', font: 3.1 },
  ini: { label: 'CFG', bg: '#607D8B', fg: '#ffffff', font: 3.1 },
  cfg: { label: 'CFG', bg: '#607D8B', fg: '#ffffff', font: 3.1 },
  conf: { label: 'CFG', bg: '#607D8B', fg: '#ffffff', font: 3.1 },
  properties: { label: 'CFG', bg: '#607D8B', fg: '#ffffff', font: 3.1 },
  pdf: { label: 'PDF', bg: '#E53935', fg: '#ffffff', font: 3.3 },
  db: { label: 'DB', bg: '#00758F', fg: '#ffffff' },
  sqlite: { label: 'DB', bg: '#00758F', fg: '#ffffff' },
  sqlite3: { label: 'DB', bg: '#00758F', fg: '#ffffff' },
  sql: { label: 'SQL', bg: '#336791', fg: '#ffffff', font: 3.1 },
  lock: { label: 'LCK', bg: '#6B7280', fg: '#ffffff', font: 3.3 },
  zip: { label: 'ZIP', bg: '#8E6E53', fg: '#ffffff', font: 3.4 },
  rar: { label: 'ZIP', bg: '#8E6E53', fg: '#ffffff', font: 3.4 },
  gz: { label: 'ZIP', bg: '#8E6E53', fg: '#ffffff', font: 3.4 },
  tar: { label: 'ZIP', bg: '#8E6E53', fg: '#ffffff', font: 3.4 },
  '7z': { label: 'ZIP', bg: '#8E6E53', fg: '#ffffff', font: 3.4 },
  txt: { label: 'TXT', bg: '#78909C', fg: '#ffffff', font: 3.3 },
  log: { label: 'LOG', bg: '#78909C', fg: '#ffffff', font: 3.3 },
  csv: { label: 'CSV', bg: '#1B8A5A', fg: '#ffffff', font: 3.2 },
  png: { label: 'IMG', bg: '#26A69A', fg: '#ffffff', font: 3.1 },
  jpg: { label: 'IMG', bg: '#26A69A', fg: '#ffffff', font: 3.1 },
  jpeg: { label: 'IMG', bg: '#26A69A', fg: '#ffffff', font: 3.1 },
  gif: { label: 'IMG', bg: '#26A69A', fg: '#ffffff', font: 3.1 },
  webp: { label: 'IMG', bg: '#26A69A', fg: '#ffffff', font: 3.1 },
  bmp: { label: 'IMG', bg: '#26A69A', fg: '#ffffff', font: 3.1 },
  ico: { label: 'ICO', bg: '#26A69A', fg: '#ffffff', font: 3.2 },
  mp4: { label: '▶', bg: '#9C27B0', fg: '#ffffff' },
  mp3: { label: '♪', bg: '#9C27B0', fg: '#ffffff' },
  wav: { label: '♪', bg: '#9C27B0', fg: '#ffffff' },
  avi: { label: '▶', bg: '#9C27B0', fg: '#ffffff' },
  mov: { label: '▶', bg: '#9C27B0', fg: '#ffffff' },
  woff: { label: 'F', bg: '#795548', fg: '#ffffff' },
  woff2: { label: 'F', bg: '#795548', fg: '#ffffff' },
  ttf: { label: 'F', bg: '#795548', fg: '#ffffff' },
  otf: { label: 'F', bg: '#795548', fg: '#ffffff' },
  wasm: { label: 'W', bg: '#654FF0', fg: '#ffffff' },
  graphql: { label: 'GQ', bg: '#E10098', fg: '#ffffff' },
  gql: { label: 'GQ', bg: '#E10098', fg: '#ffffff' },
  proto: { label: 'PB', bg: '#4285F4', fg: '#ffffff' },
  diff: { label: '±', bg: '#6B7280', fg: '#ffffff' },
  patch: { label: '±', bg: '#6B7280', fg: '#ffffff' },
  tex: { label: 'TeX', bg: '#008080', fg: '#ffffff', font: 3.3 },
  r: { label: 'R', bg: '#276DC3', fg: '#ffffff' },
  jl: { label: 'JL', bg: '#9558B2', fg: '#ffffff' },
  lua: { label: 'Lua', bg: '#000080', fg: '#ffffff', font: 3.3 },
  pl: { label: 'Pl', bg: '#39457E', fg: '#ffffff' },
  ex: { label: 'Ex', bg: '#6E4A7E', fg: '#ffffff' },
  exs: { label: 'Ex', bg: '#6E4A7E', fg: '#ffffff' },
  erl: { label: 'Er', bg: '#B83998', fg: '#ffffff' },
  hs: { label: 'Hs', bg: '#5D4F85', fg: '#ffffff' },
  scala: { label: 'Sc', bg: '#DC322F', fg: '#ffffff' },
  groovy: { label: 'Gr', bg: '#4298B8', fg: '#ffffff' },
  gradle: { label: 'Gr', bg: '#02303A', fg: '#ffffff' },
  bat_: { label: '>_', bg: '#16A34A', fg: '#ffffff' },
};

const NAME_ICONS: Array<{ test: RegExp; icon: BadgeSpec }> = [
  { test: /^package\.json$/i, icon: { label: 'npm', bg: '#CB3837', fg: '#ffffff', font: 3.2 } },
  { test: /^package-lock\.json$/i, icon: { label: 'npm', bg: '#9E2A2B', fg: '#ffffff', font: 3.2 } },
  { test: /^vite\.config\.[cm]?[jt]s$/i, icon: { label: 'V', bg: '#646CFF', fg: '#ffffff' } },
  { test: /^tsconfig.*\.json$/i, icon: { label: 'TS', bg: '#3178C6', fg: '#ffffff' } },
  { test: /^requirements.*\.txt$/i, icon: { label: 'Py', bg: '#3776AB', fg: '#ffffff' } },
  { test: /^readme(\..*)?$/i, icon: { label: 'MD', bg: '#519ABA', fg: '#ffffff', font: 4.3 } },
  { test: /^\.git(ignore|attributes|modules|config)$/i, icon: { label: 'git', bg: '#F05032', fg: '#ffffff', font: 3.4 } },
  { test: /^\.env(\.|$)/i, icon: { label: 'ENV', bg: '#ECD53F', fg: '#111827', font: 3.0 } },
  { test: /^dockerfile$/i, icon: { label: 'Dk', bg: '#2496ED', fg: '#ffffff' } },
  { test: /^docker-compose/i, icon: { label: 'Dk', bg: '#2496ED', fg: '#ffffff' } },
  { test: /^makefile$/i, icon: { label: 'MK', bg: '#6D8086', fg: '#ffffff' } },
  { test: /^license(\.|$)/i, icon: { label: 'L', bg: '#64748B', fg: '#ffffff' } },
];

function resolveFileIcon(name: string): BadgeSpec {
  const base = name.replace(/\\/g, '/').split('/').pop() ?? name;
  for (const entry of NAME_ICONS) {
    if (entry.test.test(base)) return entry.icon;
  }
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot > 0) {
    const ext = lower.slice(dot + 1);
    if (EXT_ICONS[ext]) return EXT_ICONS[ext]!;
  }
  if (base.startsWith('.')) {
    return { label: 'CFG', bg: '#607D8B', fg: '#ffffff', font: 3.1 };
  }
  if (dot > 0) {
    const ext = lower.slice(dot + 1).toUpperCase();
    return { label: ext.slice(0, 2), bg: '#64748B', fg: '#ffffff' };
  }
  return { label: 'F', bg: '#64748B', fg: '#ffffff' };
}

export const FileIcon: React.FC<FileIconProps> = ({
  name,
  kind = 'file',
  size = 16,
  className,
}) => {
  if (kind === 'folder' || kind === 'folder-open') {
    return (
      <span
        className={`file-icon file-icon--folder ${className ?? ''}`.trim()}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
          <path
            d="M1.5 4.1c0-.72.58-1.3 1.3-1.3h3.02l1.32 1.45h6.06c.72 0 1.3.58 1.3 1.3v6.35c0 .72-.58 1.3-1.3 1.3H2.8c-.72 0-1.3-.58-1.3-1.3V4.1z"
            fill={kind === 'folder-open' ? '#e3bd86' : '#dcb67a'}
            stroke="#c09553"
            strokeWidth="0.6"
          />
          {kind === 'folder-open' && (
            <path
              d="M2.6 6.6h12.1l-1.15 5.85c-.12.6-.65 1.05-1.27 1.05H2.4L2.6 6.6z"
              fill="#f0cf9f"
              stroke="#c09553"
              strokeWidth="0.5"
            />
          )}
        </svg>
      </span>
    );
  }

  const badge = resolveFileIcon(name);
  const labelLength = badge.label.length;
  const fontSize =
    badge.font ?? (labelLength <= 1 ? 6.6 : labelLength === 2 ? 5.0 : 3.7);

  return (
    <span
      className={`file-icon ${className ?? ''}`.trim()}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        <path
          d="M3 1.4h6.15L13.1 5.35V14.1c0 .28-.22.5-.5.5H3.4a.5.5 0 0 1-.5-.5V1.9c0-.28.22-.5.5-.5H3z"
          fill={badge.bg}
        />
        <path d="M9.15 1.4L13.1 5.35h-3.4a.55.55 0 0 1-.55-.55V1.4z" fill="rgba(255,255,255,0.3)" />
        {badge.label && (
          <text
            x="8"
            y={fontSize <= 4 ? 10.6 : 11.1}
            textAnchor="middle"
            fontSize={fontSize}
            fontWeight={700}
            fill={badge.fg}
            fontFamily="Inter, 'Segoe UI', Arial, sans-serif"
          >
            {badge.label}
          </text>
        )}
      </svg>
    </span>
  );
};

/** Convenience helper for non-React consumers. */
export function fileIconForPath(path: string): string {
  return resolveFileIcon(path).label;
}
