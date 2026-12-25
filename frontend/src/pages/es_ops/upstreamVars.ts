import type { Edge, Node } from '@xyflow/react';
import type { DagNodeType } from '@/api/types';
import { collectQueryOutputNames } from './QueryExtractEditor';

export interface UpstreamVarOption {
  expr: string;       // e.g. "vars.trace_id" or "nodes.q1.count"
  insertText: string; // e.g. "{{ vars.trace_id }}"
  group: string;      // e.g. "上游 · 查 ELK 网关日志" or "全局环境 / 入参"
  desc: string;       // short Chinese description
  kind: 'var' | 'node' | 'env';
}

/** Collect all upstream ancestor nodes via reverse BFS (nearest first). */
function getUpstreamNodes(
  targetNodeId: string,
  nodes: Node[],
  edges: Edge[],
  includeTarget = false,
): Node[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parentsMap = new Map<string, string[]>();
  for (const e of edges) {
    const arr = parentsMap.get(e.target) || [];
    arr.push(e.source);
    parentsMap.set(e.target, arr);
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  if (includeTarget && byId.has(targetNodeId)) {
    visited.add(targetNodeId);
    queue.push(targetNodeId);
  } else {
    for (const p of parentsMap.get(targetNodeId) || []) {
      if (!visited.has(p)) {
        visited.add(p);
        queue.push(p);
      }
    }
  }

  const result: Node[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const n = byId.get(id);
    if (n) result.push(n);
    for (const p of parentsMap.get(id) || []) {
      if (!visited.has(p)) {
        visited.add(p);
        queue.push(p);
      }
    }
  }
  return result;
}

export function collectUpstreamVariables(
  targetNodeId: string,
  nodes: Node[],
  edges: Edge[],
  includeTarget = false,
): UpstreamVarOption[] {
  const out: UpstreamVarOption[] = [];
  const seen = new Set<string>();
  const push = (item: UpstreamVarOption) => {
    if (seen.has(item.expr)) return;
    seen.add(item.expr);
    out.push(item);
  };

  const upstream = getUpstreamNodes(targetNodeId, nodes, edges, includeTarget);
  for (const n of upstream) {
    const nType = n.data.nodeType as DagNodeType;
    const label = String(n.data.label || n.id);
    const cfg = (n.data.config as Record<string, unknown>) || {};
    const group = `上游 · ${label} (${n.id})`;

    if (nType === 'intake') {
      for (const p of (Array.isArray(cfg.patterns) ? cfg.patterns : []) as Array<{ key?: string }>) {
        const k = String(p.key || '').trim();
        if (k) push({ expr: `vars.${k}`, insertText: `{{ vars.${k} }}`, group, desc: '正则提取实体', kind: 'var' });
      }
      for (const m of (Array.isArray(cfg.mappings) ? cfg.mappings : []) as Array<{ target?: string }>) {
        const k = String(m.target || '').trim();
        if (k) push({ expr: `vars.${k}`, insertText: `{{ vars.${k} }}`, group, desc: '字典映射目标字段', kind: 'var' });
      }
      for (const o of (Array.isArray(cfg.outputs) ? cfg.outputs : []) as Array<{ name?: string; description?: string }>) {
        const k = String(o.name || '').trim();
        if (k) push({ expr: `vars.${k}`, insertText: `{{ vars.${k} }}`, group, desc: o.description || '客诉输出变量', kind: 'var' });
      }
    } else if (nType === 'query') {
      for (const col of collectQueryOutputNames(cfg)) {
        push({ expr: `vars.${col}`, insertText: `{{ vars.${col} }}`, group, desc: 'SQL 自动导出列', kind: 'var' });
      }
      push({ expr: `nodes.${n.id}.count`, insertText: `{{ nodes.${n.id}.count }}`, group, desc: '命中日志条数', kind: 'node' });
      push({ expr: `nodes.${n.id}.first`, insertText: `{{ nodes.${n.id}.first }}`, group, desc: '首条命中文档', kind: 'node' });
    } else if (nType === 'transform') {
      const assigns = cfg.assignments && typeof cfg.assignments === 'object' ? (cfg.assignments as Record<string, unknown>) : {};
      for (const k of Object.keys(assigns)) {
        if (k.trim()) push({ expr: `vars.${k.trim()}`, insertText: `{{ vars.${k.trim()} }}`, group, desc: '管道变换变量', kind: 'var' });
      }
      if (Array.isArray(cfg.verify_rules) && cfg.verify_rules.length > 0) {
        push({ expr: `nodes.${n.id}.all_passed`, insertText: `{{ nodes.${n.id}.all_passed }}`, group, desc: '核验是否全部通过', kind: 'node' });
      }
    } else if (nType === 'llm') {
      const k = String(cfg.output_var || 'conclusion').trim();
      if (k) push({ expr: `vars.${k}`, insertText: `{{ vars.${k} }}`, group, desc: 'LLM 输出结论', kind: 'var' });
    }
  }

  // Always append built-in env & complaint inputs
  const envGroup = '全局时间窗与客诉入参';
  push({ expr: 'env.start_utc', insertText: '{{ env.start_utc }}', group: envGroup, desc: '起始时间 (UTC ISO)', kind: 'env' });
  push({ expr: 'env.end_utc', insertText: '{{ env.end_utc }}', group: envGroup, desc: '结束时间 (UTC ISO)', kind: 'env' });
  push({ expr: 'inputs.complaint_text', insertText: '{{ inputs.complaint_text }}', group: envGroup, desc: '原始客诉文本', kind: 'env' });
  push({ expr: 'inputs.phone', insertText: '{{ inputs.phone }}', group: envGroup, desc: '客诉入参手机号', kind: 'env' });
  return out;
}
