import { spawn, type ChildProcess } from 'node:child_process';
import type { DashSnapshot } from '@avise/dash' with { 'resolution-mode': 'import' };

export type { DashSnapshot };

/**
 * The extension's connection to avise.
 *
 * It starts `avise dash --port 0 --json` and then speaks HTTP to it. That
 * looks indirect for something that could open the SQLite file itself, and the
 * indirection is the point:
 *
 *   - **`node:sqlite` is not available in every extension host.** The ledger
 *     needs Node 22.5+, and the editor chooses its own Node, not the user's.
 *     An extension that imported `@avise/ledger` would fail to activate on
 *     older builds of VS Code with an error about an internal module, which is
 *     the least debuggable failure available.
 *   - **One reader, one answer.** The dashboard, the browser and this panel
 *     all read the same projection through the same code path, so there is no
 *     way for the editor to show `clear` while the terminal shows `blocked`.
 *   - **No write path of its own.** Arbitration goes through the same guarded
 *     endpoint the browser uses, so the ledger has exactly one writer here.
 *
 * `vscode` is deliberately not imported in this file: everything below is
 * ordinary Node, so it can be driven by a test with no editor present.
 */

export interface DashHello {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly repoRoot: string;
  readonly dbPath: string;
}

/** Parses the one JSON line `avise dash --json` prints. */
export function parseHello(line: string): DashHello | { error: string } {
  const text = line.trim();
  if (text === '') return { error: 'avise dash printed nothing' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Almost always a CLI too old for `--json`, which prints the banner. Say
    // so, rather than reporting a JSON syntax error at the user.
    return {
      error:
        'could not read the startup line from avise dash. This usually means the avise CLI ' +
        'is older than this extension; `avise dash --json` was added in 0.1.2.',
    };
  }
  const o = raw as Record<string, unknown>;
  const url = typeof o['url'] === 'string' ? o['url'] : '';
  const token = typeof o['token'] === 'string' ? o['token'] : '';
  const port = typeof o['port'] === 'number' ? o['port'] : 0;
  if (url === '' || token === '' || port === 0) {
    return { error: 'the startup line from avise dash was missing url, port or token' };
  }
  return {
    url,
    port,
    token,
    repoRoot: typeof o['repoRoot'] === 'string' ? o['repoRoot'] : '',
    dbPath: typeof o['dbPath'] === 'string' ? o['dbPath'] : '',
  };
}

export interface ClientOptions {
  /** The `avise` executable, from the `avise.path` setting. */
  readonly command: string;
  readonly cwd: string;
  /** `--db`, when the user has pointed two worktrees at one ledger. */
  readonly db?: string;
  readonly refreshMs: number;
  onSnapshot(snap: DashSnapshot): void;
  onError(message: string, detail?: string): void;
  /** Called with the server's stderr, for the output channel. */
  onLog(line: string): void;
}

export type ClientState = 'stopped' | 'starting' | 'live' | 'failed';

/**
 * Spawn shape for `avise`, which on Windows is a `.cmd` shim.
 *
 * `spawn` performs no PATHEXT resolution and cannot execute a batch file
 * directly, so a bare `avise` on Windows fails with ENOENT even when
 * `avise --version` works in the same terminal. Routing through the command
 * processor is the documented fix. `shell: true` would also work and would
 * additionally hand the user's path to a shell parser, which is not something
 * to do with a value that came from a settings file.
 */
export function spawnShape(
  command: string,
  args: readonly string[],
  platform: string = process.platform,
): { file: string; args: string[] } {
  const isBatch = /\.(cmd|bat)$/i.test(command);
  const bare = !command.includes('/') && !command.includes('\\') && !/\.[a-z]+$/i.test(command);
  if (platform === 'win32' && (isBatch || bare)) {
    const comspec = process.env['ComSpec'] ?? 'cmd.exe';
    return { file: comspec, args: ['/d', '/s', '/c', command, ...args] };
  }
  return { file: command, args: [...args] };
}

export class AviseClient {
  #child: ChildProcess | null = null;
  #hello: DashHello | null = null;
  #timer: NodeJS.Timeout | null = null;
  #state: ClientState = 'stopped';
  #stopping = false;
  #inFlight = false;
  readonly #opts: ClientOptions;

  constructor(opts: ClientOptions) {
    this.#opts = opts;
  }

  get state(): ClientState {
    return this.#state;
  }

  get hello(): DashHello | null {
    return this.#hello;
  }

