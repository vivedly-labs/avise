/**
 * What this terminal can actually render.
 *
 * Everything in the UI layer is driven off one `Capabilities` value, resolved
 * once. The alternative -- each renderer sniffing `process.env` for itself --
 * drifts: one honours NO_COLOR and the next does not, and the bug only shows
 * up on somebody else's machine.
 *
 * The rule throughout: when a signal is ambiguous, render the plainer thing.
 * A missing colour is invisible; a stray escape sequence in a log file, a CI
 * transcript or a piped `grep` is noise someone has to explain.
 */

export type ColorLevel = 0 | 1 | 2 | 3;

export interface Capabilities {
  /** 0 none, 1 the 16 ANSI colours, 2 the 256-colour cube, 3 24-bit truecolor. */
  readonly level: ColorLevel;
  /** Box drawing, braille and emoji, versus a pure ASCII fallback. */
  readonly unicode: boolean;
  /** Whether to animate. False when nothing is watching, or output is a file. */
  readonly interactive: boolean;
  /** Usable width in columns. 80 when the terminal will not say. */
  readonly width: number;
  /** True when the stream is a terminal rather than a pipe or a file. */
  readonly tty: boolean;
}

export interface CapabilityEnv {
  readonly env: NodeJS.ProcessEnv;
  readonly isTTY: boolean;
  readonly columns?: number | undefined;
}

/** The widest line we will ever draw. Beyond this, long rules look like noise. */
const MAX_WIDTH = 120;
const MIN_WIDTH = 40;
const DEFAULT_WIDTH = 80;

/**
 * NO_COLOR is honoured whenever it is present and not empty, per no-color.org.
 * FORCE_COLOR overrides it, because someone who sets FORCE_COLOR is answering
 * exactly this question and should not have to unset something else as well.
 */
function resolveLevel(env: NodeJS.ProcessEnv, tty: boolean): ColorLevel {
  const force = env['FORCE_COLOR'];
  if (force !== undefined && force !== '') {
    if (force === '0' || force === 'false') return 0;
    if (force === '1' || force === 'true') return 1;
    if (force === '2') return 2;
    return 3;
  }

  const noColor = env['NO_COLOR'];
  if (noColor !== undefined && noColor !== '') return 0;

  if (env['AVISE_NO_COLOR'] !== undefined && env['AVISE_NO_COLOR'] !== '') return 0;

  const term = env['TERM'] ?? '';
  if (term === 'dumb') return 0;

  // A pipe gets no colour. This is the branch that keeps escape codes out of
  // `avise status > status.txt` and out of anything another program parses.
  if (!tty) return 0;

  const colorterm = (env['COLORTERM'] ?? '').toLowerCase();
  if (colorterm === 'truecolor' || colorterm === '24bit') return 3;

  // Windows Terminal, and the VS Code integrated terminal, both do truecolor
  // and neither reliably sets COLORTERM.
  if (env['WT_SESSION'] !== undefined) return 3;
  const termProgram = env['TERM_PROGRAM'] ?? '';
  if (termProgram === 'vscode' || termProgram === 'Hyper' || termProgram === 'WezTerm') return 3;
  if (termProgram === 'iTerm.app' || termProgram === 'Apple_Terminal') return 2;

  if (/-256(color)?$/i.test(term)) return 2;
  if (/^(screen|xterm|vt100|vt220|rxvt|color|ansi|cygwin|linux)/i.test(term)) return 1;

  return 1;
}

/**
 * Unicode is assumed unless something says otherwise, because the box drawing
 * carries real structure and the ASCII fallback is visibly worse. The two
 * places it genuinely breaks are a legacy Windows console in a non-UTF-8 code
 * page, and a TERM that promises nothing.
 */
function resolveUnicode(env: NodeJS.ProcessEnv): boolean {
  if (env['AVISE_ASCII'] !== undefined && env['AVISE_ASCII'] !== '') return false;
  if ((env['TERM'] ?? '') === 'dumb') return false;

  if (process.platform === 'win32') {
    // Windows Terminal and VS Code are both fine. The old conhost is not, and
    // it is the one that still ships as the default on older installs.
    if (env['WT_SESSION'] !== undefined) return true;
    if ((env['TERM_PROGRAM'] ?? '') === 'vscode') return true;
    if (env['ConEmuANSI'] === 'ON') return true;
    if ((env['TERM'] ?? '') !== '') return true;
    return false;
  }

  const locale = env['LC_ALL'] ?? env['LC_CTYPE'] ?? env['LANG'] ?? '';
  if (locale === '') return true;
  return /utf-?8/i.test(locale);
}

function resolveWidth(columns: number | undefined, env: NodeJS.ProcessEnv): number {
  const override = Number(env['AVISE_WIDTH'] ?? '');
  const raw = Number.isInteger(override) && override > 0 ? override : (columns ?? DEFAULT_WIDTH);
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, raw));
}

export function detectCapabilities(source: CapabilityEnv): Capabilities {
  const { env, isTTY } = source;
  const level = resolveLevel(env, isTTY);

  // CI is a terminal that nobody is watching: colour is welcome in the log,
  // animation is not. A spinner in CI is thousands of lines of carriage
  // returns in a file somebody later has to read.
  const inCI = env['CI'] !== undefined && env['CI'] !== '' && env['CI'] !== 'false';

  return {
    level,
    unicode: resolveUnicode(env),
    interactive: isTTY && !inCI,
    width: resolveWidth(source.columns, env),
    tty: isTTY,
  };
}

/** The capabilities of this process's stdout. */
export function stdoutCapabilities(): Capabilities {
  return detectCapabilities({
    env: process.env,
    isTTY: process.stdout.isTTY === true,
    columns: process.stdout.columns,
  });
}

/** Everything off: what a pipe, a file or a test gets. */
export const PLAIN: Capabilities = Object.freeze({
  level: 0,
  unicode: false,
  interactive: false,
  width: DEFAULT_WIDTH,
  tty: false,
});
