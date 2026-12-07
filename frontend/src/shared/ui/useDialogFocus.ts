import { watch, type Ref } from 'vue';

const activeDialogs: HTMLElement[] = [];
const focusable =
  'button, input, select, textarea, a[href], video[controls], audio[controls], [tabindex]';
const inertCounts = new Map<Element, number>();

export type DialogOpener = HTMLElement | { element: HTMLElement; restore: () => void };

function makeBackgroundInert(dialog: HTMLElement): () => void {
  const siblings: Element[] = [];
  for (let node: HTMLElement | null = dialog; node?.parentElement; node = node.parentElement) {
    for (const sibling of node.parentElement.children) {
      if (sibling === node || (sibling.hasAttribute('inert') && !inertCounts.has(sibling)))
        continue;
      inertCounts.set(sibling, (inertCounts.get(sibling) ?? 0) + 1);
      sibling.setAttribute('inert', '');
      siblings.push(sibling);
    }
    if (node.parentElement === document.body) break;
  }
  return () => {
    for (const sibling of siblings) {
      const remaining = (inertCounts.get(sibling) ?? 1) - 1;
      if (remaining > 0) inertCounts.set(sibling, remaining);
      else {
        inertCounts.delete(sibling);
        sibling.removeAttribute('inert');
      }
    }
  };
}

function isTabStop(element: HTMLElement): boolean {
  if (
    element.tabIndex < 0 ||
    element.matches(':disabled') ||
    element.closest('[hidden], [inert], [aria-hidden="true"]')
  ) {
    return false;
  }
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse'
    ) {
      return false;
    }
  }
  return true;
}

export function useDialogFocus(
  root: Readonly<Ref<HTMLElement | null>>,
  {
    initialFocus = '[data-initial-focus]',
    getOpener,
    onEscape,
    inertBackground = false,
  }: {
    initialFocus?: string | ((dialog: HTMLElement) => HTMLElement | null);
    getOpener?: () => DialogOpener | null | undefined;
    onEscape?: () => void;
    inertBackground?: boolean;
  } = {},
): void {
  watch(
    root,
    (element, _, onCleanup) => {
      if (!element?.isConnected) return;
      const dialog = element;
      const origin = getOpener?.();
      const restore = origin && !(origin instanceof HTMLElement) ? origin.restore : undefined;
      const active =
        (origin instanceof HTMLElement ? origin : origin?.element) ?? document.activeElement;
      const opener =
        active instanceof HTMLElement && active !== document.body && !dialog.contains(active)
          ? active
          : null;
      const releaseBackground = inertBackground ? makeBackgroundInert(dialog) : undefined;
      activeDialogs.push(dialog);
      const isTop = () => activeDialogs.at(-1) === dialog;
      const tabStops = () => [...dialog.querySelectorAll<HTMLElement>(focusable)].filter(isTabStop);

      function focusInside(): void {
        const preferred =
          typeof initialFocus === 'function'
            ? initialFocus(dialog)
            : dialog.querySelector<HTMLElement>(initialFocus);
        (preferred && (preferred === dialog || isTabStop(preferred))
          ? preferred
          : (tabStops()[0] ?? dialog)
        ).focus();
      }

      function onFocusIn(event: FocusEvent): void {
        if (isTop() && !dialog.contains(event.target as Node)) focusInside();
      }

      function onKeydown(event: KeyboardEvent): void {
        if (!isTop() || event.defaultPrevented) return;
        if (event.key === 'Escape' && onEscape) {
          event.preventDefault();
          event.stopPropagation();
          onEscape();
          return;
        }
        if (event.key !== 'Tab') return;
        const stops = tabStops();
        const first = stops[0];
        const last = stops.at(-1);
        const focused = document.activeElement;
        if (
          focused === (event.shiftKey ? first : last) ||
          !stops.includes(focused as HTMLElement)
        ) {
          event.preventDefault();
          ((event.shiftKey ? last : first) ?? dialog)?.focus();
        }
      }

      document.addEventListener('focusin', onFocusIn);
      document.addEventListener('keydown', onKeydown, true);
      focusInside();

      onCleanup(() => {
        const wasTop = isTop();
        activeDialogs.splice(activeDialogs.indexOf(dialog), 1);
        document.removeEventListener('focusin', onFocusIn);
        document.removeEventListener('keydown', onKeydown, true);
        releaseBackground?.();
        const next = activeDialogs.at(-1);
        if (wasTop && opener?.isConnected && (!next || next.contains(opener))) {
          if (restore) restore();
          else opener.focus();
        }
      });
    },
    { flush: 'post' },
  );
}
