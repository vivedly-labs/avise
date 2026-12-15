/**
 * Turning a colour and a string into bytes a terminal will render.
 *
 * One rule governs the whole file: a style is only ever emitted when the
 * terminal asked for it. At `level` 0 every function here returns its input
 * unchanged, byte for byte, so the plain-text path is not a second rendering
 * of the same thing -- it is the same rendering with the paint removed. That
 * is what keeps `avise status | grep` and the test assertions honest.
 */

import type { Capabilities, ColorLevel } from './capabilities.js';
import type { Rgb } from './theme.js';

const ESC = '\u001b[';
const RESET = `${ESC}0m`;

/** Matches a complete SGR sequence, for width measurement and stripping. */
const ANSI_RE = /\u001b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

// ----------------------------------------------------------------- downgrade

/**
 * RGB onto the xterm 256-colour cube.
 *
 * The cube is a 6x6x6 block starting at 16, plus a 24-step greyscale ramp at
 * 232. Near-grey colours are sent to the ramp, which has finer steps than the
 * cube's grey diagonal and so renders borders and muted text noticeably
 * cleaner.
 */
function toAnsi256(c: Rgb): number {
  const { r, g, b } = c;
  if (Math.abs(r - g) < 8 && Math.abs(g - b) < 8) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return Math.round(((r - 8) / 247) * 24) + 232;
  }
  const q = (v: number): number => Math.round((v / 255) * 5);
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
}

/**
 * RGB onto the 16 ANSI slots.
 *
 * Chooses by hue and lightness rather than nearest-RGB, because the 16 slots
 * are whatever the user's theme says they are: their "red" may be any red.
 * Picking by meaning keeps the result sane under a palette we cannot read.
 */
function toAnsi16(c: Rgb): number {
  const { r, g, b } = c;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const bright = lightness > 128;

  // Grey: black, the two greys, or white.
  if (max - min < 24) {
    if (lightness < 48) return 30;
    if (lightness < 128) return 90;
    if (lightness < 200) return 37;
    return 97;
  }

  let base: number;
  if (r === max) base = g > b ? (g > r * 0.7 ? 33 : 31) : 35;
  else if (g === max) base = b > r ? 36 : 32;
  else base = r > g ? 35 : 34;

  return bright ? base + 60 : base;
}

function fgSequence(c: Rgb, level: ColorLevel): string {
  if (level >= 3) return `${ESC}38;2;${c.r};${c.g};${c.b}m`;
  if (level === 2) return `${ESC}38;5;${toAnsi256(c)}m`;
  return `${ESC}${toAnsi16(c)}m`;
}

function bgSequence(c: Rgb, level: ColorLevel): string {
  if (level >= 3) return `${ESC}48;2;${c.r};${c.g};${c.b}m`;
  if (level === 2) return `${ESC}48;5;${toAnsi256(c)}m`;
  return `${ESC}${toAnsi16(c) + 10}m`;
}

// --------------------------------------------------------------- the painter

export interface Attrs {
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly inverse?: boolean;
  readonly strike?: boolean;
}

export class Painter {
  readonly #level: ColorLevel;

  constructor(caps: Pick<Capabilities, 'level'>) {
    this.#level = caps.level;
  }

  get enabled(): boolean {
    return this.#level > 0;
  }

