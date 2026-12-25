import { ChevronDown, ChevronRight, Copy } from 'lucide-react';
import { toast } from 'sonner';
import type { DagNodeType } from '@/api/types';
import { cn } from '@/lib/utils';

export interface NodeRunOverlay {
  status: 'completed' | 'skipped' | 'failed';
  latency_ms: number;
  hit_count: number;
  query_echo?: string;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  branch_taken?: string | null;
  error?: string | null;
}

function formatPayload(data: Record<string, unknown> | undefined, emptyText: string): string {
  if (!data || Object.keys(data).length === 0) return emptyText;
  return JSON.stringify(data, null, 2);
}

export function NodeIoOverlay({
  nodeType,
  overlay,
  expanded,
  onToggle,
}: {
  nodeType: DagNodeType;
  overlay: NodeRunOverlay;
  expanded: boolean;
  onToggle: () => void;
}) {
  const effectiveInputs =
    overlay.inputs && Object.keys(overlay.inputs).length > 0
      ? overlay.inputs
      : overlay.query_echo
        ? { query: overlay.query_echo }
        : undefined;
  const inputText = formatPayload(effectiveInputs, '（无显式入参）');
  const outputText = formatPayload(overlay.outputs, overlay.status === 'failed' ? '（执行失败，无输出）' : '（无输出）');

  const summaryLabel =
    overlay.status === 'skipped'
      ? '未命中流转 · 已跳过'
      : overlay.status === 'failed'
        ? `执行失败 · ${expanded ? '收起' : '展开'}输入/错误`
        : nodeType === 'query' || overlay.hit_count > 0
          ? `命中 ${overlay.hit_count} 条 · ${expanded ? '收起' : '展开'}输入/输出`
          : `${expanded ? '收起' : '展开'}输入 / 输出`;

  return (
    <div className="nodrag nopan mt-2" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={onToggle}
        className={cn(
          'lg-press flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-2 py-1 text-[10.5px] font-medium transition-colors',
          overlay.status === 'failed'
            ? 'border-[var(--danger)]/35 bg-[var(--danger-soft)] text-[var(--danger)]'
            : 'lg-pill text-[var(--text-muted)] hover:border-[var(--accent)]/45 hover:text-[var(--text)]',
        )}
      >
        <span className={cn('truncate', overlay.status === 'completed' && (nodeType === 'query' || overlay.hit_count > 0) && 'text-[var(--accent)]')}>
          {summaryLabel}
        </span>
        {expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
      </button>

      {expanded && (
        <div className="nowheel mt-2 space-y-2 border-t border-[var(--border)]/60 pt-2 text-[11px] select-text cursor-auto">
          {overlay.error && (
            <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-2 py-1.5 font-mono text-[10.5px] text-[var(--danger)] break-words">
              {overlay.error}
            </div>
          )}
          {overlay.status === 'skipped' ? (
            <div className="lg-well rounded-lg px-2.5 py-2 text-[10.5px] text-[var(--text-subtle)]">上游连线条件未命中，本节点未执行。</div>
          ) : (
            <IoSections inputText={inputText} outputText={outputText} branchTaken={overlay.branch_taken} />
          )}
        </div>
      )}
    </div>
  );
}

function IoSections({
  inputText,
  outputText,
  branchTaken,
}: {
  inputText: string;
  outputText: string;
  branchTaken?: string | null;
}) {
  const copyText = (label: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    toast.success(`已复制节点${label}`);
  };

  return (
    <>
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-semibold tracking-wide text-[var(--text-subtle)]">输入 (Input)</span>
          <button
            type="button"
            aria-label="复制节点输入"
            onClick={() => copyText('输入', inputText)}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[9.5px] text-[var(--text-subtle)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)]"
          >
            <Copy className="h-2.5 w-2.5" />复制
          </button>
        </div>
        <pre className="lg-well max-h-36 overflow-auto rounded-lg p-2 font-mono text-[10px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-all">
          {inputText}
        </pre>
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] font-semibold tracking-wide text-[var(--brand-teal)]">输出 (Output)</span>
            {branchTaken && (
              <span className="rounded bg-[var(--brand-teal-soft)] px-1.5 py-0.2 font-mono text-[9.5px] text-[var(--brand-teal)]">
                {branchTaken}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="复制节点输出"
            onClick={() => copyText('输出', outputText)}
            className="lg-press inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[9.5px] text-[var(--text-subtle)] hover:bg-slate-900/[0.055] hover:text-[var(--text)] dark:hover:bg-white/[0.08]"
          >
            <Copy className="h-2.5 w-2.5" />复制
          </button>
        </div>
        <pre className="lg-well max-h-44 overflow-auto rounded-lg p-2 font-mono text-[10px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-all">
          {outputText}
        </pre>
      </div>
    </>
  );
}
