import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CopyPlus, Database, Eye, Search, Send, ShieldAlert, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { DatasourceItem } from '@/api/types';
import { UnifiedDiffView } from '@/components/cards/CardRenderer';
import { Badge, Button, Field, Input, NativeSelect, Sheet, Textarea } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { buildFilterFromLucene, extractLuceneFromFilter, formatFilterSummary } from './FilterSmartPopover';
import { CatalogComboInput, OwnershipCatalogEditor } from './OwnershipCatalogEditor';
import {
  METRIC_AGG_TYPES,
  RuleSentencePill as SlotPill,
  buildIndexCatalogOptions,
  inferThresholdKey,
} from './sentenceShared';
import { UmpConfigEditor, inferDefaultUmpApp } from './UmpConfigEditor';
import type {
  ElastAlertChannelItem,
  ElastAlertRuleDetail,
  ElastAlertRuleSummary,
  ElastAlertTargetItem,
  PatchPreviewResponse,
  ProbeHitsResponse,
  SynthesizeFilterResponse,
} from './types';

type CreateSlot =
  | null
  | 'cluster'
  | 'index'
  | 'filter'
  | 'matchBucket'
  | 'metricAgg'
  | 'compareKey'
  | 'queryKey'
  | 'timeframe'
  | 'threshold'
  | 'notify'
  | 'subject'
  | 'identity'
  | 'ump';

interface Props {
  open: boolean;
  onClose: () => void;
  targets: ElastAlertTargetItem[];
  channels: ElastAlertChannelItem[];
  rules: ElastAlertRuleSummary[];
  defaultTargetId: string;
  cloneSource: ElastAlertRuleDetail | null;
}

function findIndexCatalogMatch(rules: ElastAlertRuleSummary[], rawIndex: string) {
  const q = rawIndex.trim().toLowerCase();
  if (!q) return null;
  const qBare = q.replace(/\*+$/, '');
  const exact = rules.find((r) => (r.index_pattern || '').trim().toLowerCase() === q);
  if (exact) return exact;
  let best: { score: number; rule: ElastAlertRuleSummary } | null = null;
  for (const r of rules) {
    const hi = (r.index_pattern || '').trim().toLowerCase();
    const hb = hi.replace(/\*+$/, '');
    if (hb.length < 3) continue;
    if (qBare.startsWith(hb) || hb.startsWith(qBare)) {
      if (!best || hb.length > best.score) best = { score: hb.length, rule: r };
    }
  }
  return best?.rule ?? null;
}

