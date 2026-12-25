import { useEffect, useMemo, useState } from 'react';
import { useRegisterUnsavedGuard } from '@/components/ui/form-kit';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Minus, Plus, RotateCcw, Send, ShieldAlert, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { DatasourceItem } from '@/api/types';
import { UnifiedDiffView } from '@/components/cards/CardRenderer';
import { Badge, Button, Card, Field, Input, NativeSelect, Textarea } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { FilterSmartPopover, formatFilterSummary } from './FilterSmartPopover';
import { CatalogComboInput, OwnershipCatalogEditor } from './OwnershipCatalogEditor';
import { RuleHourlyChart } from './RuleHourlyChart';
import {
  METRIC_AGG_TYPES,
  RuleSentencePill as Capsule,
  buildIndexCatalogOptions,
  inferThresholdKey,
} from './sentenceShared';
import { UmpConfigEditor, inferDefaultUmpApp } from './UmpConfigEditor';
import type { ElastAlertRuleDetail, ElastAlertRuleSummary, PatchPreviewResponse } from './types';

type ActiveSlot =
  | null
  | 'cluster'
  | 'index'
  | 'filter'
  | 'matchBucket'
  | 'queryKey'
  | 'metricAgg'
  | 'compareKey'
  | 'timeframe'
  | 'threshold'
  | 'realert'
  | 'notify'
  | 'subject'
  | 'identity'
  | 'ump';

type DurationUnit = 'seconds' | 'minutes' | 'hours' | 'days';
const UNIT_CN: Record<DurationUnit, string> = { seconds: '秒', minutes: '分钟', hours: '小时', days: '天' };

interface DraftState {
  index: string;
  filter: unknown;
  hadFilter: boolean;
  matchBucketFilter: unknown;
  queryKey: string;
  queryKeyIsList: boolean;
  metricAggType: string;
  metricAggKey: string;
  compareKey: string;
  spikeType: 'up' | 'down' | 'both';
  timeframeKey: 'timeframe' | 'buffer_time' | 'bucket_interval';
  timeframeUnit: DurationUnit;
  timeframeVal: number;
  thresholdKey: 'num_events' | 'max_threshold' | 'min_threshold' | 'min_percentage' | 'max_percentage' | 'spike_height' | 'threshold';
  thresholdVal: number;
  realertMin: number;
  hadRealert: boolean;
  alertSubject: string;
  notify: string[];
  hadNotify: boolean;
  alertText: string;
  team: string;
  system: string;
  module: string;
  hadAmLabels: boolean;
  isUmp: boolean;
  hadIsUmp: boolean;
  isImNotify: boolean;
  hadIsIM: boolean;
  umpApp: string;
  hadUmpApp: boolean;
}

function parseDuration(d: unknown): { unit: DurationUnit; val: number } {
  if (d && typeof d === 'object') {
    const o = d as Record<string, number>;
    for (const u of ['days', 'hours', 'minutes', 'seconds'] as const) {
      if (o[u] && Number(o[u]) > 0) return { unit: u, val: Number(o[u]) };
    }
  }
  return { unit: 'minutes', val: 5 };
}

function durationToMinutes(d: unknown, fallback = 5): number {
  if (!d || typeof d !== 'object') return fallback;
  const o = d as Record<string, number>;
  return (o.days || 0) * 1440 + (o.hours || 0) * 60 + (o.minutes || 0) + Math.round((o.seconds || 0) / 60) || fallback;
}

function initDraft(rule: ElastAlertRuleDetail): DraftState {
  const doc = (rule.parsed_doc || {}) as Record<string, unknown>;
  const tfKey: DraftState['timeframeKey'] = doc.timeframe ? 'timeframe' : doc.buffer_time ? 'buffer_time' : doc.bucket_interval ? 'bucket_interval' : 'timeframe';
  const tf = parseDuration(doc[tfKey]);
  const thKey: DraftState['thresholdKey'] = inferThresholdKey(doc);
  const amLabels = (doc.alertmanager_labels && typeof doc.alertmanager_labels === 'object' ? doc.alertmanager_labels : {}) as Record<string, unknown>;
  const rawQk = doc.query_key;
  const qkStr = Array.isArray(rawQk) ? rawQk.map(String).join(', ') : String(rawQk || '');
  const rawCk = doc.compare_key;
  const ckStr = Array.isArray(rawCk) ? rawCk.map(String).join(', ') : String(rawCk || '');
  const st = String(doc.spike_type || 'up').toLowerCase();
  return {
    index: String(doc.index || rule.index_pattern || ''),
    filter: doc.filter ?? [],
    hadFilter: 'filter' in doc && Boolean(doc.filter),
    matchBucketFilter: doc.match_bucket_filter ?? [],
    queryKey: qkStr,
    queryKeyIsList: Array.isArray(rawQk),
    metricAggType: String(doc.metric_agg_type || 'avg'),
    metricAggKey: String(doc.metric_agg_key || ''),
    compareKey: ckStr,
    spikeType: st === 'down' || st === 'both' ? st : 'up',
    timeframeKey: tfKey,
    timeframeUnit: tf.unit,
    timeframeVal: tf.val,
    thresholdKey: thKey,
    thresholdVal: Number(doc[thKey] ?? 1),
    realertMin: doc.realert ? durationToMinutes(doc.realert, 0) : 0,
    hadRealert: Boolean(doc.realert),
    alertSubject: String(doc.alert_subject || rule.alert_subject || rule.rule_name || ''),
    notify: [...(rule.notify || [])],
    hadNotify: 'notify' in amLabels,
    alertText: String(doc.alert_text || ''),
    team: String(doc.team || rule.team || ''),
    system: String(doc.system || rule.system || ''),
    module: String(doc.module || rule.module || ''),
    hadAmLabels: Boolean(doc.alertmanager_labels && typeof doc.alertmanager_labels === 'object'),
    isUmp: String(amLabels.is_ump || '').trim().toUpperCase() === 'Y' || Boolean(rule.is_ump),
    hadIsUmp: 'is_ump' in amLabels,
    isImNotify: String(amLabels.is_im_notify || '').trim().toUpperCase() === 'Y' || Boolean(rule.is_im_notify),
    hadIsIM: 'is_im_notify' in amLabels,
    umpApp: String(amLabels.app || rule.ump_app || '').trim(),
    hadUmpApp: 'app' in amLabels,
  };
}

