import { AlertTriangle, Brain, CheckCircle2, ChevronRight, Loader2, Sparkles, Terminal, Wrench, XCircle } from 'lucide-react';
import type { ArtifactCardData, ToolEventItem } from '@/api/types';
import { extractHostOpsSummary, extractTimelineSummaries, formatDuration, sumToolLatency } from '@/components/chat/investigationUtils';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { cn } from '@/lib/utils';

export function InvestigationCapsule({
  thoughts,
  tools,
  cards,
  activeTool,
  planLabel,
  streaming,
  onOpen,
}: {
  thoughts: string;
  tools: ToolEventItem[];
  cards: ArtifactCardData[];
  activeTool?: string | null;
  planLabel?: string;
  streaming?: boolean;
  onOpen: () => void;
}) {
  const timelines = extractTimelineSummaries(cards);
  const activeTimeline = timelines[timelines.length - 1] || null;
  const timeline = timelines[0] || null;
  const totalTimelineMs = timelines.reduce((acc, t) => acc + t.totalMs, 0);
  const totalTimelineHits = timelines.reduce((acc, t) => acc + t.hitQueryCount, 0);
  const hostOps = extractHostOpsSummary(cards);
  const completedTools = tools.filter((t) => t.status !== 'running');
  const hasAnything = Boolean(streaming || activeTool || thoughts || tools.length > 0 || timeline || hostOps);
  if (!hasAnything) return null;

  const isFailed = Boolean(
    !streaming && (
      (timelines.length > 0 && timelines.every((t) => t.status === 'failed')) ||
      (hostOps && hostOps.succeededTargets === 0 && hostOps.failedTargets > 0) ||
      (!timeline && !hostOps && completedTools.length > 0 && completedTools.every((t) => !t.ok))
    ),
  );
  const failedError = timelines.find((t) => t.failedStep?.error)?.failedStep?.error || (!timeline ? completedTools.find((t) => !t.ok)?.summary : '') || '';

  let headline = '';
  let metaText = '';
  let badgeText = '';

  if (streaming) {
    if (activeTimeline && activeTimeline.runningSteps.length > 0) {
      const runningNames = activeTimeline.runningSteps.map((s) => s.label).slice(0, 2).join('、');
      headline = planLabel || `《${activeTimeline.playbookName}》· 正在执行：${runningNames}`;
    } else if (planLabel) {
      headline = planLabel;
    } else {
      headline = activeTool ? `正在调用 ${activeTool}…` : '正在推理排查中…';
    }
    if (activeTimeline) {
      const doneCount = activeTimeline.executedSteps.filter((s) => s.status !== 'running').length;
      metaText = activeTimeline.runningSteps.length > 0
        ? `第 ${doneCount + 1} 步执行中`
        : doneCount > 0
          ? `已完成 ${doneCount} 步`
          : '准备中';
    } else if (hostOps) {
      metaText = `${hostOps.cards.length} 项主机巡检`;
    } else if (completedTools.length > 0) {
      metaText = `已完成 ${completedTools.length} 次工具调用`;
    }
  } else if (timeline && hostOps) {
    const stepCount = timeline.executedSteps.length;
    headline = `已完成跨域联合排查（《${timeline.playbookName}》${stepCount} 步 + ${hostOps.cards.length} 项主机巡检）`;
    metaText = formatDuration(timeline.totalMs + hostOps.totalMs);
    if (hostOps.totalTargets > 0) {
      badgeText = `主机成功 ${hostOps.succeededTargets}/${hostOps.totalTargets}`;
    }
  } else if (timelines.length > 1) {
    headline = `已完成 ${timelines.length} 笔剧本查证（《${timeline!.playbookName}》）`;
    metaText = formatDuration(totalTimelineMs);
    if (!isFailed && totalTimelineHits > 0) {
      badgeText = `命中 ${totalTimelineHits} 步`;
    }
  } else if (timeline) {
    const stepCount = timeline.executedSteps.length;
    headline = isFailed
      ? `《${timeline.playbookName}》执行中断${timeline.failedStep ? ` · ${timeline.failedStep.label}` : ''}`
      : `已通过《${timeline.playbookName}》完成 ${stepCount} 步查证`;
    metaText = formatDuration(timeline.totalMs);
    if (!isFailed && timeline.hitQueryCount > 0) {
      badgeText = `命中 ${timeline.hitQueryCount} 步`;
    }
  } else if (hostOps) {
    const names = hostOps.actionNames.slice(0, 2).join('、');
    const suffix = hostOps.actionNames.length > 2 ? ' 等' : '';
    headline = `已完成 ${hostOps.cards.length} 项主机巡检（${names}${suffix}）`;
    metaText = formatDuration(hostOps.totalMs || sumToolLatency(tools));
    if (hostOps.totalTargets > 0) {
      badgeText = `成功 ${hostOps.succeededTargets}/${hostOps.totalTargets}`;
    }
  } else if (tools.length > 0) {
    const names = Array.from(new Set(tools.map((t) => t.name))).slice(0, 2).join('、');
    headline = `已完成 ${tools.length} 次工具调用（${names}${tools.length > 2 ? ' 等' : ''}）`;
    metaText = formatDuration(sumToolLatency(tools));
  } else {
    headline = '推理过程摘要';
  }

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onPointerMove={handleSpecularPointerMove}
        onClick={onOpen}
        aria-haspopup="dialog"
        className={cn(
          'lg-specular lg-hover-lift lg-press group flex w-full items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 text-left text-xs transition-all',
          isFailed
            ? 'border border-[var(--danger)]/40 bg-[var(--danger-soft)]/60 hover:border-[var(--danger)]/70'
            : streaming
              ? 'lg-pill lg-lens-refract ring-1 ring-[var(--accent)]/25'
              : 'lg-pill lg-lens-refract',
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {streaming ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
          ) : isFailed ? (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
          ) : timeline ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
          ) : hostOps ? (
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--brand-teal)]" />
          ) : tools.length > 0 ? (
            <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
          ) : (
            <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
          )}
          <span className="truncate font-medium text-[var(--text)]">{headline}</span>
          {badgeText && (
            <span className="hidden shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)] sm:inline-flex">
              {badgeText}
            </span>
          )}
          {timeline?.probeResolved && (
            <span className="hidden shrink-0 items-center gap-0.5 rounded-full bg-[var(--surface-muted)] px-2 py-0.5 text-[10px] text-[var(--text-subtle)] md:inline-flex">
              <Sparkles className="h-2.5 w-2.5" />首跳锁定
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--text-subtle)]">
          {metaText && <span className="font-mono">{metaText}</span>}
          <span className="inline-flex items-center gap-0.5 font-medium text-[var(--text-muted)] transition-colors group-hover:text-[var(--accent)]">
            查看详情
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
          </span>
        </span>
      </button>

      {isFailed && failedError && (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)]/35 px-3 py-1.5 text-[11px] text-[var(--danger)]">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="line-clamp-2 break-all">{failedError}</span>
        </div>
      )}
    </div>
  );
}
