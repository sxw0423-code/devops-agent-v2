import { GitCommitHorizontal, Plus, Trash2 } from 'lucide-react';
import { Badge, Button, Field, Input, NativeSelect } from '@/components/ui/primitives';
import type { UpstreamVarOption } from './upstreamVars';
import { VarInput } from './VarTemplateField';

export interface EdgeClause {
  left?: string;
  op?: string;
  right?: unknown;
}

export interface EdgeConditionSpec {
  all?: EdgeClause[];
  any?: EdgeClause[];
  else?: boolean;
  [key: string]: unknown;
}

export type EdgeSemanticTone = 'positive' | 'negative' | 'else' | 'custom' | 'none';

export function classifyEdgeCondition(cond?: EdgeConditionSpec | null): EdgeSemanticTone {
  if (!cond) return 'none';
  if (cond.else === true) return 'else';
  const list = [...(cond.all || []), ...(cond.any || [])];
  if (list.length === 0) return 'none';
  if (list.length === 1) {
    const first = list[0];
    const left = String(first.left || '');
    const op = String(first.op || '');
    const right = String(first.right ?? '').trim().toLowerCase();
    if (left.includes('.count') && (op === 'gt' || op === 'gte') && (right === '0' || right === '1')) return 'positive';
    if (left.includes('.count') && op === 'eq' && right === '0') return 'negative';
    if (left.includes('.all_passed') && op === 'eq' && right === 'true') return 'positive';
    if (left.includes('.all_passed') && op === 'eq' && right === 'false') return 'negative';
  }
  return 'custom';
}

export function summarizeEdgeCondition(cond?: EdgeConditionSpec | null): string {
  if (!cond) return '';
  if (cond.else === true) return '其余情况 (else)';
  const list = [...(cond.all || []), ...(cond.any || [])];
  if (list.length === 0) return '';
  if (list.length === 1) {
    const first = list[0];
    const left = String(first.left || '');
    const op = String(first.op || '');
    const right = String(first.right ?? '').trim().toLowerCase();
    if (left.includes('.count') && (op === 'gt' || op === 'gte') && right === '0') return '命中';
    if (left.includes('.count') && op === 'eq' && right === '0') return '未命中';
    if (left.includes('.all_passed') && op === 'eq' && right === 'true') return '核验通过';
    if (left.includes('.all_passed') && op === 'eq' && right === 'false') return '核验不通过';
  }
  const first = list[0];
  const rawLeft = (first.left || '').replace(/^\{\{\s*|\s*\}\}$/g, '').trim();
  const shortLeft = rawLeft.startsWith('vars.') ? rawLeft.slice(5) : (rawLeft.split('.').pop() || rawLeft);
  const opMap: Record<string, string> = { exists: '非空', not_exists: '为空', eq: '=', ne: '≠', contains: '含', gt: '>', gte: '≥', lt: '<', lte: '≤' };
  const opStr = opMap[first.op || 'exists'] || first.op || '';
  const rightStr = first.op === 'exists' || first.op === 'not_exists' ? '' : ` ${String(first.right ?? '')}`;
  const suffix = list.length > 1 ? ` +${list.length - 1}` : '';
  const full = `${shortLeft} ${opStr}${rightStr}${suffix}`.trim();
  return full.length > 22 ? `${full.slice(0, 21)}…` : full;
}

interface Props {
  edgeId: string;
  sourceId: string;
  sourceType?: string;
  sourceHasVerify?: boolean;
  sourceLabel: string;
  targetLabel: string;
  label: string;
  condition: EdgeConditionSpec | null;
  upstreamVars: UpstreamVarOption[];
  onChangeLabel: (label: string) => void;
  onChangeCondition: (cond: EdgeConditionSpec | null) => void;
  onDelete: () => void;
}

