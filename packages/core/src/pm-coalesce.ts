// SPDX-License-Identifier: Apache-2.0
import type { CoalescingSettings } from './config.js';

/** Worker results a PM turn started now would read. */
export interface PendingEvents {
  count: number;
  /** Timestamp of the oldest waiting event; `null` when none wait. */
  oldestTs: number | null;
  /** A worker failed or stopped: the PM needs to hear about it without delay. */
  urgent: boolean;
}

/**
 * Groups worker results while two or more workers run, so the PM reads them in one turn
 * instead of one turn per result. Nothing is dropped or reordered: results stay in the store
 * and a turn reads all of them; this only decides *when* the turn starts. It owns
 * one timer, armed from the oldest waiting event's own timestamp, so a restart recomputes the
 * same deadline and an event can never wait on a timer that was lost.
 */
export class EventCoalescer {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly settings: CoalescingSettings,
    /** Called when the delay of the oldest event ends, to run the coordination loop again. */
    private readonly wake: () => void,
  ) {}

  /** `true`: start a turn now. `false`: keep waiting; the timer or a later event decides. */
  ready(running: number, pending: PendingEvents): boolean {
    const { maxDelaySeconds, thresholdCap } = this.settings;
    if (
      maxDelaySeconds === 0 ||
      running < 2 ||
      pending.count === 0 ||
      pending.oldestTs === null ||
      pending.urgent ||
      pending.count >= Math.min(running, thresholdCap)
    ) {
      this.clear();
      return true;
    }
    const wait = pending.oldestTs + maxDelaySeconds * 1000 - Date.now();
    if (wait <= 0) {
      this.clear();
      return true;
    }
    this.clear();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.wake();
    }, wait);
    return false;
  }

  /** Drops the timer: a PM turn took the results, or the task stops or restarts. */
  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
