import { useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BarChart3,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  Download,
  Eye,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
  Trash2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { SlidingSegmented, useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { cn, formatTime as formatTs } from '@/lib/utils';
import { PresetImportDialog } from './PresetImportDialog';
import { ImStatJobDrawer, type IMJobFormPayload } from './ImStatJobDrawer';
import {
  FORMAT_STYLE_LABELS,
  TIME_RANGE_LABELS,
  WEEKDAY_OPTIONS,
  type IMPreviewResponse,
  type IMStatDispatchLog,
  type ImStatJobItem,
  type IMStatMetaResponse,
} from './types';

function formatWeekdays(wds: number[]): string {
  if (!wds || wds.length === 0 || wds.length === 7) return '每天';
  const map = new Map(WEEKDAY_OPTIONS.map((w) => [w.value, w.label]));
  return wds.map((d) => map.get(d) ?? String(d)).join('、');
}

export function ImStatsPage() {
  const qc = useQueryClient();
  const { hasPerm } = useAuth();
  const canManage = hasPerm('im_stats:manage');
  const { scrolled, onScroll } = useScrolledHeader();

  const [tab, setTab] = useState<'jobs' | 'logs'>('jobs');
  const [search, setSearch] = useState('');
  const [systemFilter, setSystemFilter] = useState('');
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [targetDate, setTargetDate] = useState<string>('');
  const [testReceivers, setTestReceivers] = useState<string>('');
  const [previewData, setPreviewData] = useState<IMPreviewResponse | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingJob, setEditingJob] = useState<ImStatJobItem | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [logFilterJobId, setLogFilterJobId] = useState<string>('');

  const { data: meta } = useQuery({
    queryKey: ['im-stats-meta'],
    queryFn: () => apiFetch<IMStatMetaResponse>('/api/v2/im-stats/meta'),
  });

  const { data: jobs = [], isLoading: loadingJobs } = useQuery({
    queryKey: ['im-stats-jobs'],
    queryFn: () => apiFetch<ImStatJobItem[]>('/api/v2/im-stats/jobs'),
  });

  const { data: logs = [], isLoading: loadingLogs } = useQuery({
    queryKey: ['im-stats-logs', logFilterJobId],
    queryFn: () =>
      apiFetch<IMStatDispatchLog[]>(
        `/api/v2/im-stats/logs?limit=50${logFilterJobId ? `&job_id=${encodeURIComponent(logFilterJobId)}` : ''}`,
      ),
  });

  const systemOptions = useMemo(
    () =>
      Array.from(new Set(jobs.map((j) => (j.system_name || '').trim()).filter(Boolean))).sort((a, b) =>
        a.localeCompare(b, 'zh-CN'),
      ),
    [jobs],
  );

  const filteredJobs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return jobs.filter((j) => {
      if (systemFilter && (j.system_name || '').trim() !== systemFilter) return false;
      if (!q) return true;
      return (
        j.name.toLowerCase().includes(q) ||
        (j.system_name || '').toLowerCase().includes(q) ||
        j.description.toLowerCase().includes(q) ||
        j.metrics.some((m) => m.name.toLowerCase().includes(q) || m.index.toLowerCase().includes(q))
      );
    });
  }, [jobs, search, systemFilter]);

  useEffect(() => {
    if (!selectedJobId && jobs.length > 0) {
      setSelectedJobId(jobs[0].id);
    } else if (selectedJobId && !jobs.some((j) => j.id === selectedJobId)) {
      setSelectedJobId(jobs[0]?.id ?? '');
    }
  }, [jobs, selectedJobId]);

  const selectedJob = useMemo(
    () => jobs.find((j) => j.id === selectedJobId) ?? null,
    [jobs, selectedJobId],
  );

  useEffect(() => {
    setPreviewData(null);
  }, [selectedJobId]);

  const saveMut = useMutation({
    mutationFn: async (payload: IMJobFormPayload) => {
      if (editingJob) {
        return apiFetch<ImStatJobItem>(`/api/v2/im-stats/jobs/${editingJob.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      }
      return apiFetch<ImStatJobItem>('/api/v2/im-stats/jobs', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    onSuccess: (saved) => {
      qc.invalidateQueries({ queryKey: ['im-stats-jobs'] });
      setSelectedJobId(saved.id);
      setDrawerOpen(false);
      setEditingJob(null);
      toast.success(editingJob ? `已更新统计任务「${saved.name}」` : `已创建统计任务「${saved.name}」`);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const [deleteTarget, setDeleteTarget] = useState<ImStatJobItem | null>(null);
  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/im-stats/jobs/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['im-stats-jobs'] });
      toast.success('统计任务已删除');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const importMut = useMutation({
    mutationFn: (payload: {
      preset_keys: string[];
      default_datasource_id: string;
      secondary_datasource_id: string;
      gateway_target_id: string;
      receivers: string;
      overwrite_existing: boolean;
    }) =>
      apiFetch<{ created: string[]; updated: string[]; skipped: string[] }>('/api/v2/im-stats/presets/import', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['im-stats-jobs'] });
      setImportOpen(false);
      toast.success(
        `模板导入完成：新建 ${res.created.length} 个，覆盖 ${res.updated.length} 个，跳过 ${res.skipped.length} 个`,
      );
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const previewMut = useMutation({
    mutationFn: (jobId: string) =>
      apiFetch<IMPreviewResponse>(`/api/v2/im-stats/jobs/${jobId}/preview`, {
        method: 'POST',
        body: JSON.stringify({ target_date: targetDate.trim() || null }),
      }),
    onSuccess: (data) => {
      setPreviewData(data);
      if (data.error_count > 0) {
        toast.warning(`试算完成，但有 ${data.error_count} 项指标查询报错，请核查详情`);
      } else {
        toast.success(`试算完成（共 ${data.metric_count} 项指标）`);
      }
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const runMut = useMutation({
    mutationFn: (jobId: string) =>
      apiFetch<{ ok: boolean; preview: IMPreviewResponse }>(`/api/v2/im-stats/jobs/${jobId}/run`, {
        method: 'POST',
        body: JSON.stringify({
          override_receivers: testReceivers.trim() || null,
          target_date: targetDate.trim() || null,
        }),
      }),
    onSuccess: (res) => {
      setPreviewData(res.preview);
      qc.invalidateQueries({ queryKey: ['im-stats-jobs'] });
      qc.invalidateQueries({ queryKey: ['im-stats-logs'] });
      toast.success('已统计并经 ElastAlert Gateway 推送至 企业 IM');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const runAllMut = useMutation({
    mutationFn: () =>
      apiFetch<{ total: number; succeeded: number; failed: number }>('/api/v2/im-stats/jobs/run-all', {
        method: 'POST',
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['im-stats-jobs'] });
      qc.invalidateQueries({ queryKey: ['im-stats-logs'] });
      toast.success(`批量推送完成：共 ${res.total} 个，成功 ${res.succeeded}，失败 ${res.failed}`);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const enabledCount = jobs.filter((j) => j.enabled).length;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-transparent">
      {/* Floating Glass Header */}
      <header
        className={cn(
          'lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <BarChart3 className="h-[18px] w-[18px] shrink-0 text-[var(--accent)]" />
          <h1 className="shrink-0 text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">数据日报 · 企业 IM业务统计</h1>
          <span className="hidden truncate text-xs text-[var(--text-subtle)] 2xl:inline">· ES 关键字统计任务经 Gateway V2 转发至 企业 IM</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SlidingSegmented
            value={tab}
            onChange={(v) => setTab(v as 'jobs' | 'logs')}
            options={[
              { id: 'jobs', label: `统计任务 (${jobs.length})` },
              { id: 'logs', label: `推送历史 (${logs.length})` },
            ]}
          />
          {canManage && (
            <>
              <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}>
                <Download className="h-3.5 w-3.5" />
                导入预置模板
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={enabledCount === 0 || runAllMut.isPending}
                onClick={() => runAllMut.mutate()}
              >
                <Play className="h-3.5 w-3.5" />
                {runAllMut.isPending ? '批量执行中…' : `执行全部启用 (${enabledCount})`}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setEditingJob(null);
                  setDrawerOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                新建统计任务
              </Button>
            </>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-2 pb-6" onScroll={onScroll}>
      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="p-3.5">
          <div className="text-[11px] leading-4 text-[var(--text-subtle)]">统计任务总数</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">{jobs.length}</span>
            <span className="text-xs text-[var(--text-muted)]">已开启定时 {enabledCount} 个</span>
          </div>
        </Card>
        <Card className="p-3.5">
          <div className="text-[11px] leading-4 text-[var(--text-subtle)]">可用 ES 集群数据源</div>
          <div className="mt-1 flex items-center gap-2">
            <Database className="h-4 w-4 text-[var(--brand-teal)]" />
            <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">{meta?.datasources.length ?? 0}</span>
          </div>
        </Card>
        <Card className="p-3.5">
          <div className="text-[11px] leading-4 text-[var(--text-subtle)]">可用 企业 IM推送 Gateway</div>
          <div className="mt-1 flex items-center gap-2">
            <Server className="h-4 w-4 text-[var(--accent)]" />
            <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">{meta?.gateway_targets.length ?? 0}</span>
          </div>
        </Card>
        <Card className="p-3.5">
          <div className="text-[11px] leading-4 text-[var(--text-subtle)]">内置业务预置模板</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">{meta?.presets.length ?? 0}</span>
            <span className="text-xs text-[var(--text-muted)]">支持一键导入绑定集群</span>
          </div>
        </Card>
      </div>

      {tab === 'jobs' ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left job list */}
          <Card className="flex flex-col overflow-hidden p-3.5 lg:col-span-4">
            <div className="mb-3 flex flex-col gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索任务名、系统名、指标或 ES 索引…"
                  className="h-8 pl-8 text-xs"
                />
              </div>
              {systemOptions.length > 0 && (
                <select
                  aria-label="按系统名筛选"
                  value={systemFilter}
                  onChange={(e) => setSystemFilter(e.target.value)}
                  className="lg-well h-8 rounded-xl px-2.5 text-xs text-[var(--text)]"
                >
                  <option value="">全部系统 ({systemOptions.length})</option>
                  {systemOptions.map((sys) => (
                    <option key={sys} value={sys}>
                      {sys}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="flex-1 space-y-2 overflow-y-auto pr-0.5">
              {loadingJobs ? (
                <div className="py-10 text-center text-xs text-[var(--text-subtle)]">正在加载统计任务…</div>
              ) : filteredJobs.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border)] px-4 py-8 text-center">
                  <p className="text-xs font-medium text-[var(--text)]">暂无统计任务</p>
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    可点击右上角「导入预置模板」快速迁移原 order_api_all 业务关键字，或新建自定义任务。
                  </p>
                </div>
              ) : (
                filteredJobs.map((job) => {
                  const active = job.id === selectedJobId;
                  return (
                    <button
                      key={job.id}
                      type="button"
                      onClick={() => setSelectedJobId(job.id)}
                      className={cn(
                        'lg-press w-full rounded-xl border p-3 text-left transition',
                        active
                          ? 'border-[var(--accent)]/50 bg-[var(--accent-soft)]/45 shadow-xs'
                          : 'lg-card-dense border-transparent hover:bg-white/45 dark:hover:bg-white/[0.07]',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-[var(--text)]">{job.name}</span>
                        <Badge tone={job.enabled ? 'success' : 'neutral'}>
                          {job.enabled ? `定时 ${job.schedule_time}` : '未开启定时'}
                        </Badge>
                      </div>
                      {job.description && (
                        <p className="mt-1 line-clamp-1 text-[11px] text-[var(--text-muted)]">{job.description}</p>
                      )}
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-subtle)]">
                        {job.system_name && <Badge tone="accent">{job.system_name}</Badge>}
                        <Badge tone="neutral">{job.metrics.length} 项指标</Badge>
                        {job.default_datasource_name && <Badge tone="neutral">{job.default_datasource_name}</Badge>}
                        {job.last_run && (
                          <Badge tone={job.last_run.status === 'sent' ? 'success' : 'danger'}>
                            最近：{job.last_run.status === 'sent' ? '已推送' : '失败'}
                          </Badge>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </Card>

          {/* Right detail & preview */}
          <Card className="flex flex-col gap-4 overflow-y-auto p-4 lg:col-span-8">
            {!selectedJob ? (
              <div className="flex flex-1 flex-col items-center justify-center py-16 text-center">
                <BarChart3 className="h-9 w-9 text-[var(--text-subtle)]/60" />
                <p className="mt-2 text-sm font-medium text-[var(--text)]">选择左侧统计任务查看配置与试算效果</p>
                <p className="mt-1 text-xs text-[var(--text-muted)]">支持在线试算预览 企业 IM文案，确认无误后再经 Gateway 推送</p>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border)]/70 pb-3.5">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base font-semibold text-[var(--text)]">{selectedJob.name}</h2>
                      {selectedJob.system_name && <Badge tone="accent">{selectedJob.system_name}</Badge>}
                      <Badge tone={selectedJob.enabled ? 'success' : 'neutral'}>
                        {selectedJob.enabled
                          ? `定时开启 · ${formatWeekdays(selectedJob.schedule_weekdays)} ${selectedJob.schedule_time}`
                          : '仅手动执行'}
                      </Badge>
                      <Badge tone="neutral">{TIME_RANGE_LABELS[selectedJob.time_range] || selectedJob.time_range}</Badge>
                    </div>
                    {selectedJob.description && (
                      <p className="mt-1 text-xs text-[var(--text-muted)]">{selectedJob.description}</p>
                    )}
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-subtle)]">
                      <span>系统名：{selectedJob.system_name || '未配置'}</span>
                      <span>默认 ES：{selectedJob.default_datasource_name || '未绑定'}</span>
                      <span>推送网关：{selectedJob.gateway_target_name || '未绑定'}</span>
                      <span>接收人：{selectedJob.receivers.length ? selectedJob.receivers.join(', ') : '未配置'}</span>
                      <span>排版：{FORMAT_STYLE_LABELS[selectedJob.format_style] || selectedJob.format_style}</span>
                      {selectedJob.next_run_at && (
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          下次：{formatTs(selectedJob.next_run_at)}
                        </span>
                      )}
                    </div>
                  </div>
                  {canManage && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setEditingJob(selectedJob);
                          setDrawerOpen(true);
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        编辑
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setDeleteTarget(selectedJob)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                        删除
                      </Button>
                    </div>
                  )}
                </div>

                {/* Action bar: date override + test receivers + preview + push */}
                <div className="lg-well flex flex-wrap items-end gap-2.5 rounded-2xl p-3">
                  <div className="w-40">
                    <label className="mb-1 block text-[11px] text-[var(--text-subtle)]">指定日期试算（可选）</label>
                    <Input
                      type="date"
                      value={targetDate}
                      onChange={(e) => setTargetDate(e.target.value)}
                      className="h-8 text-xs"
                    />
                  </div>
                  {canManage && (
                    <div className="min-w-52 flex-1">
                      <label className="mb-1 block whitespace-nowrap text-[11px] text-[var(--text-subtle)]">
                        临时测试接收人（留空用默认）
                      </label>
                      <Input
                        value={testReceivers}
                        onChange={(e) => setTestReceivers(e.target.value)}
                        placeholder="如：zhangsan,lisi"
                        className="h-8 text-xs"
                      />
                    </div>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={previewMut.isPending}
                    onClick={() => previewMut.mutate(selectedJob.id)}
                  >
                    <Eye className="h-3.5 w-3.5" />
                    {previewMut.isPending ? '查询 ES 中…' : '试算预览（不发送）'}
                  </Button>
                  {canManage && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={runMut.isPending}
                      onClick={() => runMut.mutate(selectedJob.id)}
                    >
                      <Send className="h-3.5 w-3.5" />
                      {runMut.isPending ? '统计并推送中…' : '立即推送 企业 IM'}
                    </Button>
                  )}
                </div>

                {/* Preview result panel */}
                {previewData && (
                  <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
                    <div className="lg-card-dense space-y-2 rounded-2xl p-3.5 xl:col-span-5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-[var(--text)]">
                          企业 IM消息实发预览（{previewData.date_label}）
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            void navigator.clipboard?.writeText(previewData.rendered_text);
                            toast.success('已复制消息正文');
                          }}
                        >
                          <Copy className="h-3 w-3" />
                          复制
                        </Button>
                      </div>
                      <pre className="lg-well max-h-72 overflow-auto whitespace-pre-wrap rounded-xl p-3 font-mono text-xs leading-relaxed text-[var(--text)]">
                        {previewData.rendered_text}
                      </pre>
                    </div>
                    <div className="lg-card-dense space-y-2 rounded-2xl p-3.5 xl:col-span-7">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-[var(--text)]">
                          指标试算明细（{previewData.metric_count} 项）
                        </span>
                        {previewData.error_count > 0 ? (
                          <Badge tone="danger">{previewData.error_count} 项异常</Badge>
                        ) : (
                          <Badge tone="success">全部查询成功</Badge>
                        )}
                      </div>
                      <div className="max-h-72 overflow-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-[var(--border)] text-[11px] text-[var(--text-subtle)]">
                            <tr>
                              <th className="py-1.5 pr-2">指标</th>
                              <th className="py-1.5 pr-2">集群 / 索引</th>
                              <th className="py-1.5 pr-2 text-right">总量</th>
                              <th className="py-1.5 pr-2 text-right">峰值 TPS</th>
                              <th className="py-1.5 text-right">成功率 / 状态</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--border)]/50">
                            {previewData.results.map((r, i) => (
                              <tr key={i}>
                                <td className="py-1.5 pr-2 font-medium text-[var(--text)]">
                                  {r.group ? <span className="text-[10px] text-[var(--text-subtle)]">[{r.group}] </span> : null}
                                  {r.name}
                                </td>
                                <td className="py-1.5 pr-2 font-mono text-[11px] text-[var(--text-muted)]">
                                  {r.datasource_name || r.datasource_id} / {r.index}
                                </td>
                                <td className="py-1.5 pr-2 text-right font-mono">{r.count}</td>
                                <td className="py-1.5 pr-2 text-right font-mono">
                                  {r.max_tps} {r.max_tps_time !== '-' ? `(${r.max_tps_time})` : ''}
                                </td>
                                <td className="py-1.5 text-right">
                                  {r.error ? (
                                    <span className="text-[11px] text-[var(--danger)]" title={r.error}>
                                      失败: {r.error.slice(0, 32)}
                                    </span>
                                  ) : r.has_success_rate ? (
                                    <span className="font-mono text-[var(--success)]">{r.success_rate.toFixed(2)}%</span>
                                  ) : (
                                    <span className="text-[var(--text-subtle)]">-</span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                )}

                {/* Configured metrics table */}
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-[var(--text)]">已配置 ES 关键字指标（{selectedJob.metrics.length}）</div>
                  <div className="overflow-x-auto rounded-xl border border-[var(--border)]/60">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[var(--border)]/60 bg-[#00447C]/[0.045] text-[11px] text-[var(--text-subtle)] dark:bg-white/[0.045]">
                        <tr>
                          <th className="whitespace-nowrap px-3 py-2">指标名称</th>
                          <th className="whitespace-nowrap px-3 py-2">分组</th>
                          <th className="whitespace-nowrap px-3 py-2">ES 索引</th>
                          <th className="whitespace-nowrap px-3 py-2">查询关键字 (Query String)</th>
                          <th className="whitespace-nowrap px-3 py-2">扩展能力</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]/60">
                        {selectedJob.metrics.map((m, idx) => (
                          <tr key={idx} className={!m.enabled ? 'opacity-50' : ''}>
                            <td className="whitespace-nowrap px-3 py-2 font-medium text-[var(--text)]">{m.name}</td>
                            <td className="whitespace-nowrap px-3 py-2 text-[var(--text-muted)]">{m.group || '-'}</td>
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-[var(--text)]">{m.index}</td>
                            <td className="max-w-[200px] truncate px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]" title={m.query}>
                              {m.query}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2">
                              <div className="flex flex-nowrap items-center gap-1">
                                {m.datasource_id && <Badge tone="warning" className="whitespace-nowrap">覆盖集群</Badge>}
                                {m.metric_type === 'dimension' ? (
                                  <Badge tone="accent" className="whitespace-nowrap">维度 TopN</Badge>
                                ) : (
                                  <>
                                    {m.calc_tps && <Badge tone="neutral" className="whitespace-nowrap">TPS</Badge>}
                                    {m.success_mode !== 'none' && <Badge tone="success" className="whitespace-nowrap">成功率</Badge>}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </Card>
        </div>
      ) : (
        /* Dispatch Logs Tab */
        <Card className="flex min-h-0 flex-1 flex-col gap-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-[var(--text)]">近期推送记录</span>
              <select
                aria-label="按任务筛选日志"
                value={logFilterJobId}
                onChange={(e) => setLogFilterJobId(e.target.value)}
                className="lg-well h-8 rounded-xl px-2.5 text-xs text-[var(--text)]"
              >
                <option value="">全部统计任务</option>
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.name}
                  </option>
                ))}
              </select>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => qc.invalidateQueries({ queryKey: ['im-stats-logs'] })}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </Button>
          </div>
          <div className="flex-1 overflow-auto rounded-xl border border-[var(--border)]/60">
            {loadingLogs ? (
              <div className="py-10 text-center text-xs text-[var(--text-subtle)]">加载推送日志…</div>
            ) : logs.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--text-subtle)]">暂无推送记录</div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border)]/60 bg-[#00447C]/[0.045] text-[11px] text-[var(--text-subtle)] dark:bg-white/[0.045]">
                  <tr>
                    <th className="px-3 py-2">时间</th>
                    <th className="px-3 py-2">任务 / 标题</th>
                    <th className="px-3 py-2">触发方式</th>
                    <th className="px-3 py-2">接收人</th>
                    <th className="px-3 py-2">状态</th>
                    <th className="px-3 py-2">说明 / 错误</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]/60">
                  {logs.map((lg) => (
                    <tr key={lg.id}>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">
                        {formatTs(lg.created_at)}
                      </td>
                      <td className="px-3 py-2 font-medium text-[var(--text)]">{lg.subject || lg.job_id}</td>
                      <td className="px-3 py-2">
                        <Badge tone={lg.trigger_mode === 'scheduled' ? 'accent' : 'neutral'}>
                          {lg.trigger_mode === 'scheduled' ? '定时' : `手动 (${lg.triggered_by})`}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 text-[var(--text-muted)]">{lg.receivers.join(', ')}</td>
                      <td className="px-3 py-2">
                        {lg.status === 'sent' ? (
                          <Badge tone="success">
                            <CheckCircle2 className="h-3 w-3" />
                            已发送
                          </Badge>
                        ) : (
                          <Badge tone="danger">
                            <XCircle className="h-3 w-3" />
                            {lg.status}
                          </Badge>
                        )}
                      </td>
                      <td className="max-w-sm truncate px-3 py-2 text-[11px] text-[var(--text-muted)]" title={lg.error_detail || String(lg.summary?.gateway_response || '')}>
                        {lg.error_detail || String(lg.summary?.gateway_response || 'OK')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </Card>
      )}
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        title="删除统计任务"
        targetLabel={deleteTarget ? `${deleteTarget.name} · ${deleteTarget.id}` : undefined}
        description="将永久删除任务配置，停止该任务后续的定时统计和推送。"
        confirmLabel="确认删除"
        loading={deleteMut.isPending}
        loadingLabel="删除中…"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteMut.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) })}
      />

      <ImStatJobDrawer
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          setEditingJob(null);
        }}
        job={editingJob}
        meta={meta}
        saving={saveMut.isPending}
        onSave={(payload) => saveMut.mutate(payload)}
      />

      <PresetImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        meta={meta}
        importing={importMut.isPending}
        onSubmit={(payload) => importMut.mutate(payload)}
      />
    </div>
  );
}
