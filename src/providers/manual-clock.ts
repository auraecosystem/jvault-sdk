import type { Clock } from './types.js';

/**
 * A `Clock` you drive by hand.
 *
 * Every wait in the provider layer — rate-limit backpressure, retry
 * backoff — goes through the injected clock, so a test that installs this
 * one can advance a simulated minute instantly and assert the ACTUAL
 * request rate instead of trusting that some `setTimeout` was probably
 * called with roughly the right number.
 *
 * Exported because the same problem lands on anyone testing an app built
 * on the SDK: pass this in and a retry storm takes microseconds.
 */
export interface ManualClock extends Clock {
  /**
   * Move simulated time forward, firing every timer due in the interval
   * in due order. Timers scheduled BY those callbacks that also fall
   * inside the window fire in the same call, so one `advance` settles a
   * whole backoff chain.
   */
  advance(ms: number): void;
  /** Current simulated time. Starts at 0. */
  readonly nowMs: number;
}

interface Timer {
  dueAt: number;
  seq: number;
  fn: () => void;
  cancelled: boolean;
}

export function createManualClock(startMs = 0): ManualClock {
  let nowMs = startMs;
  let seq = 0;
  let timers: Timer[] = [];

  return {
    get nowMs() {
      return nowMs;
    },
    now: () => nowMs,
    setTimeout(fn, ms) {
      const timer: Timer = { dueAt: nowMs + Math.max(0, ms), seq: seq++, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        timers = timers.filter((t) => !t.cancelled);
        // Ties break on insertion order, so two timers armed for the same
        // instant fire in the order they were scheduled — the same
        // guarantee a real event loop gives.
        const due = timers
          .filter((t) => t.dueAt <= target)
          .sort((a, b) => a.dueAt - b.dueAt || a.seq - b.seq)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        // Time must read as the timer's due instant while its callback
        // runs; anything it schedules is relative to that, not to
        // `target`.
        nowMs = Math.max(nowMs, due.dueAt);
        due.fn();
      }
      nowMs = target;
    },
  };
}
