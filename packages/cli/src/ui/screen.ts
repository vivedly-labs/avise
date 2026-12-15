/**
 * The live-screen driver: alternate buffer, diffed redraw, keyboard, teardown.
 *
 * A redrawing terminal view has three ways to go wrong, and all three are
 * about the terminal you leave behind rather than the one you draw:
 *
 *  1. Flicker. Clearing the screen and rewriting it every frame makes text crawl
 *     even at 10fps, because the terminal paints the blank. This writes only
 *     the lines that changed, so a still frame costs zero bytes.
 *  2. A wrecked terminal. Raw mode with no echo and a hidden cursor is a
 *     shell nobody can type into. Teardown is registered for every way a
 *     process can end, idempotently, so a crash restores the terminal too.
 *  3. Scrollback. Drawing a full-screen view into the main buffer destroys
 *     whatever the person had above it. The alternate buffer gives it back
 *     untouched on exit.
 *
 * Nothing here knows what avise is. It takes frames of strings.
 */

import type { Capabilities } from './capabilities.js';
import { displayWidth, truncate } from './style.js';

const ESC = '\u001b';
const CSI = `${ESC}[`;

/** Alternate screen buffer in / out. Preserves the user's scrollback. */
const ALT_ON = `${CSI}?1049h`;
const ALT_OFF = `${CSI}?1049l`;
const CURSOR_HIDE = `${CSI}?25l`;
const CURSOR_SHOW = `${CSI}?25h`;
const CLEAR_ALL = `${CSI}2J`;
const HOME = `${CSI}H`;

/** A decoded keypress. Enough for a dashboard, not a text editor. */
export interface Key {
  /** The printable character, or '' for a named key. */
  readonly ch: string;
  readonly name:
    | 'char'
    | 'up'
    | 'down'
    | 'left'
    | 'right'
    | 'enter'
    | 'escape'
    | 'backspace'
    | 'tab'
    | 'space'
    | 'ctrl-c'
    | 'unknown';
  readonly ctrl: boolean;
}

/**
 * Decode one chunk of raw stdin into keypresses.
 *
 * Exported because it is the part worth testing: a dashboard that mishandles
 * an arrow key sees `[`, `A` as two characters typed into a filter box.
 */
