#!/bin/sh
# A `scout.bin` wrapper that answers `batch` the way a build without that verb does, and runs
# every other lookup with the real binary. Both arms of a batch measurement name this wrapper,
# one with FLOWTRACE_REFUSE_BATCH=1 and one without, so the two arms pay the same wrapper cost.
#
#   FLOWTRACE_REAL_SCOUT_BIN  the real binary (default: devscout on PATH)
#   FLOWTRACE_REFUSE_BATCH    1 refuses `batch`, anything else passes it through
real="${FLOWTRACE_REAL_SCOUT_BIN:-devscout}"
if [ "$1" = "batch" ] && [ "${FLOWTRACE_REFUSE_BATCH:-}" = "1" ]; then
  echo "error: unrecognized subcommand 'batch'" >&2
  exit 2
fi
exec "$real" "$@"
