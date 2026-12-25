import type { ArtifactCardData, ToolEventItem } from '@/api/types';

export interface PlaybookStepItem {
  node_id: string;
  label: string;
  type: string;
  status: string;
  latency_ms: number;
  hit_count: number;
  query: string;
  error: string;
}

export interface TimelineSummary {
  runId: string;
  playbookId: string;
  playbookName: string;
  status: string;
  totalMs: number;
  steps: PlaybookStepItem[];
  executedSteps: PlaybookStepItem[];
  runningSteps: PlaybookStepItem[];
  skippedSteps: PlaybookStepItem[];
  failedStep: PlaybookStepItem | null;
  hitQueryCount: number;
  vars: Record<string, unknown>;
  probeResolved: boolean;
}

export interface EvidenceEntry {
  key: string;
  label: string;
  value: string;
}

export const NODE_TYPE_LABEL: Record<string, string> = {
  intake: '客诉解析',
  query: 'ES 查询',
  transform: '核验转换',
  llm: '结论生成',
  branch: '条件分支',
  for_each: '批量迭代',
};

const NOISE_EXACT_KEYS = new Set([
  'raw_text', 'complaint_text', 'message', 'time_window', 'conclusion', 'entities',
  'traces', 'blackboard', 'findings', 'shards', 'tags', 'ecs', 'agent', 'host',
  'log', 'fields', 'input', 'event_time', 'eventDate', 'couponName',
]);

const NOISE_PREFIXES = ['agent.', 'host.', 'ecs.', 'log.', 'fields.', 'input.', '_', '@'];

const FIELD_LABELS: Record<string, string> = {
  phone: '手机号',
  idCard: '客诉身份证号',
  id_card: '客诉身份证号',
  customerName: '客诉姓名',
  catecode: '品类编码',
  merchant_orderid: '商户订单号',
  order_id: '订单号',
  invoice: '发票号',
  merchant_id: '商户号',
  trace_id: '链路 TraceID',
  logid: '请求日志 ID',
  log_logid: '匹配日志 ID',
  fail_logid: '失败日志 ID',
  log_nm: '系统记录姓名',
  log_certid: '系统身份证号',
  log_region_code: '地区编码',
  log_timestamp: '超时日志时间',
  buyerName: '发票购买方',
  buyer_name: '购买人姓名',
  invoice_nm: '发票上传姓名',
  sender_nm: '领券人姓名',
  couponer_name: '领券人姓名',
  receiver_nm: '收货人姓名',
  receiver_name: '收货人姓名',
  error_code: '错误码',
};

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}


function cleanPlaybookTitle(title: string, fallbackId: string): string {
  const cleaned = title
    .replace(/^ES\s*排查剧本执行\s*[·・:-]\s*/i, '')
    .replace(/（首跳探针自动锁定并复用缓存）$/i, '')
    .trim();
  return cleaned || fallbackId || 'ES 排查剧本';
}

function parseTimelineCard(card: ArtifactCardData): TimelineSummary {
  const p = (card.payload || {}) as Record<string, unknown>;
  const rawSteps = Array.isArray(p.steps) ? (p.steps as Array<Record<string, unknown>>) : [];
  const steps: PlaybookStepItem[] = rawSteps.map((s, idx) => ({
    node_id: String(s.node_id || `step_${idx}`),
    label: String(s.label || s.node_id || `步骤 ${idx + 1}`),
    type: String(s.type || 'step'),
    status: String(s.status || 'completed'),
    latency_ms: Number(s.latency_ms || 0),
    hit_count: Number(s.hit_count || 0),
    query: String(s.query || ''),
    error: String(s.error || ''),
  }));
  const executedSteps = steps.filter((s) => s.status !== 'skipped');
  const runningSteps = steps.filter((s) => s.status === 'running');
  const skippedSteps = steps.filter((s) => s.status === 'skipped');
  const failedStep = steps.find((s) => s.status === 'failed') || null;
  const hitQueryCount = executedSteps.filter((s) => s.type === 'query' && s.status !== 'running' && s.hit_count > 0).length;
  const playbookId = String(p.playbook_id || '');
  const runId = String(p.run_id || '');
  return {
    runId,
    playbookId,
    playbookName: cleanPlaybookTitle(card.title || '', playbookId),
    status: String(p.status || (runningSteps.length > 0 ? 'running' : failedStep ? 'failed' : 'completed')),
    totalMs: Number(p.total_ms || 0),
    steps,
    executedSteps,
    runningSteps,
    skippedSteps,
    failedStep,
    hitQueryCount,
    vars: (p.vars && typeof p.vars === 'object' ? (p.vars as Record<string, unknown>) : {}),
    probeResolved: Boolean(p.probe_resolved),
  };
}

