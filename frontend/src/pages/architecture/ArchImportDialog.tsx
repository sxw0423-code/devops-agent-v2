import { useEffect, useRef, useState, type DragEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchImportPreview, ArchSystem } from '@/api/types';
import { Badge, Button, Field, NativeSelect, Sheet } from '@/components/ui/primitives';
import { withBasePath } from '@/lib/basePath';

interface ArchImportDialogProps {
  open: boolean;
  onClose: () => void;
  systems: ArchSystem[];
  defaultSystemId?: string;
  onCommitted?: () => void;
}

const ALLOWED_EXTENSIONS = ['.xlsx', '.xlsm', '.csv'] as const;

function isSupportedLedgerFile(candidate: File): boolean {
  const lower = candidate.name.toLowerCase();
  return ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function ArchImportDialog({ open, onClose, systems, defaultSystemId, onCommitted }: ArchImportDialogProps) {
  const qc = useQueryClient();
  const editableSystems = systems.filter((s) => s.can_edit);
  const [systemId, setSystemId] = useState(defaultSystemId || editableSystems[0]?.id || '');
  const [mode, setMode] = useState<'full_reconcile' | 'upsert_only'>('full_reconcile');
  const [csvSheet, setCsvSheet] = useState('x86');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ArchImportPreview | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragDepthRef = useRef(0);

  const resolvedSystemId = systemId || defaultSystemId || editableSystems[0]?.id || '';
  const isCsv = Boolean(file?.name.toLowerCase().endsWith('.csv'));

  const handleSelectFile = (candidate: File | null | undefined) => {
    if (!candidate) return;
    if (!isSupportedLedgerFile(candidate)) {
      toast.error('仅支持 .xlsx、.xlsm 或 .csv 格式的资源台账文件');
      return;
    }
    setFile(candidate);
    setPreview(null);
  };

  useEffect(() => {
    if (!open) {
      dragDepthRef.current = 0;
      setIsDragging(false);
      return;
    }
    const preventBrowserFileDrop = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    window.addEventListener('dragover', preventBrowserFileDrop);
    window.addEventListener('drop', preventBrowserFileDrop);
    return () => {
      window.removeEventListener('dragover', preventBrowserFileDrop);
      window.removeEventListener('drop', preventBrowserFileDrop);
    };
  }, [open]);

  const handleDragEnter = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    handleSelectFile(e.dataTransfer.files?.[0]);
  };

  const previewMut = useMutation({
    mutationFn: async () => {
      if (!file || !resolvedSystemId) throw new Error('请选择目标业务系统与资源文件');
      const fd = new FormData();
      fd.append('file', file);
      fd.append('system_id', resolvedSystemId);
      fd.append('mode', mode);
      if (isCsv) fd.append('csv_sheet_type', csvSheet);
      return apiFetch<ArchImportPreview>('/api/v2/architecture/import/preview', { method: 'POST', body: fd });
    },
    onSuccess: (data) => setPreview(data),
    onError: (e: Error) => toast.error(e.message),
  });

  const commitMut = useMutation({
    mutationFn: async () => {
      if (!file || !resolvedSystemId) throw new Error('请先选择文件并预览差异');
      const fd = new FormData();
      fd.append('file', file);
      fd.append('system_id', resolvedSystemId);
      fd.append('mode', mode);
      if (isCsv) fd.append('csv_sheet_type', csvSheet);
      return apiFetch<{ summary: ArchImportPreview['summary'] }>('/api/v2/architecture/import/commit', { method: 'POST', body: fd });
    },
    onSuccess: (res) => {
      toast.success(`导入完成：新增 ${res.summary.created}、更新 ${res.summary.updated}、疑似下线 ${res.summary.missing_suspected}`);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas'] });
      setPreview(null);
      setFile(null);
      onCommitted?.();
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="导入资源台账（Excel / CSV）"
      widthClass="max-w-2xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="outline" disabled={!file || !resolvedSystemId || previewMut.isPending} onClick={() => previewMut.mutate()}>
            {previewMut.isPending ? '正在解析比对…' : '预览差异 Diff'}
          </Button>
          <Button disabled={!preview || commitMut.isPending} onClick={() => commitMut.mutate()}>
            {commitMut.isPending ? '正在落库…' : '确认导入落库'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="lg-well flex flex-wrap items-center justify-between gap-2 rounded-xl p-3">
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
            <FileSpreadsheet className="h-4 w-4 text-[var(--brand-blue)]" />
            <span>资源台账模板</span>
          </div>
          <a
            href={withBasePath('/api/v2/architecture/import/template')}
            className="lg-press inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.13] bg-slate-900/[0.035] px-2.5 py-1 text-xs font-medium text-[var(--brand-blue)] transition hover:border-[var(--brand-teal)]/55 hover:bg-slate-900/[0.075] dark:border-white/[0.15] dark:bg-white/[0.06] dark:text-sky-300 dark:hover:bg-white/[0.12]"
          >
            <Download className="h-3.5 w-3.5" />下载标准模板
          </a>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="归属业务系统" required>
            <NativeSelect
              value={resolvedSystemId}
              onChange={(e) => { setSystemId(e.target.value); setPreview(null); }}
            >
              {editableSystems.length === 0 && <option value="">请先创建业务系统</option>}
              {editableSystems.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.code})</option>)}
            </NativeSelect>
          </Field>
          <Field label="对账模式" required>
            <NativeSelect
              value={mode}
              onChange={(e) => { setMode(e.target.value as 'full_reconcile' | 'upsert_only'); setPreview(null); }}
            >
              <option value="full_reconcile">系统内全量对账（缺失资产标红待确认）</option>
              <option value="upsert_only">仅增量追加与属性更新（不标红缺失）</option>
            </NativeSelect>
          </Field>
        </div>

        {isCsv && (
          <Field label="CSV 对应资源类型">
            <NativeSelect
              value={csvSheet}
              onChange={(e) => { setCsvSheet(e.target.value); setPreview(null); }}
            >
              <option value="x86">x86 虚机/主机</option>
              <option value="container">配额 容器实例</option>
              <option value="lb">lb 容器负载均衡</option>
              <option value="pvc">pvc 容器存储</option>
              <option value="mysql">mysql 数据库</option>
              <option value="drdb">drdb 分布式库</option>
              <option value="oceanbase">oceanbase 数据库</option>
              <option value="pgdb">pgdb 数据库</option>
              <option value="redis">redis 缓存</option>
              <option value="kafka">kafka 消息队列</option>
              <option value="pulsar">pulsar 消息队列</option>
              <option value="zookeeper">zookeeper 协调</option>
              <option value="esdb">esdb 搜索引擎</option>
              <option value="cdcsync">cdcsync 数据同步</option>
              <option value="nfs">nfs 共享存储</option>
              <option value="external">external 网络访问关系</option>
            </NativeSelect>
          </Field>
        )}

        <Field label="上传资源文件（.xlsx / .csv）" required>
          <label
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed p-5 text-center transition ${
              isDragging
                ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50'
                : 'lg-well border-[var(--border-strong)] hover:border-[var(--accent)]'
            }`}
          >
            <Upload className="mb-1.5 h-5 w-5 text-[var(--accent)]" />
            <span className="text-xs font-medium text-[var(--text)]">
              {isDragging ? '松开鼠标以上传文件' : file ? file.name : '点击选择或拖拽 Excel / CSV 文件'}
            </span>
            <input
              type="file"
              accept=".xlsx,.xlsm,.csv"
              className="hidden"
              onChange={(e) => {
                handleSelectFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </label>
        </Field>

        {preview && (
          <div className="lg-well space-y-3 rounded-xl p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="success">新增 {preview.summary.created}</Badge>
              <Badge tone="accent">属性更新 {preview.summary.updated}</Badge>
              <Badge tone="neutral">无变化 {preview.summary.unchanged}</Badge>
              {preview.summary.missing_suspected > 0 && (
                <Badge tone="danger">疑似下线标红 {preview.summary.missing_suspected}</Badge>
              )}
              <span className="ml-auto text-[11px] text-[var(--text-subtle)]">
                非空 Sheet：{preview.non_empty_sheets.map((s) => (s === 'container' ? '配额(容器)' : s)).join(', ') || '无'}
              </span>
            </div>

            {preview.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-500/35 bg-amber-500/12 p-2 text-xs text-amber-800 dark:text-amber-300">
                {preview.warnings.slice(0, 5).map((w, i) => <div key={i}>• {w}</div>)}
              </div>
            )}

            <div className="max-h-56 space-y-2 overflow-y-auto text-xs">
              {preview.hosts.created.map((h) => (
                <div key={h.ciid} className="lg-card-dense flex items-center justify-between rounded-lg px-2.5 py-1.5">
                  <span>
                    <Badge tone={h.resource_type === 'container' ? 'accent' : 'success'}>
                      {h.resource_type === 'container' ? '新增容器' : '新增虚机'}
                    </Badge>{' '}
                    <strong className="ml-1">{h.host_name}</strong> ({h.service_ip || h.manage_ip || '无 IP'})
                  </span>
                  <span className="text-[var(--text-subtle)]">
                    {[h.resource_type === 'container' ? '' : h.setmeal, h.cluster].filter(Boolean).join(' · ')}
                  </span>
                </div>
              ))}
              {preview.middlewares.created.map((m) => (
                <div key={`${m.mw_type}-${m.name}`} className="lg-card-dense flex items-center justify-between rounded-lg px-2.5 py-1.5">
                  <span><Badge tone="success">新增 {m.mw_type}</Badge> <strong className="ml-1">{m.name}</strong></span>
                  <span className="text-[var(--text-subtle)]">{m.architecture}</span>
                </div>
              ))}
              {preview.storages.created.map((s) => (
                <div key={s.nfs_direct_name} className="lg-card-dense flex items-center justify-between rounded-lg px-2.5 py-1.5">
                  <span>
                    <Badge tone="success">新增 {(s.storage_type || 'nfs').toUpperCase()}</Badge>{' '}
                    <strong className="ml-1">{s.nfs_direct_name}</strong>
                  </span>
                  <span className="text-[var(--text-subtle)]">{s.nfs_size || ''}</span>
                </div>
              ))}
              {(preview.externals?.created || []).map((ext) => (
                <div key={ext.peer_system_name} className="lg-card-dense flex items-center justify-between rounded-lg px-2.5 py-1.5">
                  <span><Badge tone="success">新增外部系统</Badge> <strong className="ml-1">{ext.peer_system_name}</strong></span>
                  <span className="text-[var(--text-subtle)]">{(ext.peer_ips || []).length} IP</span>
                </div>
              ))}
              {[...preview.hosts.updated, ...preview.middlewares.updated, ...preview.storages.updated, ...(preview.externals?.updated || [])].map((u) => (
                <div key={u.id} className="lg-card-dense rounded-lg px-2.5 py-1.5">
                  <div className="font-medium"><Badge tone="accent">更新</Badge> {u.label || u.name || u.nfs_direct_name || u.peer_system_name}</div>
                  <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                    变更字段：{Object.keys(u.changes || {}).join(', ')}
                  </div>
                </div>
              ))}
              {preview.hosts.missing_suspected.map((h) => (
                <div key={h.id} className="flex items-center justify-between rounded bg-[var(--danger-soft)] px-2.5 py-1.5 border border-[var(--danger)]/30 text-[var(--danger)]">
                  <span className="flex items-center gap-1"><AlertTriangle className="h-3.5 w-3.5" /> {h.resource_type === 'container' ? '容器' : '虚机'}缺失标红：{h.host_name} ({h.service_ip})</span>
                  <span>待人工确认</span>
                </div>
              ))}
              {preview.storages.missing_suspected.map((s) => (
                <div key={s.id} className="flex items-center justify-between rounded bg-[var(--danger-soft)] px-2.5 py-1.5 border border-[var(--danger)]/30 text-[var(--danger)]">
                  <span className="flex items-center gap-1"><AlertTriangle className="h-3.5 w-3.5" /> 存储缺失标红：{s.nfs_direct_name}</span>
                  <span>待人工确认</span>
                </div>
              ))}
              {preview.middlewares.missing_suspected.map((m) => (
                <div key={m.id} className="flex items-center justify-between rounded bg-[var(--danger-soft)] px-2.5 py-1.5 border border-[var(--danger)]/30 text-[var(--danger)]">
                  <span className="flex items-center gap-1"><AlertTriangle className="h-3.5 w-3.5" /> 中间件缺失标红：{m.mw_type}/{m.name}</span>
                  <span>待人工确认</span>
                </div>
              ))}
              {(preview.externals?.missing_suspected || []).map((ext) => (
                <div key={ext.id} className="flex items-center justify-between rounded bg-[var(--danger-soft)] px-2.5 py-1.5 border border-[var(--danger)]/30 text-[var(--danger)]">
                  <span className="flex items-center gap-1"><AlertTriangle className="h-3.5 w-3.5" /> 外部系统缺失标红：{ext.peer_system_name}</span>
                  <span>待人工确认</span>
                </div>
              ))}
              {preview.summary.created === 0 && preview.summary.updated === 0 && preview.summary.missing_suspected === 0 && (
                <div className="flex items-center gap-1.5 py-3 justify-center text-[var(--text-muted)]">
                  <CheckCircle2 className="h-4 w-4 text-[var(--success)]" /> 数据与当前台账完全一致，无需变更。
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
}
