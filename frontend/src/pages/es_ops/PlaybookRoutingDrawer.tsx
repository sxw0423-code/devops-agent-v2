import { useState } from 'react';
import { useRegisterUnsavedGuard, useUnsavedGuardContext } from '@/components/ui/form-kit';
import { Compass, FlaskConical, Radar, Save } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { EsOpsPlaybookItem } from '@/api/types';
import { Badge, Button, Field, Input, Sheet, Textarea } from '@/components/ui/primitives';

interface Props {
  open: boolean;
  playbook: EsOpsPlaybookItem | null;
  saving: boolean;
  onClose: () => void;
  onSaveMeta: (patch: {
    name: string;
    description: string;
    business_system: string;
    sample_complaints: string[];
    exclude_when: string;
    probe_enabled: boolean;
  }) => void;
}

export function PlaybookRoutingDrawer(props: Props) {
  if (!props.open || !props.playbook) return null;
  return <RoutingForm key={props.playbook.id} {...props} playbook={props.playbook} />;
}

function RoutingForm({ playbook, saving, onClose, onSaveMeta }: Props & { playbook: EsOpsPlaybookItem }) {
  const [name, setName] = useState(playbook.name || '');
  const [businessSystem, setBusinessSystem] = useState(playbook.business_system || '');
  const [description, setDescription] = useState(playbook.description || '');
  const [samplesText, setSamplesText] = useState((playbook.sample_complaints || []).join('\n'));
  const [excludeWhen, setExcludeWhen] = useState(playbook.exclude_when || '');
  const [probeEnabled, setProbeEnabled] = useState(playbook.probe_enabled !== false);
  const [simText, setSimText] = useState('');
  const [simBusy, setSimBusy] = useState(false);
  const [simOut, setSimOut] = useState<Record<string, unknown> | null>(null);

  const snapshot = JSON.stringify({ name, businessSystem, description, samplesText, excludeWhen, probeEnabled });
  const [baseline] = useState(snapshot);
  const { requestLeave } = useUnsavedGuardContext();
  useRegisterUnsavedGuard('es-ops-routing-drawer', {
    dirty: snapshot !== baseline,
    description: '路由画像的修改尚未保存，关闭后将丢失。',
    onDiscard: onClose,
  });
  const requestClose = () => requestLeave(onClose, { guardId: 'es-ops-routing-drawer' });

  async function runSimulate() {
    if (!simText.trim()) return;
    setSimBusy(true);
    try {
      const res = await apiFetch<Record<string, unknown>>('/api/v2/es-ops/triage/simulate', {
        method: 'POST',
        body: JSON.stringify({ complaint_text: simText.trim(), dry_run_routing_only: true }),
      });
      setSimOut(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '路由模拟失败');
    } finally {
      setSimBusy(false);
    }
  }

  const profile = playbook.routing_profile || {};
  const groups = profile.required_input_groups || [];
  const probe = profile.entry_probe_plan || {};
  const hints = profile.indexed_hints || {};

  return (
    <Sheet
      open
      closeDisabled={saving}
      onClose={requestClose}
      title={`路由画像与首跳探针 · ${playbook.name}`}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={requestClose}>关闭</Button>
          <Button
            disabled={!name.trim() || saving}
            onClick={() =>
              onSaveMeta({
                name: name.trim(),
                description,
                business_system: businessSystem.trim(),
                sample_complaints: samplesText.split('\n').map((s) => s.trim()).filter(Boolean),
                exclude_when: excludeWhen.trim(),
                probe_enabled: probeEnabled,
              })
            }
          >
            <Save className="h-3.5 w-3.5" />{saving ? '保存中…' : '保存画布并重编译画像'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="剧本名称" required><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="所属业务系统">
            <Input value={businessSystem} onChange={(e) => setBusinessSystem(e.target.value)} placeholder="如：订单中心 / 主渠道App卡券" />
          </Field>
        </div>
        <Field label="适用场景简述">
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="一句话说明适用边界" />
        </Field>
        <Field label="典型脱敏客诉例句（每行 1 条）">
          <Textarea rows={3} value={samplesText} onChange={(e) => setSamplesText(e.target.value)} placeholder="例如：用户 138****8000 昨天 14:20 在订单中心以旧换新核销失败" />
        </Field>
        <Field label="排除说明（可选）">
          <Input value={excludeWhen} onChange={(e) => setExcludeWhen(e.target.value)} placeholder="例如：仅查核销失败，领券失败请走领券剧本" />
        </Field>
        <label className="lg-well flex cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-xs">
          <input type="checkbox" checked={probeEnabled} onChange={(e) => setProbeEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--brand-teal)]" />
          <span>启用首跳探针消歧</span>
        </label>

        {/* Auto-compiled read-only Routing Profile */}
        <div className="lg-well space-y-2 rounded-xl p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 font-semibold text-[var(--text)]"><Compass className="h-3.5 w-3.5 text-[var(--brand-teal)]" />DAG 自动编译画像（只读）</span>
            <Badge tone={probe.probe_ready ? 'success' : 'warning'}>{probe.probe_ready ? '首跳探针就绪' : '探针未就绪'}</Badge>
          </div>
          <div className="space-y-1 text-[11px] text-[var(--text-muted)]">
            <div>
              <span className="font-medium text-[var(--text)]">必要入参锚点组：</span>
              {groups.length > 0 ? groups.map((g) => `[${g.join(' + ')}]`).join(' 或 ') : '未显式约束（通用入口）'}
            </div>
            <div>
              <span className="font-medium text-[var(--text)]">首跳探针链：</span>
              {probe.probe_ready
                ? `${(probe.node_ids || []).join(' → ')}（数据源 ${probe.datasource_id || '-'}，默认回溯 ${probe.default_hours ?? 24} 小时）`
                : probe.reason || '未找到入口查询节点'}
            </div>
            {Boolean((hints.indices || []).length) && (
              <div><span className="font-medium text-[var(--text)]">索引 / 表指纹：</span>{(hints.indices || []).join(', ')}</div>
            )}
          </div>
        </div>

        {/* Live dry-run routing simulator */}
        <div className="lg-card-dense space-y-2 rounded-xl p-3 text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text)]">
            <FlaskConical className="h-3.5 w-3.5 text-[var(--brand-blue)]" />分诊路由模拟
          </div>
          <div className="flex gap-2">
            <Input value={simText} onChange={(e) => setSimText(e.target.value)} placeholder="粘贴一条测试客诉，验证是否精准命中预期剧本或识别缺参…" className="h-8 flex-1 text-xs" />
            <Button size="sm" variant="secondary" disabled={simBusy || !simText.trim()} onClick={() => void runSimulate()}>
              <Radar className="h-3.5 w-3.5" />{simBusy ? '模拟中…' : '模拟分诊'}
            </Button>
          </div>
          {simOut && (
            <pre className="lg-well max-h-44 overflow-auto rounded-lg p-2.5 font-mono text-[11px] text-[var(--text-muted)]">
              {JSON.stringify(
                {
                  status: simOut.status,
                  selected_playbook: simOut.selected_playbook,
                  missing_params: simOut.missing_params,
                  match_reason: simOut.match_reason,
                  extracted_entities: simOut.extracted_entities,
                },
                null,
                2,
              )}
            </pre>
          )}
        </div>
      </div>
    </Sheet>
  );
}
