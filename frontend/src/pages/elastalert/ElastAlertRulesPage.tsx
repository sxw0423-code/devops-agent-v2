import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  BellRing,
  Code2,
  Copy,
  CopyPlus,
  FolderTree,
  Mail,
  Plus,
  RefreshCw,
  Settings,
  Sparkles,
  Table2,
  Trash2,
} from 'lucide-react';
import { useUnsavedGuardContext } from '@/components/ui/form-kit';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { SlidingSegmented, useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Sheet } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { LogToSentenceSheet } from './LogToSentenceSheet';
import { MultiSelectFilter } from './MultiSelectFilter';
import { RuleAiDrawer } from './RuleAiDrawer';
import { RuleDirectoryTree } from './RuleDirectoryTree';
import {
  RuleGovernanceTable,
  type RiskFilter,
  type RuleSortBy,
  type RuleTableFilters,
} from './RuleGovernanceTable';
import { SentenceBuilderWorkspace } from './SentenceBuilderWorkspace';
import { WeeklyReportPreviewSheet } from './WeeklyReportPreviewSheet';
import type { DailyStatsOverviewResponse, ElastAlertChannelItem, ElastAlertRuleDetail, ElastAlertRuleSummary, ElastAlertTargetItem } from './types';

const VALID_RISK_FILTERS = new Set<RiskFilter>([
  'high_sensitivity',
  'missing_notify',
  'fired_yesterday',
  'noisy_7d',
  'silent_7d',
  'has_errors',
]);
const VALID_SORT_BY = new Set<RuleSortBy>(['path', 'total_7d', 'yesterday']);

function readMultiParam(params: URLSearchParams, key: string): string[] {
  return Array.from(new Set(params.getAll(key).map((v) => v.trim()).filter(Boolean)));
}

function readFiltersFromParams(params: URLSearchParams): RuleTableFilters {
  const rawRisks = readMultiParam(params, 'risk').filter((r): r is RiskFilter => VALID_RISK_FILTERS.has(r as RiskFilter));
  const rawSort = params.get('sort') as RuleSortBy | null;
  return {
    search: params.get('q') ?? '',
    systemFilters: readMultiParam(params, 'system'),
    personFilters: readMultiParam(params, 'person'),
    typeFilters: readMultiParam(params, 'type'),
    riskFilters: rawRisks,
    sortBy: rawSort && VALID_SORT_BY.has(rawSort) ? rawSort : 'total_7d',
  };
}

