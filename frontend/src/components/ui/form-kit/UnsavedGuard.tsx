import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useBlocker } from 'react-router-dom';
import { ConfirmDialog } from '../ConfirmDialog';

export function UnsavedChangesDialog({
  open,
  title = '有未保存更改，确定离开？',
  description = '当前表单中的修改尚未保存，离开后将丢失这些改动。',
  stayLabel = '继续编辑',
  leaveLabel = '放弃并离开',
  onStay,
  onLeave,
}: {
  open: boolean;
  title?: string;
  description?: string;
  stayLabel?: string;
  leaveLabel?: string;
  onStay: () => void;
  onLeave: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      title={title}
      description={description}
      tone="warning"
      cancelLabel={stayLabel}
      confirmLabel={leaveLabel}
      onCancel={onStay}
      onConfirm={onLeave}
    />
  );
}

interface GuardRegistration {
  dirty: boolean;
  title?: string;
  description?: string;
  onNudge?: () => void;
  onDiscard?: () => void;
}

interface LeaveOptions {
  title?: string;
  description?: string;
  // A drawer can be closed independently of an unsaved canvas behind it.
  guardId?: string;
  reset?: () => void;
}

interface UnsavedGuardContextValue {
  runBypassingBlocker: (fn: () => void) => void;
  shouldBlock: () => boolean;
  isDirty: boolean;
  setGuard: (id: string, reg: GuardRegistration | null) => void;
  requestLeave: (proceed: () => void, options?: LeaveOptions) => void;
}

const UnsavedGuardContext = createContext<UnsavedGuardContextValue>({
  isDirty: false,
  runBypassingBlocker: (fn) => fn(),
  shouldBlock: () => false,
  setGuard: () => {},
  requestLeave: (proceed) => proceed(),
});

export function UnsavedGuardProvider({ children }: { children: React.ReactNode }) {
  const guardsRef = useRef<Map<string, GuardRegistration>>(new Map());
  const bypassBlockerRef = useRef(false);
  const [isDirty, setIsDirty] = useState(false);
  const [pending, setPending] = useState<{
    proceed: () => void;
    reset?: () => void;
    title?: string;
    description?: string;
    onDiscard?: () => void;
  } | null>(null);

  const setGuard = useCallback((id: string, reg: GuardRegistration | null) => {
    if (reg?.dirty) guardsRef.current.set(id, reg);
    else guardsRef.current.delete(id);
    setIsDirty(guardsRef.current.size > 0);
  }, []);

  const shouldBlock = useCallback(() => !bypassBlockerRef.current && guardsRef.current.size > 0, []);
  const runBypassingBlocker = useCallback((fn: () => void) => {
    bypassBlockerRef.current = true;
    try {
      fn();
    } finally {
      queueMicrotask(() => { bypassBlockerRef.current = false; });
    }
  }, []);

  useLayoutEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  const requestLeave = useCallback((proceed: () => void, options: LeaveOptions = {}) => {
    const guards = guardsRef.current;
    const active = options.guardId ? guards.get(options.guardId) : guards.values().next().value;
    if (!active) {
      proceed();
      return;
    }
    active.onNudge?.();
    setPending({
      proceed,
      reset: options.reset,
      title: options.title ?? active.title,
      description: options.description ?? active.description,
      // A local close already discards its own form via proceed.
      onDiscard: options.guardId ? undefined : () => {
        for (const guard of guards.values()) guard.onDiscard?.();
      },
    });
  }, []);

  const value = useMemo(
    () => ({ isDirty, setGuard, requestLeave, runBypassingBlocker, shouldBlock }),
    [isDirty, setGuard, requestLeave, runBypassingBlocker, shouldBlock],
  );

  return (
    <UnsavedGuardContext.Provider value={value}>
      {children}
      <UnsavedChangesDialog
        open={Boolean(pending)}
        title={pending?.title}
        description={pending?.description}
        onStay={() => {
          pending?.reset?.();
          setPending(null);
        }}
        onLeave={() => {
          const action = pending;
          setPending(null);
          if (action) runBypassingBlocker(() => {
            action.onDiscard?.();
            action.proceed();
          });
        }}
      />
    </UnsavedGuardContext.Provider>
  );
}

export function useUnsavedGuardContext() {
  return useContext(UnsavedGuardContext);
}

/** Only mount inside a data router. Plain MemoryRouter consumers need no bridge. */
export function RouteBlockerBridge() {
  const { shouldBlock, requestLeave } = useUnsavedGuardContext();
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    shouldBlock() && (
      currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search
    ),
  );
  useEffect(() => {
    if (blocker.state === 'blocked') {
      requestLeave(blocker.proceed, { reset: blocker.reset });
    }
  }, [blocker, requestLeave]);
  return null;
}

export function useRegisterUnsavedGuard(
  id: string,
  {
    dirty,
    title,
    description,
    onNudge,
    onDiscard,
  }: GuardRegistration,
) {
  const { setGuard } = useUnsavedGuardContext();
  const callbacksRef = useRef({ onNudge, onDiscard });
  callbacksRef.current = { onNudge, onDiscard };

  // A history traversal can arrive before passive effects after the first edit.
  useLayoutEffect(() => {
    if (!dirty) {
      setGuard(id, null);
      return;
    }
    setGuard(id, {
      dirty: true,
      title,
      description,
      onNudge: () => callbacksRef.current.onNudge?.(),
      onDiscard: () => callbacksRef.current.onDiscard?.(),
    });
    return () => setGuard(id, null);
  }, [id, dirty, title, description, setGuard]);
}

/** Smoothly scroll to and focus the first invalid field matching `data-field-id`. */
export function focusFirstInvalidField(fieldId: string, root: ParentNode = document) {
  const wrapper = root.querySelector<HTMLElement>(`[data-field-id="${CSS.escape(fieldId)}"]`);
  if (!wrapper) return;
  wrapper.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  const focusable = wrapper.querySelector<HTMLElement>(
    'input:not([disabled]), textarea:not([disabled]), button[role="combobox"]:not([disabled]), select:not([disabled])',
  );
  window.setTimeout(() => focusable?.focus({ preventScroll: true }), 80);
}
