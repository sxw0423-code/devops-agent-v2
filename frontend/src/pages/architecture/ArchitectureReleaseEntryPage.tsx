import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Calendar, CheckCircle2, Link2, Plus, Search, Sparkles, Users } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchReleaseTaskDetailResponse } from '@/api/types';
import { SlidingSegmented, useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Field, Input, Textarea } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { RELEASE_IMPACT_META, RELEASE_STATUS_META } from './archReleaseMeta';

export function ArchitectureReleaseEntryPage() {
  const [searchParams] = useSearchParams();
  const taskId = (searchParams.get('task_id') || '').trim();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { scrolled, onScroll } = useScrolledHeader();

  const [mode, setMode] = useState<'create' | 'bind'>('create');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedSystemId, setSelectedSystemId] = useState('');
  const [search, setSearch] = useState('');

  const { data, isLoading, error } = useQuery({
    queryKey: ['arch-release-task', taskId],
    queryFn: () => apiFetch<ArchReleaseTaskDetailResponse>(`/api/v2/architecture/release-tasks/${encodeURIComponent(taskId)}`),
    enabled: Boolean(taskId),
  });

  const task = data?.task;

  useEffect(() => {
    if (task?.matched_system_id) {
      navigate(`/architecture/${task.matched_system_id}?release_task=${encodeURIComponent(task.id)}`, { replace: true });
    }
  }, [task?.matched_system_id, task?.id, navigate]);

  useEffect(() => {
    if (task && !name) {
      setName(task.excel_system_name || '');
    }
  }, [task, name]);

  const filteredCandidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = data?.candidate_systems || [];
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.code.toLowerCase().includes(q) ||
        (s.aliases || []).some((a) => a.toLowerCase().includes(q)),
    );
  }, [data?.candidate_systems, search]);

  const submitMut = useMutation({
    mutationFn: () => {
      if (mode === 'create') {
        return apiFetch<ArchReleaseTaskDetailResponse>(
          `/api/v2/architecture/release-tasks/${encodeURIComponent(taskId)}/bind-or-create`,
          {
            method: 'POST',
            body: JSON.stringify({
              action: 'create',
              code: code.trim().toLowerCase(),
              name: name.trim(),
              description: description.trim(),
            }),
          },
        );
      }
      return apiFetch<ArchReleaseTaskDetailResponse>(
        `/api/v2/architecture/release-tasks/${encodeURIComponent(taskId)}/bind-or-create`,
        {
          method: 'POST',
          body: JSON.stringify({ action: 'bind', system_id: selectedSystemId }),
        },
      );
    },
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
      qc.invalidateQueries({ queryKey: ['arch-release-tasks'] });
      qc.invalidateQueries({ queryKey: ['arch-release-task', taskId] });
      toast.success(mode === 'create' ? '已创建业务系统并进入拓扑画布' : '已关联已有系统并记住 Excel 系统别名');
      const targetSysId = res.task.matched_system_id;
      if (targetSysId) {
        navigate(`/architecture/${targetSysId}?release_task=${encodeURIComponent(res.task.id)}`, { replace: true });
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!taskId) {
    return (
      <div className="mx-auto max-w-3xl p-6">
        <Card className="p-8 text-center space-y-3">
          <p className="text-sm font-semibold text-[var(--text)]">缺少发版确认任务参数（task_id）</p>
          <p className="text-xs text-[var(--text-muted)]">请通过发版提醒邮件中的直达链接或架构部署台提醒条进入此页面。</p>
          <div>
            <Button size="sm" onClick={() => navigate('/architecture')}>返回系统架构部署台</Button>
          </div>
        </Card>
      </div>
    );
  }

  if (isLoading) {
    return <div className="flex h-full items-center justify-center text-xs text-[var(--text-subtle)]">正在匹配发版系统与部署拓扑…</div>;
  }

  if (error || !task || !data) {
    return (
      <div className="mx-auto max-w-3xl p-6">
        <Card className="p-8 text-center space-y-3">
          <p className="text-sm font-semibold text-[var(--danger)]">{error instanceof Error ? error.message : '发版任务不存在或无权访问'}</p>
          <div>
            <Button variant="outline" size="sm" onClick={() => navigate('/architecture')}>返回系统架构部署台</Button>
          </div>
        </Card>
      </div>
    );
  }

  if (task.matched_system_id) {
    return <div className="flex h-full items-center justify-center text-xs text-[var(--text-subtle)]">已命中系统「{task.matched_system?.name}」，正在进入部署拓扑画布…</div>;
  }

  const impact = RELEASE_IMPACT_META[task.llm_impact_level] || RELEASE_IMPACT_META.unknown;
  const st = RELEASE_STATUS_META[task.status] || RELEASE_STATUS_META.pending;

  return (
    <div className="h-full overflow-y-auto bg-transparent" onScroll={onScroll}>
      <div className="mx-auto max-w-4xl space-y-5 p-4 md:p-6">
      <header
        className={cn(
          'lg-chrome lg-lens-refract sticky top-0 z-20 flex items-center justify-between gap-3 rounded-2xl px-4 py-3 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex items-center gap-2.5">
          <Button variant="ghost" size="icon" onClick={() => navigate('/architecture')} title="返回系统架构部署台">
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">发版系统建图与关联</h1>
              <Badge tone={st.tone}>{st.label}</Badge>
              <Badge tone={impact.tone}>{impact.label}</Badge>
            </div>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              未能自动匹配到与 Excel O 列「{task.excel_system_name}」对应的部署拓扑图，请创建新系统或关联已有系统。
            </p>
          </div>
        </div>
      </header>

      <Card className="lg-card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/50 pb-3">
          <div className="space-y-1">
            <div className="text-xs text-[var(--text-subtle)]">Excel 系统名称（O 列）</div>
            <div className="text-base font-semibold text-[var(--text)]">{task.excel_system_name}</div>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="h-3.5 w-3.5 text-[var(--accent)]" />
              {task.week_key} · 计划发版 {task.release_date || '-'}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5 text-[var(--accent)]" />
              负责人：{task.owner_names.join('、') || '-'}
            </span>
          </div>
        </div>

        <div className="lg-well rounded-xl p-3.5 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
            <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>LLM 变更影响分析</span>
          </div>
          <p className="text-xs leading-relaxed text-[var(--text)]">{task.llm_summary || '暂无摘要'}</p>
          {task.llm_reasons.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[var(--text-muted)]">
              {task.llm_reasons.map((r, i) => <li key={i}>{r}</li>)}
            </ul>
          )}
        </div>

        {task.raw_items.length > 0 && (
          <div className="lg-well overflow-x-auto rounded-xl">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#00447C]/[0.045] text-[11px] text-[var(--text-muted)] dark:bg-white/[0.045]">
                <tr>
                  <th className="px-3 py-2">需求编号</th>
                  <th className="px-3 py-2">需求名称</th>
                  <th className="px-3 py-2">涉及模块及 DP</th>
                  <th className="px-3 py-2">发版时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]/50">
                {task.raw_items.slice(0, 10).map((it, idx) => (
                  <tr key={idx}>
                    <td className="px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">{it.req_code || '-'}</td>
                    <td className="px-3 py-2 text-[var(--text)]">{it.req_name || '-'}</td>
                    <td className="px-3 py-2 text-[var(--text-muted)]">{it.modules_dp || '-'}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">{it.release_date || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {!data.can_bind_or_create ? (
        <Card className="p-5 text-xs text-[var(--text-muted)]">
          当前账号无权为该发版任务创建或绑定系统，请联系发版负责人（{task.owner_names.join('、') || '管理员'}）或架构管理员操作。
        </Card>
      ) : (
        <Card className="space-y-4 p-5">
          <SlidingSegmented
            variant="underline"
            value={mode}
            onChange={setMode}
            options={[
              { id: 'create', label: <><Plus className="h-3.5 w-3.5" />创建新部署拓扑图</> },
              { id: 'bind', label: <><Link2 className="h-3.5 w-3.5" />关联已有系统并记住别名 ({data.candidate_systems.length})</> },
            ]}
          />

          {mode === 'create' ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="系统编码（真实应用英文/数字标识）" required>
                  <Input
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="例如 order_api、utp、pay_core"
                    className="font-mono"
                  />
                </Field>
                <Field label="业务系统名称" required>
                  <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 订单中心系统" />
                </Field>
              </div>
              <Field label="系统描述（可选）">
                <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="简述该业务系统的核心定位与部署范围…" />
              </Field>
              <div className="flex justify-end">
                <Button disabled={!code.trim() || !name.trim() || submitMut.isPending} onClick={() => submitMut.mutate()}>
                  <Plus className="h-3.5 w-3.5" />
                  {submitMut.isPending ? '正在创建…' : '创建并进入拓扑画布'}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--text-subtle)]" />
                <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索系统名称、编码或历史别名…" className="pl-9" />
              </div>
              <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                {filteredCandidates.length === 0 ? (
                  <div className="py-6 text-center text-xs text-[var(--text-subtle)]">暂无可匹配的已有系统</div>
                ) : (
                  filteredCandidates.map((s) => {
                    const active = selectedSystemId === s.id;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => setSelectedSystemId(s.id)}
                        className={cn(
                          'lg-press flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition-all cursor-pointer',
                          active
                            ? 'lg-card-dense border-[var(--accent)] bg-[var(--accent-soft)]/70'
                            : 'lg-card-dense hover:border-[var(--border-strong)]',
                        )}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-semibold text-[var(--text)]">{s.name}</span>
                            <span className="lg-pill rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">{s.code}</span>
                            {s.published_version > 0 && <Badge tone="success">v{s.published_version}</Badge>}
                          </div>
                          {s.aliases.length > 0 && (
                            <div className="mt-1 truncate text-[11px] text-[var(--text-subtle)]">别名：{s.aliases.join('、')}</div>
                          )}
                        </div>
                        {active && <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--accent)]" />}
                      </button>
                    );
                  })
                )}
              </div>
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-[var(--text-subtle)]">关联后将把「{task.excel_system_name}」记入该系统别名，后续每周自动命中。</span>
                <Button disabled={!selectedSystemId || submitMut.isPending} onClick={() => submitMut.mutate()}>
                  <Link2 className="h-3.5 w-3.5" />
                  {submitMut.isPending ? '正在关联…' : '确认关联并进入画布'}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}
      </div>
    </div>
  );
}