export function ElastAlertRulesPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { scrolled, onScroll } = useScrolledHeader();
  const [searchParams, setSearchParams] = useSearchParams();
  const [viewMode, setViewMode] = useState<'table' | 'tree'>('table');
  const [targetIds, setTargetIds] = useState<string[]>(() => readMultiParam(searchParams, 'target'));
  const [tableFilters, setTableFilters] = useState<RuleTableFilters>(() => readFiltersFromParams(searchParams));
  const [treeSearch, setTreeSearch] = useState('');
  const urlRuleId = (searchParams.get('rule') || searchParams.get('rule_id') || '').trim() || null;
  const [selectedRuleId, setSelectedRuleIdState] = useState<string | null>(urlRuleId);
  const [yamlOpen, setYamlOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [weeklyPreviewOpen, setWeeklyPreviewOpen] = useState(false);
  const [cloneSource, setCloneSource] = useState<ElastAlertRuleDetail | null>(null);

  useEffect(() => {
    setSelectedRuleIdState(urlRuleId);
  }, [urlRuleId]);

  const { requestLeave } = useUnsavedGuardContext();
  const setSelectedRuleId = (nextId: string | null) => {
    if (nextId !== selectedRuleId) requestLeave(() => applySelection(nextId));
  };

  const applySelection = (nextId: string | null) => {
    const clean = (nextId || '').trim() || null;
    setSelectedRuleIdState(clean);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('rule_id');
        if (clean) next.set('rule', clean);
        else next.delete('rule');
        return next.toString() === prev.toString() ? prev : next;
      },
      { replace: true },
    );
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        const multiEntries: Array<[string, string[]]> = [
          ['target', targetIds],
          ['system', tableFilters.systemFilters],
          ['person', tableFilters.personFilters],
          ['type', tableFilters.typeFilters],
          ['risk', tableFilters.riskFilters],
        ];
        for (const [k, list] of multiEntries) {
          next.delete(k);
          for (const v of list) {
            if (v) next.append(k, v);
          }
        }
        const singleEntries: Array<[string, string]> = [
          ['q', tableFilters.search],
          ['sort', tableFilters.sortBy === 'total_7d' ? '' : tableFilters.sortBy],
        ];
        for (const [k, v] of singleEntries) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next.toString() === prev.toString() ? prev : next;
      }, { replace: true });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [targetIds, tableFilters, setSearchParams]);

  const RULES_STALE_MS = 5 * 60_000;

  const { data: targets = [], isPending: targetsPending } = useQuery({
    queryKey: ['elastalert-targets'],
    queryFn: () => apiFetch<ElastAlertTargetItem[]>('/api/v2/elastalert/targets'),
    staleTime: RULES_STALE_MS,
  });
  const { data: channels = [] } = useQuery({
    queryKey: ['elastalert-channels'],
    queryFn: () => apiFetch<ElastAlertChannelItem[]>('/api/v2/elastalert/channels'),
    staleTime: RULES_STALE_MS,
  });
  const singleTargetId = targetIds.length === 1 ? targetIds[0] : '';

  const { data: rawRules = [], isPending: rulesPending } = useQuery({
    queryKey: ['elastalert-rules', singleTargetId, viewMode === 'tree' ? treeSearch : ''],
    queryFn: () => {
      const p = new URLSearchParams();
      if (singleTargetId) p.set('target_id', singleTargetId);
      if (viewMode === 'tree' && treeSearch.trim()) p.set('q', treeSearch.trim());
      return apiFetch<ElastAlertRuleSummary[]>(`/api/v2/elastalert/rules?${p.toString()}`);
    },
    staleTime: RULES_STALE_MS,
    placeholderData: keepPreviousData,
  });

  const rules = useMemo(
    () => (targetIds.length > 1 ? rawRules.filter((r) => targetIds.includes(r.target_id)) : rawRules),
    [rawRules, targetIds],
  );

  const { data: statsOverview } = useQuery({
    queryKey: ['elastalert-stats-daily', singleTargetId],
    queryFn: () => {
      const p = new URLSearchParams({ days: '7' });
      if (singleTargetId) p.set('target_id', singleTargetId);
      return apiFetch<DailyStatsOverviewResponse>(`/api/v2/elastalert/stats/daily?${p.toString()}`);
    },
    staleTime: RULES_STALE_MS,
    placeholderData: keepPreviousData,
  });

  const { data: ruleDetail, isPending: ruleDetailPending, isError: ruleDetailError } = useQuery({
    queryKey: ['elastalert-rule-detail', selectedRuleId],
    queryFn: () => apiFetch<ElastAlertRuleDetail>(`/api/v2/elastalert/rules/${encodeURIComponent(selectedRuleId!)}`),
    enabled: Boolean(selectedRuleId),
  });

  const syncStatsMut = useMutation({
    mutationFn: (): Promise<{ available?: boolean; any_available?: boolean; synced_rules?: number }> => {
      if (singleTargetId) {
        return apiFetch(`/api/v2/elastalert/targets/${encodeURIComponent(singleTargetId)}/sync-stats?days=7`, { method: 'POST' });
      }
      return apiFetch('/api/v2/elastalert/stats/sync?days=7', { method: 'POST' });
    },
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['elastalert-stats-daily'] });
      qc.invalidateQueries({ queryKey: ['elastalert-rules'] });
      qc.invalidateQueries({ queryKey: ['elastalert-rule-detail'] });
      const okAvail = Boolean(res.any_available ?? res.available);
      if (okAvail) {
        toast.success(`已从生产 writeback_index 同步 ${res.synced_rules ?? 0} 条活跃规则近 7 日触发统计`);
      } else {
        toast.info('Gateway 尚未配置 GATEWAY_ELASTALERT_CONFIG（writeback_index）；配置后即可零侵入回显每日触发统计');
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const syncMut = useMutation({
    mutationFn: async () => {
      const ids = targetIds.length > 0 ? targetIds : targets.filter((t) => t.enabled).map((t) => t.id);
      if (ids.length === 0) throw new Error('请先配置启用的 Gateway 目标');
      let total = 0;
      for (const id of ids) {
        const res = await apiFetch<{ upserted: number; total_files: number }>(`/api/v2/elastalert/targets/${encodeURIComponent(id)}/sync`, { method: 'POST' });
        total += res.total_files ?? 0;
      }
      return total;
    },
    onSuccess: (total) => {
      qc.invalidateQueries({ queryKey: ['elastalert-rules'] });
      qc.invalidateQueries({ queryKey: ['elastalert-targets'] });
      toast.success(`同步数据完成，当前共 ${total} 条规则`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleOpenCloneById = async (ruleId: string) => {
    try {
      const det = ruleDetail?.id === ruleId
        ? ruleDetail
        : await apiFetch<ElastAlertRuleDetail>(`/api/v2/elastalert/rules/${encodeURIComponent(ruleId)}`);
      setCloneSource(det);
      setCreateOpen(true);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const handleOpenLogCreate = () => {
    setCloneSource(null);
    setCreateOpen(true);
  };

  const deleteProposeMut = useMutation({
    mutationFn: (r: ElastAlertRuleDetail) =>
      apiFetch<{ approval_id: string }>('/api/v2/elastalert/rules/propose', {
        method: 'POST',
        body: JSON.stringify({
          action: 'delete', target_id: r.target_id, relative_path: r.normalized_path,
          expected_sha256: r.sha256, reason: `从告警治理台申请删除规则 ${r.normalized_path}`,
          unified_diff: `--- a/${r.normalized_path}\n+++ /dev/null\n@@ -1 +0,0 @@\n- [DELETE RULE: ${r.rule_name}]`,
          semantic_diff: [{ op: 'remove', path: '/', before: r.normalized_path, after: null }],
        }),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['approvals'] });
      setYamlOpen(false);
      toast.success(`已提交删除提案 ${res.approval_id} 至统一审批中心`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      {/* Unified Top Workspace Header */}
      <header
        className={cn(
          'lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex items-center gap-2">
          <BellRing className="h-[18px] w-[18px] shrink-0 text-[var(--brand-red)]" />
          <h1 className="text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">ElastAlert 告警规则治理台</h1>
          <Badge tone="neutral">{rules.length} 条</Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Business Table vs Directory Tree Switch */}
          <SlidingSegmented
            variant="segmented"
            value={viewMode}
            onChange={(next) => {
              if (next === viewMode) return;
              requestLeave(() => {
                setViewMode(next);
                if (next === 'table') applySelection(null);
                else if (!selectedRuleId && rules.length > 0) applySelection(rules[0].id);
              });
            }}
            options={[
              { id: 'table', label: <><Table2 className="h-3.5 w-3.5" />业务表</> },
              { id: 'tree', label: <><FolderTree className="h-3.5 w-3.5" />目录树</> },
            ]}
          />

          <MultiSelectFilter
            ariaLabel="筛选目标 Gateway"
            placeholder={`全部目标 (${targets.length})`}
            options={targets.map((t) => ({ value: t.id, label: `[${t.env}] ${t.name}` }))}
            selected={targetIds}
            onChange={setTargetIds}
            className="w-40"
          />

          <Button variant="outline" size="sm" onClick={() => syncMut.mutate()} disabled={syncMut.isPending || targets.length === 0}>
            <RefreshCw className={cn('h-3.5 w-3.5', syncMut.isPending && 'animate-spin')} />同步数据
          </Button>
          <Button size="sm" onClick={handleOpenLogCreate} disabled={targets.length === 0}>
            <Plus className="h-3.5 w-3.5" />新建规则
          </Button>
          <Button variant="outline" size="sm" onClick={() => setWeeklyPreviewOpen(true)}>
            <Mail className="h-3.5 w-3.5" />告警周报
          </Button>
          <Button variant="outline" size="sm" onClick={() => navigate('/settings/elastalert')}>
            <Settings className="h-3.5 w-3.5" />目标与渠道
          </Button>
          <Button variant={aiOpen ? 'primary' : 'outline'} size="sm" onClick={() => setAiOpen((v) => !v)}>
            <Sparkles className="h-3.5 w-3.5" />AI 助手
          </Button>
        </div>
      </header>

      {/* Main Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {viewMode === 'tree' && (
          <RuleDirectoryTree
            targets={targets}
            targetIds={targetIds}
            onTargetsChange={setTargetIds}
            search={treeSearch}
            onSearchChange={setTreeSearch}
            rules={rules}
            selectedRuleId={selectedRuleId}
            onSelectRule={setSelectedRuleId}
            onSync={() => syncMut.mutate()}
            syncing={syncMut.isPending}
            onOpenNewRule={handleOpenLogCreate}
          />
        )}

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {!targetsPending && targets.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-8 text-center">
              <Card className="max-w-md space-y-3 p-6">
                <BellRing className="mx-auto h-9 w-9 text-[var(--brand-blue)]" />
                <div className="text-sm font-semibold text-[var(--text)]">尚未接入 ElastAlert Gateway</div>
                <Button size="sm" onClick={() => navigate('/settings/elastalert')}>去配置 Gateway 目标</Button>
              </Card>
            </div>
          ) : viewMode === 'table' && !selectedRuleId ? (
            <RuleGovernanceTable
              rules={rules}
              loading={rulesPending && rules.length === 0}
              statsOverview={statsOverview}
              filters={tableFilters}
              onFiltersChange={setTableFilters}
              onSyncStats={() => syncStatsMut.mutate()}
              syncingStats={syncStatsMut.isPending}
              onOpenRule={(id) => setSelectedRuleId(id)}
              onCloneRule={(id) => void handleOpenCloneById(id)}
              onOpenLogCreate={handleOpenLogCreate}
              onContentScroll={onScroll}
            />
          ) : ruleDetail ? (
            <>
              <div className="lg-chrome lg-lens-refract mx-5 mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  {viewMode === 'table' && (
                    <Button variant="ghost" size="sm" onClick={() => setSelectedRuleId(null)}>
                      <ArrowLeft className="h-3.5 w-3.5" />返回规则表
                    </Button>
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold text-[var(--text)]">{ruleDetail.alert_subject || ruleDetail.rule_name}</span>
                      <Badge tone="accent">{ruleDetail.rule_type}</Badge>
                      {ruleDetail.health_flags?.includes('high_sensitivity') && <Badge tone="danger">高敏 1m/1次</Badge>}
                    </div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-subtle)]">
                      {ruleDetail.target_id} / {ruleDetail.normalized_path} · sha256:{ruleDetail.sha256.slice(0, 10)}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => { setCloneSource(ruleDetail); setCreateOpen(true); }}>
                    <CopyPlus className="h-3.5 w-3.5" />按句克隆
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setYamlOpen(true)}>
                    <Code2 className="h-3.5 w-3.5" />YAML 源码 / 删除
                  </Button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-5" onScroll={onScroll}>
                <div className="mx-auto max-w-6xl">
                  <SentenceBuilderWorkspace rule={ruleDetail} rules={rules} />
                </div>
              </div>
            </>
          ) : selectedRuleId && ruleDetailPending ? (
            <div className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--text-muted)]">
              正在加载规则配置详情…
            </div>
          ) : selectedRuleId && ruleDetailError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <div className="text-xs text-[var(--text-muted)]">未找到对应告警规则配置（可能已删除或尚未同步）。</div>
              <Button variant="outline" size="sm" onClick={() => setSelectedRuleId(null)}>
                <ArrowLeft className="h-3.5 w-3.5" />返回规则表
              </Button>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--text-muted)]">
              请在左侧目录选择一条告警规则，或切换至「业务表」视图浏览全部规则。
            </div>
          )}
        </main>

        {aiOpen && <RuleAiDrawer rule={ruleDetail ?? null} onClose={() => setAiOpen(false)} />}
      </div>

      {/* On-Demand YAML Source & Delete Drawer */}
      <Sheet
        open={yamlOpen && Boolean(ruleDetail)}
        onClose={() => setYamlOpen(false)}
        title={`保注释 YAML 源码 · ${ruleDetail?.rule_name || ''}`}
        description={ruleDetail ? `${ruleDetail.normalized_path}（敏感凭据已脱敏）` : ''}
        widthClass="max-w-2xl"
        footer={
          ruleDetail && (
            <>
              <Button variant="outline" size="sm" onClick={() => { navigator.clipboard?.writeText(ruleDetail.redacted_yaml); toast.success('已复制脱敏 YAML'); }}>
                <Copy className="h-3.5 w-3.5" />复制源码
              </Button>
              <Button variant="danger" size="sm" disabled={deleteProposeMut.isPending} onClick={() => deleteProposeMut.mutate(ruleDetail)}>
                <Trash2 className="h-3.5 w-3.5" />提交删除提案
              </Button>
            </>
          )
        }
      >
        {ruleDetail && (
          <pre className="overflow-x-auto rounded-xl border border-slate-900/15 bg-[#0b1220]/94 p-4 font-mono text-xs leading-relaxed text-slate-100 dark:border-white/12">
            {ruleDetail.redacted_yaml}
          </pre>
        )}
      </Sheet>

      <LogToSentenceSheet
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        targets={targets}
        channels={channels}
        rules={rules}
        defaultTargetId={singleTargetId}
        cloneSource={cloneSource}
      />

      <WeeklyReportPreviewSheet
        open={weeklyPreviewOpen}
        onClose={() => setWeeklyPreviewOpen(false)}
        targetIds={targetIds}
        onOpenSettings={() => navigate('/settings/elastalert')}
      />
    </div>
  );
}