export function LogToSentenceSheet({ open, onClose, targets, channels, rules, defaultTargetId, cloneSource }: Props) {
  const qc = useQueryClient();
  const previewRef = useRef<HTMLDivElement | null>(null);
  const [slot, setSlot] = useState<CreateSlot>(null);
  const [targetId, setTargetId] = useState(defaultTargetId);
  const [clusterId, setClusterId] = useState('');
  const [intent, setIntent] = useState('');
  const [synth, setSynth] = useState<SynthesizeFilterResponse | null>(null);

  const { data: esDatasources = [] } = useQuery({
    queryKey: ['settings-datasources', 'elasticsearch'],
    queryFn: () => apiFetch<DatasourceItem[]>('/api/v2/settings/datasources?kind=elasticsearch'),
  });
  const enabledEsClusters = useMemo(() => esDatasources.filter((d) => d.enabled), [esDatasources]);
  const selectedCluster = useMemo(() => enabledEsClusters.find((d) => d.id === clusterId) || null, [enabledEsClusters, clusterId]);
  const indexOptions = useMemo(() => buildIndexCatalogOptions(rules), [rules]);

  const [relativePath, setRelativePath] = useState('new-alert.yaml');
  const [name, setName] = useState('');
  const [ruleType, setRuleType] = useState('frequency');
  const [indexPattern, setIndexPattern] = useState('');
  const [numEvents, setNumEvents] = useState('3');
  const [thresholdKey, setThresholdKey] = useState('num_events');
  const [timeframeMin, setTimeframeMin] = useState('5');
  const [lucene, setLucene] = useState('');
  const [matchBucketExpr, setMatchBucketExpr] = useState('');
  const [metricAggType, setMetricAggType] = useState('avg');
  const [metricAggKey, setMetricAggKey] = useState('');
  const [compareKey, setCompareKey] = useState('');
  const [queryKey, setQueryKey] = useState('');
  const [spikeType, setSpikeType] = useState<'up' | 'down' | 'both'>('up');
  const [alertSubject, setAlertSubject] = useState('');
  const [notify, setNotify] = useState('');
  const [team, setTeam] = useState('');
  const [system, setSystem] = useState('');
  const [moduleName, setModuleName] = useState('');
  const [isUmp, setIsUmp] = useState(false);
  const [isImNotify, setIsIM] = useState(false);
  const [umpApp, setUmpApp] = useState('');
  const [channelId, setChannelId] = useState('');
  const [cloneEsFromSource, setCloneEsFromSource] = useState(true);
  const [reason, setReason] = useState('');

  const clusterDisplayName = selectedCluster
    ? selectedCluster.name
    : cloneSource?.cluster_name
      ? cloneSource.cluster_name
      : '生产默认 ES 集群（全局 config.yaml）';

  const applyDirToPath = (dir: string, curPath: string, curName: string) => {
    const file = (curPath.split('/').pop() || `${curName || 'new-alert'}.yaml`).trim();
    return dir ? `${dir}/${file}` : file;
  };

  const handleIndexChange = (nextIdx: string) => {
    setIndexPattern(nextIdx);
    const hit = findIndexCatalogMatch(rules, nextIdx);
    if (hit) {
      if (!team || hit.team) setTeam(hit.team || team);
      if (!system || hit.system) setSystem(hit.system || system);
      setModuleName(nextIdx.trim() || hit.module || '');
      const dir = hit.normalized_path.includes('/') ? hit.normalized_path.slice(0, hit.normalized_path.lastIndexOf('/')) : '';
      if (dir) setRelativePath((p) => applyDirToPath(dir, p, name));
      if (!notify && hit.notify?.length) setNotify(hit.notify.join(','));
    } else if (!moduleName && nextIdx.trim()) {
      setModuleName(nextIdx.trim());
    }
  };

  useEffect(() => {
    if (!open) return;
    setSynth(null);
    setIntent('');
    setReason('');
    const resolvedTargetId = cloneSource ? cloneSource.target_id : (defaultTargetId || targets[0]?.id || '');
    const targetObj = targets.find((t) => t.id === resolvedTargetId);
    setClusterId(cloneSource?.cluster_id || targetObj?.default_cluster_id || enabledEsClusters[0]?.id || '');
    if (cloneSource) {
      setSlot(null);
      const doc = (cloneSource.parsed_doc || {}) as Record<string, unknown>;
      const parts = cloneSource.normalized_path.split('/');
      const stem = (parts.pop() || 'rule.yaml').replace(/\.ya?ml$/i, '');
      const dir = parts.join('/');
      setTargetId(cloneSource.target_id);
      setRelativePath(dir ? `${dir}/${stem}-clone.yaml` : `${stem}-clone.yaml`);
      setName(`${cloneSource.rule_name}-clone`);
      setRuleType(cloneSource.rule_type || 'frequency');
      setIndexPattern(cloneSource.index_pattern || '');
      const thKey = inferThresholdKey(doc);
      setThresholdKey(thKey);
      setNumEvents(String(doc[thKey] ?? 3));
      const tf = (doc.timeframe || doc.buffer_time || doc.bucket_interval || {}) as Record<string, number>;
      setTimeframeMin(String((tf.days || 0) * 1440 + (tf.hours || 0) * 60 + (tf.minutes || 0) || 5));
      const fltStr = doc.filter ? (extractLuceneFromFilter(doc.filter) ?? formatFilterSummary(doc.filter)) : '';
      setLucene(fltStr === '全部文档' ? '' : fltStr);
      const mbfStr = doc.match_bucket_filter ? formatFilterSummary(doc.match_bucket_filter) : '';
      setMatchBucketExpr(mbfStr === '全部文档' ? '' : mbfStr);
      setMetricAggType(String(doc.metric_agg_type || 'avg'));
      setMetricAggKey(String(doc.metric_agg_key || ''));
      setCompareKey(Array.isArray(doc.compare_key) ? doc.compare_key.map(String).join(', ') : String(doc.compare_key || ''));
      setQueryKey(Array.isArray(doc.query_key) ? doc.query_key.map(String).join(', ') : String(doc.query_key || ''));
      const st = String(doc.spike_type || 'up').toLowerCase();
      setSpikeType(st === 'down' || st === 'both' ? st : 'up');
      setAlertSubject(`${cloneSource.alert_subject || cloneSource.rule_name}（副本）`);
      setNotify((cloneSource.notify || []).join(','));
      setTeam(cloneSource.team || '');
      setSystem(cloneSource.system || '');
      setModuleName(cloneSource.module || '');
      const amLbls = (doc.alertmanager_labels && typeof doc.alertmanager_labels === 'object' ? doc.alertmanager_labels : {}) as Record<string, unknown>;
      const clonedUmp = String(amLbls.is_ump || '').trim().toUpperCase() === 'Y' || Boolean(cloneSource.is_ump);
      setIsUmp(clonedUmp);
      setIsIM(String(amLbls.is_im_notify || '').trim().toUpperCase() === 'Y' || Boolean(cloneSource.is_im_notify));
      setUmpApp(String(amLbls.app || cloneSource.ump_app || '').trim());
    } else {
      setSlot('index');
      setTargetId(defaultTargetId || targets[0]?.id || '');
      setRelativePath('new-alert.yaml');
      setName('');
      setRuleType('frequency');
      setIndexPattern('');
      setThresholdKey('num_events');
      setNumEvents('3');
      setTimeframeMin('5');
      setLucene('');
      setMatchBucketExpr('');
      setMetricAggType('avg');
      setMetricAggKey('');
      setCompareKey('');
      setQueryKey('');
      setSpikeType('up');
      setAlertSubject('');
      setNotify('');
      setTeam('');
      setSystem('');
      setModuleName('');
      setIsUmp(false);
      setIsIM(false);
      setUmpApp('');
    }
  }, [open, cloneSource, defaultTargetId, targets]);


  const synthMut = useMutation({
    mutationFn: () =>
      apiFetch<SynthesizeFilterResponse>('/api/v2/elastalert/rules/synthesize-filter', {
        method: 'POST',
        body: JSON.stringify({ intent }),
      }),
    onSuccess: (res) => {
      setSynth(res);
      setSlot(null);
      setLucene(res.query_string === '*' ? '' : res.query_string);
      if (res.suggested_cluster_id) setClusterId(res.suggested_cluster_id);
      if (res.rule_type) setRuleType(res.rule_type);
      if (res.suggested_threshold_key) setThresholdKey(res.suggested_threshold_key);
      if (res.suggested_index) setIndexPattern(res.suggested_index);
      if (res.suggested_notify) setNotify(res.suggested_notify);
      if (res.suggested_name) setName(res.suggested_name);
      if (res.suggested_subject) setAlertSubject(res.suggested_subject);
      if (res.suggested_relative_path) setRelativePath(res.suggested_relative_path);
      if (res.suggested_team) setTeam(res.suggested_team);
      if (res.suggested_system) setSystem(res.suggested_system);
      if (res.suggested_module) setModuleName(res.suggested_module);
      if (res.suggested_metric_agg_type) setMetricAggType(res.suggested_metric_agg_type);
      if (res.suggested_metric_agg_key) setMetricAggKey(res.suggested_metric_agg_key);
      if (res.suggested_match_bucket_filter !== undefined) setMatchBucketExpr(res.suggested_match_bucket_filter);
      if (res.suggested_compare_key) setCompareKey(res.suggested_compare_key);
      if (res.suggested_query_key) setQueryKey(res.suggested_query_key);
      if (res.suggested_spike_type) setSpikeType(res.suggested_spike_type);
      if (res.suggested_is_ump !== undefined) setIsUmp(Boolean(res.suggested_is_ump));
      if (res.suggested_is_im_notify !== undefined) setIsIM(Boolean(res.suggested_is_im_notify));
      if (res.suggested_ump_app) {
        setUmpApp(res.suggested_ump_app);
      } else if (res.suggested_is_ump) {
        setUmpApp(inferDefaultUmpApp({ system: res.suggested_system || system, normalizedPath: res.suggested_relative_path || relativePath, rules }));
      }
      setNumEvents(String(res.suggested_threshold ?? res.suggested_num_events));
      setTimeframeMin(String(res.suggested_timeframe_minutes));
      toast.success('已按规范句式精准填充，点击任意彩色胶囊可继续微调');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const finalName = name.trim() || `${(indexPattern.trim().replace(/[^a-zA-Z0-9]+/g, '-') || 'custom').toLowerCase()}-alert`;
  const flt = buildFilterFromLucene(lucene);
  function ruleSpec() {
    const spec: Record<string, unknown> = {
      name: finalName, type: ruleType, index: indexPattern.trim(),
      alert_subject: (alertSubject || finalName).trim(), notify: notify.trim(),
      is_ump: isUmp, is_im_notify: isUmp ? isImNotify : false, ump_app: isUmp ? umpApp.trim() : '',
      team: team.trim(), system: system.trim(), module: moduleName.trim(),
    };
    if (flt.length > 0) spec.filter = flt;
    const qkParts = queryKey.split(/[,，;\s]+/).map((s) => s.trim()).filter(Boolean);
    if (qkParts.length === 1) spec.query_key = ruleType === 'change' ? qkParts[0] : qkParts;
    else if (qkParts.length > 1) spec.query_key = qkParts;

    const tfMins = Math.max(1, Number(timeframeMin) || 5);
    const thNum = Number(numEvents) || 1;
    if (ruleType === 'frequency') { spec.num_events = Math.max(1, Math.round(thNum)); spec.timeframe = { minutes: tfMins }; }
    else if (ruleType === 'metric_aggregation') { spec.metric_agg_type = metricAggType || 'avg'; spec.metric_agg_key = metricAggKey.trim() || 'cost'; spec[thresholdKey === 'min_threshold' ? 'min_threshold' : 'max_threshold'] = thNum; spec.buffer_time = { minutes: tfMins }; }
    else if (ruleType === 'percentage_match') { spec[thresholdKey === 'max_percentage' ? 'max_percentage' : 'min_percentage'] = thNum; spec.buffer_time = { minutes: tfMins }; const mbf = buildFilterFromLucene(matchBucketExpr); if (mbf.length > 0) spec.match_bucket_filter = mbf; }
    else if (ruleType === 'spike_aggregation') { spec.metric_agg_type = metricAggType || 'avg'; spec.metric_agg_key = metricAggKey.trim() || 'cost'; spec.spike_height = Math.max(1, thNum); spec.spike_type = spikeType; spec.timeframe = { minutes: tfMins }; spec.buffer_time = { minutes: Math.max(5, tfMins) }; }
    else if (ruleType === 'change') { spec.compare_key = compareKey.trim() || 'Status.keyword'; spec.timeframe = { minutes: tfMins }; }
    else { spec.threshold = Math.max(1, Math.round(thNum)); spec.timeframe = { minutes: tfMins }; }
    return spec;
  }

  const clonePath = cloneSource && cloneEsFromSource ? cloneSource.normalized_path : null;
  const previewBody = JSON.stringify({
    target_id: targetId, relative_path: relativePath.trim(), rule_spec: ruleSpec(),
    channel_id: channelId || null, cluster_id: clusterId || null, clone_es_from_path: clonePath,
  });
  const previewMut = useMutation({
    mutationFn: (body: string) => {
      if (!targetId) throw new Error('请选择目标 Gateway');
      if (!indexPattern.trim()) throw new Error('请填写监控 ES 索引');
      if (!name.trim()) setName(finalName);
      return apiFetch<PatchPreviewResponse>('/api/v2/elastalert/rules/preview-new', { method: 'POST', body });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const preview = previewMut.variables === previewBody ? previewMut.data : undefined;
  useEffect(() => {
    if (!preview || !open) return;
    toast.success(preview.validation.ok ? '新规则干跑预检通过' : '预检未通过');
    previewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [preview, open]);

  const probeBody = JSON.stringify({
    cluster_id: clusterId, index_pattern: indexPattern.trim(), filter: flt.length > 0 ? flt : null,
    threshold: Math.max(1, Math.round(Number(numEvents) || 1)), lookback_hours: 24,
  });
  const probeMut = useMutation({
    mutationFn: (body: string) =>
      apiFetch<ProbeHitsResponse>('/api/v2/elastalert/rules/probe-hits', { method: 'POST', body }),
    onError: (e: Error) => toast.error(e.message),
  });
  const probe = probeMut.variables === probeBody ? probeMut.data : undefined;
  useEffect(() => {
    if (probe && open) toast.success(`OA 集群试查完成：近 24h 命中 ${probe.total_hits} 条`);
  }, [probe, open]);

  useEffect(() => {
    if (previewMut.variables && (!open || previewMut.variables !== previewBody)) previewMut.reset();
    if (probeMut.variables && (!open || probeMut.variables !== probeBody)) probeMut.reset();
  }, [open, previewBody, probeBody, previewMut.variables, probeMut.variables]);

  const proposeMut = useMutation({
    mutationFn: () => {
      if (!preview?.validation.ok) throw new Error('请先通过 Gateway 干跑预检');
      if (reason.trim().length < 2) throw new Error('请填写新建事由');
      return apiFetch<{ approval_id: string }>('/api/v2/elastalert/rules/propose', {
        method: 'POST',
        body: JSON.stringify({
          action: 'create', target_id: preview.target_id, relative_path: preview.relative_path,
          redacted_yaml: preview.redacted_yaml, preview_digest: preview.preview_digest,
          cluster_id: clusterId || preview.cluster_id || '',
          clone_es_from_path: clonePath,
          reason: reason.trim(), unified_diff: preview.unified_diff, semantic_diff: preview.semantic_diff,
          simulation: probe ? { total_hits: probe.total_hits, risk_level: probe.risk_level, matched_indices: probe.matched_indices } : null,
        }),
      });
    },
    onSuccess: (res) => { qc.invalidateQueries({ queryKey: ['approvals'] }); toast.success(`已提交单条审批提案 ${res.approval_id}`); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });


  const toggleSlot = (s: CreateSlot) => setSlot((cur) => (cur === s ? null : s));
  const ownershipText = [team, system, moduleName].filter(Boolean).join(' / ');
  const thresholdLabel =
    ruleType === 'metric_aggregation' ? `${thresholdKey === 'min_threshold' ? '低于' : '超过'} ${numEvents}`
      : ruleType === 'percentage_match' ? `${thresholdKey === 'max_percentage' ? '高于' : '低于'} ${numEvents}%`
        : ruleType === 'spike_aggregation' ? `${spikeType === 'down' ? '骤降' : spikeType === 'both' ? '突变' : '突增'} ${numEvents} 倍`
          : ruleType === 'flatline' ? `低于 ${numEvents} 次（断流）`
            : `累计达到 ${numEvents} 次`;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={cloneSource ? `按句裂变克隆 · ${cloneSource.alert_subject || cloneSource.rule_name}` : '按句新建告警规则'}
      widthClass="max-w-3xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="outline" disabled={previewMut.isPending} onClick={() => previewMut.mutate(previewBody)}>
            <Eye className="h-3.5 w-3.5" />{previewMut.isPending ? '预检中…' : 'Gateway 干跑预检'}
          </Button>
          <Button disabled={!preview || !preview.validation.ok || proposeMut.isPending} onClick={() => proposeMut.mutate()}>
            <Send className="h-3.5 w-3.5" />提交单条审批提案
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {cloneSource ? (
          <div className="space-y-2 rounded-xl border border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)]/35 px-3.5 py-2.5 text-xs">
            <div className="flex items-center gap-2 text-[var(--brand-teal)]">
              <CopyPlus className="h-4 w-4 shrink-0" />
              <span>已从现网规则 <code className="font-mono font-semibold">{cloneSource.normalized_path}</code> 继承句式与风格。</span>
            </div>
            <label className="flex items-center gap-2 text-[11px] text-[var(--text)]">
              <input type="checkbox" checked={cloneEsFromSource} onChange={(e) => setCloneEsFromSource(e.target.checked)} />
              生产 ES 连接头沿用源规则（由生产机 Gateway 本地复制真实 es_host/密码，绝不写入设置页 OA 地址）
            </label>
          </div>
        ) : (
          <div className="space-y-2 rounded-xl border border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)]/30 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--brand-teal)]">
                <Sparkles className="h-3.5 w-3.5" />规范句式快填（可选 · 也可直接点击下方胶囊逐项填写）
              </span>
              <Button size="sm" disabled={!intent.trim() || synthMut.isPending} onClick={() => synthMut.mutate()}>
                {synthMut.isPending ? '解析中…' : '按句式解析填充'}
              </Button>
            </div>
            <Input
              value={intent}
              onChange={(e) => setIntent(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && intent.trim()) { e.preventDefault(); synthMut.mutate(); } }}
              placeholder='示例：监控 order-api-2026 索引，关键字“send request failed”，5分钟内累计3次通知 zhangsan,lisi，发送告警“中央平台请求超时”，归属（核心业务组/订单中心/order-api-2026）'
              className="h-9 text-xs"
            />
            <div className="text-[11px] text-[var(--text-subtle)]">
              推荐句式：<code>在 &lt;集群名&gt; 监控 &lt;索引&gt;索引，关键字“&lt;关键词&gt;”，&lt;N&gt;分钟内累计&lt;M&gt;次通知 &lt;账号&gt;，发送告警“&lt;标题&gt;”，归属（团队/L2系统/索引名）</code>
            </div>
            {synth && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <Badge tone="accent">{synth.engine.startsWith('llm:') ? `LLM: ${synth.engine.slice(4)}` : '规范句式已解析'}</Badge>
                {synth.suggested_cluster_name && <Badge tone="accent">集群：{synth.suggested_cluster_name}</Badge>}
                {synth.suggested_index && <Badge tone="neutral">索引：{synth.suggested_index}</Badge>}
                {synth.matched_terms.length > 0 && <Badge tone="success">关键字：{synth.matched_terms.join(' / ')}</Badge>}
              </div>
            )}
          </div>
        )}

        {/* HERO: Interactive Click-to-Fill Natural-Language Rule Sentence */}
        <div className="lg-card space-y-3 rounded-2xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--brand-blue)]">
                <Database className="h-3.5 w-3.5" />交互式规则句 · 点击胶囊原地编辑
              </span>
              <NativeSelect aria-label="规则类型" className="h-7 w-44 text-[11px]" value={ruleType} onChange={(e) => setRuleType(e.target.value)}>
                <option value="frequency">frequency (频次阈值)</option>
                <option value="percentage_match">percentage_match (占比匹配)</option>
                <option value="metric_aggregation">metric_aggregation (指标聚合)</option>
                <option value="spike_aggregation">spike_aggregation (聚合突增)</option>
                <option value="change">change (状态变更)</option>
                <option value="flatline">flatline (数据断流)</option>
              </NativeSelect>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!clusterId || !indexPattern.trim() || probeMut.isPending}
              onClick={() => probeMut.mutate(probeBody)}
              title={!clusterId ? '请先点击规则句里的集群胶囊选择已配置 ES 集群' : '走 OA 只读地址试查近 24h 命中'}
            >
              <Search className="h-3.5 w-3.5" />{probeMut.isPending ? 'OA 检索中…' : '试查索引命中 (24h)'}
            </Button>
          </div>

          <div className="lg-well rounded-xl px-4 py-3.5 text-[14px] leading-[2.3] text-[var(--text)]">
            在
            <SlotPill label={clusterDisplayName} tone="blue" active={slot === 'cluster'} empty={!clusterId} onClick={() => toggleSlot('cluster')} />
            的索引
            <SlotPill label={indexPattern || '点击填写索引名'} tone="blue" active={slot === 'index'} empty={!indexPattern} onClick={() => toggleSlot('index')} />
            中{lucene.trim() && lucene.trim() !== '*' ? '匹配' : ''}
            <SlotPill label={lucene.trim() && lucene.trim() !== '*' ? (lucene.length > 42 ? `${lucene.slice(0, 41)}…` : lucene) : '全部文档 (+关键字)'} tone="teal" active={slot === 'filter'} empty={!lucene.trim()} onClick={() => toggleSlot('filter')} />
            {lucene.trim() && lucene.trim() !== '*' ? '的日志' : ''}
            {queryKey.trim() ? (
              <>（按<SlotPill label={queryKey} tone="blue" active={slot === 'queryKey'} onClick={() => toggleSlot('queryKey')} />分组）</>
            ) : (
              <SlotPill label="+ 分组" tone="blue" active={slot === 'queryKey'} empty onClick={() => toggleSlot('queryKey')} />
            )}
            ，{ruleType.startsWith('spike') ? '对比前' : '在'}
            <SlotPill label={`${timeframeMin} 分钟`} tone="teal" active={slot === 'timeframe'} onClick={() => toggleSlot('timeframe')} />
            {ruleType === 'change' ? (
              <>内字段<SlotPill label={compareKey || 'Status.keyword'} tone="teal" active={slot === 'compareKey'} empty={!compareKey} onClick={() => toggleSlot('compareKey')} />发生值变更时</>
            ) : ruleType === 'percentage_match' ? (
              <>内满足<SlotPill label={matchBucketExpr || '分子成功条件'} tone="teal" active={slot === 'matchBucket'} empty={!matchBucketExpr} onClick={() => toggleSlot('matchBucket')} />的占比<SlotPill label={thresholdLabel} tone="teal" active={slot === 'threshold'} onClick={() => toggleSlot('threshold')} />时</>
            ) : ruleType === 'metric_aggregation' ? (
              <>内指标<SlotPill label={`${metricAggType}(${metricAggKey || 'cost'})`} tone="blue" active={slot === 'metricAgg'} empty={!metricAggKey} onClick={() => toggleSlot('metricAgg')} /><SlotPill label={thresholdLabel} tone="teal" active={slot === 'threshold'} onClick={() => toggleSlot('threshold')} />时</>
            ) : ruleType === 'spike_aggregation' ? (
              <>窗口，指标<SlotPill label={`${metricAggType}(${metricAggKey || 'cost'})`} tone="blue" active={slot === 'metricAgg'} empty={!metricAggKey} onClick={() => toggleSlot('metricAgg')} /><SlotPill label={thresholdLabel} tone="teal" active={slot === 'threshold'} onClick={() => toggleSlot('threshold')} />时</>
            ) : (
              <>内<SlotPill label={thresholdLabel} tone="teal" active={slot === 'threshold'} onClick={() => toggleSlot('threshold')} />时</>
            )}
            ，向
            <SlotPill label={notify || '点击填通知人'} tone="red" active={slot === 'notify'} empty={!notify} onClick={() => toggleSlot('notify')} />
            发送告警
            <SlotPill label={`「${alertSubject || '点击填告警标题'}」`} tone="red" active={slot === 'subject'} empty={!alertSubject} onClick={() => toggleSlot('subject')} />
            ，归属（团队/L2系统/索引名）
            <SlotPill label={ownershipText || '团队 / L2 系统 / 索引名'} tone="blue" active={slot === 'identity'} empty={!ownershipText} onClick={() => toggleSlot('identity')} />
            {isUmp ? (
              <>
                ，接入
                <SlotPill
                  label={umpApp.trim() ? `UMP (${umpApp.trim()})${isImNotify ? ' · 企业 IM' : ''}` : `UMP${isImNotify ? ' · 企业 IM' : ''}`}
                  tone="teal"
                  active={slot === 'ump'}
                  onClick={() => toggleSlot('ump')}
                />
              </>
            ) : (
              <SlotPill label="+ 接入 UMP" tone="blue" active={slot === 'ump'} empty onClick={() => toggleSlot('ump')} />
            )}
            。
          </div>

          {/* Focused Inline Slot Editor */}
          {slot && (
            <div className="lg-overlay lg-lens-refract rounded-xl p-3.5">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--text)]">
                  {slot === 'cluster' && '选择监控 ES 集群（OA 试查 · 生产落盘归属）'}
                  {slot === 'index' && `输入或选择监控 ES 索引（自动联想 ${rules.length} 条台账并关联团队/L2系统/目录）`}
                  {slot === 'filter' && '编辑关键字 / 过滤表达式（输入纯关键词如 send request failed 自动包成 message: "..."）'}
                  {slot === 'matchBucket' && '编辑分子命中条件 (match_bucket_filter)'}
                  {slot === 'metricAgg' && '编辑指标聚合字段 (metric_agg_type / metric_agg_key)'}
                  {slot === 'compareKey' && '编辑变更监控字段 (compare_key)'}
                  {slot === 'queryKey' && '编辑分组字段 (query_key，可选)'}
                  {slot === 'timeframe' && '编辑统计时间窗（分钟）'}
                  {slot === 'threshold' && '编辑触发阈值'}
                  {slot === 'notify' && '编辑通知接收人 (notify)'}
                  {slot === 'subject' && '编辑告警标题 (alert_subject)'}
                  {slot === 'identity' && '编辑所属归属：团队 / L2 系统 / 索引名（输入自动关联台账）'}
                  {slot === 'ump' && '配置 UMP 告警接入与 企业 IM 联动 (alertmanager_labels.is_ump / is_im_notify / app)'}
                </span>
                <Button variant="ghost" size="icon" aria-label="收起槽位编辑" onClick={() => setSlot(null)}><X className="h-3.5 w-3.5" /></Button>
              </div>

              {slot === 'cluster' && (
                <Field
                  label="监控 ES 集群"
                  hint={
                    cloneSource && cloneEsFromSource
                      ? '生产连接头将沿用源规则本地复制；所选集群仅用于 OA 试查与后续回测'
                      : selectedCluster?.options?.prod_es_endpoint
                        ? `OA 试查走 ${selectedCluster.endpoint}；审批落盘注入生产 ${String(selectedCluster.options.prod_es_endpoint)}`
                        : selectedCluster
                          ? `OA 试查走 ${selectedCluster.endpoint}；未填生产地址，落盘继承全局 config.yaml`
                          : '不选集群时落盘默认继承生产全局 config.yaml'
                  }
                >
                  <NativeSelect value={clusterId} onChange={(e) => setClusterId(e.target.value)}>
                    <option value="">生产默认 ES 集群（继承全局 config.yaml）</option>
                    {enabledEsClusters.map((c) => (
                      <option key={c.id} value={c.id}>{c.name} ({c.id}){c.options?.prod_es_endpoint ? ' · 含生产写入地址' : ' · 仅OA检索'}</option>
                    ))}
                  </NativeSelect>
                </Field>
              )}

              {slot === 'index' && (
                <CatalogComboInput
                  value={indexPattern}
                  options={indexOptions}
                  placeholder="输入或选择索引，如 order-api-2026 / ufp*（自动带出归属与目录）"
                  className="font-mono text-xs"
                  onChange={handleIndexChange}
                />
              )}

              {slot === 'filter' && (
                <Textarea
                  rows={2}
                  className="font-mono text-xs"
                  value={lucene}
                  onChange={(e) => setLucene(e.target.value)}
                  placeholder='直接输关键字如 send request failed，或完整 Lucene：message: "超时" AND NOT message: "重试成功"'
                />
              )}

              {slot === 'matchBucket' && (
                <Input value={matchBucketExpr} onChange={(e) => setMatchBucketExpr(e.target.value)} placeholder='如 resp_code.keyword:0000 或 message: "SUCCESS"' className="font-mono text-xs" />
              )}

              {slot === 'metricAgg' && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="聚合方式">
                    <NativeSelect value={metricAggType} onChange={(e) => setMetricAggType(e.target.value)}>
                      {METRIC_AGG_TYPES.map((m) => <option key={m} value={m}>{m}</option>)}
                    </NativeSelect>
                  </Field>
                  <Field label="指标字段"><Input value={metricAggKey} onChange={(e) => setMetricAggKey(e.target.value)} placeholder="cost / jvm_heap_used_mb" className="font-mono text-xs" /></Field>
                </div>
              )}

              {slot === 'compareKey' && (
                <Input value={compareKey} onChange={(e) => setCompareKey(e.target.value)} placeholder="如 Status.keyword" className="font-mono text-xs" />
              )}

              {slot === 'queryKey' && (
                <Input value={queryKey} onChange={(e) => setQueryKey(e.target.value)} placeholder="如 host.keyword, function.keyword（留空不分组）" className="font-mono text-xs" />
              )}

              {slot === 'timeframe' && (
                <div className="flex flex-wrap items-center gap-2">
                  <Input type="number" min={1} className="w-24 font-mono text-xs" value={timeframeMin} onChange={(e) => setTimeframeMin(e.target.value)} />
                  {[1, 3, 5, 10, 15, 30].map((m) => (
                    <Button key={m} variant={Number(timeframeMin) === m ? 'primary' : 'outline'} size="sm" onClick={() => setTimeframeMin(String(m))}>{m} 分钟</Button>
                  ))}
                </div>
              )}

              {slot === 'threshold' && (
                <div className="flex flex-wrap items-center gap-2">
                  {ruleType === 'spike_aggregation' && (
                    <NativeSelect className="w-24" value={spikeType} onChange={(e) => setSpikeType(e.target.value as 'up' | 'down' | 'both')}>
                      <option value="up">突增</option>
                      <option value="down">骤降</option>
                      <option value="both">突变</option>
                    </NativeSelect>
                  )}
                  <Input type="number" step={ruleType === 'spike_aggregation' ? '0.5' : '1'} className="w-28 font-mono text-xs" value={numEvents} onChange={(e) => setNumEvents(e.target.value)} />
                  {(ruleType === 'percentage_match' ? [20, 50, 60, 80, 90] : [1, 3, 5, 10, 20]).map((v) => (
                    <Button key={v} variant={Number(numEvents) === v ? 'primary' : 'outline'} size="sm" onClick={() => setNumEvents(String(v))}>{ruleType === 'percentage_match' ? `${v}%` : v}</Button>
                  ))}
                </div>
              )}

              {slot === 'notify' && (
                <Input value={notify} onChange={(e) => setNotify(e.target.value)} placeholder="逗号分隔接收人账号，如 ops_alice,ops_bob" className="font-mono text-xs" />
              )}

              {slot === 'subject' && (
                <Input value={alertSubject} onChange={(e) => setAlertSubject(e.target.value)} placeholder="如 中央平台请求超时" />
              )}

              {slot === 'identity' && (
                <OwnershipCatalogEditor
                  rules={rules}
                  team={team}
                  system={system}
                  moduleName={moduleName}
                  onChange={(next) => { setTeam(next.team); setSystem(next.system); setModuleName(next.module); }}
                  onLinkMeta={(meta) => {
                    if (meta.indexPattern && !indexPattern) setIndexPattern(meta.indexPattern);
                    if (meta.dirPrefix) setRelativePath((p) => applyDirToPath(meta.dirPrefix!, p, name));
                    if (meta.notifySample && !notify) setNotify(meta.notifySample);
                  }}
                />
              )}

              {slot === 'ump' && (
                <UmpConfigEditor
                  isUmp={isUmp}
                  isImNotify={isImNotify}
                  umpApp={umpApp}
                  rules={rules}
                  defaultAppHint={inferDefaultUmpApp({ system, normalizedPath: relativePath, rules })}
                  onChange={(next) => {
                    setIsUmp(next.isUmp);
                    setIsIM(next.isImNotify);
                    setUmpApp(next.umpApp);
                  }}
                />
              )}
            </div>
          )}

          {probe && (
            <div className="space-y-1.5 rounded-lg border border-[var(--brand-blue)]/30 bg-[var(--brand-blue-soft)]/20 p-2.5 text-[11px]">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={probe.risk_level === 'healthy' ? 'success' : probe.risk_level === 'zero_hits' ? 'warning' : 'danger'}>
                  {probe.cluster_name} · 近 {probe.lookback_hours}h 命中 {probe.total_hits} 条
                </Badge>
                {probe.matched_indices.length > 0 && <span className="font-mono text-[var(--text-muted)]">命中索引：{probe.matched_indices.slice(0, 3).join(', ')}</span>}
              </div>
              <div className="text-[var(--text)]">{probe.recommendation}</div>
            </div>
          )}
        </div>

        {/* Compact Deployment Target & File Metadata Strip */}
        <div className="lg-card-dense grid grid-cols-1 gap-3 rounded-2xl p-3.5 sm:grid-cols-2">
          <Field label="目标 Gateway" required>
            <NativeSelect value={targetId} onChange={(e) => setTargetId(e.target.value)}>
              {targets.map((t) => <option key={t.id} value={t.id}>[{t.env}] {t.name}</option>)}
            </NativeSelect>
          </Field>
          <Field label="规则相对路径 (.yaml)" required hint="已按台账目录自动关联，可微调">
            <Input value={relativePath} onChange={(e) => setRelativePath(e.target.value)} className="font-mono text-xs" />
          </Field>
          <Field label="规则标识名 (name)" required>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="留空将按索引名自动生成" className="font-mono text-xs" />
          </Field>
          <Field label="渠道模板覆盖（可选）">
            <NativeSelect value={channelId} onChange={(e) => setChannelId(e.target.value)}>
              <option value="">自动沿用统一 Alertmanager v2 规范</option>
              {channels.filter((c) => c.enabled).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </NativeSelect>
          </Field>
        </div>

        {preview && (
          <div ref={previewRef} className="lg-well space-y-2.5 rounded-2xl p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge tone={preview.validation.ok ? 'success' : 'danger'}>
                {preview.validation.ok ? <CheckCircle2 className="h-3 w-3" /> : <ShieldAlert className="h-3 w-3" />}
                {preview.validation.ok ? 'Gateway 干跑通过（22 键生产格式）' : `校验失败: ${(preview.validation.errors || []).join('；')}`}
              </Badge>
              <span className="font-mono text-[11px] text-[var(--text-subtle)]">{preview.preview_digest.slice(0, 12)}</span>
            </div>
            {preview.es_routing && (
              <div className="rounded-lg border border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/25 px-3 py-1.5 text-[11px] text-[var(--brand-blue)]">
                <b>生产 ES 去向：</b>{preview.es_routing.label}
              </div>
            )}
            <UnifiedDiffView diffText={preview.unified_diff} />
            <Field label="新建事由" required>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="说明新增此告警规则的业务背景" />
            </Field>
          </div>
        )}
      </div>
    </Sheet>
  );
}
