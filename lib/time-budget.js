/**
 * The time budget of one `routes-of` query.
 *
 * The query counts its work in units: one for each node a walk makes, one for each witness
 * path it builds, one for each route whose coverage it computes. The budget reads the clock
 * only when the units since its last read reach the check interval of the stage that ticks,
 * so after the deadline the query does at most one check interval of work before it stops.
 */
import { performance } from 'node:perf_hooks';

export const DEFAULT_TIME_BUDGET_SECONDS = 60;

export const CHECK_INTERVALS = Object.freeze({ traversal: 64, witness: 64, coverage: 1 });

export class TimeBudgetStop extends Error {
  constructor(seconds, stage) {
    super(`time budget of ${seconds} s reached`);
    this.name = 'TimeBudgetStop';
    this.seconds = seconds;
    this.stage = stage;
  }
}

/**
 * A budget of `seconds` against `now`, in milliseconds. The default clock counts from the
 * start of the process, so the time to load the facts counts against the budget too.
 */
export function createTimeBudget(seconds, { now = () => performance.now() } = {}) {
  const deadline = seconds * 1000;
  const units = { traversal: 0, witness: 0, coverage: 0 };
  let sinceRead = 0;
  return {
    seconds,
    units,
    tick(stage) {
      units[stage] += 1;
      sinceRead += 1;
      if (sinceRead < CHECK_INTERVALS[stage]) return;
      sinceRead = 0;
      if (now() >= deadline) throw new TimeBudgetStop(seconds, stage);
    },
  };
}