  /** Foreground colour, with optional attributes. */
  fg(text: string, color: Rgb, attrs: Attrs = {}): string {
    if (this.#level === 0 || text === '') return text;
    return `${this.#attrs(attrs)}${fgSequence(color, this.#level)}${text}${RESET}`;
  }

  /** Background colour, for badges and selected rows. */
  bg(text: string, color: Rgb, fgColor?: Rgb, attrs: Attrs = {}): string {
    if (this.#level === 0 || text === '') return text;
    const front = fgColor !== undefined ? fgSequence(fgColor, this.#level) : '';
    return `${this.#attrs(attrs)}${bgSequence(color, this.#level)}${front}${text}${RESET}`;
  }

  /** Attributes with no colour: bold, dim and friends. */
  attr(text: string, attrs: Attrs): string {
    if (this.#level === 0 || text === '') return text;
    const a = this.#attrs(attrs);
    return a === '' ? text : `${a}${text}${RESET}`;
  }

  /**
   * A left-to-right colour ramp across the visible characters.
   *
   * Below truecolor this is deliberately not attempted: on the 256-cube a
   * gradient across a short word quantises to two or three bands and reads as
   * a rendering fault rather than an effect. A flat brand colour is better
   * than a broken gradient, so that is what the downgrade gives.
   */
  gradient(text: string, from: Rgb, to: Rgb, attrs: Attrs = {}): string {
    if (this.#level === 0 || text === '') return text;
    if (this.#level < 3) return this.fg(text, from, attrs);

    const chars = [...text];
    const span = Math.max(chars.length - 1, 1);
    const lead = this.#attrs(attrs);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i] as string;
      if (ch === ' ') {
        out += ch;
        continue;
      }
      const t = i / span;
      const c: Rgb = {
        r: Math.round(from.r + (to.r - from.r) * t),
        g: Math.round(from.g + (to.g - from.g) * t),
        b: Math.round(from.b + (to.b - from.b) * t),
      };
      out += `${lead}${fgSequence(c, this.#level)}${ch}`;
    }
    return `${out}${RESET}`;
  }

  #attrs(a: Attrs): string {
    if (this.#level === 0) return '';
    let s = '';
    if (a.bold === true) s += `${ESC}1m`;
    if (a.dim === true) s += `${ESC}2m`;
    if (a.italic === true) s += `${ESC}3m`;
    if (a.underline === true) s += `${ESC}4m`;
    if (a.inverse === true) s += `${ESC}7m`;
    if (a.strike === true) s += `${ESC}9m`;
    return s;
  }
}

// ------------------------------------------------------------------ measuring

/**
 * How many columns a string occupies.
 *
 * Three things make this more than `.length`: escape sequences occupy none,
 * CJK and emoji occupy two, and combining marks occupy none. Getting it wrong
 * does not corrupt one cell -- it shifts every column of a table to the right
 * of it, on exactly the rows containing a worktree path with a Japanese
 * directory name in it, which is the case this repository lives in.
 */
export function displayWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp === 0x200d) continue; // zero-width joiner
    if (isZeroWidth(cp)) continue;
    width += isWide(cp) ? 2 : 1;
  }
  return width;
}

function isZeroWidth(cp: number): boolean {
  return (
    cp === 0x00ad ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  );
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Pad to `width` columns, measuring display width rather than code units. */
export function pad(text: string, width: number, align: 'left' | 'right' = 'left'): string {
  const gap = width - displayWidth(text);
  if (gap <= 0) return text;
  const fill = ' '.repeat(gap);
  return align === 'left' ? text + fill : fill + text;
}

/**
 * Shorten to `width` columns, ending in an ellipsis.
 *
 * Truncates from the left for paths, because the distinguishing part of
 * `/a/very/long/path/to/pay.ts` is the end, and a list of paths all cut to
 * their shared prefix tells the reader nothing.
 *
 * `mark` is a parameter because a hardcoded U+2026 is a replacement box on
 * a console without Unicode -- and the cells that get truncated are the long
 * ones, so the damage lands on the most informative column. Its width is
 * measured rather than assumed to be 1, so an ASCII "..." still fits.
 */
export function truncate(
  text: string,
  width: number,
  from: 'end' | 'start' = 'end',
  mark = '…',
): string {
  if (displayWidth(text) <= width) return text;
  const markWidth = displayWidth(mark);
  if (width <= markWidth) {
    // No room for both a mark and a character: give back as much of the mark
    // as fits, so the cell still reads as cut rather than as a short value.
    return width <= 0 ? '' : mark.slice(0, width);
  }

  // Escape sequences are carried through rather than stripped. Cutting them
  // out would drop the colour from exactly the cells long enough to need
  // truncating -- so in a table the longest path, the one most worth
  // highlighting, would be the only uncoloured one. A reset is appended when
  // any styling was kept, so a cut mid-sequence cannot leak colour onto the
  // rest of the line.
  const tokens = tokenize(text);
  const budget = width - markWidth;
  let out = '';
  let used = 0;
  let styled = false;

  const take = (tok: Token): boolean => {
    if (tok.ansi) {
      out += tok.text;
      styled = true;
      return true;
    }
    const w = displayWidth(tok.text);
    if (used + w > budget) return false;
    out += tok.text;
    used += w;
    return true;
  };

  if (from === 'start') {
    let head = '';
    for (let i = tokens.length - 1; i >= 0; i--) {
      const tok = tokens[i] as Token;
      if (tok.ansi) {
        head = tok.text + head;
        styled = true;
        continue;
      }
      const w = displayWidth(tok.text);
      if (used + w > budget) break;
      head = tok.text + head;
      used += w;
    }
    return `${mark}${head}${styled ? '\u001b[0m' : ''}`;
  }

  for (const tok of tokens) {
    if (!take(tok)) break;
  }
  return `${out}${mark}${styled ? '\u001b[0m' : ''}`;
}

interface Token {
  readonly text: string;
  readonly ansi: boolean;
}

/** Split into escape sequences and single visible characters. */
function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    ANSI_RE.lastIndex = i;
    const m = ANSI_RE.exec(text);
    if (m !== null && m.index === i) {
      out.push({ text: m[0], ansi: true });
      i += m[0].length;
      continue;
    }
    const cp = text.codePointAt(i);
    const ch = cp === undefined ? text[i] ?? '' : String.fromCodePoint(cp);
    out.push({ text: ch, ansi: false });
    i += ch.length;
  }
  ANSI_RE.lastIndex = 0;
  return out;
}

/**
 * Wrap to `width` columns on word boundaries, preserving existing newlines.
 *
 * A word longer than the width is cut rather than allowed to overhang. The
 * things that trigger it here are exactly the things worth showing in full --
 * a scope key, a uuid, an absolute path - and none of them contain a space,
 * so word wrapping alone would hand back a line wider than the box drawn
 * around it and split the border down the side of the panel.
 */
export function wrap(text: string, width: number): string[] {
  const limit = Math.max(1, width);
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (paragraph === '') {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      if (word === '') continue;
      for (const piece of breakWord(word, limit)) {
        if (line === '') {
          line = piece;
        } else if (displayWidth(`${line} ${piece}`) <= limit) {
          line += ` ${piece}`;
        } else {
          out.push(line);
          line = piece;
        }
      }
    }
    if (line !== '') out.push(line);
  }
  return out;
}

/** Split a single word into chunks of at most `width` columns. */
function breakWord(word: string, width: number): string[] {
  if (displayWidth(word) <= width) return [word];
  const chunks: string[] = [];
  let cur = '';
  for (const ch of word) {
    if (displayWidth(cur + ch) > width) {
      chunks.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur !== '') chunks.push(cur);
  return chunks;
}
