import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Cpu, Database, GitBranch, HardDrive, Server, XCircle } from 'lucide-react';
import { apiFetch } from '@/api/client';
import { Badge, Card } from '@/components/ui/primitives';

interface HealthResp {
  database: { ok: boolean; dialect: string; latency_ms?: number };
  redis: { ok: boolean; mode: string; latency_ms?: number; detail?: string };
  llm: {
    fast: { model: string; base_url: string; has_api_key: boolean };
    reasoning: { model: string; base_url: string; has_api_key: boolean };
  };
  counts: { datasources: number; hosts: number; playbooks: number; pending_approvals: number };
}

export function SettingsHealthPage() {
  const { data } = useQuery({
    queryKey: ['settings-health'],
    queryFn: () => apiFetch<HealthResp>('/api/v2/settings/health'),
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">系统健康总览</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            实时监控数据库、Redis 协同总线及基础运行组件健康状态。
          </p>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Card className="p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2 text-xs font-semibold text-[var(--text)]">
              <HardDrive className="h-4 w-4 text-[var(--accent)]" />持久化数据库
            </span>
            {data?.database.ok ? <Badge tone="success"><CheckCircle2 className="h-3 w-3" />正常</Badge> : <Badge tone="danger"><XCircle className="h-3 w-3" />异常</Badge>}
          </div>
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>引擎：<span className="font-mono uppercase">{data?.database.dialect || '…'}</span></span>
            {data?.database.latency_ms !== undefined && <span className="font-mono">{data.database.latency_ms}ms</span>}
          </div>
        </Card>

        <Card className="p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2 text-xs font-semibold text-[var(--text)]">
              <Cpu className="h-4 w-4 text-[var(--accent)]" />Redis 协同总线
            </span>
            {data?.redis.ok ? <Badge tone="success"><CheckCircle2 className="h-3 w-3" />正常</Badge> : <Badge tone="danger"><XCircle className="h-3 w-3" />异常</Badge>}
          </div>
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>模式：<span className="font-mono">{data?.redis.mode || '…'}</span></span>
            <span className="font-mono">
              {data?.redis.latency_ms !== undefined
                ? `${data.redis.latency_ms}ms`
                : data?.redis.mode === 'memory'
                  ? '本地内存模式'
                  : '连接失败'}
            </span>
          </div>
          {data?.redis && !data.redis.ok && data.redis.detail && (
            <div className="lg-well rounded-lg border border-[var(--danger)]/25 bg-[var(--danger-soft)]/35 px-2.5 py-1.5 font-mono text-[11px] text-[var(--danger)] break-all">
              {data.redis.detail}
            </div>
          )}
        </Card>
      </div>

      <Card className="p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-[var(--text)]">模型配置（快速 / 深度推理）</h3>
          <Link to="/settings/models" className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline">
            配置与测试 <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {(['fast', 'reasoning'] as const).map((slot) => (
            <div key={slot} className="lg-card-dense rounded-xl p-3 text-xs space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-semibold uppercase text-[var(--text)]">{slot === 'fast' ? 'Fast（快速路由/探针）' : 'Reasoning（深度取证/编排）'}</span>
                <Badge tone={data?.llm[slot].has_api_key ? 'success' : 'neutral'}>{data?.llm[slot].has_api_key ? '已配 Key' : '无 Key'}</Badge>
              </div>
              <div className="font-mono text-[var(--accent)]">{data?.llm[slot].model || '—'}</div>
              <div className="truncate font-mono text-[11px] text-[var(--text-subtle)]">{data?.llm[slot].base_url || '—'}</div>
            </div>
          ))}
        </div>
      </Card>

      <div className="grid gap-4 sm:grid-cols-3">
        <StatLink to="/settings/datasources" icon={Database} label="统一数据源（ES / MySQL）" count={data?.counts.datasources ?? 0} />
        <StatLink to="/settings/hosts" icon={Server} label="受控 SSH 主机" count={data?.counts.hosts ?? 0} />
        <StatLink to="/es-ops" icon={GitBranch} label="ES 排查 DAG 剧本" count={data?.counts.playbooks ?? 0} />
      </div>
    </div>
  );
}

function StatLink({ to, icon: Icon, label, count }: { to: string; icon: typeof Database; label: string; count: number }) {
  return (
    <Link to={to} className="group block">
      <Card className="lg-hover-lift lg-press p-4 hover:border-[var(--accent)]/40 hover:shadow-[0_10px_28px_-12px_rgba(0,68,124,0.18)]">
        <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
          <Icon className="h-4 w-4 text-[var(--accent)]" />
          <ArrowRight className="h-3.5 w-3.5 opacity-0 transition group-hover:opacity-100" />
        </div>
        <div className="mt-2 text-2xl font-bold tabular-nums tracking-tight text-[var(--text)]">{count}</div>
        <div className="mt-0.5 text-xs text-[var(--text-muted)]">{label}</div>
      </Card>
    </Link>
  );
}
