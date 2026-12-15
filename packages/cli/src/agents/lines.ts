/**
 * Turning a child process's stdout into lines, and keeping a bounded history.
 *
 * Two problems that look trivial and are not:
 *
 *  1. **Chunks are not lines.** `child.stdout` delivers whatever the OS pipe
 *     buffer happened to hold. A single JSON event from an agent can arrive
 *     in four chunks, and two events can arrive in one. Parsing per chunk
 *     produces a stream of truncated JSON and a UI full of parse errors that
 *     look like the agent is broken.
 *  2. **History is unbounded and the screen is not.** An agent working for an
 *     hour emits tens of thousands of lines. Keeping them all to show the last
 *     twenty is a leak with a view attached, so the history is a ring.
 *
 * Both are solved here, with no knowledge of what the lines mean. The meaning
 * is `protocol.ts`'s problem.
 */

/**
 * Strip every escape sequence and control character a child could emit.
 *
 * Deliberately not `stripAnsi` from the UI layer. That one matches SGR
 * sequences only, which is exactly right for its job — measuring the width of
 * avise's own output, which never emits anything else. Child output is a
 * different problem: an agent, or a command an agent ran, can emit cursor
 * moves, scroll regions, an alternate-buffer switch or an OSC title change,
 * and `stripAnsi` would pass all of them through. One `ESC[2J` stored here is
 * a cleared screen the next time this line is drawn, and in a diffed
 * full-screen view the frame never recovers — avise's record of what is on
 * screen no longer describes it, so every row below stays wrong until the
 * view is closed.
 *
 * Three families, then the leftovers:
 *   - CSI: `ESC [` … final byte in @–~
 *   - OSC: `ESC ]` … BEL or ST, which is how titles and hyperlinks arrive
 *   - two-character sequences: `ESC` plus one byte, which covers `ESC c`
 *     (full reset) and the charset selections
 */
const CSI = /\u001b\[[\d;?!"'$ >]*[@-~]/g;
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
const TWO_CHAR = /\u001b[@-Z\\-_a-z]/g;
// Everything but tab, which is legitimate inside a line of output.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/g;

export function sanitize(text: string): string {
  return text
    .replace(OSC, '')
    .replace(CSI, '')
    .replace(TWO_CHAR, '')
    .replace(/\u001b/g, '')
    .replace(CONTROL, '');
}

/**
 * The longest partial line held before it is forced out as one.
 *
 * A process that writes megabytes with no newline is not hypothetical: it is
 * what a binary file catted by mistake looks like. Without a cap the
 * assembler buffers all of it waiting for a delimiter that never comes.
 */
export const MAX_LINE = 64 * 1024;

/**
 * Splits a byte stream into lines across chunk boundaries.
 *
 * `\r` is handled as a rewrite rather than a newline. Progress output ("12%\r
 * 34%\r") is one logical line the writer keeps replacing; treating each `\r`
 * as a line break turns a single progress indicator into a hundred rows of
 * scrollback, which is exactly the noise this view exists to remove.
 */
export class LineAssembler {
  #partial = '';
  /** Lines forced out by the length cap, counted so it can be reported. */
  #truncated = 0;

  get pending(): string {
    return this.#partial;
  }

  get truncatedCount(): number {
    return this.#truncated;
  }

  /** Feed a chunk; returns the complete lines it finished. */
  push(chunk: string): string[] {
    const out: string[] = [];
    let buf = this.#partial + chunk;

    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      let line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      // A `\r\n` pair: drop the carriage return. A `\r` earlier in the line
      // was a rewrite, so only the text after the last one survives.
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const lastCr = line.lastIndexOf('\r');
      if (lastCr !== -1) line = line.slice(lastCr + 1);
      out.push(line);
    }

    // Force out an over-long partial rather than buffering it forever. Cut at
    // the cap, keep the remainder: the next cap's worth becomes its own line.
    while (buf.length > MAX_LINE) {
      out.push(buf.slice(0, MAX_LINE));
      buf = buf.slice(MAX_LINE);
      this.#truncated++;
    }

    this.#partial = buf;
    return out;
  }

  /**
   * Flush whatever is left when the stream ends.
   *
   * A process that exits without a trailing newline still said something, and
   * for a one-line error message that last line is the whole diagnosis.
   */
  flush(): string[] {
    if (this.#partial === '') return [];
    const last = this.#partial;
    this.#partial = '';
    const lastCr = last.lastIndexOf('\r');
    return [lastCr === -1 ? last : last.slice(lastCr + 1)];
  }
}

/** What a transcript line is, beyond its text. Drives colour and filtering. */
export type LineKind =
  | 'text'
  | 'thinking'
  | 'tool'
  | 'result'
  | 'notice'
  | 'error'
  | 'raw'
  | 'echo';

export interface TranscriptLine {
  readonly seq: number;
  readonly at: number;
  readonly kind: LineKind;
  readonly text: string;
  /** For 'tool': the tool's name, so the renderer can set it apart. */
  readonly label?: string;
}

/**
 * A bounded, append-only history of one agent's output.
 *
 * Fixed capacity with a monotonic sequence number, so the view can say "4,912
 * lines" while holding four hundred. The sequence is also how the renderer
 * knows whether anything changed without comparing arrays.
 */
export class Transcript {
  readonly capacity: number;
  #lines: TranscriptLine[] = [];
  #seq = 0;
  #dropped = 0;

  constructor(capacity = 2000) {
    // A capacity below one would make `push` drop what it just added, and the
    // view would show an empty transcript for a talkative agent.
    this.capacity = Math.max(1, capacity);
  }

  get length(): number {
    return this.#lines.length;
  }

  /** Lines ever written, including those the ring has dropped. */
  get total(): number {
    return this.#seq;
  }

  get dropped(): number {
    return this.#dropped;
  }

  push(kind: LineKind, text: string, at: number, label?: string): TranscriptLine {
    const line: TranscriptLine = {
      seq: ++this.#seq,
      at,
      kind,
      // Sanitised on the way in rather than on the way out. A stray escape
      // stored is a stray escape eventually rendered, and there are many more
      // paths out of a transcript than into one.
      text: sanitize(text),
      ...(label !== undefined ? { label } : {}),
    };
    this.#lines.push(line);
    if (this.#lines.length > this.capacity) {
      this.#lines.splice(0, this.#lines.length - this.capacity);
      this.#dropped++;
    }
    return line;
  }

  /** The last `n` lines, oldest first. */
  tail(n: number): TranscriptLine[] {
    if (n <= 0) return [];
    return this.#lines.slice(Math.max(0, this.#lines.length - n));
  }

  /** A window ending `fromEnd` lines back, for scrolling up through history. */
  window(n: number, fromEnd: number): TranscriptLine[] {
    if (n <= 0) return [];
    const end = Math.max(0, this.#lines.length - Math.max(0, fromEnd));
    return this.#lines.slice(Math.max(0, end - n), end);
  }

  all(): readonly TranscriptLine[] {
    return this.#lines;
  }
}
