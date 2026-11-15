/**
 * The next command a report points at, as `next: flowtrace <args>` lines and a `next` array.
 *
 * Each rule reads only the report the verb already built and one file-exists check, so a
 * suggestion costs no walk and no git read. A suggestion repeats the `--area` value and the
 * `--config` path as the run received them, so it runs from the same folder with the same
 * meaning.
 */

/** `{ argv, rule }` with the run's own `--config` appended when it had one. */
function suggestion(rule, argv, context) {
  return { argv: context.config !== undefined ? [...argv, '--config', context.config] : argv, rule };
}

/**
 * `affected`: `scope` when an affected route holds no evidence, `cover` when the
 * `--dotnet-filter` line is empty (the line the runner reads as the whole suite), and `check`
 * when the area has a baseline. Without an area (`--all-routes`) nothing is suggested, because
 * each of these verbs needs one.
 */
export function affectedNext(report, context) {
  if (context.area === undefined || context.area === null) return [];
  const next = [];
  if ((report.uncovered || []).length > 0) next.push(suggestion('uncovered-routes', ['scope', '--area', context.area], context));
  if (context.dotnetFilter && context.dotnetLine === '') next.push(suggestion('whole-suite', ['cover', '--area', context.area], context));
  if (context.baselineExists) next.push(suggestion('baseline', ['check', '--area', context.area], context));
  return next;
}

/** `scope`: `cover` when a route has no automation that reaches it. */
export function scopeNext(report, context) {
  if ((report.routes || []).some((route) => route.automation === 'no')) {
    return [suggestion('no-automation', ['cover', '--area', context.area], context)];
  }
  return [];
}

/**
 * `cover`: `cases` and `scaffold` when a seed has no evidence at all, and `readiness` when the
 * configuration names an inventory that exists.
 */
export function coverNext(report, context) {
  const next = [];
  if ((report.routes || []).some((route) => (route.seeds || []).some((seed) => seed.level === 'none'))) {
    next.push(suggestion('seed-none', ['cases', '--area', context.area], context));
    next.push(suggestion('seed-none', ['scaffold', '--area', context.area], context));
  }
  if (context.readinessAreas) {
    next.push(suggestion('readiness-areas', ['readiness', '--areas', context.readinessAreas], context));
  }
  return next;
}

const BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** One argument as a POSIX shell reads it back unchanged. */
export function shellArgument(value) {
  const text = String(value);
  return BARE.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

export function nextLines(next) {
  return next.map(({ argv }) => `next: flowtrace ${argv.map(shellArgument).join(' ')}`);
}
