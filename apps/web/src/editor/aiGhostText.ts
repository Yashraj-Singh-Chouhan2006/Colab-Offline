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
import { computeInlineSuggestion } from './inlineSuggest';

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
    if (tr.docChanged) {
      return null;
    }
    if (tr.selection && value && tr.selection.main.head !== value.pos) {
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
  fallbackApiKey?: string;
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

  const dispatchGhost = (view: EditorView, pos: number, suggestion: string): void => {
    if (!suggestion) return;
    if (view.state.selection.main.head !== pos) return;
    view.dispatch({
      effects: setGhostEffect.of({ pos, text: suggestion }),
    });
  };

  const fetchDirectGroq = async (
    apiKey: string,
    model: string,
    prefix: string,
    suffix: string,
    signal: AbortSignal,
  ): Promise<string> => {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal,
      body: JSON.stringify({
        model,
        temperature: 0.15,
        max_tokens: 64,
        messages: [
          {
            role: 'system',
            content:
              `You are an inline code autocomplete engine for ${lang.label} (${filePath}). ` +
              'Return ONLY the exact continuation text to insert at the cursor—no markdown, no backticks, no explanation.',
          },
          {
            role: 'user',
            content: `<prefix>\n${prefix}\n</prefix>\n<suffix>\n${suffix}\n</suffix>\nComplete at cursor:`,
          },
        ],
      }),
    });
    if (!res.ok) return '';
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return (data.choices?.[0]?.message?.content ?? '').replace(/^```[\w]*\n?|```$/g, '');
  };

  const plugin = ViewPlugin.fromClass(
    class {
      update(update: ViewUpdate): void {
        if (!update.docChanged) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        if (activeController) {
          activeController.abort();
          activeController = null;
        }

        const view = update.view;
        const pos = view.state.selection.main.head;
        const docText = view.state.doc.toString();
        const prefix = docText.slice(Math.max(0, pos - 1500), pos);
        const suffix = docText.slice(pos, Math.min(docText.length, pos + 400));

        if (prefix.trim().length < 2) return;

        // Schedule instant local ghost suggestion outside CodeMirror's update cycle.
        const line = view.state.doc.lineAt(pos);
        const localFallback = computeInlineSuggestion(
          filePath,
          docText,
          line.text,
          pos - line.from,
          line.number - 1,
        );
        if (localFallback) {
          queueMicrotask(() => dispatchGhost(view, pos, localFallback));
        }

        const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
        if (isOffline) return;

        const config = getGroqConfig?.();
        const primaryKey = config?.apiKey?.trim() || '';
        const fallbackKey = config?.fallbackApiKey?.trim() || '';
        const model = config?.model || 'openai/gpt-oss-20b';

        debounceTimer = setTimeout(async () => {
          const controller = new AbortController();
          activeController = controller;
          try {
            let suggestion = '';
            const res = await fetch('/api/v1/ai/complete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                filePath,
                languageId: lang.id,
                prefix,
                suffix,
                groqApiKey: primaryKey || undefined,
                groqFallbackApiKey: fallbackKey || undefined,
                groqModel: model,
              }),
            });

            if (res.ok) {
              const data = (await res.json()) as { suggestion?: string };
              suggestion = data.suggestion ?? '';
            }

            // If backend is sleeping/rate-limited/unavailable, try direct Groq with user keys.
            if (!suggestion && !controller.signal.aborted) {
              if (primaryKey) {
                suggestion = await fetchDirectGroq(
                  primaryKey,
                  model,
                  prefix,
                  suffix,
                  controller.signal,
                );
              }
              if (!suggestion && fallbackKey && !controller.signal.aborted) {
                suggestion = await fetchDirectGroq(
                  fallbackKey,
                  model,
                  prefix,
                  suffix,
                  controller.signal,
                );
              }
            }

            if (!suggestion && localFallback) {
              suggestion = localFallback;
            }
            if (!suggestion || controller.signal.aborted) return;

            dispatchGhost(view, pos, suggestion);
          } catch {
            if (!controller.signal.aborted && localFallback) {
              dispatchGhost(view, pos, localFallback);
            }
          }
        }, 420);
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
