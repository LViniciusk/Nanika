import { computed, onUnmounted, ref } from 'vue';

interface DragRectangle {
  x: number;
  y: number;
  w: number;
  h: number;
}

function emptyRectangle(): DragRectangle {
  return { x: 0, y: 0, w: 0, h: 0 };
}

export function canStartDragRectangle(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.defaultPrevented &&
    !window.matchMedia?.('(max-width: 768px)').matches
  );
}

export function useDragRectangle(onMove?: (box: DragRectangle) => void, onFinish?: () => void) {
  const dragging = ref(false);
  const box = ref(emptyRectangle());
  let startX = 0;
  let startY = 0;

  const style = computed(() => ({
    left: `${box.value.x}px`,
    top: `${box.value.y}px`,
    width: `${box.value.w}px`,
    height: `${box.value.h}px`,
  }));

  function move(event: MouseEvent): void {
    const next = {
      x: Math.min(startX, event.clientX),
      y: Math.min(startY, event.clientY),
      w: Math.abs(event.clientX - startX),
      h: Math.abs(event.clientY - startY),
    };
    box.value = next;
    onMove?.(next);
  }

  function stop(): void {
    dragging.value = false;
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', finish);
    window.removeEventListener('blur', finish);
  }

  function finish(): void {
    stop();
    onFinish?.();
  }

  function start(event: MouseEvent): void {
    startX = event.clientX;
    startY = event.clientY;
    box.value = { x: startX, y: startY, w: 0, h: 0 };
    dragging.value = true;
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', finish);
    window.addEventListener('blur', finish);
    event.preventDefault();
  }

  function reset(): void {
    box.value = emptyRectangle();
  }

  onUnmounted(stop);
  return { dragging, box, style, start, stop, reset };
}