export function decodeKeys(chunk: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < chunk.length) {
    const c = chunk[i] as string;

    if (c === ESC) {
      const seq = chunk.slice(i);
      // CSI arrows and their application-cursor-mode (SS3) twins, which some
      // terminals send instead once an app has asked for them.
      const arrow = /^\u001b(?:\[|O)([ABCD])/.exec(seq);
      if (arrow) {
        const map = { A: 'up', B: 'down', C: 'right', D: 'left' } as const;
        keys.push({ ch: '', name: map[arrow[1] as 'A' | 'B' | 'C' | 'D'], ctrl: false });
        i += arrow[0].length;
        continue;
      }
      // Any other escape sequence: consume it whole rather than leaking its
      // bytes as typed characters. A bare ESC is the escape key.
      const other = /^\u001b\[[\d;?]*[A-Za-z~]/.exec(seq);
      if (other) {
        keys.push({ ch: '', name: 'unknown', ctrl: false });
        i += other[0].length;
        continue;
      }
      keys.push({ ch: '', name: 'escape', ctrl: false });
      i += 1;
      continue;
    }

    const code = chunk.charCodeAt(i);
    if (code === 3) keys.push({ ch: '', name: 'ctrl-c', ctrl: true });
    else if (code === 13 || code === 10) keys.push({ ch: '', name: 'enter', ctrl: false });
    else if (code === 127 || code === 8) keys.push({ ch: '', name: 'backspace', ctrl: false });
    else if (code === 9) keys.push({ ch: '', name: 'tab', ctrl: false });
    else if (code === 32) keys.push({ ch: ' ', name: 'space', ctrl: false });
    else if (code < 32) keys.push({ ch: String.fromCharCode(code + 96), name: 'char', ctrl: true });
    else keys.push({ ch: c, name: 'char', ctrl: false });
    i += 1;
  }
  return keys;
}

export interface ScreenOptions {
  readonly out?: NodeJS.WriteStream;
  readonly input?: NodeJS.ReadStream;
  /** Skip the alternate buffer and raw mode. For tests. */
  readonly inert?: boolean;
}

/**
 * A full-screen, diff-rendered view.
 *
 * `render` takes the whole frame every time: callers describe what the screen
 * should look like and never track what it currently looks like. The diffing
 * is this class's problem, which is the only way the two stay in step.
 */
export class Screen {
  private readonly out: NodeJS.WriteStream;
  private readonly input: NodeJS.ReadStream;
  private readonly inert: boolean;
  private prev: string[] = [];
  private started = false;
  private stopped = false;
  private readonly keyHandlers: Array<(k: Key) => void> = [];
  private readonly resizeHandlers: Array<() => void> = [];
  private onResize?: () => void;
  private onData?: (b: Buffer | string) => void;
  private readonly teardown: () => void;

  constructor(opts: ScreenOptions = {}) {
    this.out = opts.out ?? process.stdout;
    this.input = opts.input ?? process.stdin;
    this.inert = opts.inert ?? false;
    // Bound once so every exit path removes the same listener.
    this.teardown = () => this.stop();
  }

  get rows(): number {
    return this.out.rows ?? 24;
  }

  get columns(): number {
    return this.out.columns ?? 80;
  }

  onKey(fn: (k: Key) => void): void {
    this.keyHandlers.push(fn);
  }

  onResized(fn: () => void): void {
    this.resizeHandlers.push(fn);
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    if (!this.inert) {
      this.out.write(ALT_ON + CURSOR_HIDE + CLEAR_ALL + HOME);

      if (this.input.isTTY) {
        this.input.setRawMode(true);
        this.input.resume();
        this.input.setEncoding('utf8');
        this.onData = (buf) => {
          for (const k of decodeKeys(String(buf))) {
            for (const fn of this.keyHandlers) fn(k);
          }
        };
        this.input.on('data', this.onData);
      }

      this.onResize = () => {
        // A resize invalidates every line: the terminal has reflowed and our
        // record of what is on screen no longer describes it.
        this.prev = [];
        for (const fn of this.resizeHandlers) fn();
      };
      this.out.on('resize', this.onResize);
    }

    // Every way this process can end, so the terminal is never left raw.
    process.once('exit', this.teardown);
    process.once('SIGINT', this.teardown);
    process.once('SIGTERM', this.teardown);
    process.once('SIGHUP', this.teardown);
  }

  /**
   * Draw a frame. Only lines that differ from the last frame are written.
   *
   * Lines are hard-truncated to the terminal width: a line one column too
   * long wraps, every row below it shifts up, and the diff then disagrees
   * with the screen for as long as the view is open.
   */
  render(lines: readonly string[]): void {
    if (this.stopped) return;
    const width = this.columns;
    const height = this.rows;

    const frame: string[] = [];
    for (let i = 0; i < height; i++) {
      const raw = lines[i] ?? '';
      frame.push(displayWidth(raw) > width ? truncate(raw, width) : raw);
    }

    if (this.inert) {
      this.prev = frame;
      return;
    }

    let buf = '';
    for (let i = 0; i < height; i++) {
      if (this.prev[i] === frame[i]) continue;
      // Row is 1-based; clear to end of line so a shorter line does not
      // leave the tail of the longer one it replaced.
      buf += `${CSI}${i + 1};1H${CSI}2K${frame[i] as string}`;
    }
    if (buf !== '') this.out.write(buf);
    this.prev = frame;
  }

  /** The last frame as rendered. For tests and for a final still frame. */
  lastFrame(): string[] {
    return [...this.prev];
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;

    if (!this.inert) {
      if (this.onData) this.input.off('data', this.onData);
      if (this.onResize) this.out.off('resize', this.onResize);
      if (this.input.isTTY) {
        this.input.setRawMode(false);
        this.input.pause();
      }
      this.out.write(CURSOR_SHOW + ALT_OFF);
    }

    process.off('exit', this.teardown);
    process.off('SIGINT', this.teardown);
    process.off('SIGTERM', this.teardown);
    process.off('SIGHUP', this.teardown);
  }
}

/**
 * Whether a live view can run at all.
 *
 * `avise watch` in a pipe or a CI log would emit thousands of escape
 * sequences into a file nobody can read. Callers fall back to a single
 * static frame instead.
 */
export function canRunLive(caps: Capabilities): boolean {
  return caps.tty && caps.interactive;
}
