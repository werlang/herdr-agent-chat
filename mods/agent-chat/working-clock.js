// The "Working · <step> · 1m 12s" line's clock. Pure state, no rendering: the
// chat feeds it once per poll (`sync`) and a small retained view reads it
// every second (`label`), so the clock never re-renders the whole panel.

/** A step shown this long gets its own timer, so a slow command reads as alive. */
export const STEP_TIMER_MS = 10_000;

/**
 * "7s", "1m 12s", "1h 02m": a compact elapsed time.
 * @param {number} ms
 * @returns {string}
 */
export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export class WorkingClock {
  constructor() {
    /** True while the agent works and its pane is on screen. */
    this.active = false;
    this.key = "";
    this.detail = "";
    this.since = 0;
    this.stepSince = 0;
    this.wasActive = false;
  }

  /**
   * Whether the line must be drawn on this tick: every tick while active, and
   * once more after it stops. Without that last draw its spinner would keep
   * turning, which repaints the whole window on every frame.
   * @returns {boolean}
   */
  needsRedraw() {
    const needed = this.active || this.wasActive;
    this.wasActive = this.active;
    return needed;
  }

  /**
   * Records the live state. A change of terminal or an idle gap restarts the
   * timers; a new step restarts only the step timer.
   * @param {{active: boolean, detail: string, key: string}} state
   * @param {number} now
   */
  sync({ active, detail, key }, now) {
    if (!active) {
      this.active = false;
      this.since = 0;
      return;
    }
    if (!this.active || key !== this.key) {
      this.since = now;
      this.stepSince = now;
      this.detail = detail;
    } else if (detail !== this.detail) {
      this.stepSince = now;
      this.detail = detail;
    }
    this.key = key;
    this.active = true;
  }

  /**
   * The line's text: "Working · npm test · 1m 12s · step 25s". The step time
   * appears only once a step has run long and is not the whole run.
   * @param {number} now
   * @returns {string}
   */
  label(now) {
    const head = this.detail ? `Working · ${this.detail}` : "Working";
    if (!this.active) return this.detail ? head : "Working...";
    const parts = [head, formatElapsed(now - this.since)];
    const stepMs = now - this.stepSince;
    if (this.stepSince > this.since && stepMs >= STEP_TIMER_MS) parts.push(`step ${formatElapsed(stepMs)}`);
    return parts.join(" · ");
  }
}

/** One clock per chat copy, found by the id passed to its retained view. */
const clocks = new Map();

/**
 * @param {string} id
 * @returns {WorkingClock}
 */
export function clockFor(id) {
  let clock = clocks.get(id);
  if (!clock) {
    clock = new WorkingClock();
    clocks.set(id, clock);
  }
  return clock;
}
