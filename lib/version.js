/**
 * The version of this package, as `package.json` states it.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The single-file build writes the version it read into this constant: the bundle runs
// with no package.json beside it or above it, so a read at run time would find none.
const BUILT_VERSION = null;

export function packageVersion() {
  if (BUILT_VERSION !== null) return BUILT_VERSION;
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
    return manifest.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
