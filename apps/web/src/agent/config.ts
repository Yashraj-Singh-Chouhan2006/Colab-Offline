import { ProviderId } from './providers';

export interface AgentConfig {
  providerId: ProviderId;
  /** API keys per provider, stored only in this browser's localStorage. */
  keys: Partial<Record<ProviderId, string>>;
  /** Last selected model per provider. */
  selectedModels: Partial<Record<ProviderId, string>>;
  customBaseUrl: string;
  includeContext: boolean;
}

export const AGENT_CONFIG_STORAGE_KEY = 'offlinemesh.agentConfig.v1';
export const AGENT_CHAT_STORAGE_KEY = 'offlinemesh.agentChat.v1';

const DEFAULT_CONFIG: AgentConfig = {
  providerId: 'openrouter',
  keys: {},
  selectedModels: {},
  customBaseUrl: '',
  includeContext: true,
};

export function loadAgentConfig(): AgentConfig {
  try {
    const raw = window.localStorage.getItem(AGENT_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG, keys: {}, selectedModels: {} };
    const parsed = JSON.parse(raw) as Partial<AgentConfig>;
    const providerId = (parsed.providerId ?? 'openrouter') as ProviderId;
    return {
      providerId,
      keys: parsed.keys && typeof parsed.keys === 'object' ? parsed.keys : {},
      selectedModels:
        parsed.selectedModels && typeof parsed.selectedModels === 'object'
          ? parsed.selectedModels
          : {},
      customBaseUrl: typeof parsed.customBaseUrl === 'string' ? parsed.customBaseUrl : '',
      includeContext: parsed.includeContext !== false,
    };
  } catch {
    return { ...DEFAULT_CONFIG, keys: {}, selectedModels: {} };
  }
}

export function saveAgentConfig(config: AgentConfig): void {
  try {
    window.localStorage.setItem(AGENT_CONFIG_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Best-effort persistence; the panel still works in-memory.
  }
}
