import { useState } from 'react';
import { Brain, CheckCircle2, ChevronDown, ChevronRight, Loader2, Wrench, XCircle } from 'lucide-react';
import type { ToolEventItem } from '@/api/types';

export function ExecutionTrace({
  thoughts,
  tools,
  activeTool,
  planLabel,
  streaming,
}: {
  thoughts: string;
  tools: ToolEventItem[];
  activeTool?: string | null;
  planLabel?: string;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (!thoughts && tools.length === 0 && !activeTool && !planLabel) return null;

  const summaryParts: string[] = [];
  if (planLabel) summaryParts.push(planLabel);
  if (thoughts) summaryParts.push('推理摘要');
  if (tools.length > 0) summaryParts.push(`${tools.length} 次工具调用`);
  if (activeTool) summaryParts.push(`正在执行 ${activeTool}…`);

  return (
    <div className="lg-card mb-2.5 rounded-xl text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-[var(--text-muted)] hover:text-[var(--text)]"
      >
        <span className="flex items-center gap-2">
          {streaming ? <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" /> : <Wrench className="h-3.5 w-3.5 text-[var(--accent)]" />}
          <span className="font-medium">{summaryParts.join(' · ') || '执行轨迹'}</span>
        </span>
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
      </button>

      {open && (
        <div className="space-y-2 border-t border-[var(--border)]/70 px-3 py-2.5">
          {thoughts && (
            <div className="lg-well rounded-lg p-2.5">
              <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
                <Brain className="h-3 w-3" />思考过程
              </div>
              <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-muted)]">{thoughts}</p>
            </div>
          )}
          {tools.map((t) => (
            <div key={t.call_id} className="rounded-lg border border-slate-900/10 bg-slate-900/[0.035] p-2.5 dark:border-white/10 dark:bg-white/[0.04]">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-mono font-medium text-[var(--text)]">
                  {t.status === 'running' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  ) : t.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 text-[var(--danger)]" />
                  )}
                  {t.name}
                </span>
                {t.status !== 'running' && (
                  <span className="font-mono text-[11px] text-[var(--text-subtle)]">{t.latency_ms}ms</span>
                )}
              </div>
              <div className="mt-1 text-[var(--text-muted)]">{t.summary}</div>
              {Object.keys(t.arguments || {}).length > 0 && (
                <pre className="lg-well mt-1.5 max-h-32 overflow-auto rounded px-2 py-1 font-mono text-[11px] text-[var(--text-muted)]">
                  {JSON.stringify(t.arguments, null, 2)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
