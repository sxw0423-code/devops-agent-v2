import { useState } from 'react';
import {
  ArrowRight,
  BarChart3,
  BellRing,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  CornerDownLeft,
  Database,
  GitBranch,
  Inbox,
  Lock,
  Network,
  Server,
  ShieldAlert,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { CapabilityModuleItem } from '@/api/types';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { Badge, Button } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';

const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]';

const MODULE_VISUALS: Record<string, { icon: typeof Compass; tone: string }> = {
  es_ops: { icon: Database, tone: 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]' },
  host_ops: { icon: Terminal, tone: 'bg-[var(--accent-soft)] text-[var(--brand-blue)]' },
  architecture: { icon: Network, tone: 'bg-[var(--accent-soft)] text-[var(--brand-blue)]' },
  im_stats: { icon: BarChart3, tone: 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]' },
  knowledge: { icon: BookOpen, tone: 'bg-[var(--accent-soft)] text-[var(--brand-blue)]' },
  es_ops_dag: { icon: GitBranch, tone: 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]' },
  elastalert: { icon: BellRing, tone: 'bg-[var(--danger-soft)] text-[var(--brand-red)]' },
  nginx: { icon: Server, tone: 'bg-[var(--accent-soft)] text-[var(--brand-blue)]' },
  approvals: { icon: Inbox, tone: 'bg-slate-900/[0.06] text-[var(--text-muted)] dark:bg-white/[0.08]' },
};

const FALLBACK_ACCESS_LABEL: Record<CapabilityModuleItem['access_level'], string> = {
  admin: '可管理',
  write: '可维护',
  readonly: '只读可用',
  none: '未开通',
};

const MODE_LABEL: Record<CapabilityModuleItem['mode'], { text: string; cls: string }> = {
  chat: { text: '对话式能力', cls: 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]' },
  workspace: { text: '独立可视化工作台', cls: 'bg-[var(--accent-soft)] text-[var(--brand-blue)]' },
  hybrid: { text: '工作台 + 对话双入口', cls: 'bg-slate-900/[0.08] text-[var(--text)] dark:bg-white/[0.12]' },
};

interface CapabilityModuleCardProps {
  mod: CapabilityModuleItem;
  forceExpanded?: boolean;
  onOpenRoute: (route: string) => void;
  onTryPrompt: (prompt: string, autoSend: boolean) => void;
}

