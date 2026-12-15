/**
 * Themes, as semantic roles rather than colour names.
 *
 * A renderer asks for `theme.danger`, never for "red". That is what lets a
 * light theme, a colour-blind-safe theme and the 16-colour downgrade all be
 * real alternatives instead of a second set of hardcoded escape codes: the
 * meaning lives at the call site and the pigment lives here.
 *
 * Every colour is stored as 24-bit RGB and downgraded on the way out, so one
 * definition serves truecolor, the 256-colour cube and the 16 ANSI slots.
 */

export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const rgb = (r: number, g: number, b: number): Rgb => Object.freeze({ r, g, b });

export interface Theme {
  readonly name: string;
  readonly description: string;

  /** Body text. */
  readonly text: Rgb;
  /** Secondary text: units, timestamps, hints. */
  readonly muted: Rgb;
  /** Structure: rules, box edges, table separators. */
  readonly border: Rgb;

  /** The identity colour. Headings, the logo, the thing you remember. */
  readonly brand: Rgb;
  /** The second half of the brand gradient. */
  readonly brandAlt: Rgb;

  /** Settled, healthy, claimed, done. */
  readonly ok: Rgb;
  /** Needs a human eye but nothing is broken. */
  readonly warn: Rgb;
  /** Blocked, denied, failed. */
  readonly danger: Rgb;
  /** Live, in progress, holding a lease. */
  readonly active: Rgb;
  /** Informational emphasis: ids, scopes, counts. */
  readonly accent: Rgb;
}

const AURORA: Theme = Object.freeze({
  name: 'aurora',
  description: 'Cool greens and violets on a dark terminal. The default.',
  text: rgb(226, 232, 240),
  muted: rgb(126, 138, 158),
  border: rgb(58, 69, 90),
  brand: rgb(94, 234, 212),
  brandAlt: rgb(167, 139, 250),
  ok: rgb(74, 222, 128),
  warn: rgb(251, 191, 36),
  danger: rgb(248, 113, 113),
  active: rgb(56, 189, 248),
  accent: rgb(192, 132, 252),
});

const MIDNIGHT: Theme = Object.freeze({
  name: 'midnight',
  description: 'Deep blues, low contrast, quiet. For long sessions.',
  text: rgb(205, 214, 232),
  muted: rgb(104, 118, 145),
  border: rgb(48, 58, 82),
  brand: rgb(122, 162, 247),
  brandAlt: rgb(125, 207, 255),
  ok: rgb(158, 206, 106),
  warn: rgb(224, 175, 104),
  danger: rgb(247, 118, 142),
  active: rgb(125, 207, 255),
  accent: rgb(187, 154, 247),
});

const EMBER: Theme = Object.freeze({
  name: 'ember',
  description: 'Warm ambers and corals. High contrast on dark.',
  text: rgb(245, 232, 220),
  muted: rgb(154, 134, 120),
  border: rgb(88, 66, 56),
  brand: rgb(251, 146, 60),
  brandAlt: rgb(244, 114, 182),
  ok: rgb(163, 212, 110),
  warn: rgb(252, 211, 77),
  danger: rgb(239, 98, 98),
  active: rgb(251, 146, 60),
  accent: rgb(244, 114, 182),
});

const DAYLIGHT: Theme = Object.freeze({
  name: 'daylight',
  description: 'For light terminals, where the dark themes wash out.',
  text: rgb(30, 41, 59),
  muted: rgb(100, 116, 139),
  border: rgb(190, 200, 214),
  brand: rgb(13, 148, 136),
  brandAlt: rgb(109, 40, 217),
  ok: rgb(21, 128, 61),
  warn: rgb(180, 83, 9),
  danger: rgb(190, 18, 60),
  active: rgb(2, 132, 199),
  accent: rgb(124, 58, 237),
});

/**
 * Distinguishable without relying on red versus green, which is the pair the
 * most common forms of colour blindness collapse. Blue/orange carries the
 * ok/danger split instead, and the glyphs do the rest of the work.
 */
const CLARITY: Theme = Object.freeze({
  name: 'clarity',
  description: 'Blue and orange rather than green and red. Colour-blind safe.',
  text: rgb(233, 237, 243),
  muted: rgb(140, 150, 165),
  border: rgb(66, 76, 92),
  brand: rgb(102, 178, 255),
  brandAlt: rgb(240, 228, 66),
  ok: rgb(102, 178, 255),
  warn: rgb(240, 228, 66),
  danger: rgb(230, 126, 34),
  active: rgb(86, 180, 233),
  accent: rgb(204, 121, 167),
});

export const THEMES: ReadonlyMap<string, Theme> = new Map([
  [AURORA.name, AURORA],
  [MIDNIGHT.name, MIDNIGHT],
  [EMBER.name, EMBER],
  [DAYLIGHT.name, DAYLIGHT],
  [CLARITY.name, CLARITY],
]);

export const DEFAULT_THEME = AURORA;

/**
 * Resolve a theme by name, falling back rather than failing.
 *
 * A misspelled `AVISE_THEME` must not stop `avise status` from printing: the
 * person wanted their agents' state, not a lecture about an environment
 * variable. The fallback is silent here and surfaced by `avise doctor`.
 */
export function resolveTheme(name: string | undefined): Theme {
  if (name === undefined || name.trim() === '') return DEFAULT_THEME;
  return THEMES.get(name.trim().toLowerCase()) ?? DEFAULT_THEME;
}

/** True when the name names a theme. Used to report a bad one, not to pick. */
export function isKnownTheme(name: string): boolean {
  return THEMES.has(name.trim().toLowerCase());
}

export function themeNames(): string[] {
  return [...THEMES.keys()];
}
