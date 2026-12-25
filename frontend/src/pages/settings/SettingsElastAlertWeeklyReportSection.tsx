import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Eye,
  FlaskConical,
  History,
  Mail,
  Send,
  Sparkles,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import {
  EmailChipInput,
  FloatingSaveBar,
  FormField,
  NumberInput,
  WellInput,
  WellSelect,
  splitEmailTokens,
  useRegisterUnsavedGuard,
  validateNumberRange,
} from '@/components/ui/form-kit';
import { getBasePath } from '@/lib/basePath';
import { cn, formatTime } from '@/lib/utils';
import { WeeklyReportPreviewSheet } from '@/pages/elastalert/WeeklyReportPreviewSheet';
import type {
  ElastAlertTargetItem,
  WeeklyReportConfig,
  WeeklyReportConfigResponse,
  WeeklyReportDispatchLog,
} from '@/pages/elastalert/types';

const WEEKDAYS = [
  { value: 0, label: '每周一' },
  { value: 1, label: '每周二' },
  { value: 2, label: '每周三' },
  { value: 3, label: '每周四' },
  { value: 4, label: '每周五' },
  { value: 5, label: '每周六' },
  { value: 6, label: '每周日' },
];

export function SettingsElastAlertWeeklyReportSection({ targets }: { targets: ElastAlertTargetItem[] }) {
  const qc = useQueryClient();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [trialEmail, setTrialEmail] = useState('');
  const [topNRaw, setTopNRaw] = useState('10');
  const [dockShake, setDockShake] = useState(0);
  const [baselineConfig, setBaselineConfig] = useState<WeeklyReportConfig | null>(null);

  const [reportForm, setReportForm] = useState<WeeklyReportConfig>({
    enabled: false,
    weekday: 0,
    send_time: '09:00',
    timezone: 'Asia/Shanghai',
    target_ids: [],
    recipients: [],
    cc: [],
    subject_prefix: '[ElastAlert 告警周报]',
    platform_base_url: '',
    top_n: 10,
    include_ai_summary: true,
    sync_before_send: true,
    fail_on_sync_error: true,
  });

  const { data: weeklyData } = useQuery({
    queryKey: ['elastalert-weekly-report-config'],
    queryFn: () => apiFetch<WeeklyReportConfigResponse>('/api/v2/elastalert/weekly-report/config'),
  });
  const { data: logs = [] } = useQuery({
    queryKey: ['elastalert-weekly-report-logs'],
    queryFn: () => apiFetch<WeeklyReportDispatchLog[]>('/api/v2/elastalert/weekly-report/logs?limit=5'),
  });

  useEffect(() => {
    if (!weeklyData?.config) return;
    const normalized: WeeklyReportConfig = {
      ...weeklyData.config,
      platform_base_url: weeklyData.config.platform_base_url || '',
      recipients: weeklyData.config.recipients || [],
      cc: weeklyData.config.cc || [],
      target_ids: weeklyData.config.target_ids || [],
    };
    setReportForm(normalized);
    setBaselineConfig(normalized);
    setTopNRaw(String(normalized.top_n ?? 10));
  }, [weeklyData]);

  const topNErr = validateNumberRange(topNRaw, { min: 5, max: 30, integer: true, required: true, unit: '条' });

  const dirtyCount = useMemo(() => {
    if (!baselineConfig) return 0;
    let n = 0;
    if (reportForm.enabled !== baselineConfig.enabled) n++;
    if (reportForm.weekday !== baselineConfig.weekday) n++;
    if (reportForm.send_time !== baselineConfig.send_time) n++;
    if (reportForm.timezone !== baselineConfig.timezone) n++;
    if (topNRaw !== String(baselineConfig.top_n ?? 10)) n++;
    if (reportForm.subject_prefix !== baselineConfig.subject_prefix) n++;
    if ((reportForm.platform_base_url || '') !== (baselineConfig.platform_base_url || '')) n++;
    if (reportForm.include_ai_summary !== baselineConfig.include_ai_summary) n++;
    if (reportForm.sync_before_send !== baselineConfig.sync_before_send) n++;
    if (reportForm.fail_on_sync_error !== baselineConfig.fail_on_sync_error) n++;
    if (reportForm.recipients.join(',') !== baselineConfig.recipients.join(',')) n++;
    if (reportForm.cc.join(',') !== baselineConfig.cc.join(',')) n++;
    if (reportForm.target_ids.join(',') !== baselineConfig.target_ids.join(',')) n++;
    return n;
  }, [reportForm, baselineConfig, topNRaw]);

  const handleDiscard = () => {
    if (!baselineConfig) return;
    setReportForm(baselineConfig);
    setTopNRaw(String(baselineConfig.top_n ?? 10));
    toast.info('已取消周报配置修改');
  };

  useRegisterUnsavedGuard('settings-ea-weekly-report', {
    dirty: dirtyCount > 0,
    title: '告警周报配置有未保存修改',
    description: `每周告警邮件中还有 ${dirtyCount} 项修改未保存，离开后将丢失这些改动。`,
    onNudge: () => setDockShake((n) => n + 1),
    onDiscard: () => {
      if (baselineConfig) {
        setReportForm(baselineConfig);
        setTopNRaw(String(baselineConfig.top_n ?? 10));
      }
    },
  });

  const saveReportMut = useMutation({
    mutationFn: () =>
      apiFetch<WeeklyReportConfigResponse>('/api/v2/elastalert/weekly-report/config', {
        method: 'PUT',
        body: JSON.stringify({ ...reportForm, top_n: Number(topNRaw) }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['elastalert-weekly-report-config'] });
      toast.success('告警周报配置已保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleSaveReport = () => {
    if (topNErr) {
      setDockShake((n) => n + 1);
      toast.error(`高频规则展示条数${topNErr}`);
      return;
    }
    saveReportMut.mutate();
  };

  const sendNowMut = useMutation({
    mutationFn: (opts: { isTest: boolean }) => {
      const targetRecipients = opts.isTest ? splitEmailTokens(trialEmail) : reportForm.recipients;
      return apiFetch<{ ok: boolean; log: WeeklyReportDispatchLog }>('/api/v2/elastalert/weekly-report/send-now', {
        method: 'POST',
        body: JSON.stringify({
          recipients: targetRecipients,
          cc: opts.isTest ? [] : reportForm.cc,
          is_test: opts.isTest,
          sync_before_send: reportForm.sync_before_send,
          include_ai_summary: reportForm.include_ai_summary,
        }),
      });
    },
    onSuccess: (res, vars) => {
      qc.invalidateQueries({ queryKey: ['elastalert-weekly-report-logs'] });
      toast.success(`${vars.isTest ? '测试周报' : '告警周报'}已发送至 ${res.log.recipients.join(', ')}`);
    },
    onError: (e: Error) => {
      qc.invalidateQueries({ queryKey: ['elastalert-weekly-report-logs'] });
      toast.error(e.message);
    },
  });

  const toggleTarget = (id: string) => {
    setReportForm((prev) => {
      const exists = prev.target_ids.includes(id);
      return {
        ...prev,
        target_ids: exists ? prev.target_ids.filter((x) => x !== id) : [...prev.target_ids, id],
      };
    });
  };

  const smtpConfigured = weeklyData?.smtp_configured;
  const trialList = splitEmailTokens(trialEmail);

  return (
    <div className="space-y-4 border-t border-slate-900/10 pt-6 dark:border-white/10">
      {/* Header */}
      <div
        className="lg-chrome lg-lens-refract flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <CalendarClock className="h-4 w-4 text-[var(--accent)]" />
          <h2 className="text-sm font-semibold text-[var(--text)]">ElastAlert 每周告警汇总邮件</h2>
          <Badge tone={reportForm.enabled ? 'success' : 'neutral'}>
            {reportForm.enabled ? '定时已开启' : '未开启'}
          </Badge>
          {weeklyData?.next_run_at && (
            <Badge tone="accent">下次发送：{formatTime(weeklyData.next_run_at)}</Badge>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setPreviewOpen(true)}>
            <Eye className="h-3.5 w-3.5" />预览周报
          </Button>
        </div>
      </div>

      {/* Compact SMTP Bridge Strip */}
      {weeklyData && (
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs backdrop-blur-md shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] dark:shadow-none',
            smtpConfigured
              ? 'border-[var(--success)]/25 bg-[var(--success-soft)]/42 text-[var(--text)] dark:bg-[var(--success-soft)]/20'
              : 'border-amber-500/35 bg-[var(--warning-soft)]/52 text-[var(--text)] dark:bg-[var(--warning-soft)]/24',
          )}
        >
          <div className="flex items-center gap-2">
            {smtpConfigured ? (
              <Mail className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
            )}
            <span>
              {smtpConfigured
                ? '平台 SMTP 发信通道已就绪，周报将通过统一邮件通道投递。'
                : '尚未配置平台 SMTP 邮件通道，请先前往独立 SMTP 设置页完成配置。'}
            </span>
          </div>
          <Link
            to="/settings/smtp"
            className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--accent)] hover:underline"
          >
            {smtpConfigured ? '管理 SMTP 配置' : '前往配置 SMTP'}
            <ArrowRight className="h-3 w-3" />
          </Link>
        </div>
      )}

      {/* Main Card with Flush Header / Body / Footer Bands */}
      <Card className="lg-prism overflow-hidden divide-y divide-slate-900/10 dark:divide-white/10">
        {/* Flush Schedule Toggle Band */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-900/[0.025] px-5 py-3 dark:bg-transparent">
          <div className="flex items-center gap-3">
            <ToggleSwitch
              size="sm"
              checked={reportForm.enabled}
              onChange={(v) => setReportForm({ ...reportForm, enabled: v })}
              ariaLabel="启用定时发送"
            />
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-xs font-semibold text-[var(--text)]">启用定时发送</span>
              <span className="text-[11px] text-[var(--text-muted)]">
                每周自动汇总上周一至上周日告警趋势，多 Worker 幂等防重
              </span>
            </div>
          </div>
          {weeklyData?.current_window && (
            <span className="font-mono text-[11px] text-[var(--text-subtle)]">
              周期 {weeklyData.current_window.start_date} ~ {weeklyData.current_window.end_date} ({weeklyData.current_window.period_key})
            </span>
          )}
        </div>

        {/* Body: Schedule + Recipients + Content */}
        <div className="p-5 space-y-5">
          {/* Schedule Parameters */}
          <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
            <FormField label="每周发送日">
              <WellSelect
                value={reportForm.weekday}
                onChange={(e) => setReportForm({ ...reportForm, weekday: Number(e.target.value) })}
              >
                {WEEKDAYS.map((w) => (
                  <option key={w.value} value={w.value}>{w.label}</option>
                ))}
              </WellSelect>
            </FormField>
            <FormField label="发送时间">
              <WellInput
                type="time"
                mono
                value={reportForm.send_time}
                onChange={(e) => setReportForm({ ...reportForm, send_time: e.target.value || '09:00' })}
              />
            </FormField>
            <FormField label="统计时区">
              <WellInput
                mono
                value={reportForm.timezone}
                onChange={(e) => setReportForm({ ...reportForm, timezone: e.target.value })}
                placeholder="Asia/Shanghai"
              />
            </FormField>
            <FormField label="高频告警展示数" error={topNErr}>
              <NumberInput
                value={topNRaw}
                onValueChange={(v) => {
                  setTopNRaw(v);
                  const n = Number(v);
                  if (Number.isInteger(n) && n >= 5 && n <= 30) {
                    setReportForm((p) => ({ ...p, top_n: n }));
                  }
                }}
                unit="条"
                invalid={Boolean(topNErr)}
              />
            </FormField>
          </div>

          {/* Recipients & CC (Full-width stacked for clean horizontal chip flow) */}
          <div className="space-y-3.5 border-t border-[var(--border)] pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Users className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span className="text-xs font-semibold text-[var(--text)]">邮件通知人配置</span>
                <Badge tone={reportForm.recipients.length > 0 ? 'accent' : 'warning'}>
                  收件人 {reportForm.recipients.length}
                </Badge>
                {reportForm.cc.length > 0 && <Badge tone="neutral">抄送 {reportForm.cc.length}</Badge>}
              </div>
              <span className="text-[11px] text-[var(--text-subtle)]">
                回车或逗号添加，支持批量粘贴多个邮箱
              </span>
            </div>

            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-[var(--text)]">
                    收件人邮箱 (To)<span className="ml-0.5 text-[var(--danger)]">*</span>
                  </label>
                  {reportForm.recipients.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setReportForm((p) => ({ ...p, recipients: [] }))}
                      className="text-[11px] text-[var(--text-subtle)] hover:text-[var(--danger)] cursor-pointer"
                    >
                      清空
                    </button>
                  )}
                </div>
                <EmailChipInput
                  tone="accent"
                  ariaLabel="收件人邮箱"
                  value={reportForm.recipients}
                  onChange={(next) => setReportForm((p) => ({ ...p, recipients: next }))}
                  placeholder="ops-team@company.com"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-[var(--text)]">抄送人邮箱 (Cc · 可选)</label>
                  {reportForm.cc.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setReportForm((p) => ({ ...p, cc: [] }))}
                      className="text-[11px] text-[var(--text-subtle)] hover:text-[var(--danger)] cursor-pointer"
                    >
                      清空
                    </button>
                  )}
                </div>
                <EmailChipInput
                  tone="neutral"
                  ariaLabel="抄送人邮箱"
                  value={reportForm.cc}
                  onChange={(next) => setReportForm((p) => ({ ...p, cc: next }))}
                  placeholder="sre-lead@company.com"
                />
              </div>
            </div>
          </div>

          {/* Subject & Scope */}
          <div className="grid grid-cols-1 gap-4 border-t border-[var(--border)] pt-4 lg:grid-cols-2">
            <FormField label="邮件主题前缀">
              <WellInput
                value={reportForm.subject_prefix}
                onChange={(e) => setReportForm({ ...reportForm, subject_prefix: e.target.value })}
                placeholder="[ElastAlert 告警周报]"
              />
            </FormField>
            <FormField
              label="平台访问地址（规则超链接）"
              hint="用于周报中点击规则/主题跳转详情页；留空则使用环境变量 APP_PUBLIC_URL 或当前访问地址"
            >
              <div className="flex flex-wrap items-center gap-2">
                <WellInput
                  mono
                  containerClassName="min-w-[180px] flex-1"
                  value={reportForm.platform_base_url || ''}
                  onChange={(e) => setReportForm({ ...reportForm, platform_base_url: e.target.value })}
                  placeholder="https://devops.example.com"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                  onClick={() => {
                    if (typeof window !== 'undefined' && window.location?.origin) {
                      setReportForm({
                        ...reportForm,
                        platform_base_url: `${window.location.origin}${getBasePath()}`,
                      });
                    }
                  }}
                >
                  填入当前地址
                </Button>
              </div>
            </FormField>
            <FormField label="统计目标范围" hint="不选默认汇总全部已启用网关目标" className="lg:col-span-2">
              <div className="flex flex-wrap gap-1.5 pt-1">
                {targets.length === 0 ? (
                  <span className="text-xs text-[var(--text-subtle)]">暂无已配置目标</span>
                ) : (
                  targets.map((t) => {
                    const selected = reportForm.target_ids.includes(t.id);
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => toggleTarget(t.id)}
                        className={cn(
                          'lg-press inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium backdrop-blur-sm transition-colors cursor-pointer',
                          selected
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)]/78 text-[var(--accent)]'
                            : 'border-slate-900/12 bg-white/30 text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:bg-white/50 hover:text-[var(--text)] dark:border-white/12 dark:bg-white/[0.04] dark:hover:bg-white/[0.08]',
                        )}
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            selected ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]',
                          )}
                        />
                        {t.name}
                      </button>
                    );
                  })
                )}
              </div>
            </FormField>
          </div>

          {/* Unified 3-col Execution Options Strip */}
          <div className="lg-card-dense grid grid-cols-1 divide-y divide-slate-900/10 rounded-xl border border-slate-900/10 bg-slate-900/[0.03] dark:divide-white/10 dark:border-white/10 dark:bg-white/[0.03] md:grid-cols-3 md:divide-x md:divide-y-0">
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text)]">发信前同步统计</div>
                <div className="text-[11px] text-[var(--text-subtle)]">拉取最近 15 天触发数据</div>
              </div>
              <ToggleSwitch
                size="sm"
                checked={reportForm.sync_before_send}
                onChange={(v) => setReportForm({ ...reportForm, sync_before_send: v })}
                ariaLabel="发信前自动同步最近 15 天统计"
              />
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text)]">同步失败中止</div>
                <div className="text-[11px] text-[var(--text-subtle)]">全部失败时防空周报</div>
              </div>
              <ToggleSwitch
                size="sm"
                checked={reportForm.fail_on_sync_error}
                onChange={(v) => setReportForm({ ...reportForm, fail_on_sync_error: v })}
                ariaLabel="目标同步全部失败时中止发送"
              />
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-1 text-xs font-medium text-[var(--text)]">
                  <Sparkles className="h-3 w-3 text-[var(--accent)]" />AI 周报点评
                </div>
                <div className="text-[11px] text-[var(--text-subtle)]">超时自动静默降级</div>
              </div>
              <ToggleSwitch
                size="sm"
                checked={reportForm.include_ai_summary}
                onChange={(v) => setReportForm({ ...reportForm, include_ai_summary: v })}
                ariaLabel="附带 AI 周报点评"
              />
            </div>
          </div>
        </div>

        {/* Flush Instant Dispatch Footer Band */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-900/[0.025] px-5 py-3.5 dark:bg-transparent">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <WellInput
              mono
              controlSize="sm"
              containerClassName="max-w-xs"
              value={trialEmail}
              onChange={(e) => setTrialEmail(e.target.value)}
              placeholder="临时试发邮箱（可选，仅发此邮箱、不抄送）"
            />
            <Button
              variant="outline"
              size="sm"
              disabled={sendNowMut.isPending || trialList.length === 0}
              onClick={() => sendNowMut.mutate({ isTest: true })}
            >
              <FlaskConical className="h-3.5 w-3.5" />试发测试周报
            </Button>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={sendNowMut.isPending || reportForm.recipients.length === 0}
            onClick={() => sendNowMut.mutate({ isTest: false })}
          >
            <Send className="h-3.5 w-3.5" />
            立即发送周报{reportForm.recipients.length > 0 ? ` (${reportForm.recipients.length} 人)` : ''}
          </Button>
        </div>
      </Card>

      {/* Dispatch Logs */}
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-[var(--text-muted)]" />
          <h3 className="text-sm font-semibold text-[var(--text)]">最近周报发送记录</h3>
          <Badge tone="neutral">{logs.length} / 5 条</Badge>
        </div>
        <Card className="overflow-hidden">
          {logs.length === 0 ? (
            <div className="p-5 text-center text-xs text-[var(--text-muted)]">暂无周报发送记录。</div>
          ) : (
            <div className="divide-y divide-[var(--border)]">
              {logs.map((log) => (
                <div key={log.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={log.status === 'sent' ? 'success' : log.status === 'failed' ? 'danger' : 'warning'}>
                        {log.status === 'sent' ? '已发送' : log.status === 'failed' ? '失败' : log.status}
                      </Badge>
                      <Badge tone={log.trigger_mode === 'test' ? 'warning' : 'neutral'}>
                        {log.trigger_mode === 'scheduled' ? '定时' : log.trigger_mode === 'test' ? '测试' : '手动'}
                      </Badge>
                      <span className="font-mono text-[11px] text-[var(--text-muted)]">{log.period_key}</span>
                      <span className="truncate font-medium text-[var(--text)]">{log.subject || 'ElastAlert 告警周报'}</span>
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      收件人：{log.recipients.join(', ') || '-'}
                      {log.cc && log.cc.length > 0 ? ` · 抄送：${log.cc.join(', ')}` : ''}
                      {' · '}触发：{log.triggered_by}
                      {log.error_detail && <span className="ml-2 text-[var(--danger)]">错误：{log.error_detail}</span>}
                    </div>
                  </div>
                  <div className="shrink-0 font-mono text-[11px] text-[var(--text-subtle)]">
                    {log.created_at ? formatTime(log.created_at) : '-'}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <WeeklyReportPreviewSheet
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        targetIds={reportForm.target_ids}
        topN={reportForm.top_n}
        subjectPrefix={reportForm.subject_prefix}
        platformBaseUrl={reportForm.platform_base_url}
        defaultIncludeAi={reportForm.include_ai_summary}
      />

      <FloatingSaveBar
        dirtyCount={dirtyCount}
        summary={`告警周报有 ${dirtyCount} 项修改未保存`}
        discardLabel="取消修改"
        saveLabel="保存周报配置"
        saving={saveReportMut.isPending}
        shakeNonce={dockShake}
        onDiscard={handleDiscard}
        onSave={handleSaveReport}
      />
    </div>
  );
}
