import { Extension, Prec, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
  keymap,
} from '@codemirror/view';
import { detectLanguage } from '../languages';

interface GhostSuggestion {
  pos: number;
  text: string;
}

const setGhostEffect = StateEffect.define<GhostSuggestion | null>();

class GhostTextWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-ai-ghost-text';
    span.textContent = this.text;
    span.setAttribute('aria-hidden', 'true');
    return span;
  }

  eq(other: GhostTextWidget): boolean {
    return other.text === this.text;
  }
}

const ghostTextField = StateField.define<GhostSuggestion | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGhostEffect)) {
        return effect.value;
      }
    }
    if (tr.docChanged || tr.selection) {
      return null;
    }
    return value;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (suggestion): DecorationSet => {
      if (!suggestion || !suggestion.text) return Decoration.none;
      return Decoration.set([
        Decoration.widget({
          widget: new GhostTextWidget(suggestion.text),
          side: 1,
        }).range(suggestion.pos),
      ]);
    }),
});

export interface GroqClientConfig {
  apiKey?: string;
  model?: string;
}

/**
 * Optional online AI inline ghost-text recommendations via `/api/v1/ai/complete` (Groq).
 * Automatically skips when offline or when no Groq key is configured.
 */
export function createAiGhostTextExtension(
  filePath: string,
  getGroqConfig?: () => GroqClientConfig,
): Extension {
  const lang = detectLanguage(filePath);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;
  let groqUnavailableWithoutKey = false;

  const plugin = ViewPlugin.fromClass(
    class {
      update(update: ViewUpdate): void {
        if (!update.docChanged) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        if (activeController) {
          activeController.abort();
          activeController = null;
        }

        const config = getGroqConfig?.();
        const hasClientKey = Boolean(config?.apiKey?.trim());
        if (hasClientKey) {
          groqUnavailableWithoutKey = false;
        }

        if (
          (!hasClientKey && groqUnavailableWithoutKey) ||
          (typeof navigator !== 'undefined' && !navigator.onLine)
        ) {
          return;
        }

        const view = update.view;
        const pos = view.state.selection.main.head;
        const docText = view.state.doc.toString();
        const prefix = docText.slice(Math.max(0, pos - 1500), pos);
        const suffix = docText.slice(pos, Math.min(docText.length, pos + 400));

        if (prefix.trim().length < 3) return;

        debounceTimer = setTimeout(async () => {
          const controller = new AbortController();
          activeController = controller;
          try {
            const res = await fetch('/api/v1/ai/complete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                filePath,
                languageId: lang.id,
                prefix,
                suffix,
                groqApiKey: config?.apiKey?.trim() || undefined,
                groqModel: config?.model || undefined,
              }),
            });
            if (res.status === 503) {
              groqUnavailableWithoutKey = true;
              return;
            }
            if (!res.ok) return;
            const data = (await res.json()) as { suggestion?: string };
            const suggestion = data.suggestion ?? '';
            if (!suggestion || controller.signal.aborted) return;

            if (view.state.selection.main.head === pos) {
              view.dispatch({
                effects: setGhostEffect.of({ pos, text: suggestion }),
              });
            }
          } catch {
            // Ignore aborted or offline network errors silently.
          }
        }, 450);
      }

      destroy(): void {
        if (debounceTimer) clearTimeout(debounceTimer);
        if (activeController) activeController.abort();
      }
    },
  );

  const acceptKeymap = Prec.high(
    keymap.of([
      {
        key: 'Tab',
        run: (view) => {
          const ghost = view.state.field(ghostTextField, false);
          if (!ghost || !ghost.text) return false;
          view.dispatch({
            changes: { from: ghost.pos, to: ghost.pos, insert: ghost.text },
            selection: { anchor: ghost.pos + ghost.text.length },
            effects: setGhostEffect.of(null),
          });
          return true;
        },
      },
      {
        key: 'Escape',
        run: (view) => {
          const ghost = view.state.field(ghostTextField, false);
          if (!ghost) return false;
          view.dispatch({ effects: setGhostEffect.of(null) });
          return true;
        },
      },
    ]),
  );

  return [ghostTextField, plugin, acceptKeymap];
}
