import { useState } from 'react';
import { useRegisterUnsavedGuard, useUnsavedGuardContext } from '@/components/ui/form-kit';
import { ArrowDown, ArrowUp, Plus, Save, Trash2 } from 'lucide-react';
import { Badge, Button, Field, Input, NativeSelect, Sheet, Textarea } from '@/components/ui/primitives';
import {
  createEmptyMetric,
  FORMAT_STYLE_LABELS,
  TIME_RANGE_LABELS,
  WEEKDAY_OPTIONS,
  type IMMetricConfig,
  type ImStatJobItem,
  type IMStatMetaResponse,
} from './types';

export interface IMJobFormPayload {
  name: string;
  system_name: string;
  description: string;
  title_template: string;
  enabled: boolean;
  schedule_time: string;
  schedule_weekdays: number[];
  timezone: string;
  time_range: 'yesterday' | 'today' | 'last_1h';
  default_datasource_id: string;
  gateway_target_id: string;
  receivers: string[];
  format_style: 'standard' | 'grouped_compact' | 'grouped_numbered' | 'dimension';
  prepend_timestamp: boolean;
  metrics: IMMetricConfig[];
}

interface DrawerProps {
  open: boolean;
  onClose: () => void;
  job: ImStatJobItem | null;
  meta: IMStatMetaResponse | undefined;
  saving: boolean;
  onSave: (payload: IMJobFormPayload) => void;
}

export function ImStatJobDrawer(props: DrawerProps) {
  if (!props.open) return null;
  return <JobForm key={props.job?.id} {...props} />;
}

