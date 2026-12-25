import {
  createSecretValue,
  isSecretDirty,
  toSecretPayload,
  validateNumberRange,
  type SecretValue,
} from '@/components/ui/form-kit';

export type ModelSlotKey = 'fast' | 'reasoning';

export interface LlmApiSlot {
  base_url: string;
  model: string;
  has_api_key?: boolean;
  temperature: number;
  timeout_seconds: number;
}

export interface LlmDraftSlot {
  base_url: string;
  model: string;
  api_key: SecretValue;
  temperature: string;
  timeout_seconds: string;
}

export interface AgentsApiConfig {
  cross_domain_readonly: boolean;
  max_steps: number;
  tool_timeout_seconds: number;
  turn_timeout_seconds: number;
  context_char_budget: number;
  domains: Record<string, { enabled: boolean; profile: string; label: string }>;
}

export interface AgentsDraft {
  cross_domain_readonly: boolean;
  max_steps: string;
  tool_timeout_seconds: string;
  turn_timeout_seconds: string;
  context_char_budget: string;
  domains: Record<string, { enabled: boolean; profile: ModelSlotKey; label: string }>;
}

export interface FcTestState {
  status: 'untested' | 'ok' | 'warn' | 'error';
  label: string;
}

export const DOMAIN_DOT_MAP: Record<string, string> = {
  es_ops: 'bg-[#007B84]',
  host_ops: 'bg-[#00447C]',
  elastalert: 'bg-[#E21836]',
  nginx: 'bg-[#0284C7]',
  architecture: 'bg-[#6366F1]',
};

const URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;

export function llmApiToDraft(data: { fast: LlmApiSlot; reasoning: LlmApiSlot }): Record<ModelSlotKey, LlmDraftSlot> {
  const mapSlot = (s: LlmApiSlot): LlmDraftSlot => ({
    base_url: s.base_url || '',
    model: s.model || '',
    api_key: createSecretValue(Boolean(s.has_api_key)),
    temperature: String(s.temperature ?? 0.1),
    timeout_seconds: String(s.timeout_seconds ?? 60),
  });
  return { fast: mapSlot(data.fast), reasoning: mapSlot(data.reasoning) };
}

export function llmDraftToApiPayload(draft: Record<ModelSlotKey, LlmDraftSlot>) {
  const buildSlot = (s: LlmDraftSlot) => {
    const keyPayload = toSecretPayload(s.api_key);
    return {
      base_url: s.base_url.trim(),
      model: s.model.trim(),
      api_key: keyPayload.value,
      clear_api_key: keyPayload.clear,
      temperature: Number(s.temperature),
      timeout_seconds: Number(s.timeout_seconds),
    };
  };
  return { fast: buildSlot(draft.fast), reasoning: buildSlot(draft.reasoning) };
}

export function agentsApiToDraft(data: AgentsApiConfig): AgentsDraft {
  const domains: AgentsDraft['domains'] = {};
  for (const [id, d] of Object.entries(data.domains || {})) {
    domains[id] = {
      enabled: Boolean(d.enabled),
      profile: d.profile === 'reasoning' ? 'reasoning' : 'fast',
      label: d.label || id,
    };
  }
  return {
    cross_domain_readonly: Boolean(data.cross_domain_readonly),
    max_steps: String(data.max_steps ?? 12),
    tool_timeout_seconds: String(data.tool_timeout_seconds ?? 30),
    turn_timeout_seconds: String(data.turn_timeout_seconds ?? 180),
    context_char_budget: String(data.context_char_budget ?? 32000),
    domains,
  };
}

export function agentsDraftToApiPayload(draft: AgentsDraft): AgentsApiConfig {
  const domains: AgentsApiConfig['domains'] = {};
  for (const [id, d] of Object.entries(draft.domains)) {
    domains[id] = { enabled: d.enabled, profile: d.profile, label: d.label };
  }
  return {
    cross_domain_readonly: draft.cross_domain_readonly,
    max_steps: Number(draft.max_steps),
    tool_timeout_seconds: Number(draft.tool_timeout_seconds),
    turn_timeout_seconds: Number(draft.turn_timeout_seconds),
    context_char_budget: Number(draft.context_char_budget),
    domains,
  };
}

