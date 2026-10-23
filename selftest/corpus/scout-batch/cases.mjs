/**
 * The lookups the batch tests ask. `pin.mjs` reads this module to write the base answers, and
 * the tests read it to ask the same lookups, so the two cannot drift apart.
 */
import { CHAINS } from '../buoy-signals/pinned.mjs';

/** The classes of the fixture stub's outbound chain, in the order each answer names the next. */
export const CHAIN = CHAINS.outbound.map((lookup) => lookup.split(' ')[1]);
/** Three lookups of one pass: two answers and one class the index does not hold. */
export const NAMES = ['HarborBridge', 'SignalRelay', 'NoSuchClass'];
/** Four lookups of one pass, so a batch has even lines to leave out. */
export const PEAK_NAMES = ['HarborBridge', 'SignalRelay', 'RelaySink', 'NoSuchClass'];
/** The lookups the second wrapper of an invocation asks. */
export const LATER_NAMES = ['RelayGate', 'NoSuchClass', 'OtherClass'];
/** Every class a test asks, each pinned with its answer. */
export const ASKED = [...new Set([...CHAIN, ...NAMES, ...PEAK_NAMES, ...LATER_NAMES])].sort();
/** The pin key of a lookup that wrote more than the output limit. */
export const OVERFLOW_NAME = '<overflow>';