function JobForm({ job, meta, saving, onClose, onSave }: DrawerProps) {
  const datasources = meta?.datasources ?? [];
  const gateways = meta?.gateway_targets ?? [];

  const [name, setName] = useState(job?.name ?? '');
  const [systemName, setSystemName] = useState(job?.system_name || '');
  const [description, setDescription] = useState(job?.description || '');
  const [titleTemplate, setTitleTemplate] = useState(job?.title_template || '【{name}】{date}数据统计');
  const [enabled, setEnabled] = useState(Boolean(job?.enabled));
  const [scheduleTime, setScheduleTime] = useState(job?.schedule_time || '08:00');
  const [weekdays, setWeekdays] = useState(job?.schedule_weekdays?.length ? job.schedule_weekdays : [0, 1, 2, 3, 4, 5, 6]);
  const [timeRange, setTimeRange] = useState(job?.time_range || 'yesterday');
  const [defaultDsId, setDefaultDsId] = useState(job ? job.default_datasource_id || '' : datasources[0]?.id ?? '');
  const [gatewayTargetId, setGatewayTargetId] = useState(job ? job.gateway_target_id || '' : gateways[0]?.id ?? '');
  const [receiversText, setReceiversText] = useState((job?.receivers || []).join(', '));
  const [formatStyle, setFormatStyle] = useState(job?.format_style || 'standard');
  const [prependTimestamp, setPrependTimestamp] = useState(Boolean(job?.prepend_timestamp));
  const [metrics, setMetrics] = useState<IMMetricConfig[]>(() => job?.metrics?.length
    ? job.metrics.map((m) => ({
        ...createEmptyMetric(),
        ...m,
        success_codes: Array.isArray(m.success_codes) ? [...m.success_codes] : [],
        agg_fields: Array.isArray(m.agg_fields) ? m.agg_fields.map((a) => ({ ...a })) : [],
      }))
    : [createEmptyMetric()]);
  const [errorMsg, setErrorMsg] = useState('');

  const snapshot = JSON.stringify({
    name, systemName, description, titleTemplate, enabled, scheduleTime, weekdays, timeRange,
    defaultDsId, gatewayTargetId, receiversText, formatStyle, prependTimestamp, metrics,
  });
  const [baselineJson] = useState(snapshot);
  const { requestLeave } = useUnsavedGuardContext();
  useRegisterUnsavedGuard('im_notify-stat-job-drawer', {
    dirty: snapshot !== baselineJson,
    description: '任务配置和统计指标尚未保存，关闭后将丢失修改。',
    onDiscard: onClose,
  });
  const requestClose = () => requestLeave(onClose, { guardId: 'im_notify-stat-job-drawer' });

  const toggleWeekday = (wd: number) => {
    setWeekdays((prev) => {
      const next = prev.includes(wd) ? prev.filter((x) => x !== wd) : [...prev, wd].sort((a, b) => a - b);
      return next.length > 0 ? next : [wd];
    });
  };

  const updateMetric = (idx: number, patch: Partial<IMMetricConfig>) => {
    setMetrics((prev) => prev.map((m, i) => (i === idx ? { ...m, ...patch } : m)));
  };

  const moveMetric = (idx: number, delta: -1 | 1) => {
    setMetrics((prev) => {
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, item);
      return copy;
    });
  };

  const handleSave = () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setErrorMsg('请填写统计任务名称');
      return;
    }
    if (metrics.length === 0) {
      setErrorMsg('至少需要配置 1 条统计指标');
      return;
    }
    for (let i = 0; i < metrics.length; i += 1) {
      const m = metrics[i];
      if (!m.name.trim() || !m.index.trim() || !m.query.trim()) {
        setErrorMsg(`第 ${i + 1} 条指标请完整填写「指标名称」「ES 索引」和「查询关键字」`);
        return;
      }
      if (m.metric_type === 'dimension' && m.agg_fields.filter((f) => f.field.trim()).length === 0) {
        setErrorMsg(`第 ${i + 1} 条维度指标请至少配置 1 个聚合字段`);
        return;
      }
    }
    const receivers = receiversText
      .split(/[,，;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (enabled && (!gatewayTargetId || receivers.length === 0)) {
      setErrorMsg('开启定时推送前，请先选择推送 Gateway 目标并填写至少 1 个 企业 IM接收人工号');
      return;
    }
    setErrorMsg('');
    onSave({
      name: cleanName,
      system_name: systemName.trim(),
      description: description.trim(),
      title_template: titleTemplate.trim() || '【{name}】{date}数据统计',
      enabled,
      schedule_time: scheduleTime.trim() || '08:00',
      schedule_weekdays: weekdays,
      timezone: 'Asia/Shanghai',
      time_range: timeRange,
      default_datasource_id: defaultDsId,
      gateway_target_id: gatewayTargetId,
      receivers,
      format_style: formatStyle,
      prepend_timestamp: prependTimestamp,
      metrics,
    });
  };

  return (
    <Sheet
      open
      closeDisabled={saving}
      onClose={requestClose}
      title={job ? `编辑统计任务 · ${job.name}` : '新建 企业 IM业务统计任务'}
      description="配置 ES 关键字查询与定时调度，推送统一经选定的 ElastAlert Gateway V2 发出。"
      widthClass="max-w-3xl"
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={requestClose}>
            取消
          </Button>
          <Button variant="primary" disabled={saving} onClick={handleSave}>
            <Save className="h-4 w-4" />
            {saving ? '保存中…' : '保存任务'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {errorMsg && (
          <div className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs text-[var(--danger)]">
            {errorMsg}
          </div>
        )}

        {/* 基础与推送设置 */}
        <div className="lg-card-dense space-y-3 rounded-2xl p-4">
          <div className="text-xs font-semibold text-[var(--text)]">基础信息与推送出口</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="任务名称" required>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="如：积分中心 / 订单中心" />
            </Field>
            <Field label="系统名" hint="可选，用于业务系统归类与检索">
              <Input value={systemName} onChange={(e) => setSystemName(e.target.value)} placeholder="如：订单中心系统 / 营销活动系统" />
            </Field>
            <Field label="消息标题模板" hint="支持 {name}、{system_name} 与 {date} 占位符" className="sm:col-span-2">
              <Input value={titleTemplate} onChange={(e) => setTitleTemplate(e.target.value)} />
            </Field>
            <Field label="默认 ES 集群" hint="单条指标可按需覆盖为其他 ES 集群">
              <NativeSelect value={defaultDsId} onChange={(e) => setDefaultDsId(e.target.value)}>
                <option value="">请选择 ES 数据源</option>
                {datasources.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="企业 IM推送 Gateway 目标" hint="通过所选 Gateway 的 /im/notify 转发">
              <NativeSelect value={gatewayTargetId} onChange={(e) => setGatewayTargetId(e.target.value)}>
                <option value="">请选择 Gateway 目标</option>
                {gateways.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name} ({g.env})
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="企业 IM接收人工号" hint="逗号或空格分隔" className="sm:col-span-2">
              <Input
                value={receiversText}
                onChange={(e) => setReceiversText(e.target.value)}
                placeholder="例如: ops_a, ops_b"
              />
            </Field>
            <Field label="任务说明" className="sm:col-span-2">
              <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="简述统计范围与业务用途" />
            </Field>
          </div>
        </div>

        {/* 调度与格式 */}
        <div className="lg-card-dense space-y-3 rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text)]">定时调度与消息排版</span>
            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text)]">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="h-4 w-4 rounded accent-[var(--accent)]"
              />
              开启定时自动推送
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="定时时间 (Asia/Shanghai)">
              <Input type="time" value={scheduleTime} onChange={(e) => setScheduleTime(e.target.value)} />
            </Field>
            <Field label="默认统计时间窗">
              <NativeSelect
                value={timeRange}
                onChange={(e) => setTimeRange(e.target.value as 'yesterday' | 'today' | 'last_1h')}
              >
                {Object.entries(TIME_RANGE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="消息排版样式">
              <NativeSelect
                value={formatStyle}
                onChange={(e) =>
                  setFormatStyle(e.target.value as 'standard' | 'grouped_compact' | 'grouped_numbered' | 'dimension')
                }
              >
                {Object.entries(FORMAT_STYLE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_OPTIONS.map((w) => {
                const active = weekdays.includes(w.value);
                return (
                  <button
                    key={w.value}
                    type="button"
                    onClick={() => toggleWeekday(w.value)}
                    className={`lg-press rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                        : 'border-[var(--border)] bg-slate-900/[0.04] text-[var(--text-muted)] hover:bg-slate-900/[0.08] hover:text-[var(--text)] dark:bg-white/[0.05] dark:hover:bg-white/[0.1]'
                    }`}
                  >
                    {w.label}
                  </button>
                );
              })}
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-muted)]">
              <input
                type="checkbox"
                checked={prependTimestamp}
                onChange={(e) => setPrependTimestamp(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
              />
              消息最前附加发送时间戳
            </label>
          </div>
        </div>

        {/* 指标清单编辑器 */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-[var(--text)]">ES 关键字指标清单</span>
              <Badge tone="accent">{metrics.length} 项</Badge>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setMetrics((prev) => [...prev, createEmptyMetric()])}
            >
              <Plus className="h-3.5 w-3.5" />
              新增指标
            </Button>
          </div>

          <div className="space-y-3">
            {metrics.map((m, idx) => (
              <div
                key={idx}
                className="lg-card-dense space-y-3 rounded-2xl p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge tone="neutral">#{idx + 1}</Badge>
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-muted)]">
                      <input
                        type="checkbox"
                        checked={m.enabled}
                        onChange={(e) => updateMetric(idx, { enabled: e.target.checked })}
                        className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                      />
                      启用
                    </label>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button variant="ghost" size="icon" aria-label="上移" disabled={idx === 0} onClick={() => moveMetric(idx, -1)}>
                      <ArrowUp className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" aria-label="下移" disabled={idx === metrics.length - 1} onClick={() => moveMetric(idx, 1)}>
                      <ArrowDown className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="删除指标"
                      disabled={metrics.length <= 1}
                      onClick={() => setMetrics((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <Field label="指标名称" required>
                    <Input
                      value={m.name}
                      onChange={(e) => updateMetric(idx, { name: e.target.value })}
                      placeholder="如：总体TPS / 支付订单数量"
                    />
                  </Field>
                  <Field label="子分组（多分组排版用）">
                    <Input
                      value={m.group}
                      onChange={(e) => updateMetric(idx, { group: e.target.value })}
                      placeholder="可选，如：加油券 / 1、票据"
                    />
                  </Field>
                  <Field label="ES 集群覆盖（可选）">
                    <NativeSelect
                      value={m.datasource_id}
                      onChange={(e) => updateMetric(idx, { datasource_id: e.target.value })}
                    >
                      <option value="">跟随任务默认 ES 集群</option>
                      {datasources.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field label="ES 索引模式" required>
                    <Input
                      value={m.index}
                      onChange={(e) => updateMetric(idx, { index: e.target.value })}
                      placeholder="如：points-gw 或 order_api-api*"
                    />
                  </Field>
                  <Field label="统计类型">
                    <NativeSelect
                      value={m.metric_type}
                      onChange={(e) =>
                        updateMetric(idx, {
                          metric_type: e.target.value as 'standard' | 'dimension',
                          agg_fields:
                            e.target.value === 'dimension' && m.agg_fields.length === 0
                              ? [{ field: 'appnm.keyword', label: '按维度统计', prefix: '', item_label: '数量' }]
                              : m.agg_fields,
                        })
                      }
                    >
                      <option value="standard">标准指标（数量 + TPS + 可选成功率）</option>
                      <option value="dimension">维度聚合（Terms TopN）</option>
                    </NativeSelect>
                  </Field>
                  {m.metric_type === 'standard' ? (
                    <Field label="成功率计算">
                      <NativeSelect
                        value={m.success_mode}
                        onChange={(e) =>
                          updateMetric(idx, { success_mode: e.target.value as 'none' | 'terms' | 'query' })
                        }
                      >
                        <option value="none">不计算成功率</option>
                        <option value="terms">按返回码字段（terms）</option>
                        <option value="query">按成功日志子查询</option>
                      </NativeSelect>
                    </Field>
                  ) : (
                    <Field label="每维度 TopN 数量">
                      <Input
                        type="number"
                        min={1}
                        max={500}
                        value={m.agg_size}
                        onChange={(e) => updateMetric(idx, { agg_size: Number(e.target.value) || 100 })}
                      />
                    </Field>
                  )}
                </div>

                <Field label="ES Query String 查询关键字" required>
                  <Textarea
                    rows={2}
                    value={m.query}
                    onChange={(e) => updateMetric(idx, { query: e.target.value })}
                    placeholder='例如：message: "gwReturn" AND "/pegw/pe/sign"'
                    className="font-mono text-xs"
                  />
                </Field>

                {m.metric_type === 'standard' && (
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-muted)]">
                      <input
                        type="checkbox"
                        checked={m.calc_tps}
                        onChange={(e) => updateMetric(idx, { calc_tps: e.target.checked })}
                        className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                      />
                      计算秒级峰值 TPS 与峰值时刻
                    </label>
                  </div>
                )}

                {m.metric_type === 'standard' && m.success_mode === 'terms' && (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <Field label="返回码字段">
                      <Input
                        value={m.success_field}
                        onChange={(e) => updateMetric(idx, { success_field: e.target.value })}
                        placeholder="如：respcd.keyword / result.keyword"
                      />
                    </Field>
                    <Field label="成功码列表（逗号分隔）">
                      <Input
                        value={m.success_codes.join(',')}
                        onChange={(e) =>
                          updateMetric(idx, {
                            success_codes: e.target.value
                              .split(/[,，;\s]+/)
                              .map((s) => s.trim())
                              .filter(Boolean),
                          })
                        }
                        placeholder="如：0000000000 或 0,ZCDH0022"
                      />
                    </Field>
                  </div>
                )}

                {m.metric_type === 'standard' && m.success_mode === 'query' && (
                  <Field label="成功日志 Query String">
                    <Input
                      value={m.success_query}
                      onChange={(e) => updateMetric(idx, { success_query: e.target.value })}
                      placeholder='如：message: "处理成功"'
                      className="font-mono text-xs"
                    />
                  </Field>
                )}

                {m.metric_type === 'dimension' && (
                  <div className="lg-well space-y-2 rounded-xl p-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-[var(--text)]">聚合维度字段</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          updateMetric(idx, {
                            agg_fields: [
                              ...m.agg_fields,
                              { field: '', label: '新维度', prefix: '', item_label: m.agg_label || '数量' },
                            ],
                          })
                        }
                      >
                        <Plus className="h-3 w-3" />
                        加维度
                      </Button>
                    </div>
                    {m.agg_fields.map((af, aIdx) => (
                      <div key={aIdx} className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                        <Input
                          value={af.field}
                          onChange={(e) => {
                            const next = m.agg_fields.map((x, j) => (j === aIdx ? { ...x, field: e.target.value } : x));
                            updateMetric(idx, { agg_fields: next });
                          }}
                          placeholder="ES字段如 appnm.keyword"
                          className="h-8 text-xs font-mono"
                        />
                        <Input
                          value={af.label}
                          onChange={(e) => {
                            const next = m.agg_fields.map((x, j) => (j === aIdx ? { ...x, label: e.target.value } : x));
                            updateMetric(idx, { agg_fields: next });
                          }}
                          placeholder="维度标题如 按渠道维度"
                          className="h-8 text-xs"
                        />
                        <Input
                          value={af.item_label || ''}
                          onChange={(e) => {
                            const next = m.agg_fields.map((x, j) =>
                              j === aIdx ? { ...x, item_label: e.target.value } : x,
                            );
                            updateMetric(idx, { agg_fields: next });
                          }}
                          placeholder="计数标签如 报名"
                          className="h-8 text-xs"
                        />
                        <div className="flex items-center gap-1">
                          <Input
                            value={af.prefix || ''}
                            onChange={(e) => {
                              const next = m.agg_fields.map((x, j) =>
                                j === aIdx ? { ...x, prefix: e.target.value } : x,
                              );
                              updateMetric(idx, { agg_fields: next });
                            }}
                            placeholder="前缀如 -"
                            className="h-8 text-xs"
                          />
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={m.agg_fields.length <= 1}
                            onClick={() =>
                              updateMetric(idx, { agg_fields: m.agg_fields.filter((_, j) => j !== aIdx) })
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </Sheet>
  );
}
