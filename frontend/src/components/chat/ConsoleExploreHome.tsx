import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  BarChart3,
  BellRing,
  BookOpen,
  CheckCircle2,
  Circle,
  Compass,
  CornerDownLeft,
  GitBranch,
  Loader2,
  Network,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type {
  CapabilitiesOverviewResponse,
  CapabilityModuleItem,
  GuideStepId,
  OnboardingStatus,
  QuickTryPromptItem,
} from '@/api/types';
import { BrandMark } from '@/components/ui/BrandMark';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { Button } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { patchOnboardingPrefs } from '@/lib/onboarding';
import { cn } from '@/lib/utils';

const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]';

const FALLBACK_QUICK_TRY: QuickTryPromptItem[] = [
  {
    id: 'try_my_capabilities',
    title: '看看我能用哪些功能与剧本',
    desc: '完整盘点当前账号可用模块、全部剧本与主机巡检/受控变更能力',
    prompt: '完整列出我当前账号可以使用的所有运维模块、全部已发布排查剧本和全部主机运维能力（含只读巡检与受控变更，不要省略），并说明如何发起受控变更操作。',
    badge: '零门槛 · 安全只读',
    auto_send: true,
    module_id: 'overview',
  },
];

const GUIDE_STEPS: Array<{ id: GuideStepId; num: number; label: string; doneHint: string }> = [
  { id: 'try_chat', num: 1, label: '完成一次只读对话体验', doneHint: '发送并收到首轮完整回复后自动完成' },
  { id: 'visit_capabilities', num: 2, label: '逛能力广场看全量功能', doneHint: '进入能力广场页面后自动完成' },
  { id: 'open_workspace', num: 3, label: '打开一个常用工作台', doneHint: '进入任一专精工作台后自动完成' },
];

const WORKSPACE_ICONS: Record<string, { icon: typeof Network; color: string }> = {
  architecture: { icon: Network, color: 'text-[var(--brand-blue)]' },
  im_stats: { icon: BarChart3, color: 'text-[var(--brand-teal)]' },
  knowledge: { icon: BookOpen, color: 'text-[var(--brand-blue)]' },
  es_ops_dag: { icon: GitBranch, color: 'text-[var(--brand-teal)]' },
  elastalert: { icon: BellRing, color: 'text-[var(--brand-red)]' },
  nginx: { icon: Server, color: 'text-[var(--brand-blue)]' },
};

const WORKSPACE_ORDER = ['architecture', 'im_stats', 'knowledge', 'es_ops_dag', 'elastalert', 'nginx'];

const PRACTICAL_TEMPLATES: Array<{
  id: string;
  domain: string;
  perm?: string;
  label: string;
  prompt: string;
}> = [
  {
    id: 'tpl_es_ops',
    domain: 'es_ops',
    label: '贴客诉查 ELK',
    prompt: '客诉原文：<粘贴客诉原文，含手机号/订单号/发票号与大概时间>，请检索 ELK 日志定位根因。',
  },
  {
    id: 'tpl_host_disk',
    domain: 'host_ops',
    label: '虚机磁盘/状态巡检',
    prompt: '请帮我排查虚机 <目标IP> 的主机状态与磁盘占用情况，定位最满分区的大目录、大文件或已删除未释放句柄。',
  },
  {
    id: 'tpl_host_net',
    domain: 'host_ops',
    label: '网络连通性诊断',
    prompt: '请对比虚机 <源IP1, 源IP2> 到 <目标IP:端口> 的网络连通性（ping / TCP 端口 / traceroute），定位拦截位置。',
  },
  {
    id: 'tpl_host_mutate',
    domain: 'host_ops',
    perm: 'host_ops:mutate',
    label: '发起主机受控变更（需审批）',
    prompt: '请帮我在虚机 <目标IP> 上发起受控变更（如批量建应用用户 / NTP 同步 / 配置 /etc/hosts / 新增 NFS 挂载）：<填写具体动作与参数>，生成预览卡并提交管理员审批。',
  },
  {
    id: 'tpl_elastalert',
    domain: 'elastalert',
    label: '贴告警反查降噪',
    prompt: '收到一条告警通知「<粘贴告警标题或原文>」，最近太吵了，请反查对应规则、看近 7 天触发情况，并给出降噪调整建议与保注释 Diff。',
  },
  {
    id: 'tpl_nginx',
    domain: 'nginx',
    label: 'UPNGX 实例录入',
    prompt: '请帮我探测并录入 Nginx 实例 <节点IP>，主配置路径 /etc/nginx/nginx.conf，备注为 <环境与用途>。',
  },
];

