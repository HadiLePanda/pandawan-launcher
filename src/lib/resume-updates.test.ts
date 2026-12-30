import { it, expect, vi } from 'vitest';
import { checkOnReturn } from './resume-updates';

it('refreshes once after five minutes away and ignores short switches and overlapping checks', async () => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const target = Object.assign(new EventTarget(), { document: doc });
  const refresh = vi.fn(async () => {});
  const stop = checkOnReturn(target as unknown as Window, refresh);
  vi.useFakeTimers();
  try {
    target.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(500);
    target.dispatchEvent(new Event('focus'));
    expect(refresh).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      target.dispatchEvent(new Event('blur'));
      doc.hidden = true;
      vi.advanceTimersByTime(300000);
      target.dispatchEvent(new Event('focus'));
      doc.hidden = false;
      doc.dispatchEvent(new Event('visibilitychange'));
      target.dispatchEvent(new Event('focus'));
    }
    expect(refresh).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    stop();
    target.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(300000);
    target.dispatchEvent(new Event('focus'));
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    stop();
  }
});
