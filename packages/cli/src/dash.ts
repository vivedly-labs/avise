import { spawn } from 'node:child_process';
import type { Ui } from './ui/index.js';

/**
 * `avise dash` — the browser view of the same ledger `avise watch` draws.
 *
 * The command is thin on purpose: `@avise/dash` owns the server, and the only
 * thing that belongs here is the banner and the wait. Keeping the render pure
 * (`dashBanner`) means the text a user reads at a scary moment — "this is
 * loopback only" — is asserted in a test rather than hoped for.
 */

export interface DashBannerInput {
  readonly url: string;
  readonly port: number;
  readonly repoRoot: string;
  readonly dbPath: string;
  readonly opened: boolean;
}

/**
 * The lines printed once the server is up.
 *
 * The URL carries the token, so this output is a credential. It is printed to
 * stdout once and never written to a file: a dashboard token in
 * `.avise/` would outlive the process that could use it.
 */
export function dashBanner(u: Ui, input: DashBannerInput): string[] {
  const lines: string[] = [];
  lines.push('');
  lines.push(`  ${u.brand('avise dash')}  ${u.muted(`on 127.0.0.1:${input.port}`)}`);
  lines.push('');
  lines.push(`  ${u.bold(input.url)}`);
  lines.push('');
  lines.push(
    ...u.kv([
      ['repo', u.cut(input.repoRoot, Math.max(20, u.width - 12), 'start')],
      ['ledger', u.cut(input.dbPath, Math.max(20, u.width - 12), 'start')],
    ]),
  );
  lines.push('');
  // Said plainly, because the ledger names files, branches and intent
  // summaries, and somebody is about to decide whether to leave this running.
  lines.push(
    `  ${u.ok(u.g.ok)} ${u.muted('bound to loopback only. Nothing is sent anywhere.')}`,
  );
  lines.push(
    `  ${u.muted(`${u.g.bullet} the link above contains a one-time token. Treat it like a password.`)}`,
  );
  if (!input.opened) {
    lines.push(`  ${u.muted(`${u.g.bullet} pass --open to launch your browser automatically.`)}`);
  }
  lines.push('');
  lines.push(`  ${u.muted('Ctrl-C to stop.')}`);
  lines.push('');
  return lines;
}

/**
 * The machine-readable form of the banner, one line of JSON on stdout.
 *
 * This exists for the VS Code extension, which starts the server as a child
 * process and needs the port and token back. The alternative was for it to
 * scrape `dashBanner`, which would make every wording change here a silent
 * breakage there — the banner is prose and should stay free to read well.
 *
 * One line, terminated, flushed before anything else is written, so a reader
 * can take the first line and stop.
 */
export function dashJson(input: Omit<DashBannerInput, 'opened'> & { token: string }): string {
  return JSON.stringify({
    url: input.url,
    port: input.port,
    token: input.token,
    repoRoot: input.repoRoot,
    dbPath: input.dbPath,
  });
}

/**
 * Asks the OS to open a URL.
 *
 * Deliberately fire-and-forget and deliberately silent on failure: a headless
 * box, a WSL session with no browser, or a locked-down desktop should print
 * the URL and carry on, not fail a command whose work has already succeeded.
 * `detached` + `unref` so the browser is never a child whose exit we await.
 */
export function openInBrowser(url: string, platform: string = process.platform): boolean {
  try {
    const [cmd, args] =
      platform === 'win32'
        ? // `start` is a cmd builtin, and the empty "" is the window title --
          // without it cmd treats a quoted URL as the title and opens nothing.
          (['cmd', ['/d', '/s', '/c', 'start', '""', url]] as const)
        : platform === 'darwin'
          ? (['open', [url]] as const)
          : (['xdg-open', [url]] as const);
    const child = spawn(cmd, [...args], { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      /* no browser here; the URL is already on screen */
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Resolves on the first SIGINT or SIGTERM, so the server can close cleanly. */
export function untilInterrupted(): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

/** Validates `--port`, returning the number or an error message. */
export function parsePort(raw: string | undefined): { port: number } | { error: string } {
  if (raw === undefined) return { port: 7390 };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    return { error: `--port wants a number from 0 to 65535, not "${raw}"` };
  }
  return { port: n };
}
