import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { NginxInstanceItem } from '@/api/types';
import { useModalFocusTrap, useOverlayLayer } from '@/components/ui/overlayStack';
import { Button, Input } from '@/components/ui/primitives';

export function ForwardShareIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 4l7 6-7 6" />
      <path d="M21 10H10.5C6.36 10 3 13.36 3 17.5V20" />
    </svg>
  );
}

export function NginxShareDialog({
  instance,
  onClose,
}: {
  instance: NginxInstanceItem | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [username, setUsername] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);
  useOverlayLayer(Boolean(instance), onClose);
  useModalFocusTrap(Boolean(instance), panelRef);

  const addMut = useMutation({
    mutationFn: (uname: string) =>
      apiFetch<NginxInstanceItem>(`/api/v2/nginx/instances/${instance?.id}/shares`, {
        method: 'POST',
        body: JSON.stringify({ username: uname }),
      }),
    onSuccess: () => {
      setUsername('');
      qc.invalidateQueries({ queryKey: ['nginx-instances'] });
      qc.invalidateQueries({ queryKey: ['nginx-topology', instance?.id] });
      toast.success('已添加分享协作者');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const removeMut = useMutation({
    mutationFn: (uname: string) =>
      apiFetch<NginxInstanceItem>(`/api/v2/nginx/instances/${instance?.id}/shares/${encodeURIComponent(uname)}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nginx-instances'] });
      qc.invalidateQueries({ queryKey: ['nginx-topology', instance?.id] });
      toast.success('已收回协作者访问权限');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!instance) return null;

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`分享实例 ${instance.name}`}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/32 p-4 backdrop-blur-[4px]"
    >
      <div ref={panelRef} onClick={(e) => e.stopPropagation()} className="lg-overlay lg-lens-refract lg-prism lg-spring-pop w-full max-w-sm space-y-3.5 rounded-2xl p-5 text-xs">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-[var(--text)]">分享实例 · {instance.name}</div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-subtle)]">
              Owner @{instance.owner_username} · {instance.nodes.join(', ')}
            </div>
          </div>
          <button type="button" onClick={onClose} className="text-[var(--text-subtle)] hover:text-[var(--text)] cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>

        {instance.can_manage ? (
          <div className="flex gap-1.5">
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && username.trim()) addMut.mutate(username.trim());
              }}
              placeholder="输入用户名添加分享（回车确认）"
              className="h-8 text-xs"
            />
            <Button size="sm" disabled={!username.trim() || addMut.isPending} onClick={() => addMut.mutate(username.trim())}>
              添加
            </Button>
          </div>
        ) : (
          <div className="lg-well rounded-xl p-2.5 text-[11px] text-[var(--text-muted)]">
            您是获分享协作者，仅实例 Owner (@{instance.owner_username}) 或管理员可管理分享名单。
          </div>
        )}

        <div className="max-h-56 space-y-1.5 overflow-y-auto">
          {instance.shared_users.length === 0 ? (
            <div className="py-4 text-center text-[var(--text-subtle)]">暂未分享给其他用户</div>
          ) : (
            instance.shared_users.map((u) => (
              <div key={u} className="lg-well flex items-center justify-between rounded-xl px-3 py-2">
                <span className="truncate">
                  <strong className="font-mono text-[var(--text)]">@{u}</strong>
                  <span className="ml-1.5 text-[var(--text-subtle)]">可查看/变更，不可审批</span>
                </span>
                {instance.can_manage && (
                  <button
                    type="button"
                    disabled={removeMut.isPending}
                    onClick={() => removeMut.mutate(u)}
                    className="shrink-0 text-[var(--danger)] hover:underline cursor-pointer"
                  >
                    收回
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? modal : createPortal(modal, document.body);
}