export function extractTimelineSummaries(cards: ArtifactCardData[]): TimelineSummary[] {
  return cards.filter((c) => c.kind === 'timeline_evidence').map(parseTimelineCard);
}

function isNoiseKey(k: string): boolean {
  if (NOISE_EXACT_KEYS.has(k)) return true;
  return NOISE_PREFIXES.some((pre) => k.startsWith(pre));
}

function formatEvidenceValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) {
    const items = v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).filter(Boolean);
    return items.join('、');
  }
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v).trim();
}

export function extractBusinessEvidence(vars: Record<string, unknown>): EvidenceEntry[] {
  const flat: Record<string, unknown> = {};
  const ents = vars.entities;
  if (ents && typeof ents === 'object' && !Array.isArray(ents)) {
    for (const [ek, ev] of Object.entries(ents as Record<string, unknown>)) {
      if (!isNoiseKey(ek)) flat[ek] = ev;
    }
  }
  for (const [k, v] of Object.entries(vars)) {
    if (!isNoiseKey(k)) flat[k] = v;
  }
  if ('idCard' in flat && 'id_card' in flat) {
    delete flat.id_card;
  }
  const entries: EvidenceEntry[] = [];
  for (const [k, v] of Object.entries(flat)) {
    const formatted = formatEvidenceValue(v);
    if (!formatted) continue;
    entries.push({ key: k, label: FIELD_LABELS[k] || k, value: formatted });
  }
  return entries;
}

export interface HostOpsSummary {
  cards: ArtifactCardData[];
  actionNames: string[];
  totalMs: number;
  succeededTargets: number;
  totalTargets: number;
  failedTargets: number;
  hasFailure: boolean;
}

export function extractHostOpsSummary(cards: ArtifactCardData[]): HostOpsSummary | null {
  const hostCards = cards.filter((c) => c.kind === 'host_ops_result');
  if (hostCards.length === 0) return null;
  const names: string[] = [];
  let totalMs = 0;
  let succeededTargets = 0;
  let totalTargets = 0;
  let failedTargets = 0;
  for (const c of hostCards) {
    const p = (c.payload || {}) as Record<string, unknown>;
    const nm = String(p.action_name || p.action_id || c.title || '主机巡检').trim();
    if (nm && !names.includes(nm)) names.push(nm);
    totalMs += Number(p.duration_ms || 0);
    const hosts = Array.isArray(p.hosts) ? (p.hosts as Array<Record<string, unknown>>) : [];
    const tot = Number(p.total_targets ?? hosts.length);
    const ok = Number(p.succeeded_targets ?? hosts.filter((h) => Boolean(h.ok)).length);
    const fail = Number(p.failed_targets ?? Math.max(0, tot - ok));
    totalTargets += tot;
    succeededTargets += ok;
    failedTargets += fail;
  }
  return {
    cards: hostCards,
    actionNames: names,
    totalMs,
    succeededTargets,
    totalTargets,
    failedTargets,
    hasFailure: failedTargets > 0,
  };
}

export function sumToolLatency(tools: ToolEventItem[]): number {
  return tools.reduce((acc, t) => acc + (Number(t.latency_ms) || 0), 0);
}

export function upsertArtifactCard(cards: ArtifactCardData[], incoming: ArtifactCardData): ArtifactCardData[] {
  const base =
    incoming.kind === 'timeline_evidence'
      ? cards.filter((c) => c.kind !== 'need_input' && c.kind !== 'playbook_select')
      : cards;
  const runId = String((incoming.payload as Record<string, unknown> | undefined)?.run_id || '').trim();
  if (runId) {
    const idx = base.findIndex(
      (c) =>
        c.kind === incoming.kind &&
        String((c.payload as Record<string, unknown> | undefined)?.run_id || '').trim() === runId,
    );
    if (idx >= 0) {
      const next = base.slice();
      next[idx] = incoming;
      return next;
    }
  }
  return [...base, incoming];
}

export function upsertToolEvent(tools: ToolEventItem[], incoming: ToolEventItem): ToolEventItem[] {
  const idx = tools.findIndex((t) => t.call_id && t.call_id === incoming.call_id);
  if (idx >= 0) {
    const next = tools.slice();
    next[idx] = incoming;
    return next;
  }
  return [...tools, incoming];
}
