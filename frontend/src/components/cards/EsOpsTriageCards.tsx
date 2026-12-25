import { useState } from 'react';
import { AlertTriangle, GitBranch, HelpCircle, Play, Send } from 'lucide-react';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';

interface ProbeCandidateItem {
  playbook_id: string;
  name: string;
  business_system?: string;
  description?: string;
  probe_ok?: boolean;
  probe_hit_count?: number;
  probe_error_hit?: boolean;
  sample_snippet?: string;
  probe_latency_ms?: number;
  probe_default_hours?: number;
  default_hours?: number;
  probe_error?: string;
  required_params?: Array<{ key: string; label: string }>;
}

interface MissingParamSpec {
  key: string;
  label: string;
  hint?: string;
}

export function PlaybookSelectCard({
  title,
  payload,
  onQuickPrompt,
}: {
  title: string;
  payload: Record<string, unknown>;
  onQuickPrompt?: (text: string, autoSend?: boolean, targetDomain?: string) => void;
}) {
  const candidates = (Array.isArray(payload.candidates) ? payload.candidates : []) as ProbeCandidateItem[];
  const complaint = String(payload.complaint_text || '');
  const reason = String(payload.reason || '');

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <span className="flex items-center gap-2 text-xs font-semibold text-[var(--text)]">
          <GitBranch className="h-4 w-4 text-[var(--brand-teal)]" />{title}
        </span>
        <Badge tone="warning">共 {candidates.length} 个候选</Badge>
      </div>
      <div className="space-y-2 p-4 text-xs">
        {reason && <p className="text-[11px] text-[var(--text-muted)]">{reason}</p>}
        <div className="divide-y divide-[var(--border)]/70 rounded-xl border border-slate-900/10 bg-slate-900/[0.03] dark:border-white/10 dark:bg-white/[0.04]">
          {candidates.map((c) => {
            const hasProbe = c.probe_hit_count !== undefined;
            const hits = Number(c.probe_hit_count || 0);
            return (
              <div key={c.playbook_id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-[var(--text)]">{c.name}</span>
                    {c.business_system && <Badge>{c.business_system}</Badge>}
                    {hasProbe && (
                      <Badge tone={c.probe_error_hit ? 'danger' : hits > 0 ? 'success' : 'neutral'}>
                        {c.probe_error_hit ? `首跳命中 ${hits} 条 · 含异常` : hits > 0 ? `首跳命中 ${hits} 条` : '首跳 0 命中'}
                      </Badge>
                    )}
                    {hasProbe && Boolean(c.probe_default_hours) && (
                      <Badge tone="neutral">回溯 {c.probe_default_hours}h</Badge>
                    )}
                    {c.probe_error && <Badge tone="warning">探针异常</Badge>}
                  </div>
                  {c.description && <p className="text-[11px] text-[var(--text-muted)]">{c.description}</p>}
                  {c.sample_snippet && (
                    <pre className="lg-well max-h-14 overflow-hidden truncate rounded px-2 py-1 font-mono text-[10px] text-[var(--text-subtle)]">
                      {c.sample_snippet}
                    </pre>
                  )}
                  {c.probe_error && <div className="text-[10px] text-[var(--danger)]">{c.probe_error}</div>}
                </div>
                {onQuickPrompt && (
                  <Button
                    size="sm"
                    variant={c.probe_error_hit || hits > 0 ? 'primary' : 'secondary'}
                    className="h-7 shrink-0 text-[11px]"
                    onClick={() =>
                      onQuickPrompt(
                        `请使用剧本「${c.name}」(playbook_id=${c.playbook_id}) 执行以下客诉排查：${complaint}`,
                        true,
                        'es_ops',
                      )
                    }
                  >
                    <Play className="h-3 w-3" />立即运行
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </Card>
  );
}


export function NeedInputCard({
  title,
  payload,
  onQuickPrompt,
}: {
  title: string;
  payload: Record<string, unknown>;
  onQuickPrompt?: (text: string, autoSend?: boolean, targetDomain?: string) => void;
}) {
  const playbookId = String(payload.playbook_id || '');
  const playbookName = String(payload.playbook_name || playbookId);
  const businessSystem = String(payload.business_system || '');
  const complaint = String(payload.complaint_text || '');
  const requiredRule = String(payload.required_rule || '');
  const missing = (Array.isArray(payload.missing_params) ? payload.missing_params : []) as MissingParamSpec[];
  const rawGroups = (Array.isArray(payload.missing_param_groups) ? payload.missing_param_groups : []) as MissingParamSpec[][];
  const groups = rawGroups.filter((g) => Array.isArray(g) && g.length > 0);
  const isOrMode = groups.length > 1;
  const effectiveGroups = groups.length > 0 ? groups : (missing.length > 0 ? [missing] : []);
  const [values, setValues] = useState<Record<string, string>>({});

  const canSubmit = effectiveGroups.some(
    (grp) => grp.length > 0 && grp.every((m) => (values[m.key] || '').trim().length > 0),
  );

  function handleSubmit() {
    if (!onQuickPrompt || !canSubmit) return;
    const allSpecs = missing.length > 0 ? missing : effectiveGroups.flat();
    const seen = new Set<string>();
    const pairs: string[] = [];
    for (const m of allSpecs) {
      if (seen.has(m.key)) continue;
      seen.add(m.key);
      const v = (values[m.key] || '').trim();
      if (v) pairs.push(`${m.label}(${m.key})=${v}`);
    }
    if (pairs.length === 0) return;
    onQuickPrompt(
      `补充必要参数（${pairs.join('，')}），请继续使用剧本「${playbookName}」(playbook_id=${playbookId}) 排查原客诉：${complaint}`,
      true,
      'es_ops',
    );
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <span className="flex items-center gap-2 text-xs font-semibold text-[var(--text)]">
          <HelpCircle className="h-4 w-4 text-[var(--brand-blue)]" />{title}
        </span>
        <div className="flex items-center gap-1.5">
          {businessSystem && <Badge>{businessSystem}</Badge>}
          <Badge tone="warning">{isOrMode ? '任选其一补充即可' : `缺 ${missing.length} 项必要参数`}</Badge>
        </div>
      </div>
      <div className="space-y-3 p-4 text-xs">
        <div className="flex items-start gap-2 rounded-lg border border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/30 px-3 py-2 text-[var(--brand-blue)]">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {isOrMode
              ? `已精准匹配剧本「${playbookName}」，${requiredRule || '补充以下任意一组参数即可（无需全部填写）'}：`
              : `已精准匹配剧本「${playbookName}」，补充以下必要参数后立即开查（无需重贴客诉）：`}
          </span>
        </div>
        {isOrMode ? (
          <div className="space-y-2.5">
            {effectiveGroups.map((grp, gIdx) => (
              <div key={gIdx} className="space-y-2">
                {gIdx > 0 && (
                  <div className="flex items-center gap-2 text-[10px] font-semibold text-[var(--text-subtle)]">
                    <div className="h-px flex-1 bg-[var(--border)]" />
                    <span>或（二选一 / 任选其一）</span>
                    <div className="h-px flex-1 bg-[var(--border)]" />
                  </div>
                )}
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {grp.map((m) => (
                    <label key={`${gIdx}-${m.key}`} className="space-y-1">
                      <div className="text-[11px] font-medium text-[var(--text)]">
                        {m.label} <span className="font-mono text-[10px] text-[var(--text-subtle)]">({m.key})</span>
                      </div>
                      <Input
                        value={values[m.key] || ''}
                        onChange={(e) => setValues((prev) => ({ ...prev, [m.key]: e.target.value }))}
                        placeholder={m.hint || `请输入 ${m.label}`}
                        className="h-8 text-xs"
                      />
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {missing.map((m) => (
              <label key={m.key} className="space-y-1">
                <div className="text-[11px] font-medium text-[var(--text)]">
                  {m.label} <span className="font-mono text-[10px] text-[var(--text-subtle)]">({m.key})</span>
                </div>
                <Input
                  value={values[m.key] || ''}
                  onChange={(e) => setValues((prev) => ({ ...prev, [m.key]: e.target.value }))}
                  placeholder={m.hint || `请输入 ${m.label}`}
                  className="h-8 text-xs"
                />
              </label>
            ))}
          </div>
        )}
        {onQuickPrompt && (
          <div className="flex justify-end">
            <Button size="sm" disabled={!canSubmit} onClick={handleSubmit}>
              <Send className="h-3.5 w-3.5" />补充并继续排查
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
