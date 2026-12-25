import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ChevronDown,
  Cpu,
  FlaskConical,
  Globe,
  Loader2,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { cn } from '@/lib/utils';
import {
  FloatingSaveBar,
  NumberInput,
  SecretInput,
  WellInput,
  focusFirstInvalidField,
  useRegisterUnsavedGuard,
} from '@/components/ui/form-kit';
import {
  DOMAIN_DOT_MAP,
  MODELS_VALIDATION_ORDER,
  agentsApiToDraft,
  agentsDraftToApiPayload,
  cloneAgentsDraft,
  cloneLlmDraft,
  countAgentsChanges,
  countSlotChanges,
  llmApiToDraft,
  llmDraftToApiPayload,
  validateModelsField,
  type AgentsApiConfig,
  type AgentsDraft,
  type FcTestState,
  type LlmApiSlot,
  type LlmDraftSlot,
  type ModelSlotKey,
} from './modelsFormUtils';

function InlineError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="mt-1.5 flex items-center gap-1 text-xs font-medium text-[var(--danger)]">
      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
      <span>{message}</span>
    </p>
  );
}

export function SettingsModelsPage() {
  const qc = useQueryClient();
  const containerRef = useRef<HTMLDivElement>(null);

  const { data: llmData } = useQuery({
    queryKey: ['settings-llm'],
    queryFn: () => apiFetch<{ fast: LlmApiSlot; reasoning: LlmApiSlot }>('/api/v2/settings/llm'),
  });
  const { data: agentsData } = useQuery({
    queryKey: ['settings-agents'],
    queryFn: () => apiFetch<AgentsApiConfig>('/api/v2/settings/agents'),
  });

  const [activeSlot, setActiveSlot] = useState<ModelSlotKey>('fast');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [baseLlm, setBaseLlm] = useState<Record<ModelSlotKey, LlmDraftSlot> | null>(null);
  const [llm, setLlm] = useState<Record<ModelSlotKey, LlmDraftSlot> | null>(null);
  const [baseAgents, setBaseAgents] = useState<AgentsDraft | null>(null);
  const [agents, setAgents] = useState<AgentsDraft | null>(null);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [shakeKey, setShakeKey] = useState(0);
  const [dockShake, setDockShake] = useState(0);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<'' | ModelSlotKey>('');
  const [fcStatus, setFcStatus] = useState<Record<ModelSlotKey, FcTestState>>({
    fast: { status: 'untested', label: '待测试' },
    reasoning: { status: 'untested', label: '待测试' },
  });

  useEffect(() => {
    if (llmData && !baseLlm) {
      const init = llmApiToDraft(llmData);
      setBaseLlm(init);
      setLlm(cloneLlmDraft(init));
    }
  }, [llmData, baseLlm]);

  useEffect(() => {
    if (agentsData && !baseAgents) {
      const init = agentsApiToDraft(agentsData);
      setBaseAgents(init);
      setAgents(cloneAgentsDraft(init));
    }
  }, [agentsData, baseAgents]);

  const fastDirty = useMemo(
    () => (llm && baseLlm ? countSlotChanges(llm.fast, baseLlm.fast) : 0),
    [llm, baseLlm],
  );
  const reasoningDirty = useMemo(
    () => (llm && baseLlm ? countSlotChanges(llm.reasoning, baseLlm.reasoning) : 0),
    [llm, baseLlm],
  );
  const llmDirtyCount = fastDirty + reasoningDirty;
  const agentsDirtyCount = useMemo(
    () => (agents && baseAgents ? countAgentsChanges(agents, baseAgents) : 0),
    [agents, baseAgents],
  );
  const totalDirty = llmDirtyCount + agentsDirtyCount;

  const handleDiscard = () => {
    if (baseLlm) setLlm(cloneLlmDraft(baseLlm));
    if (baseAgents) setAgents(cloneAgentsDraft(baseAgents));
    setErrors({});
    toast.info('已取消未保存的修改');
  };

  useRegisterUnsavedGuard('settings-models', {
    dirty: totalDirty > 0,
    title: '当前页面有未保存的修改',
    description: `模型与智能体中还有 ${totalDirty} 项修改未保存，离开后这些改动将丢失。`,
    onNudge: () => setDockShake((n) => n + 1),
    onDiscard: () => {
      if (baseLlm) setLlm(cloneLlmDraft(baseLlm));
      if (baseAgents) setAgents(cloneAgentsDraft(baseAgents));
      setErrors({});
    },
  });

  const revalidateIfErrored = (
    fieldId: string,
    nextLlm: Record<ModelSlotKey, LlmDraftSlot>,
    nextAgents: AgentsDraft,
  ) => {
    if (!errors[fieldId]) return;
    const msg = validateModelsField(fieldId, nextLlm, nextAgents);
    setErrors((prev) => {
      if (prev[fieldId] === msg) return prev;
      const copy = { ...prev };
      if (msg) copy[fieldId] = msg;
      else delete copy[fieldId];
      return copy;
    });
  };

  const handleBlur = (fieldId: string) => {
    if (!llm || !agents) return;
    const msg = validateModelsField(fieldId, llm, agents);
    setErrors((prev) => {
      const copy = { ...prev };
      if (msg) copy[fieldId] = msg;
      else delete copy[fieldId];
      return copy;
    });
  };

  const patchLlm = (slot: ModelSlotKey, patch: Partial<LlmDraftSlot>, fieldKey?: string) => {
    if (!llm || !agents) return;
    const nextLlm = { ...llm, [slot]: { ...llm[slot], ...patch } };
    setLlm(nextLlm);
    if (fieldKey) revalidateIfErrored(`${slot}.${fieldKey}`, nextLlm, agents);
  };

  const patchAgents = (patch: Partial<AgentsDraft>, fieldKey?: string) => {
    if (!llm || !agents) return;
    const nextAgents = { ...agents, ...patch };
    setAgents(nextAgents);
    if (fieldKey) revalidateIfErrored(`agents.${fieldKey}`, llm, nextAgents);
  };

  async function testProfile(slot: ModelSlotKey) {
    const slotDirty = slot === 'fast' ? fastDirty : reasoningDirty;
    if (slotDirty > 0) {
      toast.info('当前模型有未保存修改，将先测试已保存的配置');
    }
    setTesting(slot);
    try {
      const res = await apiFetch<{ ok: boolean; function_calling?: boolean; detail?: string }>(
        '/api/v2/settings/llm/test',
        { method: 'POST', body: JSON.stringify({ profile: slot }) },
      );
      const slotName = slot === 'fast' ? '快速模型' : '深度推理模型';
      if (res.ok) {
        if (res.function_calling) {
          setFcStatus((p) => ({ ...p, [slot]: { status: 'ok', label: '已测通 · 支持工具调用' } }));
          toast.success(`${slotName}连通正常，工具调用能力可用`);
        } else {
          setFcStatus((p) => ({ ...p, [slot]: { status: 'warn', label: '已测通 · 未返回工具调用' } }));
          toast.warning(`${slotName}接口连通，但模型未返回工具调用结果`);
        }
      } else {
        setFcStatus((p) => ({ ...p, [slot]: { status: 'error', label: '连接失败' } }));
        toast.error(`${slotName}测试失败：${res.detail || '请检查地址、密钥与网络连通性'}`);
      }
    } catch (e) {
      setFcStatus((p) => ({ ...p, [slot]: { status: 'error', label: '连接失败' } }));
      toast.error(e instanceof Error ? e.message : '测试连通性失败');
    } finally {
      setTesting('');
    }
  }

  async function handleSave() {
    if (!llm || !agents) return;

    const nextErrors: Record<string, string> = {};
    for (const fid of MODELS_VALIDATION_ORDER) {
      const msg = validateModelsField(fid, llm, agents);
      if (msg) nextErrors[fid] = msg;
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setShakeKey((k) => k + 1);
      setDockShake((n) => n + 1);
      const firstId = MODELS_VALIDATION_ORDER.find((id) => nextErrors[id]);
      if (firstId) {
        if (firstId.startsWith('fast.')) setActiveSlot('fast');
        else if (firstId.startsWith('reasoning.')) setActiveSlot('reasoning');
        if (firstId.endsWith('.temperature') || firstId.endsWith('.timeout_seconds')) {
          setAdvancedOpen(true);
        }
        window.setTimeout(() => focusFirstInvalidField(firstId, containerRef.current || document), 60);
      }
      toast.error('请先修正标红的配置项后再保存');
      return;
    }

    setSaving(true);
    let llmOk = llmDirtyCount === 0;
    let agentsOk = agentsDirtyCount === 0;
    let llmErr = '';
    let agentsErr = '';

    if (llmDirtyCount > 0) {
      try {
        const updated = await apiFetch<{ fast: LlmApiSlot; reasoning: LlmApiSlot }>('/api/v2/settings/llm', {
          method: 'PUT',
          body: JSON.stringify(llmDraftToApiPayload(llm)),
        });
        const nextBase = llmApiToDraft(updated);
        setBaseLlm(nextBase);
        setLlm(cloneLlmDraft(nextBase));
        qc.invalidateQueries({ queryKey: ['settings-llm'] });
        qc.invalidateQueries({ queryKey: ['settings-health'] });
        llmOk = true;
      } catch (e) {
        llmErr = e instanceof Error ? e.message : '模型配置保存失败';
      }
    }

    if (agentsDirtyCount > 0) {
      try {
        const updated = await apiFetch<AgentsApiConfig>('/api/v2/settings/agents', {
          method: 'PUT',
          body: JSON.stringify(agentsDraftToApiPayload(agents)),
        });
        const nextBase = agentsApiToDraft(updated);
        setBaseAgents(nextBase);
        setAgents(cloneAgentsDraft(nextBase));
        qc.invalidateQueries({ queryKey: ['settings-agents'] });
        agentsOk = true;
      } catch (e) {
        agentsErr = e instanceof Error ? e.message : '智能体策略保存失败';
      }
    }

    setSaving(false);

    if (llmOk && agentsOk) {
      toast.success('配置已保存并立即生效');
    } else if (llmErr && agentsErr) {
      setDockShake((n) => n + 1);
      toast.error(`保存失败：${llmErr}；${agentsErr}`);
    } else if (llmErr) {
      setDockShake((n) => n + 1);
      toast.error(
        agentsDirtyCount > 0
          ? `智能体策略已保存，但模型配置保存失败：${llmErr}`
          : `模型配置保存失败：${llmErr}`,
      );
    } else if (agentsErr) {
      setDockShake((n) => n + 1);
      toast.error(
        llmDirtyCount > 0
          ? `模型配置已保存，但智能体策略保存失败：${agentsErr}`
          : `智能体策略保存失败：${agentsErr}`,
      );
    }
  }

  if (!llm || !agents) {
    return (
      <div className="mx-auto max-w-3xl py-16 text-center text-xs text-[var(--text-subtle)]">
        正在加载模型与智能体配置…
      </div>
    );
  }

  const cur = llm[activeSlot];
  const slotErrCount = (slot: ModelSlotKey) =>
    Object.keys(errors).filter((k) => k.startsWith(`${slot}.`)).length;
  const domainEntries = Object.entries(agents.domains);
  const enabledDomains = domainEntries.filter(([, d]) => d.enabled).length;
  const advHasError = Boolean(errors[`${activeSlot}.temperature`] || errors[`${activeSlot}.timeout_seconds`]);

  return (
    <div ref={containerRef} className="space-y-5 pb-20">
      {/* Page Title */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">模型与智能体</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            点击上方模型卡片切换接入配置，下方统一管理智能体运行上限与各运维领域的模型分配。
          </p>
        </div>
        {totalDirty > 0 && <Badge tone="accent">{totalDirty} 项待保存</Badge>}
      </div>

      {/* Block 1: Dual Slot Selector Cards + Single-Column Workbench */}
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(['fast', 'reasoning'] as const).map((slot) => {
            const selected = activeSlot === slot;
            const cfg = llm[slot];
            const st = fcStatus[slot];
            const sDirty = slot === 'fast' ? fastDirty : reasoningDirty;
            const sErr = slotErrCount(slot);
            const isFast = slot === 'fast';

            return (
              <button
                key={slot}
                type="button"
                aria-pressed={selected}
                onClick={() => setActiveSlot(slot)}
                className={cn(
                  'lg-press lg-card group relative overflow-hidden rounded-2xl p-4 text-left transition-all duration-200 cursor-pointer',
                  selected
                    ? 'border-[var(--brand-blue)]/55 bg-[var(--accent-soft)]/70 shadow-[0_10px_28px_-14px_rgba(0,68,124,0.28)] ring-1 ring-[var(--accent)]/15 dark:border-sky-400/50 dark:bg-[var(--brand-blue)]/22 dark:shadow-none dark:ring-sky-400/25'
                    : 'hover:border-[var(--border-strong)]',
                )}
              >
                <div
                  className={cn(
                    'absolute inset-x-0 top-0 h-[2.5px] transition-opacity duration-200',
                    isFast ? 'bg-[var(--brand-teal)]' : 'bg-[image:var(--brand-cta)]',
                    selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-45',
                  )}
                />

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        'flex h-7 w-7 items-center justify-center rounded-xl transition-colors',
                        isFast
                          ? 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)] dark:bg-teal-500/15 dark:text-teal-300'
                          : 'bg-[var(--brand-blue-soft)] text-[var(--brand-blue)] dark:bg-sky-500/15 dark:text-sky-300',
                      )}
                    >
                      {isFast ? <Zap className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
                    </span>
                    <span className="text-[13px] font-semibold text-[var(--text)]">
                      {isFast ? '快速模型（Fast）' : '深度推理模型（Reasoning）'}
                    </span>
                    {sErr > 0 ? (
                      <span className="h-2 w-2 rounded-full bg-[var(--danger)]" title={`有 ${sErr} 项填写有误`} />
                    ) : sDirty > 0 ? (
                      <span className="h-2 w-2 rounded-full bg-[var(--accent)]" title={`有 ${sDirty} 项修改未保存`} />
                    ) : null}
                  </div>

                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                      st.status === 'ok' && 'bg-[var(--success-soft)] text-[var(--success)]',
                      st.status === 'warn' && 'bg-[var(--warning-soft)] text-[var(--warning)]',
                      st.status === 'untested' && 'bg-white/36 backdrop-blur-sm text-[var(--text-subtle)] dark:bg-white/[0.06]',
                      st.status === 'error' && 'bg-[var(--danger-soft)] text-[var(--danger)]',
                    )}
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        st.status === 'ok' && 'bg-[var(--success)]',
                        st.status === 'warn' && 'bg-[var(--warning)]',
                        st.status === 'untested' && 'bg-[var(--text-subtle)]',
                        st.status === 'error' && 'bg-[var(--danger)]',
                      )}
                    />
                    {st.label}
                  </span>
                </div>

                <div className="mt-3 truncate font-mono text-sm font-semibold tracking-tight text-[var(--text)]" title={cfg.model}>
                  {cfg.model || '尚未填写模型名称'}
                </div>

                <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-[var(--text-subtle)]">
                  <span className="truncate">
                    {isFast ? '负责意图分流、常规查询与快速排障' : '负责复杂日志归因、多步分析与规则编写'}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums">
                    温度 {cfg.temperature || '—'} · {cfg.timeout_seconds || '—'}秒
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Single Clean Workbench Card */}
        <Card className="lg-prism overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)]/60 px-6 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-xs font-semibold text-[var(--text)]">
                {activeSlot === 'fast' ? '快速模型接入配置' : '深度推理模型接入配置'}
              </span>
              <span className="hidden text-xs text-[var(--text-subtle)] sm:inline">·</span>
              <span className="hidden truncate text-[11px] text-[var(--text-subtle)] sm:inline">
                兼容标准对话与工具调用接口
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={testing === activeSlot}
              onClick={() => void testProfile(activeSlot)}
            >
              {testing === activeSlot ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FlaskConical className="h-3.5 w-3.5" />}
              {testing === activeSlot ? '正在测试…' : '测试连通性'}
            </Button>
          </div>

          <div className="divide-y divide-[var(--border)]/50 px-6">
            <div
              key={`${activeSlot}.base_url-${shakeKey}`}
              data-field-id={`${activeSlot}.base_url`}
              className={cn(
                'grid gap-2 py-4 sm:grid-cols-[124px_1fr] sm:items-start sm:gap-5',
                shakeKey > 0 && errors[`${activeSlot}.base_url`] && 'lg-shake',
              )}
            >
              <label htmlFor="llm-base-url" className="pt-2 text-xs font-medium text-[var(--text)]">
                接口地址 <span className="text-[var(--danger)]">*</span>
              </label>
              <div>
                <WellInput
                  id="llm-base-url"
                  mono
                  prefix={<Globe className="h-3.5 w-3.5" />}
                  invalid={Boolean(errors[`${activeSlot}.base_url`])}
                  value={cur.base_url}
                  onChange={(e) => patchLlm(activeSlot, { base_url: e.target.value }, 'base_url')}
                  onBlur={() => handleBlur(`${activeSlot}.base_url`)}
                  placeholder="http://模型服务地址:8000/v1"
                />
                <InlineError message={errors[`${activeSlot}.base_url`]} />
              </div>
            </div>

            <div
              key={`${activeSlot}.model-${shakeKey}`}
              data-field-id={`${activeSlot}.model`}
              className={cn(
                'grid gap-2 py-4 sm:grid-cols-[124px_1fr] sm:items-start sm:gap-5',
                shakeKey > 0 && errors[`${activeSlot}.model`] && 'lg-shake',
              )}
            >
              <label htmlFor="llm-model-id" className="pt-2 text-xs font-medium text-[var(--text)]">
                模型名称 <span className="text-[var(--danger)]">*</span>
              </label>
              <div>
                <WellInput
                  id="llm-model-id"
                  mono
                  prefix={<Cpu className="h-3.5 w-3.5" />}
                  invalid={Boolean(errors[`${activeSlot}.model`])}
                  value={cur.model}
                  onChange={(e) => patchLlm(activeSlot, { model: e.target.value }, 'model')}
                  onBlur={() => handleBlur(`${activeSlot}.model`)}
                  placeholder="如 qwen3-32b-instruct"
                />
                <InlineError message={errors[`${activeSlot}.model`]} />
              </div>
            </div>

            <div className="grid gap-2 py-4 sm:grid-cols-[124px_1fr] sm:items-start sm:gap-5">
              <div className="pt-2">
                <div className="text-xs font-medium text-[var(--text)]">访问密钥</div>
                <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">内网免鉴权可留空</div>
              </div>
              <SecretInput
                ariaLabel="访问密钥"
                value={cur.api_key}
                onChange={(next) => patchLlm(activeSlot, { api_key: next })}
                savedLabel="密钥已加密保存"
                clearLabel="保存后将清空现有密钥"
                placeholder="请输入访问密钥（sk-...）"
              />
            </div>
          </div>

          {/* Collapsible More Parameters */}
          <div className="border-t border-slate-900/10 bg-slate-900/[0.025] dark:border-white/10 dark:bg-white/[0.025]">
            <button
              type="button"
              aria-expanded={advancedOpen || advHasError}
              onClick={() => setAdvancedOpen((o) => !o)}
              className="flex w-full items-center justify-between gap-3 px-6 py-3 text-left text-xs transition hover:bg-slate-900/[0.045] dark:hover:bg-white/[0.05] cursor-pointer"
            >
              <span className="inline-flex items-center gap-2 font-medium text-[var(--text-muted)]">
                <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--text-subtle)]" />
                更多参数
                {advHasError && <Badge tone="danger">填写有误</Badge>}
              </span>
              <span className="inline-flex items-center gap-2 font-mono text-[11px] text-[var(--text-subtle)] tabular-nums">
                <span>采样温度 {cur.temperature || '—'} · 超时 {cur.timeout_seconds || '—'} 秒</span>
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 transition-transform duration-200',
                    (advancedOpen || advHasError) && 'rotate-180',
                  )}
                />
              </span>
            </button>

            {(advancedOpen || advHasError) && (
              <div className="grid gap-4 border-t border-[var(--border)]/45 px-6 py-4 sm:grid-cols-2">
                <div data-field-id={`${activeSlot}.temperature`}>
                  <label htmlFor="llm-temperature" className="mb-1.5 block text-xs font-medium text-[var(--text)]">
                    采样温度（0 ~ 2）
                  </label>
                  <NumberInput
                    id="llm-temperature"
                    value={cur.temperature}
                    onValueChange={(v) => patchLlm(activeSlot, { temperature: v }, 'temperature')}
                    onBlur={() => handleBlur(`${activeSlot}.temperature`)}
                    invalid={Boolean(errors[`${activeSlot}.temperature`])}
                  />
                  {errors[`${activeSlot}.temperature`] ? (
                    <InlineError message={errors[`${activeSlot}.temperature`]} />
                  ) : (
                    <p className="mt-1 text-[11px] text-[var(--text-subtle)]">运维排查建议 0.1 ~ 0.3，数值越低越稳定</p>
                  )}
                </div>
                <div data-field-id={`${activeSlot}.timeout_seconds`}>
                  <label htmlFor="llm-timeout" className="mb-1.5 block text-xs font-medium text-[var(--text)]">
                    单次请求超时（5 ~ 300）
                  </label>
                  <NumberInput
                    id="llm-timeout"
                    value={cur.timeout_seconds}
                    onValueChange={(v) => patchLlm(activeSlot, { timeout_seconds: v }, 'timeout_seconds')}
                    onBlur={() => handleBlur(`${activeSlot}.timeout_seconds`)}
                    unit="秒"
                    invalid={Boolean(errors[`${activeSlot}.timeout_seconds`])}
                  />
                  <InlineError message={errors[`${activeSlot}.timeout_seconds`]} />
                </div>
              </div>
            )}
          </div>
        </Card>
      </div>

      {/* Block 2: Orchestration Policy & Limits */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h3 className="text-[11px] font-semibold tracking-wider text-[var(--text-subtle)]">
            智能体运行策略与上限
          </h3>
          {agentsDirtyCount > 0 && <span className="text-[11px] font-medium text-[var(--accent)]">有修改</span>}
        </div>

        <Card className="divide-y divide-[var(--border)]/55 overflow-hidden">
          <div className="flex items-center justify-between gap-4 px-5 py-3.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text)]">允许跨领域联合只读排查</div>
              <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
                开启后可同时联动最多 3 个领域排查问题，所有变更类操作仍须单独走审批流程
              </div>
            </div>
            <ToggleSwitch
              ariaLabel="允许跨领域联合只读排查"
              checked={agents.cross_domain_readonly}
              onChange={(checked) => patchAgents({ cross_domain_readonly: checked })}
            />
          </div>

          <div
            data-field-id="agents.max_steps"
            className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
          >
            <div className="min-w-0">
              <label htmlFor="agents-max-steps" className="text-xs font-medium text-[var(--text)]">
                单轮最大执行步数
              </label>
              <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
                限制智能体每轮对话最多调用多少步工具（1 ~ 30 步）
              </div>
            </div>
            <div className="w-36 shrink-0">
              <NumberInput
                id="agents-max-steps"
                controlSize="sm"
                value={agents.max_steps}
                onValueChange={(v) => patchAgents({ max_steps: v }, 'max_steps')}
                onBlur={() => handleBlur('agents.max_steps')}
                unit="步"
                invalid={Boolean(errors['agents.max_steps'])}
              />
              <InlineError message={errors['agents.max_steps']} />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text)]">超时限制</div>
              <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
                分别控制单次工具执行（5 ~ 120 秒）与整轮对话时长（10 ~ 600 秒）
              </div>
            </div>
            <div className="flex flex-wrap items-start gap-2">
              <div data-field-id="agents.tool_timeout_seconds" className="w-36">
                <NumberInput
                  aria-label="单步工具超时"
                  controlSize="sm"
                  prefix={<span className="text-[10.5px]">单步</span>}
                  value={agents.tool_timeout_seconds}
                  onValueChange={(v) => patchAgents({ tool_timeout_seconds: v }, 'tool_timeout_seconds')}
                  onBlur={() => handleBlur('agents.tool_timeout_seconds')}
                  unit="秒"
                  invalid={Boolean(errors['agents.tool_timeout_seconds'])}
                />
                <InlineError message={errors['agents.tool_timeout_seconds']} />
              </div>
              <div data-field-id="agents.turn_timeout_seconds" className="w-36">
                <NumberInput
                  aria-label="整轮对话超时"
                  controlSize="sm"
                  prefix={<span className="text-[10.5px]">整轮</span>}
                  value={agents.turn_timeout_seconds}
                  onValueChange={(v) => patchAgents({ turn_timeout_seconds: v }, 'turn_timeout_seconds')}
                  onBlur={() => handleBlur('agents.turn_timeout_seconds')}
                  unit="秒"
                  invalid={Boolean(errors['agents.turn_timeout_seconds'])}
                />
                <InlineError message={errors['agents.turn_timeout_seconds']} />
              </div>
            </div>
          </div>

          <div
            data-field-id="agents.context_char_budget"
            className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
          >
            <div className="min-w-0">
              <label htmlFor="agents-char-budget" className="text-xs font-medium text-[var(--text)]">
                上下文长度上限
              </label>
              <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
                控制带入对话的历史记录与工具返回总字数（2000 ~ 200000 字符）
              </div>
            </div>
            <div className="w-40 shrink-0">
              <NumberInput
                id="agents-char-budget"
                controlSize="sm"
                value={agents.context_char_budget}
                onValueChange={(v) => patchAgents({ context_char_budget: v }, 'context_char_budget')}
                onBlur={() => handleBlur('agents.context_char_budget')}
                unit="字符"
                invalid={Boolean(errors['agents.context_char_budget'])}
              />
              <InlineError message={errors['agents.context_char_budget']} />
            </div>
          </div>
        </Card>
      </div>

      {/* Block 3: Domain Model Assignment */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h3 className="text-[11px] font-semibold tracking-wider text-[var(--text-subtle)]">
            各运维领域模型分配
          </h3>
          <span className="font-mono text-[11px] text-[var(--text-subtle)]">
            已启用 {enabledDomains} / {domainEntries.length}
          </span>
        </div>

        <Card className="lg-prism divide-y divide-slate-900/10 overflow-hidden dark:divide-white/10">
          {domainEntries.map(([id, d]) => (
            <div key={id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 transition-colors hover:bg-slate-900/[0.035] dark:hover:bg-white/[0.03]">
              <div className={cn('flex items-center gap-2.5 transition-opacity', !d.enabled && 'opacity-45')}>
                <span className={cn('h-2 w-2 shrink-0 rounded-full', DOMAIN_DOT_MAP[id] || 'bg-[var(--border-strong)]')} />
                <span className="text-xs font-medium text-[var(--text)]">{d.label}</span>
                <span className="font-mono text-[11px] text-[var(--text-subtle)]">{id}</span>
              </div>
              <div className="flex items-center gap-3">
                <SlidingSegmented<ModelSlotKey>
                  size="xs"
                  disabled={!d.enabled}
                  value={d.profile}
                  onChange={(profile) =>
                    patchAgents({ domains: { ...agents.domains, [id]: { ...d, profile } } })
                  }
                  options={[
                    { id: 'fast', label: '快速模型' },
                    { id: 'reasoning', label: '深度推理' },
                  ]}
                />
                <ToggleSwitch
                  size="sm"
                  ariaLabel={`启用 ${d.label}`}
                  checked={d.enabled}
                  onChange={(checked) =>
                    patchAgents({ domains: { ...agents.domains, [id]: { ...d, enabled: checked } } })
                  }
                />
              </div>
            </div>
          ))}
        </Card>
      </div>

      <FloatingSaveBar
        dirtyCount={totalDirty}
        summary={`有 ${totalDirty} 项修改未保存`}
        discardLabel="取消修改"
        saveLabel="保存配置"
        saving={saving}
        shakeNonce={dockShake}
        onDiscard={handleDiscard}
        onSave={() => void handleSave()}
      />
    </div>
  );
}