function buildPatchOps(orig: DraftState, cur: DraftState, doc: Record<string, unknown>) {
  const ops: Array<{ op: 'replace' | 'add' | 'remove'; path: string; value?: unknown }> = [];
  if (cur.index !== orig.index) ops.push({ op: 'replace', path: '/index', value: cur.index });
  if (JSON.stringify(cur.filter) !== JSON.stringify(orig.filter)) {
    const isEmpty = Array.isArray(cur.filter) && cur.filter.length === 0;
    if (isEmpty && 'filter' in doc) ops.push({ op: 'remove', path: '/filter' });
    else if (!isEmpty) ops.push({ op: 'filter' in doc ? 'replace' : 'add', path: '/filter', value: cur.filter });
  }
  if (JSON.stringify(cur.matchBucketFilter) !== JSON.stringify(orig.matchBucketFilter)) {
    ops.push({ op: 'match_bucket_filter' in doc ? 'replace' : 'add', path: '/match_bucket_filter', value: cur.matchBucketFilter });
  }
  if (cur.queryKey.trim() !== orig.queryKey.trim()) {
    const parts = cur.queryKey.split(/[,，;\s]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0 && 'query_key' in doc) ops.push({ op: 'remove', path: '/query_key' });
    else if (parts.length > 0) {
      const val = orig.queryKeyIsList || parts.length > 1 ? parts : parts[0];
      ops.push({ op: 'query_key' in doc ? 'replace' : 'add', path: '/query_key', value: val });
    }
  }
  if (cur.metricAggType !== orig.metricAggType) ops.push({ op: 'metric_agg_type' in doc ? 'replace' : 'add', path: '/metric_agg_type', value: cur.metricAggType });
  if (cur.metricAggKey !== orig.metricAggKey) ops.push({ op: 'metric_agg_key' in doc ? 'replace' : 'add', path: '/metric_agg_key', value: cur.metricAggKey });
  if (cur.compareKey !== orig.compareKey) ops.push({ op: 'compare_key' in doc ? 'replace' : 'add', path: '/compare_key', value: cur.compareKey });
  if (cur.spikeType !== orig.spikeType) ops.push({ op: 'spike_type' in doc ? 'replace' : 'add', path: '/spike_type', value: cur.spikeType });
  if (cur.timeframeVal !== orig.timeframeVal || cur.timeframeUnit !== orig.timeframeUnit) {
    ops.push({ op: cur.timeframeKey in doc ? 'replace' : 'add', path: `/${cur.timeframeKey}`, value: { [cur.timeframeUnit]: cur.timeframeVal } });
  }
  if (cur.thresholdVal !== orig.thresholdVal) {
    ops.push({ op: cur.thresholdKey in doc ? 'replace' : 'add', path: `/${cur.thresholdKey}`, value: cur.thresholdVal });
  }
  if (cur.realertMin !== orig.realertMin) {
    if (cur.realertMin > 0) ops.push({ op: orig.hadRealert ? 'replace' : 'add', path: '/realert', value: { minutes: cur.realertMin } });
    else if (orig.hadRealert) ops.push({ op: 'remove', path: '/realert' });
  }
  if (cur.alertSubject !== orig.alertSubject) {
    ops.push({ op: 'alert_subject' in doc ? 'replace' : 'add', path: '/alert_subject', value: cur.alertSubject });
    if ('alertmanager_alertname' in doc) ops.push({ op: 'replace', path: '/alertmanager_alertname', value: cur.alertSubject });
  }
  const notifyChanged = cur.notify.join(',') !== orig.notify.join(',');
  const umpChanged = cur.isUmp !== orig.isUmp || cur.isImNotify !== orig.isImNotify || cur.umpApp.trim() !== orig.umpApp.trim();
  if (!orig.hadAmLabels && (notifyChanged || umpChanged)) {
    const labels: Record<string, string> = { source: 'ELK日志监控' };
    if (cur.isUmp) labels.is_ump = 'Y';
    if (cur.isUmp && cur.isImNotify) labels.is_im_notify = 'Y';
    if (cur.isUmp && cur.umpApp.trim()) labels.app = cur.umpApp.trim();
    if (cur.notify.length) labels.notify = cur.notify.join(',');
    ops.push({ op: 'add', path: '/alertmanager_labels', value: labels });
  } else {
    if (notifyChanged) ops.push({ op: orig.hadNotify ? 'replace' : 'add', path: '/alertmanager_labels/notify', value: cur.notify.join(',') });
    if (cur.isUmp !== orig.isUmp) {
      if (cur.isUmp) ops.push({ op: orig.hadIsUmp ? 'replace' : 'add', path: '/alertmanager_labels/is_ump', value: 'Y' });
      else if (orig.hadIsUmp) ops.push({ op: 'remove', path: '/alertmanager_labels/is_ump' });
    }
    if (cur.isImNotify !== orig.isImNotify) {
      if (cur.isImNotify) ops.push({ op: orig.hadIsIM ? 'replace' : 'add', path: '/alertmanager_labels/is_im_notify', value: 'Y' });
      else if (orig.hadIsIM) ops.push({ op: 'remove', path: '/alertmanager_labels/is_im_notify' });
    }
    if (cur.umpApp.trim() !== orig.umpApp.trim()) {
      if (cur.umpApp.trim()) ops.push({ op: orig.hadUmpApp ? 'replace' : 'add', path: '/alertmanager_labels/app', value: cur.umpApp.trim() });
      else if (orig.hadUmpApp) ops.push({ op: 'remove', path: '/alertmanager_labels/app' });
    }
  }
  if (cur.alertText !== orig.alertText) {
    ops.push({ op: 'alert_text' in doc ? 'replace' : 'add', path: '/alert_text', value: cur.alertText });
  }
  if (cur.team !== orig.team) ops.push({ op: 'team' in doc ? 'replace' : 'add', path: '/team', value: cur.team });
  if (cur.system !== orig.system) ops.push({ op: 'system' in doc ? 'replace' : 'add', path: '/system', value: cur.system });
  if (cur.module !== orig.module) ops.push({ op: 'module' in doc ? 'replace' : 'add', path: '/module', value: cur.module });
  return ops;
}

