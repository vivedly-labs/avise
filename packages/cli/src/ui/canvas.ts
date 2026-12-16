/**
 * A character canvas: a 2-D grid that sprites are composited onto.
 *
 * The strip in `avise watch` could place pets by printing a row and padding
 * between them, because pets only ever moved along one axis and never
 * overlapped. A roaming pet breaks both assumptions at once -- it has a `y`,
 * and two pets will sooner or later want the same cell -- and string
 * concatenation has no answer for either. So the frame is built as cells and
 * flattened once at the end.
 *
 * Three properties the renderers depend on:
 *
 *  - **Clipping, not crashing.** Everything takes an arbitrary x/y and draws
 *    only the part that lands inside. A pet that wanders off the edge during
 *    a resize must come back when the terminal grows, not throw on the frame
 *    where its coordinate was briefly out of range.
 *  - **Z-order.** A blocked pet has to be drawn over a sleeping one, never
 *    under it. Painter's algorithm with an explicit z per write, so the
 *    result does not depend on the order the caller happened to iterate in.
 *  - **Colour per cell, emitted in runs.** One escape sequence per colour
 *    change rather than per character. A 120x30 canvas is 3600 cells, and
 *    wrapping each one individually is about 40 KB of escapes per frame --
 *    enough to make a 60 ms redraw visibly tear.
 *
 * Deliberately ASCII-width only: every glyph written here is assumed one
 * column. The pets are drawn from the emoticon cast in `pets.ts` for exactly
 * this reason, so the assumption holds. Wide graphemes would need a
 * two-cell-per-grapheme model and would misalign on the terminals that
 * disagree about emoji width.
 */

import type { Rgb } from './theme.js';
import type { Painter } from './style.js';

interface Cell {
  readonly ch: string;
  readonly color: Rgb | null;
  readonly bold: boolean;
  /** Painter's algorithm: a higher z wins the cell. */
  readonly z: number;
}

const BLANK: Cell = Object.freeze({ ch: ' ', color: null, bold: false, z: -Infinity });

export interface DrawOptions {
  readonly color?: Rgb | undefined;
  readonly bold?: boolean | undefined;
  readonly z?: number | undefined;
  /**
   * Treat spaces in the source as see-through rather than as paint.
   *
   * On by default, and it is what makes a sprite a sprite: `/o_o\` drawn over
   * grass should show grass in the gaps of a multi-row body, not punch a
   * rectangle of blank cells out of the scene. Turned off for things that
   * genuinely own their rectangle, like a speech bubble, which must not have
   * the scenery showing through the middle of the text.
   */
  readonly transparent?: boolean | undefined;
}

export class Canvas {
  readonly width: number;
  readonly height: number;
  readonly #cells: Cell[];

  constructor(width: number, height: number) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.#cells = new Array<Cell>(this.width * this.height).fill(BLANK);
  }

  /** One character. The primitive everything else is built from. */
  set(x: number, y: number, ch: string, opts: DrawOptions = {}): void {
    const cx = Math.round(x);
    const cy = Math.round(y);
    if (cx < 0 || cy < 0 || cx >= this.width || cy >= this.height) return;
    if (ch === '') return;

    const z = opts.z ?? 0;
    const i = cy * this.width + cx;
    const prev = this.#cells[i] as Cell;
    // Equal z lets a later write win, so a caller drawing a sprite's own
    // rows in order does not have to invent a z per row.
    if (z < prev.z) return;

    this.#cells[i] = {
      ch,
      color: opts.color ?? null,
      bold: opts.bold ?? false,
      z,
    };
  }

  /** A string on one row, left to right from `x`. */
  text(x: number, y: number, text: string, opts: DrawOptions = {}): void {
    const transparent = opts.transparent ?? true;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i] as string;
      if (transparent && ch === ' ') continue;
      this.set(x + i, y, ch, opts);
    }
  }

  /** Several rows sharing a top-left corner. The shape of a sprite. */
  sprite(x: number, y: number, rows: readonly string[], opts: DrawOptions = {}): void {
    for (let r = 0; r < rows.length; r++) {
      this.text(x, y + r, rows[r] as string, opts);
    }
  }

  /**
   * Flatten to lines ready for `Screen.render`.
   *
   * Trailing blanks are trimmed because the screen pads every line to the
   * terminal width anyway, and a frame of mostly-empty canvas is otherwise
   * thousands of spaces of padding that exist only to be overwritten.
   */
  toLines(paint: Painter): string[] {
    const out: string[] = [];
    for (let y = 0; y < this.height; y++) {
      let line = '';
      let runText = '';
      let runColor: Rgb | null = null;
      let runBold = false;
      let started = false;

      const flush = (): void => {
        if (runText === '') return;
        line +=
          runColor === null
            ? runBold
              ? paint.attr(runText, { bold: true })
              : runText
            : paint.fg(runText, runColor, runBold ? { bold: true } : {});
        runText = '';
      };

      // Find the last painted column so the row can stop there.
      let last = -1;
      for (let x = this.width - 1; x >= 0; x--) {
        if ((this.#cells[y * this.width + x] as Cell).ch !== ' ') {
          last = x;
          break;
        }
      }

      for (let x = 0; x <= last; x++) {
        const c = this.#cells[y * this.width + x] as Cell;
        const sameColor =
          runColor === null
            ? c.color === null
            : c.color !== null &&
              c.color.r === runColor.r &&
              c.color.g === runColor.g &&
              c.color.b === runColor.b;
        if (!started || !sameColor || c.bold !== runBold) {
          flush();
          runColor = c.color;
          runBold = c.bold;
          started = true;
        }
        runText += c.ch;
      }
      flush();
      out.push(line);
    }
    return out;
  }

  /** The raw characters, uncoloured. What a test asserts against. */
  toPlain(): string[] {
    const out: string[] = [];
    for (let y = 0; y < this.height; y++) {
      let line = '';
      for (let x = 0; x < this.width; x++) {
        line += (this.#cells[y * this.width + x] as Cell).ch;
      }
      out.push(line.replace(/\s+$/u, ''));
    }
    return out;
  }
}