export function CapabilityModuleCard({
  mod,
  forceExpanded = false,
  onOpenRoute,
  onTryPrompt,
}: CapabilityModuleCardProps) {
  const [expanded, setExpanded] = useState(false);
  const isExpanded = expanded || forceExpanded;
  const visual = MODULE_VISUALS[mod.id] || { icon: Compass, tone: 'bg-[var(--accent-soft)] text-[var(--accent)]' };
  const Icon = visual.icon;

  const accessBadgeText = mod.access_summary || FALLBACK_ACCESS_LABEL[mod.access_level];
  const featuredPrompt = mod.accessible ? mod.prompts[0] || null : null;
  const extraPrompts = mod.accessible ? mod.prompts.slice(1) : [];

  const hasMutationSamples = mod.samples.some((s) => s.kind === 'mutation');
  const readonlySamples = hasMutationSamples ? mod.samples.filter((s) => s.kind !== 'mutation') : mod.samples;
  const mutationSamples = hasMutationSamples ? mod.samples.filter((s) => s.kind === 'mutation') : [];
  const detailCount = mod.highlights.length + (mod.accessible ? mod.samples.length + extraPrompts.length : 0);

  return (
    <article
      onPointerMove={mod.accessible ? handleSpecularPointerMove : undefined}
      className={cn(
        'flex flex-col rounded-2xl p-4 transition-all',
        mod.accessible
          ? 'lg-chrome lg-prism lg-specular lg-hover-lift'
          : 'lg-card-dense border border-dashed border-slate-900/20 dark:border-white/18',
      )}
    >
      {/* Top: Identity + Wrapping Title + Explicit Access Scope */}
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            className={cn(
              'mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl',
              mod.accessible ? visual.tone : 'bg-slate-900/[0.08] text-[var(--text-muted)] dark:bg-white/[0.1]',
            )}
          >
            {mod.accessible ? <Icon className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-[14.5px] leading-snug font-semibold break-words text-[var(--text)]">
              {mod.name}
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className={cn('rounded-full px-2 py-0.5 text-[11.5px] font-semibold', MODE_LABEL[mod.mode].cls)}>
                {MODE_LABEL[mod.mode].text}
              </span>
              <span className="rounded-full bg-slate-900/[0.06] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-muted)] dark:bg-white/[0.1]">
                {mod.safety_tag}
              </span>
            </div>
          </div>
        </div>

        <Badge
          tone={mod.accessible ? (mod.access_level === 'readonly' ? 'accent' : 'success') : 'neutral'}
          className="shrink-0 text-[11.5px]"
        >
          {mod.accessible ? <CheckCircle2 className="h-3 w-3 shrink-0" /> : <Lock className="h-3 w-3 shrink-0" />}
          <span>{accessBadgeText}</span>
        </Badge>
      </div>

      {/* Plain-language Purpose */}
      <p className="mt-2.5 text-xs leading-relaxed text-[var(--text-muted)]">{mod.subtitle}</p>

      {/* Primary Action & Compact Live Metric — Front-Loaded */}
      {mod.accessible ? (
        <div className="mt-3 space-y-2.5">
          {mod.stats && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-900/10 bg-white/50 px-3 py-2 dark:border-white/10 dark:bg-white/[0.05]">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-muted)]">{mod.stats.primary_label}</div>
                {mod.stats.details.length > 0 && (
                  <div className="mt-0.5 flex flex-wrap gap-x-2.5 gap-y-0.5 text-[11.5px] text-[var(--text-muted)]">
                    {mod.stats.details.map((d) => <span key={d}>{d}</span>)}
                  </div>
                )}
              </div>
              <span className="font-mono text-base font-bold tabular-nums text-[var(--text)]">
                {mod.stats.primary_count}
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={mod.mode === 'workspace' ? 'primary' : 'secondary'}
              onClick={() => onOpenRoute(mod.route)}
            >
              <span>{mod.route_label}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>

            {featuredPrompt && (
              <button
                type="button"
                onClick={() => onTryPrompt(featuredPrompt.prompt, featuredPrompt.auto_send)}
                className={cn(
                  'lg-press inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium transition cursor-pointer',
                  FOCUS_RING,
                  featuredPrompt.auto_send
                    ? 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)] hover:brightness-95'
                    : 'border border-slate-900/15 bg-white/65 text-[var(--text)] hover:border-[var(--accent)]/45 hover:text-[var(--accent)] dark:border-white/15 dark:bg-white/[0.07]',
                )}
              >
                {featuredPrompt.auto_send ? (
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <CornerDownLeft className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{featuredPrompt.auto_send ? `一键试问：${featuredPrompt.label}` : featuredPrompt.label}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-3 rounded-xl border border-dashed border-slate-900/18 bg-slate-900/[0.03] px-3 py-2.5 text-xs dark:border-white/15 dark:bg-white/[0.04]">
          <div className="font-medium text-[var(--text)]">{mod.contact_hint}</div>
          {mod.required_permissions.length > 0 && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span className="text-[11.5px] text-[var(--text-muted)]">所需权限码：</span>
              {mod.required_permissions.map((code) => (
                <code
                  key={code}
                  className="rounded-md border border-slate-900/15 bg-white/80 px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--text)] dark:border-white/15 dark:bg-white/[0.1]"
                >
                  {code}
                </code>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Collapsible Secondary Details: Highlights + Full Actions/Samples + Extra Templates */}
      {detailCount > 0 && (
        <div className="mt-3 border-t border-[var(--border)]/50 pt-2.5">
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={() => setExpanded((v) => !v)}
            className={cn(
              'inline-flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-xs font-medium text-[var(--text-muted)] transition hover:bg-slate-900/[0.04] hover:text-[var(--text)] dark:hover:bg-white/[0.06] cursor-pointer',
              FOCUS_RING,
            )}
          >
            <span>
              {isExpanded
                ? '收起详细说明与动作清单'
                : mod.accessible
                  ? `展开功能详情、动作清单与模板（${detailCount} 项）`
                  : `查看该模块功能说明（${mod.highlights.length} 项）`}
            </span>
            {isExpanded ? <ChevronUp className="h-3.5 w-3.5 shrink-0" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0" />}
          </button>

          {isExpanded && (
            <div className="mt-2.5 space-y-3">
              {mod.highlights.length > 0 && (
                <ul className="space-y-1.5 text-xs leading-relaxed text-[var(--text-muted)]">
                  {mod.highlights.map((h) => (
                    <li key={h} className="flex items-start gap-2">
                      <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]/70" />
                      <span>{h}</span>
                    </li>
                  ))}
                </ul>
              )}

              {mod.accessible && mod.samples.length > 0 && (
                <div className="space-y-2.5 rounded-xl border border-slate-900/10 bg-white/45 p-2.5 dark:border-white/10 dark:bg-white/[0.04]">
                  {readonlySamples.length > 0 && (
                    <div>
                      {hasMutationSamples && (
                        <div className="mb-1.5 text-[11.5px] font-semibold text-[var(--text-muted)]">
                          只读巡检与诊断（{readonlySamples.length} 项 · 免审批）
                        </div>
                      )}
                      <div className="flex flex-wrap gap-1.5">
                        {readonlySamples.map((s) =>
                          s.route ? (
                            <button
                              key={`${s.label}-${s.route}`}
                              type="button"
                              onClick={() => onOpenRoute(s.route!)}
                              className={cn(
                                'lg-press inline-flex max-w-full items-center gap-1 rounded-lg bg-slate-900/[0.06] px-2 py-1 text-[11.5px] text-[var(--text)] transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] dark:bg-white/[0.08] cursor-pointer',
                                FOCUS_RING,
                              )}
                            >
                              <span className="break-words text-left">{s.label}</span>
                              <ArrowRight className="h-3 w-3 shrink-0 opacity-75" />
                            </button>
                          ) : (
                            <span
                              key={`${s.action_id || s.label}`}
                              title={s.description ? `${s.meta} · ${s.description}` : s.meta}
                              className="inline-flex max-w-full items-center gap-1 rounded-lg bg-slate-900/[0.055] px-2 py-1 text-[11.5px] text-[var(--text)] dark:bg-white/[0.08]"
                            >
                              <span className="break-words">{s.label}</span>
                              {s.action_access === 'readonly' && (
                                <span className="rounded bg-[var(--brand-teal-soft)] px-1 text-[10.5px] font-medium text-[var(--brand-teal)]">
                                  只读
                                </span>
                              )}
                            </span>
                          ),
                        )}
                      </div>
                    </div>
                  )}

                  {mutationSamples.length > 0 && (
                    <div>
                      <div className="mb-1.5 flex items-center gap-1 text-[11.5px] font-semibold text-[var(--text)]">
                        <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
                        <span>
                          受控变更操作（{mutationSamples.length} 项 ·{' '}
                          {mutationSamples.some((s) => s.action_access === 'no_permission')
                            ? '需开通 host_ops:mutate 后对话发起'
                            : '对话发起，管理员审批'}
                          ）
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {mutationSamples.map((s) => {
                          const locked = s.action_access === 'no_permission';
                          return (
                            <span
                              key={`mut-${s.action_id || s.label}`}
                              title={s.description ? `${s.meta} · ${s.description}` : s.meta}
                              className={cn(
                                'inline-flex max-w-full items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] font-medium',
                                locked
                                  ? 'border-dashed border-slate-900/20 bg-slate-900/[0.04] text-[var(--text-muted)] dark:border-white/15 dark:bg-white/[0.05]'
                                  : 'border-[var(--warning)]/35 bg-[var(--warning-soft)]/80 text-[var(--warning)]',
                              )}
                            >
                              {locked && <Lock className="h-3 w-3 shrink-0" />}
                              <span className="break-words">{s.label}</span>
                              <span className="text-[10.5px] opacity-85">{locked ? '无权限' : '需审批'}</span>
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {mod.accessible && extraPrompts.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-semibold text-[var(--text-muted)]">更多快捷提问 / 受控模板</div>
                  <div className="flex flex-wrap gap-1.5">
                    {extraPrompts.map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => onTryPrompt(p.prompt, p.auto_send)}
                        className={cn(
                          'lg-press inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11.5px] font-medium transition cursor-pointer',
                          FOCUS_RING,
                          p.auto_send
                            ? 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)] hover:brightness-95'
                            : !p.readonly
                              ? 'border border-[var(--warning)]/40 bg-[var(--warning-soft)]/70 text-[var(--warning)] hover:brightness-95'
                              : 'border border-slate-900/14 bg-white/65 text-[var(--text)] hover:border-[var(--accent)]/45 hover:text-[var(--accent)] dark:border-white/14 dark:bg-white/[0.07]',
                        )}
                      >
                        {p.auto_send ? (
                          <Sparkles className="h-3 w-3 shrink-0" />
                        ) : !p.readonly ? (
                          <ShieldAlert className="h-3 w-3 shrink-0" />
                        ) : (
                          <CornerDownLeft className="h-3 w-3 shrink-0" />
                        )}
                        <span>{p.auto_send ? `一键试问：${p.label}` : p.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
