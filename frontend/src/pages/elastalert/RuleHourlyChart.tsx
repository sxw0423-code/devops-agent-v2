import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, Clock, RefreshCw, X } from 'lucide-react';
import { apiFetch } from '@/api/client';
import { Badge, Button } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import type { RuleHourlyStatsResponse } from './types';

interface Props {
  ruleId: string;
  selectedDate: string;
  daySummaryCount?: number;
  onClose?: () => void;
}

export function RuleHourlyChart({ ruleId, selectedDate, daySummaryCount, onClose }: Props) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const { data, isPending, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['elastalert-rule-hourly', ruleId, selectedDate],
    queryFn: () =>
      apiFetch<RuleHourlyStatsResponse>(
        `/api/v2/elastalert/rules/${encodeURIComponent(ruleId)}/stats/hourly?date=${encodeURIComponent(selectedDate)}`,
      ),
    enabled: Boolean(ruleId && selectedDate),
    staleTime: 60_000,
  });

  const displayTotal = data?.available ? data.total : (daySummaryCount ?? 0);
  const hours = data?.available && data.hours?.length ? data.hours : [];
  const maxCnt = Math.max(0, ...hours.map((h) => h.count));
  const yMax = maxCnt <= 4 ? 4 : Math.ceil(maxCnt / 4) * 4;
  const hovered = hoveredIdx !== null ? hours[hoveredIdx] : null;

  const unavailableReason = (() => {
    if (isError) return `接口查询异常：${(error as Error)?.message || '请稍后重试'}`;
    if (data?.reason === 'writeback_not_configured') return 'Gateway 未配置 writeback_index';
    if (data?.reason === 'gateway_hourly_not_supported') return '需升级生产 Gateway 至支持 /v2/stats/hourly 版本';
    if (data?.reason === 'gateway_auth_failed') return 'Gateway 鉴权失败，请检查 Token / 白名单配置';
    if (data?.reason?.startsWith('gateway_error_')) return data.detail || `Gateway 返回异常（${data.reason}）`;
    return data?.detail ? `Gateway 暂不可达（${data.detail}）` : 'Gateway 暂不可达';
  })();

  return (
    <div className="lg-card-dense flex flex-col space-y-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <BarChart3 className="h-4 w-4 text-[var(--brand-blue)]" />
          <span className="text-xs font-semibold text-[var(--text)]">日内触发时间分布柱状图</span>
          {selectedDate && <Badge tone="accent">{selectedDate}</Badge>}
          <Badge tone="neutral">当日共 {displayTotal} 次</Badge>
          {data?.available && data.peak_hour && (
            <Badge tone="danger">
              <Clock className="h-3 w-3" />峰值 {data.peak_hour}（{data.peak_count} 次）
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="outline" disabled={!selectedDate || isFetching} onClick={() => refetch()}>
            <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />刷新分布
          </Button>
          {onClose && (
            <Button size="icon" variant="ghost" aria-label="收起日内分布" title="收起日内分布" onClick={onClose}>
              <X className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {!selectedDate ? (
        <div className="rounded-lg border border-dashed border-[var(--border)] py-14 text-center text-xs text-[var(--text-subtle)]">
          请先点击上方近 7 日触发柱状图中的任意一天，查看当日 24 小时触发分布。
        </div>
      ) : isPending ? (
        <div className="lg-well flex h-56 items-center justify-center rounded-lg text-xs text-[var(--text-subtle)]">
          正在查询 {selectedDate} 日内触发时间分布…
        </div>
      ) : isError || !data?.available ? (
        <div className="lg-well flex h-56 flex-col items-center justify-center gap-1.5 rounded-lg border-dashed px-4 text-center text-xs text-[var(--text-muted)]">
          <span>暂无法获取当日小时级分布（{unavailableReason}）</span>
          {typeof daySummaryCount === 'number' && (
            <span className="text-[11px] text-[var(--text-subtle)]">本地日统计快照：{selectedDate} 触发 {daySummaryCount} 次</span>
          )}
        </div>
      ) : data.total === 0 ? (
        <div className="lg-well flex h-56 flex-col items-center justify-center gap-1 rounded-lg border-dashed text-xs text-[var(--text-subtle)]">
          <span>{selectedDate} 当日 00:00–23:59 无触发记录</span>
        </div>
      ) : (
        <>
          <div
            data-testid="rule-hourly-chart"
            className="relative h-56 w-full select-none"
            onMouseLeave={() => setHoveredIdx(null)}
          >
            {hovered && hoveredIdx !== null && (
              <div
                className="pointer-events-none absolute top-1 z-10 rounded-lg border border-[var(--border)] bg-[var(--surface)]/95 px-2.5 py-1.5 text-[11px] text-[var(--text)] shadow-md backdrop-blur-sm"
                style={{ left: hoveredIdx > 16 ? undefined : `${Math.min(72, 6 + (hoveredIdx / 24) * 86)}%`, right: hoveredIdx > 16 ? '12px' : undefined }}
              >
                <div className="font-mono font-semibold">{selectedDate} {hovered.label}</div>
                <div>触发次数：<b>{hovered.count}</b> · 成功送达：<b>{hovered.sent}</b></div>
              </div>
            )}
            <svg viewBox="0 0 600 220" className="h-full w-full" role="img" aria-label={`${selectedDate} 日内 24 小时触发分布`}>
              {[0, 1, 2, 3, 4].map((step) => {
                const y = 188 - (step / 4) * 164;
                const tick = Math.round((yMax * step) / 4);
                return (
                  <g key={step}>
                    <line x1={38} x2={588} y1={y} y2={y} stroke="var(--border)" strokeWidth={step === 0 ? 1.2 : 0.8} strokeDasharray={step === 0 ? undefined : '3 3'} />
                    <text x={32} y={y + 3.5} textAnchor="end" fontSize={10} fill="var(--text-subtle)">{tick}</text>
                  </g>
                );
              })}
              {hours.map((h, idx) => {
                const slotW = 550 / Math.max(1, hours.length);
                const barW = Math.min(16, slotW * 0.68);
                const cx = 38 + slotW * idx + slotW / 2;
                const barH = yMax > 0 ? (h.count / yMax) * 164 : 0;
                const y = 188 - barH;
                const isPeak = h.count > 0 && h.count === maxCnt;
                return (
                  <g key={h.label} onMouseEnter={() => setHoveredIdx(idx)} className="cursor-pointer">
                    <rect x={cx - slotW / 2} y={16} width={slotW} height={176} fill={hoveredIdx === idx ? 'var(--accent-soft)' : 'transparent'} opacity={0.45} rx={3} />
                    {barH > 0 && (
                      <rect x={cx - barW / 2} y={y} width={barW} height={Math.max(2, barH)} rx={3} fill={isPeak ? 'var(--brand-red)' : 'var(--brand-blue)'} />
                    )}
                    {idx % 2 === 0 && (
                      <text x={cx} y={206} textAnchor="middle" fontSize={10} fill="var(--text-subtle)">{h.label.slice(0, 2)}</text>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
          <div className="flex flex-wrap items-center justify-between text-[11px] text-[var(--text-subtle)]">
            <span>横轴：00:00–23:00（{data.timezone}） · 纵轴：每小时触发次数</span>
            <span>成功送达 {data.sent_total} 次</span>
          </div>
        </>
      )}
    </div>
  );
}
