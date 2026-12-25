import { AlertTriangle, FileSpreadsheet } from 'lucide-react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';

export type SyncConfirmMode =
  | { kind: 'wps' }
  | { kind: 'upload'; file: File };

interface Props {
  mode: SyncConfirmMode | null;
  sendMail: boolean;
  onSendMailChange: (next: boolean) => void;
  dirtyCount: number;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ArchReleaseSyncConfirmDialog({
  mode,
  sendMail,
  onSendMailChange,
  dirtyCount,
  submitting,
  onCancel,
  onConfirm,
}: Props) {
  const isUpload = mode?.kind === 'upload';

  return (
    <ConfirmDialog
      open={Boolean(mode)}
      tone="primary"
      confirmVariant="primary"
      title={isUpload ? '确认应急上传并同步' : '确认立即拉取并同步'}
      confirmLabel={isUpload ? '开始上传同步' : '开始同步'}
      loadingLabel="同步执行中…"
      loading={submitting}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="space-y-3">
        {mode?.kind === 'upload' && (
          <div className="lg-well flex items-center gap-2 rounded-xl px-3 py-2 text-xs">
            <FileSpreadsheet className="h-4 w-4 shrink-0 text-[var(--accent)]" />
            <span className="truncate font-mono text-[var(--text)]" title={mode.file.name}>{mode.file.name}</span>
          </div>
        )}

        {dirtyCount > 0 && (
          <div className="flex items-start gap-2 rounded-xl border border-[var(--warning)]/35 bg-[var(--warning-soft)]/40 px-3 py-2 text-xs text-[var(--warning)]">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>当前页面还有 {dirtyCount} 项配置未保存，本次同步将按已保存配置执行。</span>
          </div>
        )}

        <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-900/10 bg-white/36 px-3.5 py-2.5 dark:border-white/10 dark:bg-white/[0.04]">
          <div className="text-xs font-medium text-[var(--text)]">同步后发送提醒邮件</div>
          <ToggleSwitch size="sm" checked={sendMail} onChange={onSendMailChange} ariaLabel="同步后发送提醒邮件" />
        </div>
      </div>
    </ConfirmDialog>
  );
}
