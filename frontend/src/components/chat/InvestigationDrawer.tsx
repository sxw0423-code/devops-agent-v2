import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Database,
  ExternalLink,
  GitBranch,
  Loader2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ChatMessageItem, ToolEventItem } from '@/api/types';
import { HostOpsResultCard } from '@/components/cards/HostOpsCards';
import {
  NODE_TYPE_LABEL,
  extractBusinessEvidence,
  extractHostOpsSummary,
  extractTimelineSummaries,
  formatDuration,
  sumToolLatency,
  type PlaybookStepItem,
} from '@/components/chat/investigationUtils';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { useOverlayLayer } from '@/components/ui/overlayStack';
import { Badge } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';

export function InvestigationDrawer({
  message,
  streaming = false,
  planLabel = '',
  activeTool = null,
  onClose,
}: {
  message: ChatMessageItem | null;
  streaming?: boolean;
  planLabel?: string;
  activeTool?: string | null;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'steps' | 'evidence'>('steps');
  const [selectedTimelineIdx, setSelectedTimelineIdx] = useState(0);
  const [showSkipped, setShowSkipped] = useState(false);
  const [expandedSql, setExpandedSql] = useState<Record<string, boolean>>({});
  const [showRawDetails, setShowRawDetails] = useState(false);

  const isOpen = Boolean(message);

  useEffect(() => {
    if (!message?.id) return;
    setTab('steps');
    setSelectedTimelineIdx(0);
    setShowSkipped(false);
    setExpandedSql({});
    setShowRawDetails(false);
  }, [message?.id]);

  useOverlayLayer(isOpen, onClose);

  if (!message) return null;

  const usage = message.meta?.usage;
  const timelines = extractTimelineSummaries(message.cards);
  const safeTimelineIdx = Math.min(selectedTimelineIdx, Math.max(0, timelines.length - 1));
  const timeline = timelines[safeTimelineIdx] || null;
  const hostOps = extractHostOpsSummary(message.cards);
  const evidence = timeline ? extractBusinessEvidence(timeline.vars) : [];
  const runningTools = message.tool_events.filter((t) => t.status === 'running');
  const completedTools = message.tool_events.filter((t) => t.status !== 'running');
  const isRunning = Boolean(
    streaming ||
      message.status === 'streaming' ||
      message.status === 'running' ||
      timelines.some((t) => t.status === 'running') ||
      runningTools.length > 0,
  );
  const totalMs = timelines.length > 1
    ? timelines.reduce((acc, t) => acc + t.totalMs, 0)
    : timeline
      ? timeline.totalMs
      : hostOps
        ? (hostOps.totalMs || sumToolLatency(completedTools))
        : sumToolLatency(completedTools);
  const isFailed = Boolean(
    !isRunning && (
      (timeline && timeline.status === 'failed') ||
        (hostOps && hostOps.succeededTargets === 0 && hostOps.failedTargets > 0) ||
        (!timeline && !hostOps && completedTools.length > 0 && completedTools.every((t) => !t.ok))
    ),
  );
  const visibleSteps: PlaybookStepItem[] = timeline
    ? showSkipped
      ? timeline.steps
      : timeline.executedSteps
    : [];
  const doneTimelineStepsCount = timeline ? timeline.executedSteps.filter((s) => s.status !== 'running').length : 0;
  const extraRunningTools = runningTools.filter(
    (t) => !(timeline && timeline.status === 'running' && timeline.runId && timeline.runId === t.call_id),
  );
  const stepsBadgeCount =
    timeline || hostOps
      ? (timeline?.executedSteps.length || 0) + (hostOps?.cards.length || 0) + extraRunningTools.length
      : message.tool_events.length;

  function copyText(text: string, label: string) {
    void navigator.clipboard?.writeText(text);
    toast.success(`已复制${label}`);
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/28 p-2.5 backdrop-blur-[4px]" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="查证详情"
        className="lg-sheet-surface lg-lens-refract lg-sheet-slide flex h-full w-full max-w-2xl flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border)]/70 px-5 py-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              <h2 className="truncate text-sm font-semibold text-[var(--text)]">
                {timeline ? timeline.playbookName : hostOps ? '主机命令执行详情' : '智能体排查轨迹'}
              </h2>
              <Badge tone={isRunning ? 'accent' : isFailed ? 'danger' : 'success'}>
                {isRunning ? (
                  <span className="inline-flex items-center gap-1">
                    <Loader2 className="h-3 w-3 animate-spin" />执行中
                  </span>
                ) : isFailed ? (
                  '执行失败'
                ) : (
                  '已完成'
                )}
              </Badge>
              {typeof usage?.total_tokens === 'number' && (
                <span className="font-mono text-[11px] text-[var(--text-subtle)]">
                  Token {usage.total_tokens}
                  {typeof usage.cached_tokens === 'number' && <> · 缓存命中 {usage.cached_tokens}</>}
                </span>
              )}
              {totalMs > 0 && (
                <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--text-subtle)]">
                  <Clock className="h-3 w-3" />{formatDuration(totalMs)}
                </span>
              )}
            </div>
            <p className="text-xs text-[var(--text-muted)]">
              {isRunning
                ? timeline && timeline.runningSteps.length > 0
                  ? `正在执行：${timeline.runningSteps.map((s) => s.label).join('、')} · 已完成 ${doneTimelineStepsCount} 步`
                  : planLabel
                    ? `${planLabel}${doneTimelineStepsCount > 0 ? ` · 已完成 ${doneTimelineStepsCount} 步` : completedTools.length > 0 ? ` · 已完成 ${completedTools.length} 次工具调用` : ''}`
                    : activeTool
                      ? `正在调用 ${activeTool}…`
                      : '正在推理与执行排查步骤…'
                : timeline && hostOps
                  ? `ES 剧本执行 ${timeline.executedSteps.length} 步 + 主机巡检 ${hostOps.cards.length} 项（成功 ${hostOps.succeededTargets}/${hostOps.totalTargets}）`
                  : timeline
                    ? `共执行 ${timeline.executedSteps.length} 步（过滤 ${timeline.skippedSteps.length} 个未触发分支）· 命中查询 ${timeline.hitQueryCount} 步`
                    : hostOps
                      ? `共执行 ${hostOps.cards.length} 项主机巡检动作 · 成功 ${hostOps.succeededTargets}/${hostOps.totalTargets} 台次`
                      : `共调用 ${message.tool_events.length} 次工具`}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {timeline?.playbookId && (
              <Link
                to={`/es-ops?playbook=${encodeURIComponent(timeline.playbookId)}`}
                onClick={onClose}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text-muted)] transition hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                <GitBranch className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">在画布中打开</span>
                <ExternalLink className="h-3 w-3" />
              </Link>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭查证详情"
              className="rounded-lg p-1.5 text-[var(--text-subtle)] transition hover:bg-[var(--surface-muted)] hover:text-[var(--text)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Multi-run switcher when one turn executed multiple playbooks */}
        {timelines.length > 1 && (
          <div className="flex items-center gap-1.5 overflow-x-auto border-b border-[var(--border)]/70 bg-[var(--surface-muted)]/20 px-5 py-2">
            {timelines.map((tl, idx) => {
              const tlEv = extractBusinessEvidence(tl.vars);
              const anchor = tlEv.find((e) => ['invoice', 'merchant_orderid', 'order_id', 'phone'].includes(e.key))?.value;
              const label = anchor ? `第 ${idx + 1} 笔 · ${anchor}` : `第 ${idx + 1} 笔 · ${tl.playbookName}`;
              return (
                <button
                  key={`${tl.playbookId}-${idx}`}
                  type="button"
                  onClick={() => { setSelectedTimelineIdx(idx); setExpandedSql({}); }}
                  className={cn(
                    'lg-press shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium transition',
                    idx === safeTimelineIdx
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border)]/70 bg-slate-900/[0.04] text-[var(--text-muted)] hover:text-[var(--text)] dark:bg-white/[0.05]',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}

        {/* Tabs */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border)]/70 px-5">
          <SlidingSegmented
            variant="underline"
            className="min-w-0 flex-1 border-b-0"
            value={tab}
            onChange={setTab}
            options={[
              {
                id: 'steps',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <GitBranch className="h-3.5 w-3.5" />
                    执行链路
                    <span className="rounded-full bg-slate-900/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-subtle)] dark:bg-white/[0.06]">
                      {stepsBadgeCount}
                    </span>
                  </span>
                ),
              },
              {
                id: 'evidence',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Database className="h-3.5 w-3.5" />
                    查证证据
                    {evidence.length > 0 && (
                      <span className="rounded-full bg-slate-900/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-subtle)] dark:bg-white/[0.06]">
                        {evidence.length}
                      </span>
                    )}
                  </span>
                ),
              },
            ]}
          />

          {tab === 'steps' && timeline && timeline.skippedSteps.length > 0 && (
            <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)] select-none">
              <input
                type="checkbox"
                checked={showSkipped}
                onChange={(e) => setShowSkipped(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
              />
              显示跳过的 {timeline.skippedSteps.length} 个分支
            </label>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {tab === 'steps' && timeline && (
            <div className="relative space-y-3 pl-5 before:absolute before:top-2 before:bottom-2 before:left-[7px] before:w-px before:bg-[var(--border)]">
              {visibleSteps.length === 0 && isRunning && (
                <div className="relative rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-soft)]/25 p-3 text-xs">
                  <span className="absolute top-3.5 -left-[22px] flex h-4 w-4 items-center justify-center rounded-full bg-[var(--bg)]/90 border border-[var(--border)] dark:bg-slate-900/90">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  </span>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--text)]">
                      {planLabel || `正在启动剧本《${timeline.playbookName}》…`}
                    </span>
                    <Badge tone="accent">准备中</Badge>
                  </div>
                </div>
              )}
              {visibleSteps.map((s) => {
                const isSkipped = s.status === 'skipped';
                const isStepFail = s.status === 'failed';
                const isStepRunning = s.status === 'running';
                const sqlOpen = isStepFail || Boolean(expandedSql[s.node_id]);
                return (
                  <div
                    key={s.node_id}
                    className={cn(
                      'relative rounded-xl p-3 text-xs transition',
                      isStepRunning
                        ? 'border border-[var(--accent)]/50 bg-[var(--accent-soft)]/25'
                        : isStepFail
                          ? 'border border-[var(--danger)]/50 bg-[var(--danger-soft)]/30'
                          : isSkipped
                            ? 'border border-dashed border-[var(--border)] bg-white/20 opacity-65 dark:bg-white/[0.02]'
                            : 'lg-card',
                    )}
                  >
                    <span className="absolute top-3.5 -left-[22px] flex h-4 w-4 items-center justify-center rounded-full bg-[var(--bg)]/90 border border-[var(--border)] dark:bg-slate-900/90">
                      {isStepRunning ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                      ) : s.status === 'completed' ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
                      ) : isStepFail ? (
                        <XCircle className="h-3.5 w-3.5 text-[var(--danger)]" />
                      ) : (
                        <Clock className="h-3.5 w-3.5 text-[var(--text-subtle)]" />
                      )}
                    </span>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--text)]">{s.label}</span>
                        <Badge tone="neutral">{NODE_TYPE_LABEL[s.type] || s.type}</Badge>
                        {isStepRunning && <Badge tone="accent">执行中…</Badge>}
                        {s.type === 'query' && !isSkipped && !isStepFail && !isStepRunning && (
                          <Badge tone={s.hit_count > 0 ? 'accent' : 'neutral'}>
                            {s.hit_count > 0 ? `命中 ${s.hit_count}` : '未命中'}
                          </Badge>
                        )}
                        {isSkipped && <Badge tone="neutral">已跳过</Badge>}
                      </div>
                      <span className="font-mono text-[11px] text-[var(--text-subtle)]">
                        {isStepRunning ? '进行中' : formatDuration(s.latency_ms)}
                      </span>
                    </div>

                    {s.error && (
                      <div className="mt-2 rounded-lg border border-[var(--danger)]/35 bg-[var(--danger-soft)]/40 px-2.5 py-2 font-mono text-[11px] break-all text-[var(--danger)]">
                        {s.error}
                      </div>
                    )}

                    {s.query && (
                      <div className="mt-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setExpandedSql((prev) => ({ ...prev, [s.node_id]: !sqlOpen }))}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--accent)]"
                          >
                            <Code2 className="h-3 w-3" />
                            {sqlOpen ? '收起 SQL' : '查看 SQL'}
                            {sqlOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => copyText(s.query, 'SQL')}
                            className="inline-flex items-center gap-1 text-[11px] text-[var(--text-subtle)] hover:text-[var(--text)]"
                          >
                            <Copy className="h-3 w-3" />复制
                          </button>
                        </div>
                        {sqlOpen && (
                          <pre className="lg-well mt-1.5 whitespace-pre-wrap break-all rounded-lg p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-muted)]">
                            {s.query}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {tab === 'steps' && hostOps && (
            <div className={cn('space-y-3', timeline && 'mt-5 border-t border-[var(--border)] pt-4')}>
              {timeline && (
                <div className="text-[11px] font-semibold text-[var(--text-muted)]">
                  主机命令执行详情（{hostOps.cards.length} 项 · 成功 {hostOps.succeededTargets}/{hostOps.totalTargets}）
                </div>
              )}
              {hostOps.cards.map((c, idx) => (
                <HostOpsResultCard key={`host-ops-${idx}`} title={c.title} payload={c.payload} />
              ))}
            </div>
          )}

          {tab === 'steps' && (timeline || hostOps) && extraRunningTools.length > 0 && (
            <div className="mt-4 space-y-2.5 border-t border-[var(--border)] pt-4">
              <div className="text-[11px] font-semibold text-[var(--accent)]">正在执行的后续步骤</div>
              {extraRunningTools.map((t) => (
                <ToolEventCard key={t.call_id} tool={t} planLabel={planLabel} />
              ))}
            </div>
          )}

          {tab === 'steps' && !timeline && !hostOps && (
            <div className="space-y-2.5">
              {message.tool_events.length === 0 ? (
                isRunning ? (
                  <div className="space-y-3 rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-soft)]/20 p-4 text-xs">
                    <div className="flex items-center gap-2 font-medium text-[var(--text)]">
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
                      <span>{planLabel || (activeTool ? `正在调用 ${activeTool}…` : '正在分析问题并规划排查步骤…')}</span>
                    </div>
                    {message.thoughts && (
                      <div className="lg-well rounded-lg p-2.5">
                        <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
                          <Brain className="h-3 w-3" />实时思考过程
                        </div>
                        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-muted)]">
                          {message.thoughts}
                        </p>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center text-xs text-[var(--text-subtle)]">
                    本轮未触发外部工具调用，可在「查证证据」查看推理摘要。
                  </p>
                )
              ) : (
                message.tool_events.map((t) => <ToolEventCard key={t.call_id} tool={t} planLabel={planLabel} />)
              )}
            </div>
          )}

          {tab === 'evidence' && (
            <div className="space-y-4">
              {evidence.length > 0 ? (
                <div className="overflow-hidden rounded-xl border border-[var(--border)]">
                  <div className="border-b border-[var(--border)] bg-[var(--surface-muted)]/50 px-3.5 py-2 text-[11px] font-semibold text-[var(--text-muted)]">
                    关键业务核验字段（已自动过滤系统与 Filebeat 技术字段）
                  </div>
                  <div className="divide-y divide-[var(--border)]">
                    {evidence.map((ev) => (
                      <div key={ev.key} className="group flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs">
                        <div className="min-w-0 shrink-0">
                          <div className="font-medium text-[var(--text)]">{ev.label}</div>
                          {ev.label !== ev.key && (
                            <div className="font-mono text-[10px] text-[var(--text-subtle)]">{ev.key}</div>
                          )}
                        </div>
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="break-all text-right font-mono text-[11px] text-[var(--text)]">
                            {ev.value}
                          </span>
                          <button
                            type="button"
                            title="复制字段值"
                            onClick={() => copyText(ev.value, ev.label)}
                            className="shrink-0 rounded p-1 text-[var(--text-subtle)] opacity-0 transition hover:bg-[var(--surface-muted)] hover:text-[var(--text)] group-hover:opacity-100"
                          >
                            <Copy className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-[var(--border)] p-5 text-center text-xs text-[var(--text-subtle)]">
                  {isRunning ? '正在采集查证证据，步骤完成后将自动填充…' : '本轮暂无结构化业务核验字段'}
                </div>
              )}

              {(message.thoughts || message.tool_events.length > 0) && (
                <div className="overflow-hidden rounded-xl border border-[var(--border)]">
                  <button
                    type="button"
                    onClick={() => setShowRawDetails((v) => !v)}
                    className="flex w-full items-center justify-between bg-[var(--surface-muted)]/40 px-3.5 py-2.5 text-left text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
                  >
                    <span className="flex items-center gap-2">
                      <Wrench className="h-3.5 w-3.5 text-[var(--accent)]" />
                      模型思考与原始工具调用（{message.tool_events.length} 次）
                    </span>
                    {showRawDetails ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  </button>
                  {showRawDetails && (
                    <div className="space-y-3 border-t border-[var(--border)] p-3.5 text-xs">
                      {message.thoughts && (
                        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-muted)]/40 p-2.5">
                          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
                            <Brain className="h-3 w-3" />模型思考过程
                          </div>
                          <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-muted)]">{message.thoughts}</p>
                        </div>
                      )}
                      {message.tool_events.map((t) => (
                        <ToolEventCard key={t.call_id} tool={t} planLabel={planLabel} compact />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ToolEventCard({
  tool,
  planLabel,
  compact = false,
}: {
  tool: ToolEventItem;
  planLabel?: string;
  compact?: boolean;
}) {
  const isToolRunning = tool.status === 'running';
  return (
    <div
      className={cn(
        compact ? 'lg-card rounded-lg p-2.5' : 'rounded-xl p-3 text-xs transition',
        !compact && (isToolRunning ? 'border border-[var(--accent)]/50 bg-[var(--accent-soft)]/25' : 'lg-card'),
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className={cn('flex items-center gap-1.5 font-mono text-[var(--text)]', compact ? 'font-medium' : 'font-semibold')}>
          {isToolRunning ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          ) : tool.ok ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
          ) : (
            <XCircle className="h-3.5 w-3.5 text-[var(--danger)]" />
          )}
          {tool.name}
        </span>
        {isToolRunning ? (
          compact ? (
            <span className="font-mono text-[11px] text-[var(--text-subtle)]">进行中</span>
          ) : (
            <Badge tone="accent">执行中…</Badge>
          )
        ) : (
          <span className="font-mono text-[11px] text-[var(--text-subtle)]">{formatDuration(tool.latency_ms)}</span>
        )}
      </div>
      <p className="mt-1 text-[var(--text-muted)]">
        {isToolRunning ? (planLabel || tool.summary || '正在执行…') : tool.summary}
      </p>
      {Object.keys(tool.arguments || {}).length > 0 && (
        <pre className={cn('lg-well max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-[var(--text-muted)]', compact ? 'mt-1.5 rounded px-2 py-1.5' : 'mt-2 rounded-lg p-2')}>
          {JSON.stringify(tool.arguments, null, 2)}
        </pre>
      )}
    </div>
  );
}
