import React, { useState } from 'react';

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

export interface AgentPanelProps {
  open: boolean;
  isOnline: boolean;
  activeFilePath: string | null;
  activeFileContent: string;
  projectFiles: string[];
  groqApiKey?: string;
  groqFallbackApiKey?: string;
  groqModel?: string;
  onApplyCodeToActiveFile: (code: string) => void;
  onClose: () => void;
}

function extractFirstCodeBlock(text: string): string | null {
  const match = /```[a-zA-Z0-9_-]*\n([\s\S]*?)```/.exec(text);
  return match ? match[1].trimEnd() : null;
}

export const AgentPanel: React.FC<AgentPanelProps> = ({
  open,
  isOnline,
  activeFilePath,
  activeFileContent,
  projectFiles,
  groqApiKey,
  groqFallbackApiKey,
  groqModel,
  onApplyCodeToActiveFile,
  onClose,
}) => {
  const [messages, setMessages] = useState<AgentMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content:
        'Hi! I am Colab Offline AI. Ask me to explain, debug, or rewrite your active file.',
    },
  ]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const sendPrompt = async (): Promise<void> => {
    const prompt = input.trim();
    if (!prompt || busy) return;
    if (!isOnline) {
      setMessages((prev) => [
        ...prev,
        { id: crypto.randomUUID(), role: 'user', content: prompt },
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: 'You are offline. AI Agent requires an internet connection.',
        },
      ]);
      setInput('');
      return;
    }

    const userMsg: AgentMessage = { id: crypto.randomUUID(), role: 'user', content: prompt };
    const nextHistory = [...messages.filter((m) => m.id !== 'welcome'), userMsg];
    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setBusy(true);

    try {
      const res = await fetch('/api/v1/ai/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          activeFilePath,
          activeFileContent,
          projectFiles,
          groqApiKey: groqApiKey?.trim() || undefined,
          groqFallbackApiKey: groqFallbackApiKey?.trim() || undefined,
          groqModel: groqModel || undefined,
        }),
      });
      const data = (await res.json()) as { reply?: string; error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      setMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: data.reply || '(Empty response)',
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: `Error: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="collab-panel agent-panel" aria-label="AI Coding Agent">
      <div className="collab-panel__header">
        <div>
          <div className="collab-panel__eyebrow">AI ASSISTANT</div>
          <h2 className="collab-panel__title">Colab Agent</h2>
        </div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close Agent">
          ✕
        </button>
      </div>

      <div className="agent-panel__context">
        Context: <code>{activeFilePath ?? 'No file open'}</code>
      </div>

      <div className="agent-panel__messages">
        {messages.map((m) => {
          const codeBlock = m.role === 'assistant' ? extractFirstCodeBlock(m.content) : null;
          return (
            <div key={m.id} className={`agent-msg agent-msg--${m.role}`}>
              <div className="agent-msg__role">{m.role === 'user' ? 'You' : 'Agent'}</div>
              <pre className="agent-msg__body">{m.content}</pre>
              {codeBlock && activeFilePath && (
                <button
                  type="button"
                  className="secondary-button agent-msg__apply"
                  onClick={() => onApplyCodeToActiveFile(codeBlock)}
                >
                  Apply to {activeFilePath}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="agent-panel__composer">
        <textarea
          className="code-input"
          rows={3}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={isOnline ? 'Ask the agent to edit or explain…' : 'Offline — AI paused'}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void sendPrompt();
            }
          }}
        />
        <button
          type="button"
          className="primary-button"
          disabled={!input.trim() || busy}
          onClick={() => void sendPrompt()}
        >
          {busy ? 'Thinking…' : 'Send'}
        </button>
      </div>
    </aside>
  );
};