export function SentenceBuilderWorkspace({ rule, rules = [] }: { rule: ElastAlertRuleDetail; rules?: ElastAlertRuleSummary[] }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const orig = useMemo(() => initDraft(rule), [rule]);
  const indexOptions = useMemo(() => buildIndexCatalogOptions(rules), [rules]);
  const [draft, setDraft] = useState<DraftState>(orig);
  const [slot, setSlot] = useState<ActiveSlot>(null);
  const [newPerson, setNewPerson] = useState('');
  const [reason, setReason] = useState('');
  const [boundClusterId, setBoundClusterId] = useState(rule.cluster_id || '');
  const [selectedStatsDate, setSelectedStatsDate] = useState<string>('');

  const { data: esDatasources = [] } = useQuery({
    queryKey: ['settings-datasources', 'elasticsearch'],
    queryFn: () => apiFetch<DatasourceItem[]>('/api/v2/settings/datasources?kind=elasticsearch'),
  });
  const enabledEsClusters = useMemo(() => esDatasources.filter((d) => d.enabled), [esDatasources]);
  const resolvedClusterName = useMemo(() => {
    const ds = enabledEsClusters.find((d) => d.id === boundClusterId);
    if (ds) return ds.name;
    return rule.cluster_name || '生产默认 ES 集群（全局 config.yaml）';
  }, [enabledEsClusters, boundClusterId, rule.cluster_name]);

  useEffect(() => {
    setDraft(orig);
    setSlot(null);
    setReason('');
    setSelectedStatsDate('');
  }, [rule.id, rule.sha256]);

  useEffect(() => setBoundClusterId(rule.cluster_id || ''), [rule.id, rule.cluster_id]);

  const bindClusterMut = useMutation({
    mutationFn: (cid: string) =>
      apiFetch(`/api/v2/elastalert/rules/${encodeURIComponent(rule.id)}/cluster`, {
        method: 'PATCH',
        body: JSON.stringify({ cluster_id: cid }),
      }),
    onSuccess: (_, cid) => {
      setBoundClusterId(cid);
      qc.invalidateQueries({ queryKey: ['elastalert-rules'] });
      qc.invalidateQueries({ queryKey: ['elastalert-rule-detail', rule.id] });
      toast.success('已更新平台侧 OA 回测集群绑定（未改动生产 YAML）');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const ops = useMemo(() => buildPatchOps(orig, draft, (rule.parsed_doc || {}) as Record<string, unknown>), [orig, draft, rule.parsed_doc]);

  useRegisterUnsavedGuard('elastalert-rule-draft', {
    dirty: ops.length > 0,
    description: '规则有尚未保存的修改，离开后将丢失这些修改和变更原因。',
    onDiscard: () => {
      setDraft(orig);
      setReason('');
    },
  });

  const previewBody = ops.length ? JSON.stringify({ operations: ops }) : '';
  const previewRequest = useMemo(
    () => ({ id: rule.id, sha: rule.sha256, cluster: boundClusterId, body: previewBody }),
    [rule.id, rule.sha256, boundClusterId, previewBody],
  );
  const previewMut = useMutation({
    mutationFn: async ({ id, sha, body }: typeof previewRequest) => {
      const result = await apiFetch<PatchPreviewResponse>(`/api/v2/elastalert/rules/${encodeURIComponent(id)}/preview-patch`, { method: 'POST', body });
      if ((result.rule_id && result.rule_id !== id) || (result.expected_sha256 && result.expected_sha256 !== sha)) {
        throw new Error('规则已变化，请刷新规则后重新预检');
      }
      return result;
    },
  });
  // Hide an old result immediately, including during debounce and out-of-order responses.
  const matchesDraft = previewMut.variables === previewRequest;
  const preview = matchesDraft ? previewMut.data : undefined;
  const previewErr = matchesDraft ? previewMut.error?.message : undefined;
  const requestPreview = previewMut.mutate;
  useEffect(() => {
    if (!previewRequest.body) return;
    const timer = setTimeout(() => requestPreview(previewRequest), 350);
    return () => clearTimeout(timer);
  }, [previewRequest, requestPreview]);

  const proposeMut = useMutation({
    mutationFn: () => {
      if (!preview?.validation.ok) throw new Error('等待保注释预检通过');
      if (reason.trim().length < 2) throw new Error('请填写变更事由（至少 2 个字）');
      return apiFetch<{ approval_id: string }>('/api/v2/elastalert/rules/propose', {
        method: 'POST',
        body: JSON.stringify({
          action: 'update', target_id: preview.target_id, relative_path: preview.relative_path,
          redacted_yaml: preview.redacted_yaml, preview_digest: preview.preview_digest,
          expected_sha256: preview.expected_sha256 || rule.sha256, cluster_id: boundClusterId,
          reason: reason.trim(), unified_diff: preview.unified_diff, semantic_diff: preview.semantic_diff,
        }),
      });
    },
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['approvals'] });
      toast.success(`已提交单条审批提案 ${res.approval_id}`);
      setReason('');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleSlot = (s: ActiveSlot) => setSlot((cur) => (cur === s ? null : s));
  const filterRaw = useMemo(() => formatFilterSummary(draft.filter), [draft.filter]);
  const filterDisplay = filterRaw.length > 44 ? `${filterRaw.slice(0, 43)}…` : filterRaw;
  const hasFilter = filterRaw !== '全部文档';
  const matchBucketRaw = useMemo(() => formatFilterSummary(draft.matchBucketFilter), [draft.matchBucketFilter]);
  const matchBucketDisplay = matchBucketRaw.length > 36 ? `${matchBucketRaw.slice(0, 35)}…` : matchBucketRaw;
  const tfLabel = `${draft.timeframeVal} ${UNIT_CN[draft.timeframeUnit]}`;
  const tfDirty = draft.timeframeVal !== orig.timeframeVal || draft.timeframeUnit !== orig.timeframeUnit;

  const thresholdPhrase = useMemo(() => {
    if (rule.rule_type === 'metric_aggregation') {
      const cmp = draft.thresholdKey === 'min_threshold' ? '低于' : '超过';
      return `${cmp} ${draft.thresholdVal}`;
    }
    if (rule.rule_type === 'percentage_match') {
      const cmp = draft.thresholdKey === 'max_percentage' ? '高于' : '低于';
      return `${cmp} ${draft.thresholdVal}%`;
    }
    if (rule.rule_type.startsWith('spike')) {
      const verb = draft.spikeType === 'down' ? '骤降' : draft.spikeType === 'both' ? '突变' : '突增';
      return `${verb} ${draft.thresholdVal} 倍`;
    }
    if (rule.rule_type === 'flatline') return `低于 ${draft.thresholdVal} 次（断流）`;
    return `累计达到 ${draft.thresholdVal} 次`;
  }, [rule.rule_type, draft.thresholdKey, draft.thresholdVal, draft.spikeType]);

  const addPeople = () => {
    const added = newPerson.split(/[,，;\s]+/).map((s) => s.trim()).filter(Boolean);
    if (added.length === 0) return;
    setDraft((d) => ({ ...d, notify: Array.from(new Set([...d.notify, ...added])) }));
    setNewPerson('');
  };

  const showHourly = Boolean(selectedStatsDate);
  const showDiff = ops.length > 0;
  const hasBottomPanel = showHourly || showDiff;

  return (
    <div className="space-y-4">
      {/* HERO CARD: Natural-Language Sentence Builder */}
      <Card className="border-[var(--brand-blue)]/25 p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-[var(--text-subtle)]">自然语言规则句 · 点击任意胶囊原地编辑</span>
            <Badge tone="accent">{rule.rule_type}</Badge>
            {ops.length > 0 && <Badge tone="warning">已修改 {ops.length} 处</Badge>}
          </div>
          {ops.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => { setDraft(orig); setSlot(null); }}>
              <RotateCcw className="h-3.5 w-3.5" />撤销全部改动
            </Button>
          )}
        </div>

        <div className="lg-well rounded-2xl p-5 text-[15px] leading-[2.35] text-[var(--text)]">
          在
          <Capsule label={resolvedClusterName} tone="blue" active={slot === 'cluster'} onClick={() => toggleSlot('cluster')} />
          的索引
          <Capsule label={draft.index || '未填索引'} tone="blue" active={slot === 'index'} dirty={draft.index !== orig.index} onClick={() => toggleSlot('index')} />
          中{hasFilter ? '匹配' : ''}
          <Capsule label={hasFilter ? filterDisplay : '全部文档 (+过滤)'} tone="teal" active={slot === 'filter'} dirty={JSON.stringify(draft.filter) !== JSON.stringify(orig.filter)} onClick={() => toggleSlot('filter')} />
          {hasFilter ? '的日志' : ''}
          {draft.queryKey.trim() ? (
            <>（按<Capsule label={draft.queryKey} tone="blue" active={slot === 'queryKey'} dirty={draft.queryKey !== orig.queryKey} onClick={() => toggleSlot('queryKey')} />分组）</>
          ) : null}
          ，{rule.rule_type.startsWith('spike') ? '对比前' : '在'}
          <Capsule label={tfLabel} tone="teal" active={slot === 'timeframe'} dirty={tfDirty} onClick={() => toggleSlot('timeframe')} />
          {rule.rule_type === 'change' ? (
            <>
              内字段
              <Capsule label={draft.compareKey || '未填 compare_key'} tone="teal" active={slot === 'compareKey'} dirty={draft.compareKey !== orig.compareKey} onClick={() => toggleSlot('compareKey')} />
              发生值变更时
            </>
          ) : rule.rule_type === 'percentage_match' ? (
            <>
              内满足
              <Capsule label={matchBucketDisplay} tone="teal" active={slot === 'matchBucket'} dirty={JSON.stringify(draft.matchBucketFilter) !== JSON.stringify(orig.matchBucketFilter)} onClick={() => toggleSlot('matchBucket')} />
              的占比
              <Capsule label={thresholdPhrase} tone="teal" active={slot === 'threshold'} dirty={draft.thresholdVal !== orig.thresholdVal} onClick={() => toggleSlot('threshold')} />
              时
            </>
          ) : rule.rule_type === 'metric_aggregation' ? (
            <>
              内指标
              <Capsule label={`${draft.metricAggType}(${draft.metricAggKey || 'metric'})`} tone="blue" active={slot === 'metricAgg'} dirty={draft.metricAggType !== orig.metricAggType || draft.metricAggKey !== orig.metricAggKey} onClick={() => toggleSlot('metricAgg')} />
              <Capsule label={thresholdPhrase} tone="teal" active={slot === 'threshold'} dirty={draft.thresholdVal !== orig.thresholdVal} onClick={() => toggleSlot('threshold')} />
              时
            </>
          ) : rule.rule_type.startsWith('spike') ? (
            <>
              窗口，{draft.metricAggKey ? (
                <>指标<Capsule label={`${draft.metricAggType}(${draft.metricAggKey})`} tone="blue" active={slot === 'metricAgg'} dirty={draft.metricAggType !== orig.metricAggType || draft.metricAggKey !== orig.metricAggKey} onClick={() => toggleSlot('metricAgg')} /></>
              ) : '命中数'}
              <Capsule label={thresholdPhrase} tone="teal" active={slot === 'threshold'} dirty={draft.thresholdVal !== orig.thresholdVal || draft.spikeType !== orig.spikeType} onClick={() => toggleSlot('threshold')} />
              时
            </>
          ) : (
            <>
              内
              <Capsule label={thresholdPhrase} tone="teal" active={slot === 'threshold'} dirty={draft.thresholdVal !== orig.thresholdVal} onClick={() => toggleSlot('threshold')} />
              时
            </>
          )}
          {draft.realertMin > 0 ? (
            <>（静默<Capsule label={`${draft.realertMin} 分钟`} tone="blue" active={slot === 'realert'} dirty={draft.realertMin !== orig.realertMin} onClick={() => toggleSlot('realert')} />）</>
          ) : (
            <Capsule label="+ 静默防抖" tone="blue" active={slot === 'realert'} dirty={draft.realertMin !== orig.realertMin} onClick={() => toggleSlot('realert')} />
          )}
          ，向
          <Capsule
            label={draft.notify.length ? `${draft.notify.slice(0, 3).join(', ')}${draft.notify.length > 3 ? ` 等 ${draft.notify.length} 人` : ''}` : '未配置接收人'}
            tone="red" active={slot === 'notify'} dirty={draft.notify.join(',') !== orig.notify.join(',')} onClick={() => toggleSlot('notify')}
          />
          发送告警
          <Capsule label={`「${draft.alertSubject || rule.rule_name}」`} tone="red" active={slot === 'subject'} dirty={draft.alertSubject !== orig.alertSubject || draft.alertText !== orig.alertText} onClick={() => toggleSlot('subject')} />
          ，归属（团队/L2系统/索引名）
          <Capsule
            label={[draft.team, draft.system, draft.module].filter(Boolean).join(' / ') || '团队 / L2 系统 / 索引名'}
            tone="blue" active={slot === 'identity'} dirty={draft.team !== orig.team || draft.system !== orig.system || draft.module !== orig.module} onClick={() => toggleSlot('identity')}
          />
          {draft.isUmp ? (
            <>
              ，接入
              <Capsule
                label={draft.umpApp.trim() ? `UMP (${draft.umpApp.trim()})${draft.isImNotify ? ' · 企业 IM' : ''}` : `UMP${draft.isImNotify ? ' · 企业 IM' : ''}`}
                tone="teal"
                active={slot === 'ump'}
                dirty={draft.isUmp !== orig.isUmp || draft.isImNotify !== orig.isImNotify || draft.umpApp.trim() !== orig.umpApp.trim()}
                onClick={() => toggleSlot('ump')}
              />
            </>
          ) : (
            <Capsule
              label="+ 接入 UMP"
              tone="blue"
              active={slot === 'ump'}
              dirty={draft.isUmp !== orig.isUmp || draft.isImNotify !== orig.isImNotify || draft.umpApp.trim() !== orig.umpApp.trim()}
              onClick={() => toggleSlot('ump')}
            />
          )}
          。
        </div>

        {/* Inline Focused Capsule Editor */}
        {slot === 'filter' && (
          <FilterSmartPopover
            filterValue={draft.filter}
            onApply={(next) => setDraft((d) => ({ ...d, filter: next }))}
            onClose={() => setSlot(null)}
          />
        )}
        {slot === 'matchBucket' && (
          <FilterSmartPopover
            filterValue={draft.matchBucketFilter}
            onApply={(next) => setDraft((d) => ({ ...d, matchBucketFilter: next }))}
            onClose={() => setSlot(null)}
          />
        )}

        {slot && slot !== 'filter' && slot !== 'matchBucket' && (
          <div className="lg-overlay lg-lens-refract lg-prism mt-3 rounded-2xl p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--text)]">
                {slot === 'cluster' && '绑定 OA 侧回测 ES 集群（仅影响平台回测与展示名，绝不改动生产 YAML 的 es_host）'}
                {slot === 'index' && '编辑监控 ES 索引'}
                {slot === 'queryKey' && '编辑分组字段 (query_key，支持逗号分隔多个字段)'}
                {slot === 'metricAgg' && '编辑聚合函数与指标字段 (metric_agg_type / metric_agg_key)'}
                {slot === 'compareKey' && '编辑监控变更字段 (compare_key)'}
                {slot === 'timeframe' && `编辑统计时间窗 (${draft.timeframeKey})`}
                {slot === 'threshold' && `编辑触发阈值 (${draft.thresholdKey})`}
                {slot === 'realert' && '编辑告警静默间隔（防风暴）'}
                {slot === 'notify' && '编辑通知接收人 (精准 Patch /alertmanager_labels/notify)'}
                {slot === 'subject' && '编辑告警标题与正文模板'}
                {slot === 'identity' && '编辑所属归属：团队 / L2 系统 / 索引名（输入自动关联台账）'}
                {slot === 'ump' && '配置 UMP 告警接入与 企业 IM 联动 (alertmanager_labels.is_ump / is_im_notify / app)'}
              </span>
              <Button variant="ghost" size="icon" aria-label="关闭编辑条" onClick={() => setSlot(null)}><X className="h-3.5 w-3.5" /></Button>
            </div>

            {slot === 'cluster' && (
              <div className="flex flex-wrap items-center gap-2">
                <NativeSelect
                  className="max-w-md flex-1"
                  value={boundClusterId}
                  onChange={(e) => bindClusterMut.mutate(e.target.value)}
                  disabled={bindClusterMut.isPending}
                >
                  <option value="">自动识别（按规则 es_host 或全局默认）</option>
                  {enabledEsClusters.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({c.id}) · OA: {c.endpoint}</option>
                  ))}
                </NativeSelect>
                <Button variant="outline" size="sm" onClick={() => navigate('/settings/datasources')}>管理 ES 数据源</Button>
              </div>
            )}

            {slot === 'index' && (
              <CatalogComboInput
                value={draft.index}
                options={indexOptions}
                onChange={(v) => setDraft((d) => ({ ...d, index: v }))}
                placeholder="支持通配符，如 order-api*（输入自动关联台账索引）"
                className="font-mono text-xs"
              />
            )}

            {slot === 'queryKey' && (
              <Input value={draft.queryKey} onChange={(e) => setDraft((d) => ({ ...d, queryKey: e.target.value }))} placeholder="如 host.keyword, entityName.keyword（留空移除分组）" className="font-mono text-xs" />
            )}

            {slot === 'compareKey' && (
              <Input value={draft.compareKey} onChange={(e) => setDraft((d) => ({ ...d, compareKey: e.target.value }))} placeholder="如 Status.keyword" className="font-mono text-xs" />
            )}

            {slot === 'metricAgg' && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="聚合方式 (metric_agg_type)">
                  <NativeSelect value={draft.metricAggType} onChange={(e) => setDraft((d) => ({ ...d, metricAggType: e.target.value }))}>
                    {METRIC_AGG_TYPES.map((m) => <option key={m} value={m}>{m}</option>)}
                  </NativeSelect>
                </Field>
                <Field label="指标字段 (metric_agg_key)">
                  <Input value={draft.metricAggKey} onChange={(e) => setDraft((d) => ({ ...d, metricAggKey: e.target.value }))} placeholder="如 jvm_heap_used_mb / cost" className="font-mono text-xs" />
                </Field>
              </div>
            )}

            {slot === 'timeframe' && (
              <div className="flex flex-wrap items-center gap-2">
                <Input type="number" min={1} className="w-24 font-mono text-xs" value={draft.timeframeVal} onChange={(e) => setDraft((d) => ({ ...d, timeframeVal: Math.max(1, Number(e.target.value) || 1) }))} />
                <NativeSelect className="w-24" value={draft.timeframeUnit} onChange={(e) => setDraft((d) => ({ ...d, timeframeUnit: e.target.value as DurationUnit }))}>
                  <option value="seconds">秒</option>
                  <option value="minutes">分钟</option>
                  <option value="hours">小时</option>
                  <option value="days">天</option>
                </NativeSelect>
                {[1, 3, 5, 10, 15, 30].map((m) => (
                  <Button key={m} variant={draft.timeframeUnit === 'minutes' && draft.timeframeVal === m ? 'primary' : 'outline'} size="sm" onClick={() => setDraft((d) => ({ ...d, timeframeUnit: 'minutes', timeframeVal: m }))}>{m} 分钟</Button>
                ))}
              </div>
            )}

            {slot === 'threshold' && (
              <div className="flex flex-wrap items-center gap-2">
                {rule.rule_type.startsWith('spike') && (
                  <NativeSelect className="w-24" value={draft.spikeType} onChange={(e) => setDraft((d) => ({ ...d, spikeType: e.target.value as 'up' | 'down' | 'both' }))}>
                    <option value="up">突增</option>
                    <option value="down">骤降</option>
                    <option value="both">突变</option>
                  </NativeSelect>
                )}
                <Button variant="outline" size="icon" aria-label="减少阈值" onClick={() => setDraft((d) => ({ ...d, thresholdVal: Math.max(0, Number((d.thresholdVal - (rule.rule_type.startsWith('spike') ? 0.5 : 1)).toFixed(2))) }))}><Minus className="h-3.5 w-3.5" /></Button>
                <Input type="number" step={rule.rule_type.startsWith('spike') ? '0.5' : '1'} className="w-28 text-center font-mono text-xs" value={draft.thresholdVal} onChange={(e) => setDraft((d) => ({ ...d, thresholdVal: Math.max(0, Number(e.target.value) || 0) }))} />
                <Button variant="outline" size="icon" aria-label="增加阈值" onClick={() => setDraft((d) => ({ ...d, thresholdVal: Number((d.thresholdVal + (rule.rule_type.startsWith('spike') ? 0.5 : 1)).toFixed(2)) }))}><Plus className="h-3.5 w-3.5" /></Button>
                {(rule.rule_type === 'percentage_match' ? [20, 50, 60, 80, 90, 95] : rule.rule_type.startsWith('spike') ? [1.5, 2, 3, 5] : [1, 3, 5, 10, 20, 50]).map((v) => (
                  <Button key={v} variant={draft.thresholdVal === v ? 'primary' : 'outline'} size="sm" onClick={() => setDraft((d) => ({ ...d, thresholdVal: v }))}>{rule.rule_type === 'percentage_match' ? `${v}%` : v}</Button>
                ))}
              </div>
            )}

            {slot === 'realert' && (
              <div className="flex flex-wrap items-center gap-2">
                {[0, 5, 15, 30, 60].map((m) => (
                  <Button key={m} variant={draft.realertMin === m ? 'primary' : 'outline'} size="sm" onClick={() => setDraft((d) => ({ ...d, realertMin: m }))}>
                    {m === 0 ? '不静默' : `${m} 分钟`}
                  </Button>
                ))}
              </div>
            )}

            {slot === 'notify' && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {draft.notify.map((p) => (
                    <span key={p} className="inline-flex items-center gap-1 rounded-lg bg-[var(--brand-red-soft)] px-2 py-1 font-mono text-xs text-[var(--brand-red)]">
                      {p}
                      <button type="button" aria-label={`移除 ${p}`} onClick={() => setDraft((d) => ({ ...d, notify: d.notify.filter((x) => x !== p) }))} className="hover:opacity-70"><X className="h-3 w-3" /></button>
                    </span>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    value={newPerson} onChange={(e) => setNewPerson(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addPeople(); } }}
                    placeholder="输入账号名（支持逗号批量添加），回车确认" className="h-8 text-xs"
                  />
                  <Button size="sm" onClick={addPeople}><Plus className="h-3.5 w-3.5" />添加</Button>
                </div>
              </div>
            )}

            {slot === 'subject' && (
              <div className="space-y-2.5">
                <Field label="告警标题 (同步 alertmanager_alertname)"><Input value={draft.alertSubject} onChange={(e) => setDraft((d) => ({ ...d, alertSubject: e.target.value }))} /></Field>
                <Field label="告警正文模板 (alert_text)"><Textarea rows={2} className="font-mono text-xs" value={draft.alertText} onChange={(e) => setDraft((d) => ({ ...d, alertText: e.target.value }))} /></Field>
              </div>
            )}

            {slot === 'identity' && (
              <OwnershipCatalogEditor
                rules={rules}
                team={draft.team}
                system={draft.system}
                moduleName={draft.module}
                onChange={(next) => setDraft((d) => ({ ...d, team: next.team, system: next.system, module: next.module }))}
              />
            )}

            {slot === 'ump' && (
              <UmpConfigEditor
                isUmp={draft.isUmp}
                isImNotify={draft.isImNotify}
                umpApp={draft.umpApp}
                rules={rules}
                defaultAppHint={inferDefaultUmpApp({ system: draft.system, normalizedPath: rule.normalized_path, rules })}
                onChange={(next) => setDraft((d) => ({ ...d, isUmp: next.isUmp, isImNotify: next.isImNotify, umpApp: next.umpApp }))}
              />
            )}
          </div>
        )}

        {rule.form_schema.protocol_summary && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-900/[0.035] px-3 py-1.5 text-[11px] text-[var(--text-subtle)] dark:bg-white/[0.04]">
            <span>
              Alertmanager 固定协议已统一托管：
              <code className="ml-1 font-mono text-[var(--text-muted)]">
                api={rule.form_schema.protocol_summary.api_version} · severity={rule.form_schema.protocol_summary.severity} · source={rule.form_schema.protocol_summary.source} · {rule.form_schema.protocol_summary.timestamp_field} · {rule.form_schema.protocol_summary.alert_text_type}
              </code>
            </span>
            <Badge tone="neutral">只读锁定</Badge>
          </div>
        )}
      </Card>

      {/* 7-Day Production Real Trigger Strip (writeback_index Plan A) */}
      {rule.stats && (
        <Card className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-[var(--text)]">生产近 7 日真实触发回显</span>
              <Badge tone={rule.stats.total_7d >= 20 ? 'danger' : rule.stats.total_7d > 0 ? 'accent' : 'neutral'}>
                7 日共 {rule.stats.total_7d} 次
              </Badge>
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                昨日 {rule.stats.yesterday} · 今日 {rule.stats.today} · 成功送达 {rule.stats.sent_7d}
              </span>
              {rule.stats.error_7d > 0 && <Badge tone="danger">执行报错 {rule.stats.error_7d}</Badge>}
            </div>
            <div className="text-[11px] text-[var(--text-subtle)]">
              来源：生产 Gateway 只读聚合 ElastAlert <code className="font-mono">writeback_index</code>
              {rule.stats.last_triggered_at ? ` · 最近触发：${rule.stats.last_triggered_at.slice(0, 19).replace('T', ' ')}` : ' · 近 7 日无触发记录'}
              {' · '}
              <span className="text-[var(--accent)]">点击右侧任意日期柱条查看当日 24 小时触发分布</span>
            </div>
          </div>
          <div className="flex items-end gap-1.5">
            {rule.stats.daily.map((d) => {
              const max = Math.max(1, ...rule.stats!.daily.map((x) => x.count));
              const h = d.count === 0 ? 3 : Math.max(6, Math.round((d.count / max) * 28));
              const isSelected = selectedStatsDate === d.date;
              return (
                <button
                  key={d.date}
                  type="button"
                  aria-pressed={isSelected}
                  aria-label={`${d.date} 触发 ${d.count} 次`}
                  onClick={() => setSelectedStatsDate((cur) => (cur === d.date ? '' : d.date))}
                  title={`${d.date}：触发 ${d.count} 次（点击展开/收起当日小时分布）`}
                  className={cn(
                    'flex cursor-pointer flex-col items-center gap-0.5 rounded-lg border px-1.5 py-1 transition-all',
                    isSelected
                      ? 'border-[var(--brand-blue)] bg-[var(--brand-blue-soft)] ring-1 ring-[var(--brand-blue)]/40'
                      : 'border-transparent hover:border-[var(--border-strong)] hover:bg-[var(--surface-muted)]/60',
                  )}
                >
                  <span className="font-mono text-[9.5px] font-semibold text-[var(--text-muted)]">{d.count > 0 ? d.count : ''}</span>
                  <div className="flex h-7 items-end">
                    <span
                      style={{ height: `${h}px` }}
                      className={cn(
                        'w-4 rounded-t transition-colors',
                        d.count === 0 ? 'bg-[var(--border)]' : isSelected ? 'bg-[var(--brand-teal)]' : d.count >= 10 ? 'bg-[var(--brand-red)]' : 'bg-[var(--brand-blue)]',
                      )}
                    />
                  </div>
                  <span className={cn('font-mono text-[9.5px]', isSelected ? 'font-bold text-[var(--brand-blue)]' : 'text-[var(--text-subtle)]')}>
                    {d.date.slice(5)}
                  </span>
                </button>
              );
            })}
          </div>
        </Card>
      )}

      {/* BOTTOM ADAPTIVE PANELS: Hidden by default; 1 active = 100% width; 2 active = 50% / 50% */}
      <div
        data-testid="bottom-adaptive-wrapper"
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-300 ease-out',
          hasBottomPanel ? 'grid-rows-[1fr] opacity-100' : 'pointer-events-none grid-rows-[0fr] opacity-0',
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="flex flex-col items-stretch xl:flex-row">
            <div
              data-testid="hourly-panel-slot"
              className={cn(
                'min-w-0 transition-[flex-basis,max-width,opacity,padding] duration-300 ease-out',
                showHourly
                  ? showDiff
                    ? 'xl:basis-1/2 xl:max-w-[50%] xl:pr-2 opacity-100'
                    : 'xl:basis-full xl:max-w-full opacity-100'
                  : 'max-h-0 overflow-hidden pointer-events-none opacity-0 xl:basis-0 xl:max-w-0',
              )}
            >
              {showHourly && (
                <div className="h-full">
                  <RuleHourlyChart
                    ruleId={rule.id}
                    selectedDate={selectedStatsDate}
                    daySummaryCount={rule.stats?.daily.find((d) => d.date === selectedStatsDate)?.count}
                    onClose={() => setSelectedStatsDate('')}
                  />
                </div>
              )}
            </div>

            <div
              data-testid="diff-panel-slot"
              className={cn(
                'min-w-0 transition-[flex-basis,max-width,opacity,padding] duration-300 ease-out',
                showDiff
                  ? showHourly
                    ? 'mt-4 xl:mt-0 xl:basis-1/2 xl:max-w-[50%] xl:pl-2 opacity-100'
                    : 'xl:basis-full xl:max-w-full opacity-100'
                  : 'max-h-0 overflow-hidden pointer-events-none opacity-0 xl:basis-0 xl:max-w-0',
              )}
            >
              {showDiff && (
                <Card className="flex h-full flex-col space-y-3 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--text)]">实时保注释双 Diff 与单条审批提交</span>
                    {matchesDraft && previewMut.isPending ? (
                      <Badge tone="accent">Gateway 干跑校验中…</Badge>
                    ) : preview ? (
                      <Badge tone={preview.validation.ok ? 'success' : 'danger'}>
                        {preview.validation.ok ? <CheckCircle2 className="h-3 w-3" /> : <ShieldAlert className="h-3 w-3" />}
                        {preview.validation.ok ? 'Gateway 干跑通过' : 'Gateway 校验失败'}
                      </Badge>
                    ) : (
                      <Badge tone="neutral">准备预检…</Badge>
                    )}
                  </div>

                  {previewErr && (
                    <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)] p-2.5 text-xs text-[var(--danger)]">{previewErr}</div>
                  )}

                  {preview && (
                    <>
                      {preview.validation.errors && preview.validation.errors.length > 0 && (
                        <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)] p-2 text-xs text-[var(--danger)]">
                          {preview.validation.errors.join('；')}
                        </div>
                      )}
                      {preview.semantic_diff.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {preview.semantic_diff.map((d, idx) => (
                            <span key={idx} className="rounded-md border border-[var(--border)] bg-white/45 px-2 py-0.5 font-mono text-[10.5px] dark:bg-white/[0.06]">
                              {d.op ? `[${d.op}] ` : ''}{d.path || d.field}: {JSON.stringify(d.before)} → {JSON.stringify(d.after)}
                            </span>
                          ))}
                        </div>
                      )}
                      <UnifiedDiffView diffText={preview.unified_diff} />
                      <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-end">
                        <Field label="变更事由（必填，写入统一审批单）" required className="flex-1">
                          <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="如：调高触发阈值防抖 / 更新值班接收人" />
                        </Field>
                        <div className="flex items-center gap-2">
                          <Button variant="outline" size="sm" onClick={() => navigate('/approvals')}>审批中心</Button>
                          <Button size="sm" disabled={!preview.validation.ok || proposeMut.isPending} onClick={() => proposeMut.mutate()}>
                            <Send className="h-3.5 w-3.5" />{proposeMut.isPending ? '提交中…' : '提交审批'}
                          </Button>
                        </div>
                      </div>
                    </>
                  )}
                </Card>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
