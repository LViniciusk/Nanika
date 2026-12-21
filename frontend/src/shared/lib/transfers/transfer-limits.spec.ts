import { afterEach, describe, expect, it, vi } from 'vitest';
import { withDeadlineSignal } from './transfer-limits';

describe('Drive transfer limits and deadlines', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts on deadline and propagates parent abort while cleaning timers', () => {
    vi.useFakeTimers();
    const handle = withDeadlineSignal(undefined, 500);
    expect(handle.signal.aborted).toBe(false);
    vi.advanceTimersByTime(500);
    expect(handle.signal.aborted).toBe(true);
    handle.cleanup();

    const parent = new AbortController();
    const linked = withDeadlineSignal(parent.signal, 5_000);
    parent.abort('user');
    expect(linked.signal.aborted).toBe(true);
    linked.cleanup();

    const cleared = withDeadlineSignal(undefined, 500);
    cleared.cleanup();
    vi.advanceTimersByTime(600);
    expect(cleared.signal.aborted).toBe(false);
  });
});