export function cloneLlmDraft(src: Record<ModelSlotKey, LlmDraftSlot>): Record<ModelSlotKey, LlmDraftSlot> {
  return {
    fast: { ...src.fast, api_key: { ...src.fast.api_key } },
    reasoning: { ...src.reasoning, api_key: { ...src.reasoning.api_key } },
  };
}

export function cloneAgentsDraft(src: AgentsDraft): AgentsDraft {
  const domains: AgentsDraft['domains'] = {};
  for (const [k, v] of Object.entries(src.domains)) domains[k] = { ...v };
  return { ...src, domains };
}

export function countSlotChanges(cur: LlmDraftSlot, base: LlmDraftSlot): number {
  let n = 0;
  if (cur.base_url !== base.base_url) n++;
  if (cur.model !== base.model) n++;
  if (cur.temperature !== base.temperature) n++;
  if (cur.timeout_seconds !== base.timeout_seconds) n++;
  if (isSecretDirty(cur.api_key)) n++;
  return n;
}

export function countAgentsChanges(cur: AgentsDraft, base: AgentsDraft): number {
  let n = 0;
  if (cur.cross_domain_readonly !== base.cross_domain_readonly) n++;
  if (cur.max_steps !== base.max_steps) n++;
  if (cur.tool_timeout_seconds !== base.tool_timeout_seconds) n++;
  if (cur.turn_timeout_seconds !== base.turn_timeout_seconds) n++;
  if (cur.context_char_budget !== base.context_char_budget) n++;
  for (const id of Object.keys(cur.domains)) {
    const c = cur.domains[id];
    const b = base.domains[id];
    if (!b || c.enabled !== b.enabled || c.profile !== b.profile) n++;
  }
  return n;
}

export function validateModelsField(
  fieldId: string,
  llm: Record<ModelSlotKey, LlmDraftSlot>,
  agents: AgentsDraft,
): string {
  for (const slot of ['fast', 'reasoning'] as const) {
    const cfg = llm[slot];
    if (fieldId === `${slot}.base_url`) {
      if (!cfg.base_url.trim()) return '请填写模型接口地址';
      if (!URL_RE.test(cfg.base_url.trim())) return '地址需以 http:// 或 https:// 开头';
      return '';
    }
    if (fieldId === `${slot}.model`) {
      return cfg.model.trim() ? '' : '请填写模型名称';
    }
    if (fieldId === `${slot}.temperature`) {
      return validateNumberRange(cfg.temperature, { min: 0, max: 2, required: true });
    }
    if (fieldId === `${slot}.timeout_seconds`) {
      return validateNumberRange(cfg.timeout_seconds, { min: 5, max: 300, integer: true, required: true, unit: '秒' });
    }
  }
  if (fieldId === 'agents.max_steps') {
    return validateNumberRange(agents.max_steps, { min: 1, max: 30, integer: true, required: true, unit: '步' });
  }
  if (fieldId === 'agents.tool_timeout_seconds') {
    return validateNumberRange(agents.tool_timeout_seconds, { min: 5, max: 120, integer: true, required: true, unit: '秒' });
  }
  if (fieldId === 'agents.turn_timeout_seconds') {
    return validateNumberRange(agents.turn_timeout_seconds, { min: 10, max: 600, integer: true, required: true, unit: '秒' });
  }
  if (fieldId === 'agents.context_char_budget') {
    return validateNumberRange(agents.context_char_budget, { min: 2000, max: 200000, integer: true, required: true, unit: '字符' });
  }
  return '';
}

export const MODELS_VALIDATION_ORDER = [
  'fast.base_url', 'fast.model', 'fast.temperature', 'fast.timeout_seconds',
  'reasoning.base_url', 'reasoning.model', 'reasoning.temperature', 'reasoning.timeout_seconds',
  'agents.max_steps', 'agents.tool_timeout_seconds', 'agents.turn_timeout_seconds', 'agents.context_char_budget',
];
