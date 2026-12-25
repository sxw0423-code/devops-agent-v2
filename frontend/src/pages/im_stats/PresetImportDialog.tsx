import { useEffect, useState } from 'react';
import { CheckSquare, Download, Square } from 'lucide-react';
import { Badge, Button, Field, Input, NativeSelect, Sheet } from '@/components/ui/primitives';
import { FORMAT_STYLE_LABELS, type IMStatMetaResponse } from './types';

export function PresetImportDialog({
  open,
  onClose,
  meta,
  importing,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  meta: IMStatMetaResponse | undefined;
  importing: boolean;
  onSubmit: (payload: {
    preset_keys: string[];
    default_datasource_id: string;
    secondary_datasource_id: string;
    gateway_target_id: string;
    receivers: string;
    overwrite_existing: boolean;
  }) => void;
}) {
  const presets = meta?.presets ?? [];
  const datasources = meta?.datasources ?? [];
  const gateways = meta?.gateway_targets ?? [];

  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [defaultDs, setDefaultDs] = useState('');
  const [secondaryDs, setSecondaryDs] = useState('');
  const [gatewayId, setGatewayId] = useState('');
  const [receivers, setReceivers] = useState('');
  const [overwrite, setOverwrite] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSelectedKeys(presets.map((p) => p.key));
    setDefaultDs(datasources[0]?.id ?? '');
    setSecondaryDs(datasources[1]?.id ?? datasources[0]?.id ?? '');
    setGatewayId(gateways[0]?.id ?? '');
    setReceivers('');
    setOverwrite(false);
  }, [open, presets.length, datasources.length, gateways.length]);

  const allSelected = presets.length > 0 && selectedKeys.length === presets.length;
  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="一键导入预置业务模板"
      description="仅包含脱敏后的业务 ES 指标与关键字结构（零凭据、零内置接收人），导入后默认关闭定时，方便试算核验后再启用。"
      widthClass="max-w-2xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={importing || selectedKeys.length === 0}
            onClick={() =>
              onSubmit({
                preset_keys: selectedKeys,
                default_datasource_id: defaultDs,
                secondary_datasource_id: secondaryDs,
                gateway_target_id: gatewayId,
                receivers,
                overwrite_existing: overwrite,
              })
            }
          >
            <Download className="h-4 w-4" />
            {importing ? '正在导入…' : `导入选中模板 (${selectedKeys.length})`}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="主 ES 集群（默认数据源）" hint="大多数业务指标使用的 ES 集群">
            <NativeSelect value={defaultDs} onChange={(e) => setDefaultDs(e.target.value)}>
              <option value="">暂不绑定（稍后在任务内配置）</option>
              {datasources.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="副 ES 集群（可选，用于历史集群指标）" hint="例如「营销活动 · 归档同步」自动绑定该集群">
            <NativeSelect value={secondaryDs} onChange={(e) => setSecondaryDs(e.target.value)}>
              <option value="">同主 ES 集群</option>
              {datasources.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="企业 IM推送 Gateway 目标" hint="统一经所选 ElastAlert Gateway V2 转发 企业 IM">
            <NativeSelect value={gatewayId} onChange={(e) => setGatewayId(e.target.value)}>
              <option value="">暂不绑定</option>
              {gateways.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} ({g.env})
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="默认 企业 IM接收人工号（可选）" hint="英文逗号分隔，导入后可按业务单独调整">
            <Input
              value={receivers}
              onChange={(e) => setReceivers(e.target.value)}
              placeholder="例如: zhangsan,lisi"
            />
          </Field>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-muted)]">
          <input
            type="checkbox"
            checked={overwrite}
            onChange={(e) => setOverwrite(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
          />
          若同名统计任务已存在，使用模板配置覆盖更新
        </label>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text)]">选择要导入的业务模板（{selectedKeys.length}/{presets.length}）</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSelectedKeys(allSelected ? [] : presets.map((p) => p.key))}
            >
              {allSelected ? '取消全选' : '全选'}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {presets.map((p) => {
              const checked = selectedKeys.includes(p.key);
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => toggleKey(p.key)}
                  className={`lg-press flex items-start gap-2.5 rounded-xl border p-3 text-left transition ${
                    checked
                      ? 'border-[var(--accent)]/50 bg-[var(--accent-soft)]/45'
                      : 'lg-card-dense border-transparent hover:bg-white/45 dark:hover:bg-white/[0.07]'
                  }`}
                >
                  {checked ? (
                    <CheckSquare className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                  ) : (
                    <Square className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-subtle)]" />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--text)]">{p.name}</span>
                      <Badge tone="neutral">{p.metric_count} 项指标</Badge>
                      {p.has_secondary_cluster && <Badge tone="warning">含双集群</Badge>}
                    </div>
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-[var(--text-muted)]">{p.description}</p>
                    <div className="text-[10px] text-[var(--text-subtle)]">
                      {FORMAT_STYLE_LABELS[p.format_style] || p.format_style}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </Sheet>
  );
}
