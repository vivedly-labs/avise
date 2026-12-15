/**
 * A one-line text field for a full-screen view.
 *
 * The screen driver hides the real cursor and writes whole lines, so the
 * caret cannot be the terminal's: it is a character this draws. That turns
 * out to be the easier contract anyway, because it makes the whole editor a
 * pure function of its state and testable without a terminal.
 *
 * Deliberately not a text editor. It is the composer in a chat window: one
 * line, horizontal scrolling, the handful of control keys muscle memory
 * expects (ctrl-a, ctrl-e, ctrl-w, ctrl-u, ctrl-k), and a history you walk
 * with the arrows. Anything more is a different program.
 */

import { displayWidth } from './style.js';
import type { Key } from './screen.js';

export interface EditorView {
  /** The visible slice of the value, already fitted to the width. */
  readonly text: string;
  /** Where the caret sits within `text`, in code units. */
  readonly caret: number;
  /** True when the value extends past the left edge of the window. */
  readonly scrolledLeft: boolean;
  readonly scrolledRight: boolean;
}

export class LineEditor {
  #value = '';
  #cursor = 0;
  /** Oldest first. The current draft is never in here. */
  #history: string[] = [];
  /** -1 means "editing a new line"; otherwise an index into history. */
  #historyAt = -1;
  /** The draft set aside while walking back through history. */
  #draft = '';
  readonly historyLimit: number;

  constructor(opts: { history?: readonly string[]; historyLimit?: number } = {}) {
    this.#history = [...(opts.history ?? [])];
    this.historyLimit = Math.max(1, opts.historyLimit ?? 100);
  }

  get value(): string {
    return this.#value;
  }

  get cursor(): number {
    return this.#cursor;
  }

  get isEmpty(): boolean {
    return this.#value.trim() === '';
  }

  history(): readonly string[] {
    return this.#history;
  }

  clear(): void {
    this.#value = '';
    this.#cursor = 0;
    this.#historyAt = -1;
    this.#draft = '';
  }

  set(value: string): void {
    this.#value = value;
    this.#cursor = value.length;
  }

  /**
   * Files the current value in history and empties the field.
   *
   * Consecutive duplicates are collapsed: re-sending the same prompt twice is
   * a normal thing to do and it should not cost two slots of a history you
   * walk with one key.
   */
  commit(): string {
    const sent = this.#value;
    if (sent.trim() !== '' && this.#history[this.#history.length - 1] !== sent) {
      this.#history.push(sent);
      if (this.#history.length > this.historyLimit) {
        this.#history.splice(0, this.#history.length - this.historyLimit);
      }
    }
    this.clear();
    return sent;
  }

  /**
   * Apply a keypress. Returns `'submit'` when the line should be sent,
   * `'cancel'` to leave the field, `'edit'` when the value changed, and
   * `'pass'` when this key is not the editor's business — which is how the
   * caller keeps its own shortcuts working while a field has focus.
   */
  handle(k: Key): 'submit' | 'cancel' | 'edit' | 'pass' {
    if (k.name === 'enter') return 'submit';
    if (k.name === 'escape') return 'cancel';
    // Ctrl-C in a composer empties the line rather than quitting, the way
    // every shell does. Quitting on it would mean a half-typed prompt could
    // tear down the whole view, and the agents with it.
    if (k.name === 'ctrl-c') {
      if (this.#value === '') return 'cancel';
      this.clear();
      return 'edit';
    }

    if (k.name === 'backspace') {
      if (this.#cursor > 0) {
        this.#value = this.#value.slice(0, this.#cursor - 1) + this.#value.slice(this.#cursor);
        this.#cursor--;
      }
      return 'edit';
    }
    if (k.name === 'left') {
      this.#cursor = Math.max(0, this.#cursor - 1);
      return 'edit';
    }
    if (k.name === 'right') {
      this.#cursor = Math.min(this.#value.length, this.#cursor + 1);
      return 'edit';
    }
    if (k.name === 'up') {
      this.#walk(-1);
      return 'edit';
    }
    if (k.name === 'down') {
      this.#walk(1);
      return 'edit';
    }
    if (k.name === 'space') {
      this.#insert(' ');
      return 'edit';
    }

    if (k.ctrl && k.name === 'char') {
      switch (k.ch) {
        case 'a':
          this.#cursor = 0;
          return 'edit';
        case 'e':
          this.#cursor = this.#value.length;
          return 'edit';
        case 'u':
          this.#value = this.#value.slice(this.#cursor);
          this.#cursor = 0;
          return 'edit';
        case 'k':
          this.#value = this.#value.slice(0, this.#cursor);
          return 'edit';
        case 'w': {
          const head = this.#value.slice(0, this.#cursor);
          const kept = head.replace(/\S*\s*$/, '');
          this.#value = kept + this.#value.slice(this.#cursor);
          this.#cursor = kept.length;
          return 'edit';
        }
        default:
          return 'pass';
      }
    }

    if (k.name === 'char' && k.ch !== '') {
      this.#insert(k.ch);
      return 'edit';
    }
    return 'pass';
  }

  #insert(ch: string): void {
    this.#value = this.#value.slice(0, this.#cursor) + ch + this.#value.slice(this.#cursor);
    this.#cursor += ch.length;
    // Typing abandons the history walk: the line is now the user's own.
    this.#historyAt = -1;
  }

  #walk(delta: number): void {
    if (this.#history.length === 0) return;
    if (this.#historyAt === -1) {
      if (delta > 0) return;
      this.#draft = this.#value;
      this.#historyAt = this.#history.length - 1;
    } else {
      const next = this.#historyAt + (delta < 0 ? -1 : 1);
      if (next < 0) return;
      if (next >= this.#history.length) {
        this.#historyAt = -1;
        this.set(this.#draft);
        return;
      }
      this.#historyAt = next;
    }
    this.set(this.#history[this.#historyAt] as string);
  }

  /**
   * The slice to draw, with the caret kept inside it.
   *
   * Measured in display columns rather than code units, because a prompt with
   * a CJK path in it is twice as wide as its length and a window sized by
   * length would overflow the row — which in a diffed full-screen view does
   * not merely look wrong, it wraps and shifts every line below it for as
   * long as the view is open.
   */
  view(width: number): EditorView {
    const w = Math.max(1, width);
    // One column is kept for the caret so it has somewhere to sit at the end
    // of a full line.
    const budget = Math.max(1, w - 1);

    let start = 0;
    let end = this.#value.length;
    // Walk left from the caret until the slice fits: the caret's own
    // neighbourhood is what the typist is looking at.
    if (displayWidth(this.#value) > budget) {
      start = this.#cursor;
      end = this.#cursor;
      let used = 0;
      // Grow right first so a caret at the end still shows context behind it.
      while (end < this.#value.length) {
        const nextWidth = displayWidth(this.#value[end] as string);
        if (used + nextWidth > budget) break;
        used += nextWidth;
        end++;
      }
      while (start > 0) {
        const prevWidth = displayWidth(this.#value[start - 1] as string);
        if (used + prevWidth > budget) break;
        used += prevWidth;
        start--;
      }
    }

    return {
      text: this.#value.slice(start, end),
      caret: this.#cursor - start,
      scrolledLeft: start > 0,
      scrolledRight: end < this.#value.length,
    };
  }
}
