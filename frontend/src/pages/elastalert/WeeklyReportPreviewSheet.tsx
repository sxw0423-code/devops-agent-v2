import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { AlertCircle, Copy, FileText, Mail, RefreshCw, Settings, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Sheet } from '@/components/ui/primitives';
import { getBasePath } from '@/lib/basePath';
import { cn } from '@/lib/utils';
import type { WeeklyReportPreviewResponse } from './types';

interface Props {
  open: boolean;
  onClose: () => void;
  targetIds?: string[];
  topN?: number;
  subjectPrefix?: string;
  platformBaseUrl?: string;
  defaultIncludeAi?: boolean;
  onOpenSettings?: () => void;
}

export function WeeklyReportPreviewSheet({
  open,
  onClose,
  targetIds,
  topN,
  subjectPrefix,
  platformBaseUrl,
  defaultIncludeAi = true,
  onOpenSettings,
}: Props) {
  const [mode, setMode] = useState<'html' | 'text'>('html');
  const [syncBefore, setSyncBefore] = useState(false);
  const [withAi, setWithAi] = useState(defaultIncludeAi);
  const [preview, setPreview] = useState<WeeklyReportPreviewResponse | null>(null);

  const previewMut = useMutation({
    mutationFn: (opts?: { sync?: boolean; ai?: boolean }) => {
      const browserFallback =
        typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
          ? `${window.location.origin}${getBasePath()}`
          : undefined;
      return apiFetch<WeeklyReportPreviewResponse>('/api/v2/elastalert/weekly-report/preview', {
        method: 'POST',
        body: JSON.stringify({
          target_ids: targetIds && targetIds.length > 0 ? targetIds : undefined,
          top_n: topN,
          subject_prefix: subjectPrefix || undefined,
          platform_base_url: platformBaseUrl?.trim() ? platformBaseUrl.trim() : undefined,
          fallback_base_url: browserFallback,
          sync_before_send: opts?.sync ?? syncBefore,
          include_ai_summary: opts?.ai ?? withAi,
        }),
      });
    },
    onSuccess: (res) => setPreview(res),
    onError: (e: Error) => toast.error(e.message),
  });

  useEffect(() => {
    if (open) {
      setSyncBefore(false);
      setWithAi(defaultIncludeAi);
      previewMut.mutate({ sync: false, ai: defaultIncludeAi });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultIncludeAi]);

  const copyText = async () => {
    if (!preview?.text) return;
    try {
      await navigator.clipboard.writeText(preview.text);
      toast.success('已复制纯文本周报摘要');
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="ElastAlert 告警周报预览"
      description={
        preview
          ? `统计自然周：${preview.report.start_date} ~ ${preview.report.end_date} (${preview.report.period_key})`
          : '汇总上一完整自然周（周一至周日）告警发送趋势与高频规则分布'
      }
      widthClass="max-w-4xl"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--text-muted)]">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input type="checkbox" checked={syncBefore} onChange={(e) => setSyncBefore(e.target.checked)} />
              先同步最新统计
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={withAi}
                disabled={previewMut.isPending}
                onChange={(e) => {
                  const next = e.target.checked;
                  setWithAi(next);
                  previewMut.mutate({ sync: syncBefore, ai: next });
                }}
              />
              <Sparkles className="h-3 w-3 text-[var(--accent)]" />附带 AI 点评
            </label>
          </div>
          <div className="flex items-center gap-2">
            {onOpenSettings && (
              <Button variant="ghost" size="sm" onClick={() => { onClose(); onOpenSettings(); }}>
                <Settings className="h-3.5 w-3.5" />定时发送配置
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={!preview} onClick={copyText}>
              <Copy className="h-3.5 w-3.5" />复制文本
            </Button>
            <Button variant="outline" size="sm" disabled={previewMut.isPending} onClick={() => previewMut.mutate({})}>
              <RefreshCw className={cn('h-3.5 w-3.5', previewMut.isPending && 'animate-spin')} />重新生成
            </Button>
            <Button size="sm" onClick={onClose}>关闭</Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        {preview && (
          <div className="lg-well flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs">
            <div className="min-w-0 flex-1 truncate font-medium text-[var(--text)]">
              <span className="mr-1.5 text-[var(--text-subtle)]">邮件主题：</span>
              {preview.subject}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Badge tone="accent">发送 {Number(preview.report.total_sent ?? 0).toLocaleString('en-US')}</Badge>
              {preview.report.ai_summary ? (
                <Badge tone="success">
                  <Sparkles className="mr-1 inline h-3 w-3" />含 AI 点评
                </Badge>
              ) : null}
              <SlidingSegmented
                size="xs"
                value={mode}
                onChange={setMode}
                options={[
                  { id: 'html', label: <><Mail className="h-3 w-3" />HTML 邮件</> },
                  { id: 'text', label: <><FileText className="h-3 w-3" />纯文本</> },
                ]}
              />
            </div>
          </div>
        )}

        {!previewMut.isPending && withAi && preview && !preview.report.ai_summary && preview.report.ai_summary_note && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>AI 点评未生成：{preview.report.ai_summary_note}</span>
          </div>
        )}

        {previewMut.isPending && !preview ? (
          <div className="lg-well flex h-[520px] items-center justify-center rounded-xl text-xs text-[var(--text-muted)]">
            {withAi ? '正在聚合上周统计并生成 AI 点评…' : '正在聚合上周 ElastAlert 告警统计数据…'}
          </div>
        ) : preview ? (
          <div className="relative">
            {previewMut.isPending && (
              <div className="absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-slate-950/15 backdrop-blur-[2px]">
                <div className="lg-pill lg-lens-refract inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-medium text-[var(--text)]">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  {withAi ? '正在生成 AI 点评并刷新预览…' : '正在刷新周报预览…'}
                </div>
              </div>
            )}
            {mode === 'html' ? (
              <iframe
                title="ElastAlert 周报邮件预览"
                sandbox="allow-popups allow-popups-to-escape-sandbox"
                srcDoc={preview.html}
                className="h-[540px] w-full rounded-xl border border-[var(--border)]/70 bg-[#ffffff]"
              />
            ) : (
              <pre className="lg-well h-[540px] overflow-auto whitespace-pre-wrap rounded-xl p-4 font-mono text-xs leading-relaxed text-[var(--text)]">
                {preview.text}
              </pre>
            )}
          </div>
        ) : (
          <div className="lg-well flex h-48 items-center justify-center rounded-xl text-xs text-[var(--text-muted)]">
            点击下方「重新生成」加载周报预览。
          </div>
        )}
      </div>
    </Sheet>
  );
}
