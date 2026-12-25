import { useLayoutEffect, useRef, type RefObject } from 'react';

const layers: Array<() => void> = [];

function handleEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  const top = layers.at(-1);
  if (!top) return;
  event.preventDefault();
  if (!event.repeat) top();
}

export function useOverlayLayer(open: boolean, onEscape?: () => void, disabled = false) {
  const escape = useRef(onEscape);
  useLayoutEffect(() => {
    escape.current = disabled ? undefined : onEscape;
  }, [disabled, onEscape]);

  useLayoutEffect(() => {
    if (!open) return;
    const layer = () => escape.current?.();
    layers.push(layer);
    if (layers.length === 1) window.addEventListener('keydown', handleEscape);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) window.removeEventListener('keydown', handleEscape);
    };
  }, [open]);
}

function tabbableElements(panel: HTMLElement) {
  const selector = 'button, input:not([type="hidden"]), select, textarea, a[href], [tabindex], [contenteditable="true"]';
  return Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter((el) => {
    if (el.tabIndex < 0 || el.matches(':disabled') || el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    if (el.checkVisibility) return el.checkVisibility({ visibilityProperty: true });
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

export function useModalFocusTrap(open: boolean, containerRef: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const panel = containerRef.current;
    if (!open || !panel) return;
    const layer = layers.at(-1);
    const trigger = document.activeElement;
    (tabbableElements(panel)[0] ?? panel).focus({ preventScroll: true });

    const handleTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented || layers.at(-1) !== layer) return;
      const elements = tabbableElements(panel);
      const index = elements.indexOf(document.activeElement as HTMLElement);
      if (index < 0 || index === (event.shiftKey ? 0 : elements.length - 1)) {
        event.preventDefault();
        (elements[event.shiftKey ? elements.length - 1 : 0] ?? panel).focus();
      }
    };

    window.addEventListener('keydown', handleTab);
    return () => {
      window.removeEventListener('keydown', handleTab);
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open, containerRef]);
}
