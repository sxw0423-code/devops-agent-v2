import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowDownToLine, ArrowUpFromLine, Download, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { EsOpsPlaybookItem } from '@/api/types';
import { Badge, Button, Field, Input, NativeSelect, Sheet, Textarea } from '@/components/ui/primitives';

interface DatasourceLite { id: string; name: string; kind: string; enabled: boolean }
interface ImportResult {
  count: number;
  imported: Array<{ id: string; name: string; version: number; detected_format: 'v1' | 'v2'; node_count: number }>;
}

function toPortableV2(pb: EsOpsPlaybookItem) {
  return {
    id: pb.id,
    name: pb.name,
    description: pb.description || '',
    business_system: pb.business_system || '',
    sample_complaints: pb.sample_complaints || [],
    exclude_when: pb.exclude_when || '',
    probe_enabled: pb.probe_enabled ?? true,
    tags: pb.tags || [],
    enabled: pb.enabled,
    graph: pb.graph,
  };
}

function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function detectFormat(rawText: string): { ok: boolean; label: string; tone: 'success' | 'accent' | 'danger' | 'neutral' } {
  const t = rawText.trim();
  if (!t) return { ok: false, label: '等待粘贴或上传 JSON', tone: 'neutral' };
  try {
    const parsed = JSON.parse(t);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray(parsed.playbooks)
        ? parsed.playbooks
        : parsed && typeof parsed === 'object'
          ? [parsed]
          : [];
    if (list.length === 0) return { ok: false, label: '未检测到剧本对象', tone: 'danger' };
    let v1 = 0;
    let v2 = 0;
    for (const item of list) {
      if (item && typeof item === 'object' && item.graph && Array.isArray(item.graph.nodes)) v2 += 1;
      else if (item && typeof item === 'object' && Array.isArray(item.steps)) v1 += 1;
      else return { ok: false, label: '含无法识别格式（需 V2 graph.nodes 或 V1 steps）', tone: 'danger' };
    }
    const parts = [v2 ? `V2 × ${v2}` : '', v1 ? `V1 × ${v1}` : ''].filter(Boolean).join(' + ');
    return { ok: true, label: `自动识别：${parts}（共 ${list.length} 个剧本）`, tone: 'success' };
  } catch {
    return { ok: false, label: 'JSON 语法错误，请检查括号与逗号', tone: 'danger' };
  }
}


export function PlaybookTransferSheet({
  open,
  activePlaybook,
  playbooks,
  onClose,
  onImported,
}: {
  open: boolean;
  activePlaybook: EsOpsPlaybookItem | null;
  playbooks: EsOpsPlaybookItem[];
  onClose: () => void;
  onImported: (firstId: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [rawJson, setRawJson] = useState('');
  const [dsOverride, setDsOverride] = useState('');

  const { data: datasources = [] } = useQuery({
    queryKey: ['settings-datasources-lite'],
    queryFn: () => apiFetch<DatasourceLite[]>('/api/v2/settings/datasources'),
    enabled: open,
    staleTime: 30_000,
  });
  const enabledDs = datasources.filter((d) => d.enabled && (d.kind === 'elasticsearch' || d.kind === 'mysql'));
  const detected = useMemo(() => detectFormat(rawJson), [rawJson]);

  const doImport = useMutation({
    mutationFn: async () => {
      const parsed = JSON.parse(rawJson);
      return apiFetch<ImportResult>('/api/v2/es-ops/playbooks/import', {
        method: 'POST',
        body: JSON.stringify({ payload: parsed, datasource_override: dsOverride.trim() }),
      });
    },
    onSuccess: (res) => {
      const v1n = res.imported.filter((x) => x.detected_format === 'v1').length;
      const v2n = res.imported.filter((x) => x.detected_format === 'v2').length;
      const summary = [v2n ? `V2 × ${v2n}` : '', v1n ? `V1 × ${v1n}` : ''].filter(Boolean).join(' + ');
      toast.success(`已导入 ${res.count} 个剧本（${summary}）`);
      setRawJson('');
      setDsOverride('');
      onImported(res.imported[0]?.id || '');
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    file.text().then((txt) => setRawJson(txt)).catch(() => toast.error('读取文件失败'));
    e.target.value = '';
  }

  const stamp = new Date().toISOString().slice(0, 10);

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="剧本导入 / 导出"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>关闭</Button>
          <Button disabled={!detected.ok || doImport.isPending} onClick={() => doImport.mutate()}>
            <Upload className="h-3.5 w-3.5" />{doImport.isPending ? '导入中…' : '解析并导入'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="lg-well space-y-2.5 rounded-xl p-3.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
            <ArrowUpFromLine className="h-3.5 w-3.5 text-[var(--accent)]" />导出剧本 JSON
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline" size="sm" disabled={!activePlaybook}
              onClick={() => {
                if (!activePlaybook) return;
                downloadJson(`${activePlaybook.id}_v${activePlaybook.version}.json`, toPortableV2(activePlaybook));
                toast.success(`已导出剧本「${activePlaybook.name}」`);
              }}
            >
              <Download className="h-3.5 w-3.5" />导出当前剧本
            </Button>
            <Button
              variant="outline" size="sm" disabled={playbooks.length === 0}
              onClick={() => {
                downloadJson(`es_ops_playbooks_v2_${stamp}.json`, playbooks.map(toPortableV2));
                toast.success(`已导出全部 ${playbooks.length} 个剧本`);
              }}
            >
              <Download className="h-3.5 w-3.5" />导出全部剧本 ({playbooks.length})
            </Button>
          </div>
        </div>

        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
              <ArrowDownToLine className="h-3.5 w-3.5 text-[var(--brand-teal)]" />导入剧本（V1 / V2 自动识别）
            </span>
            <div className="flex items-center gap-2">
              <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={handleFileChange} />
              <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
                <Upload className="h-3.5 w-3.5" />选择 .json 文件
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <Badge tone={detected.tone}>{detected.label}</Badge>
          </div>

          <Field label="剧本 JSON 内容" required>
            <Textarea
              rows={11} className="font-mono text-xs" value={rawJson} onChange={(e) => setRawJson(e.target.value)}
              placeholder="粘贴剧本 JSON，或点击上方选择文件"
            />
          </Field>

          <Field label="目标数据源覆盖（可选）">
            {enabledDs.length > 0 ? (
              <NativeSelect value={dsOverride} onChange={(e) => setDsOverride(e.target.value)}>
                <option value="">保持原数据源 ID 不变</option>
                {enabledDs.map((d) => <option key={d.id} value={d.id}>[{d.kind}] {d.name} ({d.id})</option>)}
              </NativeSelect>
            ) : (
              <Input value={dsOverride} onChange={(e) => setDsOverride(e.target.value)} placeholder="留空保持原值，例如 ops-es7" />
            )}
          </Field>
        </div>
      </div>
    </Sheet>
  );
}