export function EdgeConditionInspector({
  sourceId, sourceType, sourceHasVerify, sourceLabel, targetLabel, label, condition, upstreamVars,
  onChangeLabel, onChangeCondition, onDelete,
}: Props) {
  const isElse = condition?.else === true;
  const allList = isElse ? [] : (condition?.all || []);
  const anyList = isElse ? [] : (condition?.any || []);
  const hasCond = !isElse && (allList.length > 0 || anyList.length > 0);
  const modeKey: 'all' | 'any' = anyList.length > 0 && allList.length === 0 ? 'any' : 'all';
  const strategyValue = isElse ? 'else' : hasCond ? modeKey : 'always';
  const clauses = modeKey === 'any' ? anyList : allList;

  const setClauses = (next: EdgeClause[], key: 'all' | 'any' = modeKey) => {
    if (next.length === 0) {
      onChangeCondition(null);
      return;
    }
    onChangeCondition(key === 'any' ? { all: [], any: next } : { all: next, any: [] });
  };

  const applyPreset = (cond: EdgeConditionSpec, presetLabel: string) => {
    onChangeCondition(cond);
    if (!label.trim()) onChangeLabel(presetLabel);
  };

  const tone = classifyEdgeCondition(condition);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5">
            <Badge tone="accent"><GitCommitHorizontal className="h-3 w-3" />连线流转判断</Badge>
            {tone === 'positive' && <Badge tone="success">正向命中/通过</Badge>}
            {tone === 'negative' && <Badge tone="danger">未命中/不通过</Badge>}
            {tone === 'else' && <Badge tone="warning">其余情况兜底</Badge>}
          </div>
          <div className="mt-1 text-xs font-medium text-[var(--text)]">
            {sourceLabel} → {targetLabel}
          </div>
        </div>
        <Button variant="ghost" size="icon" aria-label="删除连线" onClick={onDelete}>
          <Trash2 className="h-4 w-4 text-[var(--danger)]" />
        </Button>
      </div>

      <Field label="连线标签（可选）">
        <Input value={label} onChange={(e) => onChangeLabel(e.target.value)} placeholder="例如：命中 / 未命中 / 核验不一致" />
      </Field>

      <Field label="流转策略">
        <NativeSelect
          aria-label="流转策略"
          value={strategyValue}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'always') onChangeCondition(null);
            else if (v === 'else') applyPreset({ else: true }, '其余情况');
            else setClauses(clauses.length ? clauses : [{ left: '{{ vars.resp_code }}', op: 'eq', right: '96' }], v as 'all' | 'any');
          }}
        >
          <option value="always">无条件（上游完成即流转）</option>
          <option value="all">按条件流转：全部满足 (AND)</option>
          <option value="any">按条件流转：任意满足 (OR)</option>
          <option value="else">其余情况（其他条件边均不满足时兜底 else）</option>
        </NativeSelect>
      </Field>

      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[var(--text-subtle)]">一键判断预设</div>
        <div className="flex flex-wrap gap-1.5">
          {sourceType === 'query' && (
            <>
              <Button variant="outline" size="sm" onClick={() => applyPreset({ all: [{ left: `{{ nodes.${sourceId}.count }}`, op: 'gt', right: 0 }], any: [] }, '命中')}>
                命中日志 (count &gt; 0)
              </Button>
              <Button variant="outline" size="sm" onClick={() => applyPreset({ all: [{ left: `{{ nodes.${sourceId}.count }}`, op: 'eq', right: 0 }], any: [] }, '未命中')}>
                未命中日志 (count = 0)
              </Button>
            </>
          )}
          {sourceType === 'transform' && sourceHasVerify && (
            <>
              <Button variant="outline" size="sm" onClick={() => applyPreset({ all: [{ left: `{{ nodes.${sourceId}.all_passed }}`, op: 'eq', right: 'True' }], any: [] }, '核验通过')}>
                核验通过
              </Button>
              <Button variant="outline" size="sm" onClick={() => applyPreset({ all: [{ left: `{{ nodes.${sourceId}.all_passed }}`, op: 'eq', right: 'False' }], any: [] }, '核验不通过')}>
                核验不通过
              </Button>
            </>
          )}
          <Button variant="outline" size="sm" onClick={() => setClauses([...clauses, { left: '{{ vars.trace_id }}', op: 'exists', right: '' }])}>
            + 变量非空
          </Button>
          <Button variant="outline" size="sm" onClick={() => applyPreset({ else: true }, '其余情况')}>
            其余情况 (else)
          </Button>
        </div>
      </div>

      {hasCond && (
        <div className="lg-well space-y-2 rounded-xl p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text)]">流转条件列表 ({clauses.length})</span>
            <Button variant="outline" size="sm" onClick={() => setClauses([...clauses, { left: '{{ vars.resp_code }}', op: 'eq', right: '' }])}>
              <Plus className="h-3.5 w-3.5" />添加条件
            </Button>
          </div>
          {clauses.map((c, i) => {
            const needRight = c.op !== 'exists' && c.op !== 'not_exists';
            return (
              <div key={i} className="lg-card-dense grid grid-cols-12 items-center gap-1.5 rounded-lg p-2">
                <div className="col-span-5">
                  <VarInput
                    className="h-8 font-mono text-xs"
                    value={c.left || ''}
                    variables={upstreamVars}
                    placeholder="输入 {{ 选择上游变量"
                    onChange={(next) => setClauses(clauses.map((x, idx) => (idx === i ? { ...x, left: next } : x)))}
                  />
                </div>
                <NativeSelect
                  className={needRight ? 'col-span-3 h-8 text-xs' : 'col-span-6 h-8 text-xs'}
                  value={c.op || 'exists'}
                  onChange={(e) => setClauses(clauses.map((x, idx) => (idx === i ? { ...x, op: e.target.value } : x)))}
                >
                  <option value="exists">非空</option><option value="not_exists">为空</option>
                  <option value="eq">等于</option><option value="ne">不等</option><option value="contains">包含</option>
                  <option value="gt">大于</option><option value="gte">≥</option><option value="lt">小于</option><option value="lte">≤</option>
                </NativeSelect>
                {needRight && (
                  <div className="col-span-3">
                    <VarInput
                      className="h-8 font-mono text-xs"
                      value={String(c.right ?? '')}
                      variables={upstreamVars}
                      placeholder="值 / {{"
                      onChange={(next) => setClauses(clauses.map((x, idx) => (idx === i ? { ...x, right: next } : x)))}
                    />
                  </div>
                )}
                <Button variant="ghost" size="icon" className="col-span-1" aria-label="删除条件" onClick={() => setClauses(clauses.filter((_, idx) => idx !== i))}>
                  <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
