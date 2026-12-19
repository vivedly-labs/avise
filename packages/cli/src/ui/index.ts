/**
 * The terminal UI layer.
 *
 * Deliberately dependency-free. The obvious move is chalk plus a table
 * package plus a spinner package, and it would be four transitive trees in a
 * CLI whose entire pitch is that it installs with no compiler, no install
 * script and nothing native. The rendering here is a few hundred lines; the
 * supply chain it avoids is not.
 */

export {
  detectCapabilities,
  stdoutCapabilities,
  PLAIN,
  type Capabilities,
  type CapabilityEnv,
  type ColorLevel,
} from './capabilities.js';

export {
  DEFAULT_THEME,
  isKnownTheme,
  resolveTheme,
  THEMES,
  themeNames,
  type Rgb,
  type Theme,
} from './theme.js';

export {
  displayWidth,
  pad,
  Painter,
  stripAnsi,
  truncate,
  wrap,
  type Attrs,
} from './style.js';

export { Ui, type Glyphs } from './components.js';

export { Screen, canRunLive, decodeKeys, type Key, type ScreenOptions } from './screen.js';

export { bar, breathe, ellipsis, phase, spinner, sweep, type SpinnerStyle } from './anim.js';

export { Canvas, type DrawOptions } from './canvas.js';

export {
  activityFor,
  bodyFor,
  bubbleFor,
  roamAt,
  type Activity,
  type Bounds,
  type Facing,
  type Placement,
} from './roam.js';

export {
  deriveMood,
  driftAt,
  faceAt,
  hashId,
  moodColor,
  moodLabel,
  moodPeriod,
  MOOD_URGENCY,
  speciesFor,
  speech,
  type Mood,
  type Species,
} from './pets.js';

import { PLAIN, stdoutCapabilities } from './capabilities.js';
import { Ui } from './components.js';
import { resolveTheme } from './theme.js';

/**
 * The `Ui` for this process's stdout.
 *
 * `AVISE_THEME` picks the palette. An unknown name falls back to the default
 * rather than failing: someone running `avise status` wants their agents'
 * state, and `avise doctor` is where a bad theme name gets reported.
 */
export function ui(): Ui {
  return new Ui(stdoutCapabilities(), resolveTheme(process.env['AVISE_THEME']));
}

/** A `Ui` that emits no escape sequences. What tests and pipes render with. */
export function plainUi(): Ui {
  return new Ui(PLAIN, resolveTheme(undefined));
}
