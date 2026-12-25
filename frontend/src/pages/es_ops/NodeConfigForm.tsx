import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '@/api/client';
import type { DagNodeType } from '@/api/types';
import { Badge, Button, Field, Input, NativeSelect, Textarea } from '@/components/ui/primitives';
import { InlineMappingEditor, type IntakeMappingSpec } from './InlineMappingEditor';
import { QueryExtractEditor } from './QueryExtractEditor';
import type { UpstreamVarOption } from './upstreamVars';
import { VarInput, VarTextarea } from './VarTemplateField';

interface DatasourceLite {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
}

interface NodeRefLite {
  id: string;
  label: string;
  nodeType: DagNodeType;
}

interface Props {
  nodeId: string;
  nodeType: DagNodeType;
  config: Record<string, unknown>;
  allNodes: NodeRefLite[];
  upstreamVars: UpstreamVarOption[];
  onChange: (next: Record<string, unknown>) => void;
}

export function NodeConfigForm({ nodeId, nodeType, config, allNodes, upstreamVars, onChange }: Props) {
  const { data: datasources = [] } = useQuery({
    queryKey: ['settings-datasources-lite'],
    queryFn: () => apiFetch<DatasourceLite[]>('/api/v2/settings/datasources'),
    staleTime: 30_000,
  });

  const patch = (partial: Record<string, unknown>) => onChange({ ...config, ...partial });

  if (nodeType === 'intake') {
    const mappings = (Array.isArray(config.mappings) ? config.mappings : []) as IntakeMappingSpec[];
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="默认回溯小时数">
            <Input type="number" min={1} max={720} value={String(config.default_hours ?? 24)} onChange={(e) => patch({ default_hours: Number(e.target.value) || 24 })} />
          </Field>
        </div>
        <Field label="实体抽取补充提示词">
          <Textarea rows={3} value={String(config.extra_hint || '')} onChange={(e) => patch({ extra_hint: e.target.value })} placeholder="例如：优先提取 11 位手机号、卡号后四位和活动名称" />
        </Field>
        <InlineMappingEditor mappings={mappings} onChange={(next) => patch({ mappings: next })} />
      </div>
    );
  }

  if (nodeType === 'query') {
    const dsId = String(config.datasource || '');
    const enabledDs = datasources.filter((d) => d.enabled && (d.kind === 'elasticsearch' || d.kind === 'mysql'));
    const selectedDs = enabledDs.find((d) => d.id === dsId);
    const hasCurrentInList = Boolean(selectedDs);
    const sqlText = String(config.sql || '');
    const trimmed = sqlText.trim();
    const detectedDialect =
      selectedDs?.kind === 'mysql'
        ? 'MySQL'
        : trimmed.startsWith('{') || /^(GET|POST)\s+/i.test(trimmed)
          ? 'ES DSL'
          : 'ES SQL';
    return (
      <div className="space-y-4">
        <Field label="数据源">
          {enabledDs.length > 0 ? (
            <NativeSelect aria-label="选择数据源" value={dsId} onChange={(e) => patch({ datasource: e.target.value })}>
              <option value="">请选择数据源…</option>
              {dsId && !hasCurrentInList && <option value={dsId}>{dsId}（自定义/导入）</option>}
              {enabledDs.map((d) => <option key={d.id} value={d.id}>[{d.kind}] {d.name}</option>)}
            </NativeSelect>
          ) : (
            <Input value={dsId} onChange={(e) => patch({ datasource: e.target.value })} placeholder="例如 es_prod" />
          )}
        </Field>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-[var(--text)]">只读 SQL / DSL 查询语句</label>
            <Badge tone="accent" className="font-mono text-[10px]">{detectedDialect}</Badge>
          </div>
          <VarTextarea
            rows={7}
            className="font-mono text-xs leading-relaxed"
            value={sqlText}
            variables={upstreamVars}
            onChange={(next) => patch({ sql: next })}
            placeholder={'SELECT trace_id, err_code, message FROM "gw-logs-*" WHERE "@timestamp" >= \'{{ env.start_utc }}\' LIMIT 50\n或直接贴 Kibana DSL：POST /gw-logs-*/_search\\n{ "query": { ... } }'}
          />
        </div>

        <QueryExtractEditor config={config} onChange={onChange} />
      </div>
    );
  }

  if (nodeType === 'transform') {
    const rawAssign = (config.assignments && typeof config.assignments === 'object' ? config.assignments : {}) as Record<string, string>;
    const assignList = Object.entries(rawAssign);
    const verifyRules = (Array.isArray(config.verify_rules) ? config.verify_rules : []) as Array<{ label?: string; left?: string; op?: string; right?: string }>;
    const setAssignList = (entries: Array<[string, string]>) => {
      const obj: Record<string, string> = {};
      for (const [k, v] of entries) if (k.trim()) obj[k.trim()] = v;
      patch({ assignments: obj });
    };
    return (
      <div className="space-y-4">
        <div className="lg-well space-y-2 rounded-xl p-3">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-xs font-semibold text-[var(--text)]">变量加工 / 管道变换 ({assignList.length})</span>
            <div className="flex gap-1">
              <Button variant="outline" size="sm" onClick={() => setAssignList([...assignList, ['phone_sm3', '{{ inputs.phone | sm3 }}']])}>+ SM3</Button>
              <Button variant="outline" size="sm" onClick={() => setAssignList([...assignList, ['decoded', '{{ vars.payload | base64_decode }}']])}>+ Base64</Button>
              <Button variant="outline" size="sm" onClick={() => setAssignList([...assignList, [`var_${assignList.length + 1}`, '{{ vars.x }}']])}><Plus className="h-3.5 w-3.5" />自定义</Button>
            </div>
          </div>
          {assignList.map(([k, v], i) => (
            <div key={i} className="grid grid-cols-12 items-center gap-2">
              <Input className="col-span-4 h-8 font-mono text-xs" value={k} placeholder="输出变量名" onChange={(e) => setAssignList(assignList.map((pair, idx) => (idx === i ? [e.target.value, pair[1]] : pair)))} />
              <div className="col-span-7">
                <VarInput className="h-8 font-mono text-xs" value={String(v)} variables={upstreamVars} placeholder="输入 {{ 选择上游变量" onChange={(next) => setAssignList(assignList.map((pair, idx) => (idx === i ? [pair[0], next] : pair)))} />
              </div>
              <Button variant="ghost" size="icon" className="col-span-1" aria-label="删除变量" onClick={() => setAssignList(assignList.filter((_, idx) => idx !== i))}><Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" /></Button>
            </div>
          ))}
        </div>

        <div className="lg-well space-y-2 rounded-xl p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text)]">字段一致性核验 ({verifyRules.length})</span>
            <Button variant="outline" size="sm" onClick={() => patch({ verify_rules: [...verifyRules, { label: '一致性校验', left: '{{ ', op: 'eq', right: '' }] })}>
              <Plus className="h-3.5 w-3.5" />添加核验
            </Button>
          </div>
          {verifyRules.map((vr, i) => (
            <div key={i} className="lg-card-dense space-y-1.5 rounded-lg p-2">
              <div className="flex items-center gap-2">
                <Input className="h-8 text-xs" value={vr.label || ''} placeholder="核验项说明，如：手机号一致" onChange={(e) => patch({ verify_rules: verifyRules.map((x, idx) => (idx === i ? { ...x, label: e.target.value } : x)) })} />
                <Button variant="ghost" size="icon" aria-label="删除核验" onClick={() => patch({ verify_rules: verifyRules.filter((_, idx) => idx !== i) })}><Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" /></Button>
              </div>
              <div className="grid grid-cols-12 gap-1.5">
                <div className="col-span-5">
                  <VarInput className="h-8 font-mono text-xs" value={vr.left || ''} variables={upstreamVars} placeholder="输入 {{ 选择变量" onChange={(next) => patch({ verify_rules: verifyRules.map((x, idx) => (idx === i ? { ...x, left: next } : x)) })} />
                </div>
                <NativeSelect className="col-span-3 h-8 text-xs" value={vr.op || 'eq'} onChange={(e) => patch({ verify_rules: verifyRules.map((x, idx) => (idx === i ? { ...x, op: e.target.value } : x)) })}>
                  <option value="eq">等于</option><option value="ne">不等于</option><option value="contains">包含</option><option value="exists">存在</option><option value="not_exists">不存在</option>
                </NativeSelect>
                <div className="col-span-4">
                  <VarInput className="h-8 font-mono text-xs" value={String(vr.right ?? '')} variables={upstreamVars} placeholder="期望值 / {{" onChange={(next) => patch({ verify_rules: verifyRules.map((x, idx) => (idx === i ? { ...x, right: next } : x)) })} />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (nodeType === 'branch') {
    const useAny = Array.isArray(config.any) && (config.any as unknown[]).length > 0 && !(Array.isArray(config.all) && (config.all as unknown[]).length > 0);
    const modeKey = useAny ? 'any' : 'all';
    const clauses = (Array.isArray(config[modeKey]) ? config[modeKey] : []) as Array<{ left?: string; op?: string; right?: unknown }>;
    const setClauses = (next: Array<{ left?: string; op?: string; right?: unknown }>, key = modeKey) => {
      onChange({ ...config, all: key === 'all' ? next : [], any: key === 'any' ? next : [] });
    };
    const queryNodes = allNodes.filter((n) => n.nodeType === 'query' && n.id !== nodeId);

    return (
      <div className="space-y-4">
        <Field label="多条件组合方式">
          <NativeSelect value={modeKey} onChange={(e) => setClauses(clauses, e.target.value as 'all' | 'any')}>
            <option value="all">全部条件同时满足 (AND)</option>
            <option value="any">任意一条满足即可 (OR)</option>
          </NativeSelect>
        </Field>

        {queryNodes.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-subtle)]">快捷添加「上游 ES 节点命中判断」</div>
            <div className="flex flex-wrap gap-1.5">
              {queryNodes.map((qn) => (
                <Button
                  key={qn.id} variant="outline" size="sm"
                  onClick={() => setClauses([...clauses, { left: `{{ nodes.${qn.id}.count }}`, op: 'gt', right: 0 }])}
                >
                  + 「{qn.label}」有命中日志
                </Button>
              ))}
            </div>
          </div>
        )}

        <div className="lg-well space-y-2 rounded-xl p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text)]">分叉条件列表 ({clauses.length})</span>
            <Button variant="outline" size="sm" onClick={() => setClauses([...clauses, { left: '{{ vars.trace_id }}', op: 'exists', right: '' }])}>
              <Plus className="h-3.5 w-3.5" />添加条件
            </Button>
          </div>
          {clauses.map((c, i) => {
            const needRight = c.op !== 'exists' && c.op !== 'not_exists';
            return (
              <div key={i} className="lg-card-dense grid grid-cols-12 items-center gap-1.5 rounded-lg p-2">
                <Input className="col-span-5 h-8 font-mono text-xs" value={c.left || ''} placeholder="{{ vars.xxx }} 或 {{ nodes.q1.count }}" onChange={(e) => setClauses(clauses.map((x, idx) => (idx === i ? { ...x, left: e.target.value } : x)))} />
                <NativeSelect className={needRight ? 'col-span-3 h-8 text-xs' : 'col-span-6 h-8 text-xs'} value={c.op || 'exists'} onChange={(e) => setClauses(clauses.map((x, idx) => (idx === i ? { ...x, op: e.target.value } : x)))}>
                  <option value="exists">存在/非空</option><option value="not_exists">不存在/为空</option>
                  <option value="eq">等于</option><option value="ne">不等于</option><option value="contains">包含</option>
                  <option value="gt">大于 (&gt;)</option><option value="gte">大于等于 (≥)</option><option value="lt">小于 (&lt;)</option><option value="lte">小于等于 (≤)</option>
                </NativeSelect>
                {needRight && (
                  <Input className="col-span-3 h-8 font-mono text-xs" value={String(c.right ?? '')} placeholder="比较值" onChange={(e) => setClauses(clauses.map((x, idx) => (idx === i ? { ...x, right: e.target.value } : x)))} />
                )}
                <Button variant="ghost" size="icon" className="col-span-1" aria-label="删除条件" onClick={() => setClauses(clauses.filter((_, idx) => idx !== i))}><Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" /></Button>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (nodeType === 'for_each') {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="待遍历列表表达式" required className="sm:col-span-2">
          <Input className="font-mono text-xs" value={String(config.items_expr || '')} onChange={(e) => patch({ items_expr: e.target.value })} placeholder="{{ vars.items }}" />
        </Field>
        <Field label="单项变量名">
          <Input className="font-mono text-xs" value={String(config.item_var || 'item')} onChange={(e) => patch({ item_var: e.target.value })} />
        </Field>
        <Field label="最大遍历条数上限">
          <Input type="number" min={1} max={50} value={String(config.max_items ?? 10)} onChange={(e) => patch({ max_items: Number(e.target.value) || 10 })} />
        </Field>
      </div>
    );
  }

  // llm / conclusion node
  const outputMode = String(config.output_mode || 'llm') === 'template' ? 'template' : 'llm';
  return (
    <div className="space-y-4">
      <Field label="结论输出模式">
        <NativeSelect
          value={outputMode}
          onChange={(e) => patch({ output_mode: e.target.value })}
        >
          <option value="template">模板直出</option>
          <option value="llm">大模型提炼</option>
        </NativeSelect>
      </Field>

      {outputMode === 'template' ? (
        <Field label="结论模板内容">
          <VarTextarea
            rows={4}
            className="font-mono text-xs"
            value={String(config.user_prompt || '')}
            variables={upstreamVars}
            onChange={(next) => patch({ user_prompt: next })}
            placeholder="例如：经查，支付人（{{ vars.invoice_nm }}）、领券人（{{ vars.sender_nm }}）、收货人（{{ vars.receiver_nm }}）姓名一致。"
          />
        </Field>
      ) : (
        <>
          <Field label="模型档位">
            <NativeSelect value={String(config.profile || 'fast')} onChange={(e) => patch({ profile: e.target.value })}>
              <option value="fast">Fast</option>
              <option value="reasoning">Reasoning</option>
            </NativeSelect>
          </Field>
          <Field label="结论提示词模板">
            <VarTextarea
              rows={5}
              className="font-mono text-xs"
              value={String(config.user_prompt || '')}
              variables={upstreamVars}
              onChange={(next) => patch({ user_prompt: next })}
              placeholder="请比对 {{ vars.buyerName }} 与客诉中的消费者姓名，仅用一句话直接输出比对结论。"
            />
          </Field>
          <Field label="系统角色提示词（可选）">
            <VarTextarea
              rows={3}
              value={String(config.system_prompt || '')}
              variables={upstreamVars}
              onChange={(next) => patch({ system_prompt: next })}
              placeholder="留空使用默认结论约束"
            />
          </Field>
        </>
      )}
    </div>
  );
}