  async start(): Promise<void> {
    if (this.#child !== null) return;
    this.#stopping = false;
    this.#state = 'starting';

    const args = ['dash', '--port', '0', '--json'];
    if (this.#opts.db !== undefined && this.#opts.db.trim() !== '') {
      args.push('--db', this.#opts.db.trim());
    }
    const shape = spawnShape(this.#opts.command, args);

    let child: ChildProcess;
    try {
      child = spawn(shape.file, shape.args, {
        cwd: this.#opts.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        // No shell: `command` comes from a settings file, and a settings file
        // is not a place from which to accept shell metacharacters.
        shell: false,
      });
    } catch (err) {
      this.#state = 'failed';
      this.#opts.onError(`could not start ${this.#opts.command}`, (err as Error).message);
      return;
    }
    this.#child = child;

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) if (line !== '') this.#opts.onLog(line);
    });

    // Read stdout until the first newline: that line is the hello. Anything
    // after it is log output and goes to the channel.
    const hello = await new Promise<DashHello | { error: string }>((resolve) => {
      let buf = '';
      let settled = false;
      const finish = (value: DashHello | { error: string }): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      // A server that neither prints nor exits must not leave the extension
      // showing "starting" forever.
      const guard = setTimeout(() => {
        finish({ error: 'avise dash did not report a URL within 15 seconds' });
      }, 15_000);
      guard.unref?.();

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (settled) {
          for (const line of chunk.split(/\r?\n/)) if (line !== '') this.#opts.onLog(line);
          return;
        }
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(guard);
          finish(parseHello(buf.slice(0, nl)));
        }
      });
      child.once('error', (err) => {
        clearTimeout(guard);
        finish({
          error:
            (err as NodeJS.ErrnoException).code === 'ENOENT'
              ? `${this.#opts.command} was not found. Install it with "npm i -g @avise/cli", or set avise.path.`
              : err.message,
        });
      });
      child.once('exit', (code) => {
        clearTimeout(guard);
        finish({ error: `avise dash exited with code ${code ?? 'null'} before reporting a URL` });
      });
    });

    if ('error' in hello) {
      this.#state = 'failed';
      this.#opts.onError('avise could not start', hello.error);
      this.#kill();
      return;
    }

    this.#hello = hello;
    this.#state = 'live';

    // If the server dies later, say so rather than going quietly stale: a
    // panel frozen on an old snapshot is worse than one that admits it is
    // disconnected, because it still looks like current truth.
    child.once('exit', (code) => {
      this.#child = null;
      if (this.#stopping) return;
      this.#state = 'failed';
      this.#opts.onError(
        'the avise server stopped',
        `exit code ${code ?? 'null'}. Run "avise: Restart the Connection" to try again.`,
      );
    });

    await this.refresh();
    this.#timer = setInterval(() => void this.refresh(), this.#opts.refreshMs);
  }

  /** One read. Safe to call at any time; overlapping calls are dropped. */
  async refresh(): Promise<void> {
    const hello = this.#hello;
    if (hello === null || this.#state !== 'live') return;
    // Skip rather than queue: a slow read must not build a backlog of
    // requests that then all land at once.
    if (this.#inFlight) return;
    this.#inFlight = true;
    try {
      const snap = await this.get<DashSnapshot>('/api/snapshot');
      this.#opts.onSnapshot(snap);
    } catch (err) {
      this.#opts.onLog(`snapshot failed: ${(err as Error).message}`);
    } finally {
      this.#inFlight = false;
    }
  }

  async get<T>(path: string): Promise<T> {
    return this.#request<T>('GET', path);
  }

  /** Closes a conflict through the server's own guarded endpoint. */
  async arbitrate(conflictId: string, resolution: string): Promise<void> {
    await this.#request('POST', '/api/arbitrate', { conflictId, resolution });
    await this.refresh();
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const hello = this.#hello;
    if (hello === null) throw new Error('not connected to avise');
    const base = `http://127.0.0.1:${hello.port}`;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'x-avise-token': hello.token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const payload = (await res.json()) as { error?: string };
        if (typeof payload.error === 'string') detail = payload.error;
      } catch {
        /* a non-JSON body is still an error; the status carries it */
      }
      throw new Error(detail);
    }
    return (await res.json()) as T;
  }

  #kill(): void {
    const child = this.#child;
    this.#child = null;
    if (child === null) return;
    // The server is a plain node process with no children of its own, so a
    // signal is enough; there is no tree to take down here.
    child.kill();
  }

  dispose(): void {
    this.#stopping = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#kill();
    this.#hello = null;
    this.#state = 'stopped';
  }
}
