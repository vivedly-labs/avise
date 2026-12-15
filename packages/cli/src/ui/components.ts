/**
 * The drawing kit: glyphs, rules, panels, tables, meters and badges.
 *
 * Each component takes a `Ui` and returns strings. Nothing here writes to a
 * stream, so every component is testable by calling it, and the same code
 * renders to a terminal, to a string in a test, and into the text a tool
 * returns to an agent.
 */

import type { Capabilities } from './capabilities.js';
import { Painter, displayWidth, pad, truncate, wrap } from './style.js';
import type { Rgb, Theme } from './theme.js';

export interface Glyphs {
  readonly ok: string;
  readonly warn: string;
  readonly error: string;
  readonly info: string;
  readonly bullet: string;
  readonly arrow: string;
  readonly held: string;
  readonly free: string;
  readonly blocked: string;
  readonly h: string;
  readonly v: string;
  readonly tl: string;
  readonly tr: string;
  readonly bl: string;
  readonly br: string;
  readonly teeL: string;
  readonly teeR: string;
  readonly full: string;
  readonly partial: readonly string[];
  readonly empty: string;
  readonly spinner: readonly string[];
  readonly ellipsis: string;
}

const UNICODE: Glyphs = Object.freeze({
  ok: '●',
  warn: '▲',
  error: '✕',
  info: '•',
  bullet: '·',
  arrow: '→',
  held: '▰',
  free: '▱',
  blocked: '⬢',
  h: '─',
  v: '│',
  tl: '╭',
  tr: '╮',
  bl: '╰',
  br: '╯',
  teeL: '├',
  teeR: '┤',
  full: '█',
  partial: Object.freeze(['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']),
  empty: '░',
  spinner: Object.freeze(['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']),
  ellipsis: '…',
});

const ASCII: Glyphs = Object.freeze({
  ok: '*',
  warn: '!',
  error: 'x',
  info: '-',
  bullet: '-',
  arrow: '->',
  held: '#',
  free: '.',
  blocked: 'X',
  h: '-',
  v: '|',
  tl: '+',
  tr: '+',
  bl: '+',
  br: '+',
  teeL: '+',
  teeR: '+',
  full: '#',
  partial: Object.freeze(['']),
  empty: '.',
  spinner: Object.freeze(['|', '/', '-', '\\']),
  ellipsis: '...',
});

/**
 * Everything a renderer needs: what the terminal can do, which colours mean
 * what, and the two helpers that depend on both.
 */
export class Ui {
  readonly caps: Capabilities;
  readonly theme: Theme;
  readonly paint: Painter;
  readonly g: Glyphs;

  constructor(caps: Capabilities, theme: Theme) {
    this.caps = caps;
    this.theme = theme;
    this.paint = new Painter(caps);
    this.g = caps.unicode ? UNICODE : ASCII;
  }

  get width(): number {
    return this.caps.width;
  }

  // ------------------------------------------------------------- shorthands

  ok(s: string): string {
    return this.paint.fg(s, this.theme.ok);
  }
  warn(s: string): string {
    return this.paint.fg(s, this.theme.warn);
  }
  danger(s: string): string {
    return this.paint.fg(s, this.theme.danger);
  }
  active(s: string): string {
    return this.paint.fg(s, this.theme.active);
  }
  accent(s: string): string {
    return this.paint.fg(s, this.theme.accent);
  }
  muted(s: string): string {
    return this.paint.fg(s, this.theme.muted);
  }
  border(s: string): string {
    return this.paint.fg(s, this.theme.border);
  }
  bold(s: string): string {
    return this.paint.attr(s, { bold: true });
  }
  brand(s: string): string {
    return this.paint.gradient(s, this.theme.brand, this.theme.brandAlt, { bold: true });
  }

  // ------------------------------------------------------------- components

