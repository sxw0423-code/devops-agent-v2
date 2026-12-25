import { useMemo, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { Field, Input } from '@/components/ui/primitives';
import type { ElastAlertRuleSummary } from './types';

export interface OwnershipEntry {
  team: string;
  system: string;
  module: string;
  indexPattern: string;
  dirPrefix: string;
  notifySample: string;
  count: number;
}

export interface OwnershipCatalog {
  teams: Array<{ value: string; count: number }>;
  systems: Array<{ value: string; team: string; dirPrefix: string; count: number }>;
  modules: Array<{ value: string; team: string; system: string; indexPattern: string; dirPrefix: string; notifySample: string; count: number }>;
  entries: OwnershipEntry[];
}

function buildOwnershipCatalog(rules: ElastAlertRuleSummary[]): OwnershipCatalog {
  const teamMap = new Map<string, number>();
  const sysMap = new Map<string, { team: string; dirPrefix: string; count: number }>();
  const modMap = new Map<string, { team: string; system: string; indexPattern: string; dirPrefix: string; notifySample: string; count: number }>();
  const comboMap = new Map<string, OwnershipEntry>();

  for (const r of rules) {
    const team = (r.team || '').trim();
    const system = (r.system || '').trim();
    const mod = (r.module || '').trim();
    const idx = (r.index_pattern || '').trim();
    const dir = r.normalized_path.includes('/') ? r.normalized_path.slice(0, r.normalized_path.lastIndexOf('/')) : '';
    const notifySample = (r.notify || []).join(',');

    if (team) teamMap.set(team, (teamMap.get(team) || 0) + 1);
    if (system) {
      const prev = sysMap.get(system);
      sysMap.set(system, { team: prev?.team || team, dirPrefix: prev?.dirPrefix || dir, count: (prev?.count || 0) + 1 });
    }
    const modKey = mod || idx;
    if (modKey) {
      const prev = modMap.get(modKey);
      modMap.set(modKey, {
        team: prev?.team || team,
        system: prev?.system || system,
        indexPattern: prev?.indexPattern || idx,
        dirPrefix: prev?.dirPrefix || dir,
        notifySample: prev?.notifySample || notifySample,
        count: (prev?.count || 0) + 1,
      });
    }
    if (team || system || modKey) {
      const ck = `${team}|${system}|${modKey}`;
      const prev = comboMap.get(ck);
      comboMap.set(ck, {
        team, system, module: modKey,
        indexPattern: prev?.indexPattern || idx,
        dirPrefix: prev?.dirPrefix || dir,
        notifySample: prev?.notifySample || notifySample,
        count: (prev?.count || 0) + 1,
      });
    }
  }

  return {
    teams: Array.from(teamMap.entries()).map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count),
    systems: Array.from(sysMap.entries()).map(([value, v]) => ({ value, ...v })).sort((a, b) => b.count - a.count),
    modules: Array.from(modMap.entries()).map(([value, v]) => ({ value, ...v })).sort((a, b) => b.count - a.count),
    entries: Array.from(comboMap.values()).sort((a, b) => b.count - a.count),
  };
}


export interface ComboOption {
  value: string;
  sub?: string;
  count?: number;
}

