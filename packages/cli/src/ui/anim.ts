/**
 * Loaders: spinners, pulses and indeterminate bars.
 *
 * All of them are pure functions of time rather than objects that own a
 * timer. One clock drives the whole screen, so every animation on it is in
 * step, a frame is reproducible in a test, and nothing keeps the event loop
 * alive after the view closes — which is how a CLI ends up hanging on exit.
 */

import type { Capabilities } from './capabilities.js';

export type SpinnerStyle = 'braille' | 'dots' | 'bar' | 'arc' | 'pulse' | 'bounce';

interface Frames {
  readonly unicode: readonly string[];
  readonly ascii: readonly string[];
  readonly period: number;
}

const SPINNERS: Readonly<Record<SpinnerStyle, Frames>> = Object.freeze({
  braille: {
    unicode: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
    ascii: ['|', '/', '-', '\\'],
    period: 80,
  },
  dots: {
    unicode: ['·  ', '●  ', '●· ', '●●·', ' ●●', '  ●', '   '],
    ascii: ['.  ', 'o  ', 'o. ', 'oo.', ' oo', '  o', '   '],
    period: 130,
  },
  bar: {
    unicode: ['▁', '▃', '▄', '▅', '▆', '▇', '▆', '▅', '▄', '▃'],
    ascii: ['_', '-', '=', '#', '=', '-'],
    period: 90,
  },
  arc: {
    unicode: ['◜', '◠', '◝', '◞', '◡', '◟'],
    ascii: ['\\', '|', '/', '-'],
    period: 110,
  },
  pulse: {
    unicode: ['○', '◎', '●', '◎'],
    ascii: ['.', 'o', 'O', 'o'],
    period: 220,
  },
  bounce: {
    unicode: ['⠁', '⠂', '⠄', '⠂'],
    ascii: ["'", '.', ',', '.'],
    period: 140,
  },
});

/** One frame of a spinner at a moment in time. */
export function spinner(
  style: SpinnerStyle,
  nowMs: number,
  caps: Capabilities,
  seed = 0,
): string {
  const spec = SPINNERS[style];
  const frames = caps.unicode ? spec.unicode : spec.ascii;
  const tick = Math.floor(nowMs / spec.period) + seed;
  return frames[((tick % frames.length) + frames.length) % frames.length] as string;
}

/**
 * An indeterminate bar: a lit block sweeping a track.
 *
 * For work with no measurable progress, which is most of what an agent does.
 * A fake percentage that creeps to 90 and stops is worse than honest motion,
 * because it is a claim about completion that nothing can keep.
 */
export function sweep(width: number, nowMs: number, caps: Capabilities, seed = 0): string {
  if (width <= 0) return '';
  const lit = caps.unicode ? '█' : '#';
  const track = caps.unicode ? '░' : '.';
  const headSize = Math.max(1, Math.round(width / 6));
  const span = width + headSize;
  const pos = (Math.floor(nowMs / 55) + seed * 7) % span;

  let out = '';
  for (let i = 0; i < width; i++) {
    const d = i - (pos - headSize);
    out += d >= 0 && d < headSize ? lit : track;
  }
  return out;
}

/**
 * A determinate bar, for the one thing avise can measure honestly: how much
 * of a lease is left.
 */
export function bar(fraction: number, width: number, caps: Capabilities): string {
  if (width <= 0) return '';
  const f = Math.max(0, Math.min(1, fraction));
  const lit = caps.unicode ? '█' : '#';
  const track = caps.unicode ? '░' : '.';
  const filled = Math.round(f * width);
  return lit.repeat(filled) + track.repeat(width - filled);
}

/**
 * Where in a 0..1 cycle we are, for anything that should breathe.
 *
 * Used to fade a "live" dot so the view visibly has a pulse even when no
 * data has changed — the difference between a calm dashboard and one the
 * reader suspects has frozen.
 */
export function phase(nowMs: number, periodMs: number): number {
  return (nowMs % periodMs) / periodMs;
}

/** A smooth 0..1..0 over the period. Sine, so there is no corner at the top. */
export function breathe(nowMs: number, periodMs: number): number {
  return (1 - Math.cos(phase(nowMs, periodMs) * Math.PI * 2)) / 2;
}

/**
 * Ellipsis that grows and resets: "", ".", "..", "...".
 *
 * Padded to three columns so a label followed by one of these does not jitter
 * the text after it.
 */
export function ellipsis(nowMs: number, periodMs = 400): string {
  const n = Math.floor(nowMs / periodMs) % 4;
  return '.'.repeat(n).padEnd(3, ' ');
}