  /**
   * Emphasised brand text.
   *
   * One call rather than `bold(fg(...))`: each painter call closes with a
   * full reset, so nesting them emits the inner reset first and cancels the
   * outer attribute. Bold-coloured text has to be requested in a single call
   * or it silently renders un-bold.
   */
  #strong(s: string, color: Rgb = this.theme.brand): string {
    return this.paint.fg(s, color, { bold: true });
  }

  /** A full-width horizontal rule, optionally with a title set into it. */
  /**
   * Shorten text for this terminal, with an ellipsis it can actually draw.
   * Every renderer should cut through here rather than calling 
   * directly, so no screen mixes a Unicode mark into an ASCII frame.
   */
  cut(text: string, width: number, from: 'end' | 'start' = 'end'): string {
    return truncate(text, width, from, this.g.ellipsis);
  }

  rule(title?: string): string {
    const w = this.width;
    if (title === undefined || title === '') {
      return this.border(this.g.h.repeat(w));
    }
    const label = ` ${title} `;
    const lead = 2;
    const rest = Math.max(w - lead - displayWidth(label), 0);
    return (
      this.border(this.g.h.repeat(lead)) +
      this.#strong(label) +
      this.border(this.g.h.repeat(rest))
    );
  }

  /**
   * A section heading: the label, then a rule filling the rest of the line.
   * Cheaper than a box and it scans better in a tall `avise status`, where a
   * boxed section per group would be more border than content.
   */
  heading(label: string, suffix?: number | string): string {
    const upper = label.toUpperCase();
    const tail = suffix === undefined ? '' : String(suffix);

    // With no colour the rule is dropped entirely. A line of dashes is
    // structure a colour can carry for free, but in a pipe, a log or a
    // redirected file it is just characters in the way of whatever is
    // reading the output.
    if (!this.paint.enabled) return tail === '' ? upper : `${upper}  ${tail}`;

    const name = this.#strong(upper);
    const shown = tail === '' ? '' : ` ${this.muted(tail)}`;
    const used = displayWidth(upper) + (tail === '' ? 0 : tail.length + 1);
    const fill = Math.max(this.width - used - 1, 0);
    return `${name}${shown} ${this.border(this.g.h.repeat(fill))}`;
  }

  /** A rounded panel around pre-rendered lines. */
  panel(lines: readonly string[], opts: { title?: string; color?: Rgb } = {}): string[] {
    const color = opts.color ?? this.theme.border;
    const inner = this.width - 4;
    const body = lines.flatMap((l) => (displayWidth(l) > inner ? wrap(l, inner) : [l]));

    const top =
      opts.title !== undefined
        ? this.paint.fg(`${this.g.tl}${this.g.h}`, color) +
          this.#strong(` ${opts.title} `, color) +
          this.paint.fg(
            this.g.h.repeat(Math.max(this.width - 5 - displayWidth(opts.title), 0)) + this.g.tr,
            color,
          )
        : this.paint.fg(this.g.tl + this.g.h.repeat(this.width - 2) + this.g.tr, color);

    const out = [top];
    for (const line of body) {
      const v = this.paint.fg(this.g.v, color);
      out.push(`${v} ${pad(line, inner)} ${v}`);
    }
    out.push(this.paint.fg(this.g.bl + this.g.h.repeat(this.width - 2) + this.g.br, color));
    return out;
  }

  /**
   * A filled pill. Falls back to `[TEXT]` without colour, because an inverse
   * block with no background rendered is indistinguishable from body text.
   */
  badge(text: string, color: Rgb): string {
    if (!this.paint.enabled) return `[${text}]`;
    return this.paint.bg(` ${text} `, color, pickContrast(color), { bold: true });
  }

  /**
   * A proportion bar. Uses eighth-block characters for sub-cell precision
   * where unicode is available, so a bar an eighth of a cell wide is still
   * visibly nonzero rather than rounding away to nothing.
   */
  meter(fraction: number, width: number, color: Rgb): string {
    const f = Math.max(0, Math.min(1, fraction));
    const exact = f * width;
    const whole = Math.floor(exact);
    const rest = exact - whole;

    let bar = this.g.full.repeat(whole);
    if (this.caps.unicode && this.g.partial.length > 1) {
      const idx = Math.floor(rest * this.g.partial.length);
      if (idx > 0) bar += this.g.partial[idx] as string;
    }
    const used = displayWidth(bar);
    return (
      this.paint.fg(bar, color) + this.muted(this.g.empty.repeat(Math.max(width - used, 0)))
    );
  }

  /** `  label  value` with the labels aligned into a column. */
  kv(pairs: ReadonlyArray<readonly [string, string]>, indent = 2): string[] {
    const w = pairs.reduce((m, [k]) => Math.max(m, displayWidth(k)), 0);
    return pairs.map(
      ([k, v]) => `${' '.repeat(indent)}${this.muted(pad(k, w))}  ${v}`,
    );
  }

  /**
   * A table that fits the terminal.
   *
   * Columns are measured, then over-wide ones are shrunk largest-first until
   * the whole thing fits. A table that wraps is unreadable, and one that
   * silently runs off the right edge hides the column someone needed.
   */
  table(
    headers: readonly string[],
    rows: ReadonlyArray<readonly string[]>,
    opts: {
      align?: ReadonlyArray<'left' | 'right'>;
      truncateFrom?: ReadonlyArray<'end' | 'start'>;
      indent?: number;
    } = {},
  ): string[] {
    if (rows.length === 0) return [];
    const indent = opts.indent ?? 2;
    const gap = 2;
    const cols = headers.length;

    const widths = headers.map((h, i) =>
      Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ''))),
    );

    const budget = this.width - indent - gap * (cols - 1);
    let total = widths.reduce((a, b) => a + b, 0);
    while (total > budget) {
      let widest = 0;
      for (let i = 1; i < cols; i++) {
        if ((widths[i] as number) > (widths[widest] as number)) widest = i;
      }
      if ((widths[widest] as number) <= 6) break;
      widths[widest] = (widths[widest] as number) - 1;
      total--;
    }

    // `pad` measures display width, which already discounts escape
    // sequences, so the cell is padded to `w` and nothing is added for the
    // bytes the colour costs. Compensating here as well double-counts them,
    // and every column right of a coloured cell drifts.
    const line = (cells: readonly string[], styler: (s: string) => string): string => {
      const parts = cells.map((c, i) => {
        const w = widths[i] as number;
        const cut = this.cut(c, w, opts.truncateFrom?.[i] ?? 'end');
        return pad(styler(cut), w, opts.align?.[i] ?? 'left');
      });
      // Final guarantee. The shrink loop above refuses to take a column
      // below six columns, so a table with many columns in a narrow
      // terminal can still come out over width; a row one column too wide
      // wraps and shifts every row below it.
      const row = ' '.repeat(indent) + parts.join(' '.repeat(gap)).trimEnd();
      return this.cut(row, this.width);
    };

    const out = [line(headers, (s) => this.paint.fg(s, this.theme.muted, { bold: true }))];
    for (const r of rows) out.push(line(r, (s) => s));
    return out;
  }

  /** One status line: a coloured glyph, a label, and an explanation. */
  statusLine(kind: 'ok' | 'warn' | 'error' | 'info', label: string, detail?: string): string {
    const map = {
      ok: [this.g.ok, this.theme.ok],
      warn: [this.g.warn, this.theme.warn],
      error: [this.g.error, this.theme.danger],
      info: [this.g.info, this.theme.active],
    } as const;
    const [glyph, color] = map[kind];
    const head = `  ${this.paint.fg(glyph, color)} ${label}`;
    return detail === undefined ? head : `${head}  ${this.muted(detail)}`;
  }

  /** Indented continuation under a status line, wrapped to the terminal. */
  note(text: string, indent = 6): string[] {
    return wrap(text, this.width - indent).map((l) => ' '.repeat(indent) + this.muted(l));
  }

  /**
   * The wordmark.
   *
   * Big block letters at full width, a gradient one-liner when the terminal
   * is narrow, and the bare word when there is no colour -- at which point
   * ASCII art is just five lines of punctuation in the way.
   */
  wordmark(tagline?: string): string[] {
    if (!this.paint.enabled || !this.caps.unicode || this.width < 54) {
      return tagline === undefined ? ['avise'] : [`avise ${this.g.bullet} ${tagline}`];
    }
    const art = [
      '  ▄▀█ █ █ █ █▀ █▀▀',
      '  █▀█ ▀▄▀ █ ▄█ ██▄',
    ];
    const out = art.map((l) =>
      this.paint.gradient(l, this.theme.brand, this.theme.brandAlt, { bold: true }),
    );
    if (tagline !== undefined) out.push(`  ${this.muted(tagline)}`);
    return out;
  }
}

/**
 * Black or white text on a given background, by perceived luminance.
 *
 * The coefficients are the Rec. 601 luma weights: green dominates perceived
 * brightness, so a mid green needs dark text where a mid blue of the same RGB
 * magnitude needs light text.
 */
function pickContrast(bg: Rgb): Rgb {
  const luma = (0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b) / 255;
  return luma > 0.55 ? { r: 16, g: 18, b: 24 } : { r: 248, g: 250, b: 252 };
}