export function CatalogComboInput({
  value,
  onChange,
  onSelectOption,
  options,
  placeholder,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  onSelectOption?: (opt: ComboOption) => void;
  options: ComboOption[];
  placeholder?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    const list = q
      ? options.filter((o) => o.value.toLowerCase().includes(q) || (o.sub || '').toLowerCase().includes(q))
      : options;
    return list.slice(0, 12);
  }, [options, value]);

  const pick = (opt: ComboOption) => {
    onChange(opt.value);
    onSelectOption?.(opt);
    setOpen(false);
  };

  return (
    <div className="relative">
      <Input
        value={value}
        placeholder={placeholder}
        className={className}
        onFocus={() => { setOpen(true); setActiveIdx(0); }}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => { onChange(e.target.value); setOpen(true); setActiveIdx(0); }}
        onKeyDown={(e) => {
          if (!open || filtered.length === 0) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIdx((i) => (i + 1) % filtered.length); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length); }
          else if (e.key === 'Enter') { e.preventDefault(); pick(filtered[activeIdx] || filtered[0]); }
          else if (e.key === 'Escape') { setOpen(false); }
        }}
      />
      {open && filtered.length > 0 && (
        <div className="lg-overlay lg-lens-refract lg-prism lg-spring-pop absolute left-0 right-0 top-full z-50 mt-1 max-h-52 overflow-y-auto rounded-xl p-1">
          {filtered.map((opt, idx) => (
            <button
              key={`${opt.value}-${opt.sub || ''}`}
              type="button"
              onMouseDown={(e) => { e.preventDefault(); pick(opt); }}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                idx === activeIdx ? 'bg-[var(--brand-blue-soft)] text-[var(--brand-blue)]' : 'text-[var(--text)] hover:bg-slate-900/[0.055] dark:hover:bg-white/[0.08]'
              }`}
            >
              <div className="min-w-0">
                <div className="truncate font-medium">{opt.value}</div>
                {opt.sub && <div className="truncate text-[10px] text-[var(--text-subtle)]">{opt.sub}</div>}
              </div>
              {opt.count !== undefined && (
                <span className="shrink-0 rounded bg-white/45 px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-subtle)] dark:bg-white/[0.08]">
                  {opt.count}条
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}


export interface OwnershipLinkMeta {
  indexPattern?: string;
  dirPrefix?: string;
  notifySample?: string;
}

export function OwnershipCatalogEditor({
  rules,
  team,
  system,
  moduleName,
  onChange,
  onLinkMeta,
  compact,
}: {
  rules: ElastAlertRuleSummary[];
  team: string;
  system: string;
  moduleName: string;
  onChange: (next: { team: string; system: string; module: string }) => void;
  onLinkMeta?: (meta: OwnershipLinkMeta) => void;
  compact?: boolean;
}) {
  const catalog = useMemo(() => buildOwnershipCatalog(rules), [rules]);

  const teamOptions = useMemo<ComboOption[]>(
    () => catalog.teams.map((t) => ({ value: t.value, count: t.count })),
    [catalog.teams],
  );

  const systemOptions = useMemo<ComboOption[]>(() => {
    const tq = team.trim();
    const list = tq ? catalog.systems.filter((s) => !s.team || s.team === tq) : catalog.systems;
    const final = list.length > 0 ? list : catalog.systems;
    return final.map((s) => ({
      value: s.value,
      sub: [s.team, s.dirPrefix].filter(Boolean).join(' · '),
      count: s.count,
    }));
  }, [catalog.systems, team]);

  const moduleOptions = useMemo<ComboOption[]>(() => {
    const sq = system.trim();
    const tq = team.trim();
    let list = catalog.modules;
    if (sq) list = list.filter((m) => m.system === sq);
    else if (tq) list = list.filter((m) => m.team === tq);
    if (list.length === 0) list = catalog.modules;
    return list.map((m) => ({
      value: m.value,
      sub: [m.team, m.system, m.indexPattern && m.indexPattern !== m.value ? `索引:${m.indexPattern}` : ''].filter(Boolean).join(' / '),
      count: m.count,
    }));
  }, [catalog.modules, team, system]);

  const handleSystemChange = (nextSys: string) => {
    const hit = catalog.systems.find((s) => s.value === nextSys.trim());
    onChange({ team: hit?.team || team, system: nextSys, module: moduleName });
    if (hit?.dirPrefix) onLinkMeta?.({ dirPrefix: hit.dirPrefix });
  };

  const handleModuleChange = (nextMod: string) => {
    const q = nextMod.trim().toLowerCase();
    const hit = catalog.modules.find((m) => m.value.toLowerCase() === q || m.indexPattern.toLowerCase() === q);
    onChange({
      team: hit?.team || team,
      system: hit?.system || system,
      module: nextMod,
    });
    if (hit) {
      onLinkMeta?.({ indexPattern: hit.indexPattern, dirPrefix: hit.dirPrefix, notifySample: hit.notifySample });
    }
  };

  return (
    <div className="space-y-2">
      {!compact && (
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
          <Sparkles className="h-3 w-3 text-[var(--brand-teal)]" />
          <span>所属归属格式：<b>团队 / L2 系统 / 索引名</b>（输入关键字自动关联现网 {rules.length} 条台账并联动补全）</span>
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="团队 (team)">
          <CatalogComboInput
            value={team}
            options={teamOptions}
            placeholder="如 核心业务组 / 行业受理"
            onChange={(v) => onChange({ team: v, system, module: moduleName })}
          />
        </Field>
        <Field label="L2 系统 (system)">
          <CatalogComboInput
            value={system}
            options={systemOptions}
            placeholder="输入关联 L2 系统名"
            onChange={handleSystemChange}
          />
        </Field>
        <Field label="索引名 / 模块 (module)">
          <CatalogComboInput
            value={moduleName}
            options={moduleOptions}
            placeholder="输入索引名自动带出团队与 L2 系统"
            onChange={handleModuleChange}
          />
        </Field>
      </div>
    </div>
  );
}
