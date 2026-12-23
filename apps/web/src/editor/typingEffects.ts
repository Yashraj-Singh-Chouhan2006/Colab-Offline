import { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { ySyncAnnotation } from 'y-codemirror.next';

const SPARK_COLORS = [
  'var(--accent)',
  '#38bdf8',
  '#34d399',
  '#f472b6',
  '#fbbf24',
];

function spawnTypingSparks(view: EditorView): void {
  const host = view.dom.closest('.editor-wrap') as HTMLElement | null;
  if (!host) return;

  const head = view.state.selection.main.head;
  const coords = view.coordsAtPos(head);
  if (!coords) return;

  const hostRect = host.getBoundingClientRect();
  const originX = coords.left - hostRect.left;
  const originY = (coords.top + coords.bottom) / 2 - hostRect.top;

  // Subtle editor container glow pulse
  host.classList.remove('is-typing-pulse');
  // Force reflow so rapid keystrokes re-trigger the subtle border/caret glow
  void host.offsetWidth;
  host.classList.add('is-typing-pulse');

  const count = 5;
  for (let i = 0; i < count; i += 1) {
    const spark = document.createElement('span');
    spark.className = 'typing-spark';
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.7;
    const distance = 12 + Math.random() * 18;
    const dx = Math.cos(angle) * distance;
    const dy = Math.sin(angle) * distance - 6;

    spark.style.left = `${originX}px`;
    spark.style.top = `${originY}px`;
    spark.style.background = SPARK_COLORS[i % SPARK_COLORS.length]!;
    spark.style.setProperty('--spark-dx', `${dx.toFixed(1)}px`);
    spark.style.setProperty('--spark-dy', `${dy.toFixed(1)}px`);

    host.appendChild(spark);
    window.setTimeout(() => {
      spark.remove();
    }, 420);
  }
}

/**
 * Adds subtle keystroke sparks and caret-line pulse on local edits only
 * (remote CRDT updates never trigger local typing effects).
 */
export function createTypingEffectsExtension(enabled: boolean): Extension {
  if (!enabled) return [];

  let pulseTimer: number | null = null;
  let lastSpawn = 0;

  return EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    const isRemote = update.transactions.some(
      (tr) => tr.annotation(ySyncAnnotation) !== undefined,
    );
    if (isRemote) return;

    const now = performance.now();
    if (now - lastSpawn < 28) return;
    lastSpawn = now;

    spawnTypingSparks(update.view);

    const host = update.view.dom.closest('.editor-wrap');
    if (host) {
      if (pulseTimer !== null) window.clearTimeout(pulseTimer);
      pulseTimer = window.setTimeout(() => {
        host.classList.remove('is-typing-pulse');
      }, 160);
    }
  });
}
