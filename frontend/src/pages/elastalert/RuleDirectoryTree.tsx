import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, Plus, RefreshCw, Search } from 'lucide-react';
import { Badge, Button, Input } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { MultiSelectFilter } from './MultiSelectFilter';
import type { ElastAlertRuleSummary, ElastAlertTargetItem } from './types';

interface TreeFolder {
  name: string;
  fullPath: string;
  folders: Map<string, TreeFolder>;
  rules: ElastAlertRuleSummary[];
}

function buildTree(rules: ElastAlertRuleSummary[]): TreeFolder {
  const root: TreeFolder = { name: '', fullPath: '', folders: new Map(), rules: [] };
  for (const r of rules) {
    const parts = r.normalized_path.split('/').filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const path = cur.fullPath ? `${cur.fullPath}/${seg}` : seg;
      let next = cur.folders.get(seg);
      if (!next) {
        next = { name: seg, fullPath: path, folders: new Map(), rules: [] };
        cur.folders.set(seg, next);
      }
      cur = next;
    }
    cur.rules.push(r);
  }
  return root;
}

interface Props {
  targets: ElastAlertTargetItem[];
  targetIds: string[];
  onTargetsChange: (ids: string[]) => void;
  search: string;
  onSearchChange: (q: string) => void;
  rules: ElastAlertRuleSummary[];
  selectedRuleId: string | null;
  onSelectRule: (id: string) => void;
  onSync: () => void;
  syncing: boolean;
  onOpenNewRule: () => void;
}

export function RuleDirectoryTree({
  targets, targetIds, onTargetsChange, search, onSearchChange,
  rules, selectedRuleId, onSelectRule, onSync, syncing, onOpenNewRule,
}: Props) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const tree = useMemo(() => buildTree(rules), [rules]);

  const toggle = (path: string) => setCollapsed((prev) => ({ ...prev, [path]: !prev[path] }));

  const renderFolder = (node: TreeFolder, depth = 0) => {
    const folders = Array.from(node.folders.values()).sort((a, b) => a.name.localeCompare(b.name));
    const items = [...node.rules].sort((a, b) => a.normalized_path.localeCompare(b.normalized_path));
    return (
      <>
        {folders.map((f) => {
          const isClosed = !!collapsed[f.fullPath];
          return (
            <div key={f.fullPath}>
              <button
                type="button"
                onClick={() => toggle(f.fullPath)}
                style={{ paddingLeft: `${depth * 14 + 8}px` }}
                className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs font-medium text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)]"
              >
                {isClosed ? <ChevronRight className="h-3.5 w-3.5 shrink-0" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0" />}
                {isClosed ? <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--brand-blue)]" /> : <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--brand-teal)]" />}
                <span className="truncate">{f.name}</span>
              </button>
              {!isClosed && renderFolder(f, depth + 1)}
            </div>
          );
        })}
        {items.map((r) => {
          const fileName = r.normalized_path.split('/').pop() || r.normalized_path;
          const active = r.id === selectedRuleId;
          return (
            <button
              key={r.id}
              type="button"
              onClick={() => onSelectRule(r.id)}
              style={{ paddingLeft: `${depth * 14 + 12}px` }}
              className={cn(
                'lg-press flex w-full items-center justify-between gap-1.5 rounded-xl py-1.5 pr-2 text-left text-xs transition-all',
                active
                  ? 'bg-[#00447C]/[0.12] font-semibold text-[var(--accent)] dark:bg-sky-400/[0.18] dark:text-sky-200'
                  : 'text-[var(--text)] hover:bg-slate-900/[0.045] dark:hover:bg-white/[0.06]',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <FileCode2 className="h-3.5 w-3.5 shrink-0 opacity-75" />
                <span className="truncate font-mono text-[11.5px]">{fileName}</span>
              </span>
              <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', r.is_enabled ? 'bg-[var(--brand-teal)]' : 'bg-[var(--text-subtle)]')} title={r.is_enabled ? '已启用' : '已停用'} />
            </button>
          );
        })}
      </>
    );
  };

  return (
    <aside className="lg-chrome my-2 ml-4 flex w-72 shrink-0 flex-col overflow-hidden rounded-2xl">
      <div className="space-y-2.5 border-b border-[var(--border)]/55 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-semibold text-[var(--text)]">规则台账目录</span>
            <Badge tone="neutral">{rules.length}</Badge>
          </div>
          <Button size="sm" onClick={onOpenNewRule} disabled={targets.length === 0}>
            <Plus className="h-3.5 w-3.5" />新建
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <MultiSelectFilter
            ariaLabel="选择目标 Gateway"
            placeholder={`全部目标 (${targets.length})`}
            options={targets.map((t) => ({ value: t.id, label: `[${t.env}] ${t.name}` }))}
            selected={targetIds}
            onChange={onTargetsChange}
            className="min-w-0 flex-1"
          />
          <Button
            variant="outline"
            size="icon"
            title="同步数据"
            aria-label="同步数据"
            onClick={onSync}
            disabled={syncing || targets.length === 0}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', syncing && 'animate-spin')} />
          </Button>
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-subtle)]" />
          <Input
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索路径、规则名、索引、团队..."
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {rules.length === 0 ? (
          <div className="px-3 py-10 text-center text-xs text-[var(--text-muted)]">
            {targets.length === 0
              ? '请先在「设置中心 → ElastAlert 目标与渠道」配置 Gateway。'
              : '暂无规则，请点击右上角刷新按钮同步数据或新建规则。'}
          </div>
        ) : (
          <div className="space-y-0.5">{renderFolder(tree)}</div>
        )}
      </div>
    </aside>
  );
}
