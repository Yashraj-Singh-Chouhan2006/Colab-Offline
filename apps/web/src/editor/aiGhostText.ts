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
import { loadAgentConfig } from '../agent/config';
import { getProvider } from '../agent/providers';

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

interface GhostProviderConfig {
  providerId: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

const SYSTEM_PROMPT =
  'You are an inline code completion engine. Output ONLY the exact code continuation that belongs immediately at the cursor between PREFIX and SUFFIX. Do not repeat PREFIX, do not add markdown fences, and do not explain.';

const OPENAI_COMPATIBLE_PROVIDERS = new Set([
  'groq',
  'tokenrouter',
  'openrouter',
  'openai',
  'ollama',
  'custom',
]);

function cleanSuggestion(raw: string): string {
  let suggestion = raw ?? '';
  suggestion = suggestion.replace(/^```[a-zA-Z]*\n?/, '').replace(/```$/, '');
  return suggestion;
}

/**
 * Resolves which provider/key drives inline ghost text:
 * 1. Explicit Groq key from Editor Settings (overrides everything).
 * 2. The provider + key + model currently selected in the AI Agent panel
 *    (e.g. TokenRouter, Groq, OpenRouter, OpenAI, Ollama, Custom).
 */
function resolveGhostProvider(override?: GroqClientConfig): GhostProviderConfig | null {
  if (override?.apiKey?.trim()) {
    return {
      providerId: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: override.apiKey.trim(),
      model: override.model?.trim() || 'openai/gpt-oss-20b',
    };
  }
  try {
    const agent = loadAgentConfig();
    const providerId = agent.providerId;
    if (!OPENAI_COMPATIBLE_PROVIDERS.has(providerId)) return null;
    const info = getProvider(providerId);
    const apiKey = (agent.keys[providerId] ?? '').trim();
    const model = (agent.selectedModels[providerId] ?? '').trim();
    if (!model) return null;
    if (info.requiresKey && !apiKey) return null;
    let baseUrl = info.baseUrl;
    if (providerId === 'custom') {
      baseUrl = (agent.customBaseUrl ?? '').trim().replace(/\/+$/, '');
    }
    if (!baseUrl) return null;
    return { providerId, baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model };
  } catch {
    return null;
  }
}

async function requestCompletion(
  provider: GhostProviderConfig,
  body: { filePath: string; languageId: string; prefix: string; suffix: string },
  signal: AbortSignal,
): Promise<string> {
  const userMessage = `File: ${body.filePath} (${body.languageId})\n<PREFIX>\n${body.prefix}\n</PREFIX>\n<SUFFIX>\n${body.suffix}\n</SUFFIX>`;
  const requestBody = {
    model: provider.model,
    temperature: 0.1,
    max_tokens: 160,
    stream: false,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userMessage },
    ],
  };
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

  // 1. Try the provider directly (works in browsers/desktop when CORS allows).
  try {
    const res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify(requestBody),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return cleanSuggestion(data.choices?.[0]?.message?.content ?? '');
    }
  } catch {
    if (signal.aborted) return '';
    // Network/CORS failure: fall through to the local desktop API proxy.
  }
  if (signal.aborted) return '';

  // 2. Desktop local API / dev API proxy (avoids CORS for TokenRouter etc.).
  try {
    const res = await fetch('/api/v1/ai/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        filePath: body.filePath,
        languageId: body.languageId,
        prefix: body.prefix,
        suffix: body.suffix,
        providerId: provider.providerId,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: provider.model,
      }),
    });
    if (!res.ok) return '';
    const data = (await res.json()) as { suggestion?: string };
    return cleanSuggestion(data.suggestion ?? '');
  } catch {
    return '';
  }
}

async function requestLegacyBackend(
  filePath: string,
  languageId: string,
  prefix: string,
  suffix: string,
  config: GroqClientConfig | undefined,
  signal: AbortSignal,
): Promise<{ status: number; suggestion: string }> {
  const res = await fetch('/api/v1/ai/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      filePath,
      languageId,
      prefix,
      suffix,
      groqApiKey: config?.apiKey?.trim() || undefined,
      groqModel: config?.model || undefined,
    }),
  });
  if (res.status === 503) return { status: 503, suggestion: '' };
  if (!res.ok) return { status: res.status, suggestion: '' };
  const data = (await res.json()) as { suggestion?: string };
  return { status: res.status, suggestion: cleanSuggestion(data.suggestion ?? '') };
}

/**
 * Online AI inline ghost-text recommendations. Uses the AI Agent panel's
 * selected provider (TokenRouter/Groq/OpenRouter/…) directly, with the local
 * desktop API as a CORS-safe fallback, then the legacy Groq backend route.
 * Silently does nothing when offline or when no key/model is configured.
 */
export function createAiGhostTextExtension(
  filePath: string,
  getGroqConfig?: () => GroqClientConfig,
): Extension {
  const lang = detectLanguage(filePath);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;
  let backendUnavailable = false;

  const plugin = ViewPlugin.fromClass(
    class {
      update(update: ViewUpdate): void {
        if (!update.docChanged && !update.selectionSet) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        if (activeController) {
          activeController.abort();
          activeController = null;
        }

        const config = getGroqConfig?.();
        const provider = resolveGhostProvider(config);
        if (provider) backendUnavailable = false;

        if (
          (!provider && backendUnavailable) ||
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
            let suggestion = '';
            if (provider) {
              suggestion = await requestCompletion(
                provider,
                { filePath, languageId: lang.id, prefix, suffix },
                controller.signal,
              );
            } else {
              const legacy = await requestLegacyBackend(
                filePath,
                lang.id,
                prefix,
                suffix,
                config,
                controller.signal,
              );
              if (legacy.status === 503) {
                backendUnavailable = true;
                return;
              }
              suggestion = legacy.suggestion;
            }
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