interface ConsoleExploreHomeProps {
  overview?: CapabilitiesOverviewResponse;
  loading?: boolean;
  errorMessage?: string | null;
  retrying?: boolean;
  onRetry?: () => void;
  composer: ReactNode;
  onQuickPrompt: (text: string, autoSend?: boolean) => void;
}

export function ConsoleExploreHome({
  overview,
  loading = false,
  errorMessage = null,
  retrying = false,
  onRetry,
  composer,
  onQuickPrompt,
}: ConsoleExploreHomeProps) {
  const { user, canAccessDomain, hasPerm } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [guideGuardOpen, setGuideGuardOpen] = useState(false);
  const [dismissing, setDismissing] = useState(false);

  const queryKey = ['capabilities-overview', user?.username || ''] as const;
  const onboarding = overview?.onboarding;
  const completedSteps = onboarding?.completed_guide_steps || [];
  const completedSet = new Set<GuideStepId>(completedSteps);
  const allStepsDone = GUIDE_STEPS.every((s) => completedSet.has(s.id));
  const showQuickGuide = Boolean(onboarding?.show_quick_guide);
  const showExploreCards = Boolean(onboarding?.show_explore_cards);

  const quickTryItems = overview?.quick_try_prompts?.length ? overview.quick_try_prompts : FALLBACK_QUICK_TRY;
  const visibleTemplates = PRACTICAL_TEMPLATES.filter(
    (t) => canAccessDomain(t.domain) && (!t.perm || (typeof hasPerm === 'function' ? hasPerm(t.perm) : false)),
  );

  const workspaceModules: CapabilityModuleItem[] = WORKSPACE_ORDER
    .map((id) => overview?.modules?.find((m) => m.id === id))
    .filter((m): m is CapabilityModuleItem => Boolean(m && m.accessible));

  const primaryWorkspace = workspaceModules[0]?.route || '/knowledge';
  const lockedCount = (overview?.modules || []).filter((m) => !m.accessible).length;

  const patchOverviewOnboarding = (updater: (cur: OnboardingStatus) => OnboardingStatus) => {
    qc.setQueryData<CapabilitiesOverviewResponse>(queryKey, (prev) =>
      prev ? { ...prev, onboarding: updater(prev.onboarding) } : prev,
    );
  };

  const openWorkspace = (route: string) => {
    patchOnboardingPrefs(user?.username, { visitedWorkspace: true });
    navigate(route);
  };

  const runGuideStep = (step: GuideStepId) => {
    if (step === 'try_chat') {
      onQuickPrompt(quickTryItems[0].prompt, quickTryItems[0].auto_send);
      return;
    }
    if (step === 'visit_capabilities') {
      navigate('/capabilities');
      return;
    }
    openWorkspace(primaryWorkspace);
  };

  const handleRequestDismiss = async () => {
    if (!allStepsDone) {
      setGuideGuardOpen(true);
      return;
    }
    if (dismissing) return;
    setDismissing(true);
    try {
      const next = await apiFetch<OnboardingStatus>('/api/v2/capabilities/onboarding/dismiss-guide', {
        method: 'POST',
      });
      patchOverviewOnboarding((cur) =>
        next && typeof next.show_quick_guide === 'boolean'
          ? next
          : { ...cur, is_first_time: false, show_quick_guide: false, quick_guide_dismissed: true },
      );
      patchOnboardingPrefs(user?.username, { dismissed: true });
    } catch (err) {
      toast.warning(err instanceof Error ? err.message : '请先完成全部 3 步快速上手后再关闭提示');
      setGuideGuardOpen(true);
    } finally {
      setDismissing(false);
    }
  };

  const nextPendingStep = GUIDE_STEPS.find((s) => !completedSet.has(s.id));

  return (
    <div className="brand-hero-bg flex h-full flex-col items-center overflow-y-auto px-4 py-6">
      <div className="my-auto w-full max-w-3xl space-y-5">
        {showQuickGuide && (
          <div
            role="region"
            aria-label="新手快速上手引导"
            className="lg-chrome lg-lens-refract rounded-2xl border border-[var(--accent)]/25 px-4 py-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-semibold text-[var(--text)]">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span>首次登录 · 3 步快速上手</span>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[11px] font-medium',
                    allStepsDone
                      ? 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]'
                      : 'bg-slate-900/[0.06] text-[var(--text-muted)] dark:bg-white/[0.08]',
                  )}
                >
                  已完成 {completedSet.size}/{GUIDE_STEPS.length}
                </span>
                <span className="hidden text-[11.5px] font-normal text-[var(--text-muted)] sm:inline">
                  （全部体验完成后自动点亮并可关闭）
                </span>
              </div>
              <button
                type="button"
                disabled={dismissing}
                onClick={() => void handleRequestDismiss()}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs transition cursor-pointer',
                  FOCUS_RING,
                  allStepsDone
                    ? 'bg-[var(--brand-teal-soft)] font-semibold text-[var(--brand-teal)] hover:brightness-95'
                    : 'text-[var(--text-muted)] hover:bg-slate-900/[0.05] hover:text-[var(--text)] dark:hover:bg-white/[0.08]',
                )}
              >
                <span>{allStepsDone ? '完成并关闭' : '不再提示'}</span>
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="mt-2.5 grid gap-2 sm:grid-cols-3">
              {GUIDE_STEPS.map((step) => {
                const done = completedSet.has(step.id);
                const itemCls = cn(
                  'lg-press flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs transition cursor-pointer',
                  FOCUS_RING,
                  done
                    ? 'border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)]/55 text-[var(--text)]'
                    : 'border-slate-900/12 bg-white/60 hover:border-[var(--accent)]/45 hover:text-[var(--accent)] dark:border-white/12 dark:bg-white/[0.06]',
                );
                const badge = done ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--brand-teal)]" />
                ) : (
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[11px] font-bold text-[var(--accent)]">
                    {step.num}
                  </span>
                );
                if (step.id === 'visit_capabilities') {
                  return (
                    <Link
                      key={step.id}
                      to="/capabilities"
                      title={step.doneHint}
                      className={itemCls}
                    >
                      {badge}
                      <span className="leading-snug font-medium">{step.label}</span>
                    </Link>
                  );
                }
                return (
                  <button
                    key={step.id}
                    type="button"
                    title={step.doneHint}
                    onClick={() => runGuideStep(step.id)}
                    className={itemCls}
                  >
                    {badge}
                    <span className="leading-snug font-medium">{step.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="text-center">
          <div className="lg-chrome lg-lens-refract mx-auto mb-3 inline-flex h-13 w-13 items-center justify-center rounded-[18px]">
            <BrandMark size={36} />
          </div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text)]">统一运维智能体平台工作台</h1>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {showExploreCards
              ? '直接描述运维需求，系统自动路由专家处理；或从下方一键试问与专精工作台开始'
              : '直接描述运维需求，系统自动识别意图并匹配领域专家处理'}
          </p>
        </div>

        {composer}

        {loading && !overview && (
          <div className="flex items-center justify-center gap-2 py-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载个性化能力与推荐入口…</span>
          </div>
        )}

        {errorMessage && !overview && (
          <div className="lg-card-dense flex flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2.5 text-xs">
            <span className="text-[var(--text-muted)]">
              推荐入口加载失败（可直接输入提问或从左侧菜单进入工作台）：{errorMessage}
            </span>
            {onRetry && (
              <Button size="sm" variant="secondary" disabled={retrying} onClick={onRetry}>
                <RefreshCw className={cn('h-3.5 w-3.5', retrying && 'animate-spin')} />
                <span>重试</span>
              </Button>
            )}
          </div>
        )}

        {showExploreCards && (
          <>
            {/* Layer 1: Zero-friction read-only tryouts + quick templates */}
            <section className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
                  <Sparkles className="h-3.5 w-3.5 text-[var(--brand-teal)]" />
                  <span>拿来就用 · 安全只读一键体验</span>
                </span>
                <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--brand-teal)]" />
                  <span>点击直接发起只读查询，不会修改任何配置</span>
                </span>
              </div>

              <div className="grid gap-2.5 sm:grid-cols-2">
                {quickTryItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onPointerMove={handleSpecularPointerMove}
                    onClick={() => onQuickPrompt(item.prompt, item.auto_send)}
                    className={cn(
                      'lg-chrome lg-prism lg-specular lg-hover-lift lg-press group flex flex-col justify-between rounded-2xl px-4 py-3 text-left cursor-pointer',
                      FOCUS_RING,
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs leading-snug font-semibold text-[var(--text)] transition-colors group-hover:text-[var(--accent)]">
                        {item.title}
                      </span>
                      <CornerDownLeft className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)] opacity-70 transition-all group-hover:translate-x-0.5 group-hover:opacity-100" />
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-[var(--text-muted)]">{item.desc}</p>
                    <div className="mt-2 flex items-center gap-1.5">
                      <span className="inline-flex items-center rounded-full bg-[var(--brand-teal-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand-teal)]">
                        {item.badge}
                      </span>
                    </div>
                  </button>
                ))}
              </div>

              {visibleTemplates.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <span className="text-[11.5px] text-[var(--text-muted)]">实战模板预填（仅填入不自动发送）：</span>
                  {visibleTemplates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => onQuickPrompt(tpl.prompt, false)}
                      className={cn(
                        'lg-press rounded-full border border-slate-900/14 bg-white/60 px-2.5 py-1 text-[11.5px] font-medium text-[var(--text)] transition hover:border-[var(--accent)]/45 hover:text-[var(--accent)] dark:border-white/14 dark:bg-white/[0.06] cursor-pointer',
                        FOCUS_RING,
                      )}
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Layer 2: Direct Workspace Shortcuts + Capabilities Hub Link */}
            <section className="space-y-2.5 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-xs font-semibold text-[var(--text)]">直达专精工作台</span>
                  <span className="text-[11.5px] text-[var(--text-muted)]">
                    系统拓扑图、数据日报、告警规则、DAG 画布等可视化能力点此直接进入
                  </span>
                </div>
                <Link
                  to="/capabilities"
                  className={cn(
                    'inline-flex items-center gap-1 rounded-lg px-1 py-0.5 text-xs font-medium text-[var(--accent)] hover:underline',
                    FOCUS_RING,
                  )}
                >
                  <Compass className="h-3.5 w-3.5" />
                  <span>能力广场{lockedCount > 0 ? `（含 ${lockedCount} 项待开通）` : '（全部功能）'}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>

              {workspaceModules.length > 0 && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {workspaceModules.map((mod) => {
                    const meta = WORKSPACE_ICONS[mod.id] || { icon: Compass, color: 'text-[var(--accent)]' };
                    const Icon = meta.icon;
                    return (
                      <button
                        key={mod.id}
                        type="button"
                        onClick={() => openWorkspace(mod.route)}
                        className={cn(
                          'lg-card-dense lg-hover-lift lg-press group flex flex-col justify-between rounded-2xl p-3 text-left transition hover:border-[var(--accent)]/35 cursor-pointer',
                          FOCUS_RING,
                        )}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="inline-flex min-w-0 items-start gap-1.5">
                            <Icon className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', meta.color)} />
                            <span className="text-xs leading-snug font-semibold break-words text-[var(--text)] group-hover:text-[var(--accent)]">
                              {mod.name}
                            </span>
                          </span>
                          {mod.stats && (
                            <span className="shrink-0 rounded-full bg-slate-900/[0.06] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-muted)] dark:bg-white/[0.09]">
                              {mod.stats.primary_count}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-[var(--text-muted)]">{mod.subtitle}</p>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      <ConfirmDialog
        open={guideGuardOpen}
        tone="warning"
        confirmVariant="primary"
        title="请先完成全部 3 步快速上手"
        description="需要先完成以下 3 项快速上手体验，才能关闭本提示条："
        cancelLabel="稍后再说"
        confirmLabel={nextPendingStep ? `去体验第 ${nextPendingStep.num} 步` : '我知道了'}
        onCancel={() => setGuideGuardOpen(false)}
        onConfirm={() => {
          setGuideGuardOpen(false);
          if (nextPendingStep) runGuideStep(nextPendingStep.id);
        }}
      >
        <ul className="mt-3 space-y-2 rounded-xl border border-slate-900/10 bg-slate-900/[0.03] p-3 text-xs dark:border-white/10 dark:bg-white/[0.04]">
          {GUIDE_STEPS.map((step) => {
            const done = completedSet.has(step.id);
            return (
              <li key={step.id} className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <span className={cn('flex items-center gap-2', done ? 'text-[var(--text-muted)] line-through' : 'font-medium text-[var(--text)]')}>
                    {done ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--brand-teal)]" />
                    ) : (
                      <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
                    )}
                    <span>{step.num}. {step.label}</span>
                  </span>
                  {!done && <div className="mt-0.5 pl-5.5 text-[11px] text-[var(--text-muted)]">{step.doneHint}</div>}
                </div>
                <span className={cn('shrink-0 text-[11px] font-medium', done ? 'text-[var(--brand-teal)]' : 'text-[var(--warning)]')}>
                  {done ? '已完成' : '待完成'}
                </span>
              </li>
            );
          })}
        </ul>
      </ConfirmDialog>
    </div>
  );
}
