/**
 * Does the agent we are about to launch actually reach the referee?
 *
 * Everything else in avise assumes the answer is yes. The roster, the pets,
 * the reaping, the boundaries and every verdict are keyed on a ledger row
 * that only exists because an agent called `register_agent` — and avise
 * cannot make it call anything. So when the wiring is broken, the whole
 * product degrades to a terminal with panes in it, and it does so *quietly*:
 * the agent works, reports success, and is invisible to the referee.
 *
 * That was not a theoretical failure. It is visible in this repository's own
 * ledger: of the agents `avise run` launched, every one hired at `read` trust
 * is missing from the `agents` table while its `process.started` event is
 * right there in the log. Eleven launches, eleven agents that ran and never
 * checked in, and nothing anywhere said why. The developer's report was
 * "avise says the agent is not connected, so it could not be registered",
 * which is the agent's own account of the same gap.
 *
 * This module is the check that was missing. It starts the MCP server avise
 * would hand the agent, speaks the three messages of the handshake to it, and
 * reports what came back. The value is entirely in the specificity:
 *
 *  - a server that cannot start names the command that failed,
 *  - a server that starts without `register_agent` names the tools it does
 *    have,
 *  - a server that opens a *different* ledger from the one avise is watching
 *    names both paths — which is the failure nothing could previously see,
 *    because from inside the agent it looks like success.
 *
 * It is a probe and nothing more: no state is kept, the child is killed, and
 * a failure here is reported rather than thrown. A broken probe must never be
 * the reason a launch does not happen — the developer may know something we
 * do not, and "refused to run because a diagnostic failed" is a worse product
 * than "ran, and said plainly what is wrong".
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/** How the server is launched, as an MCP client config records it. */
export interface McpServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/** A config file that could not be used, and why. */
export interface McpConfigError {
  readonly error: string;
  readonly hint: string;
}

export function isMcpConfigError(
  value: McpServerCommand | McpConfigError,
): value is McpConfigError {
  return 'error' in value;
}

/**
 * Read the `avise` server entry out of an MCP config avise wrote.
 *
 * Every branch returns its own message, because the three things that go
 * wrong here need three different actions: the file is missing (run the
 * command that writes it), the file is not JSON (something edited it), or the
 * entry is not there (it was written for a different server).
 */
export function readMcpServerCommand(path: string): McpServerCommand | McpConfigError {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return {
      error: `${path} does not exist, so a launched agent is handed no avise server`,
      hint: 'It is written on every `avise run` and `avise watch`. If it is missing after one of those, the directory is not writable.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      error: `${path} is not valid JSON, so the agent CLI will ignore it`,
      hint: 'Delete it; avise rewrites it on the next run.',
    };
  }
  const servers =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)['mcpServers']
      : undefined;
  const entry =
    typeof servers === 'object' && servers !== null
      ? (servers as Record<string, unknown>)['avise']
      : undefined;
  if (typeof entry !== 'object' || entry === null) {
    return {
      error: `${path} has no "avise" server entry`,
      hint: 'Delete it; avise rewrites it on the next run.',
    };
  }
  const record = entry as Record<string, unknown>;
  const command = typeof record['command'] === 'string' ? record['command'] : '';
  const rawArgs = Array.isArray(record['args']) ? record['args'] : [];
  if (command === '') {
    return {
      error: `the "avise" entry in ${path} names no command to run`,
      hint: 'Delete it; avise rewrites it on the next run.',
    };
  }
  return { command, args: rawArgs.filter((a): a is string => typeof a === 'string') };
}

export interface McpProbe {
  /** True only when the handshake completed and register_agent was offered. */
  readonly ok: boolean;
  /** The tool names the server advertised. Empty when it never answered. */
  readonly tools: readonly string[];
  /**
   * The ledger the server opened, as it reported on stderr, or null.
   *
   * Null is not a failure. It means this server did not say — a relay proxy
   * has no local ledger to name — so the caller must not read null as
   * "wrong path".
   */
  readonly ledgerPath: string | null;
  /** One sentence on what went wrong, or null. */
  readonly error: string | null;
  /** Whatever the server wrote to stderr, trimmed. The useful failures live here. */
  readonly stderr: string;
}

/** The banner `avise mcp` prints on startup. Parsed, not depended upon. */
const LEDGER_BANNER = /ready over stdio \(ledger: (.+?)\)/;

/**
 * Start the server, speak MCP to it, and report what it is.
 *
 * Three messages and no SDK: `initialize`, the `initialized` notification,
 * then `tools/list`. Hand-rolling them here rather than importing a client is
 * deliberate — this has to work when the thing it is testing is broken, and a
 * probe whose own transport can hang is not a diagnostic.
 *
 * Resolves rather than rejects, always. The timeout is what makes that true
 * for a server that starts and then says nothing, which is the hang this is
 * most likely to find.
 */
export async function probeMcpServer(opts: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly spawnFn?: typeof spawn;
}): Promise<McpProbe> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const spawnFn = opts.spawnFn ?? spawn;

  let child: ChildProcess;
  try {
    child = spawnFn(opts.command, [...opts.args], {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    return {
      ok: false,
      tools: [],
      ledgerPath: null,
      error: `could not start the avise MCP server: ${(err as Error).message}`,
      stderr: '',
    };
  }

  return await new Promise<McpProbe>((resolveProbe) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (probe: Omit<McpProbe, 'stderr' | 'ledgerPath'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Already gone, which is the outcome we wanted anyway.
      }
      const banner = LEDGER_BANNER.exec(stderr);
      resolveProbe({
        ...probe,
        ledgerPath: banner?.[1]?.trim() ?? null,
        stderr: stderr.trim(),
      });
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        tools: [],
        error: `the avise MCP server did not answer within ${Math.round(timeoutMs / 1000)}s`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      // One JSON object per line is what every stdio MCP server writes; a
      // partial last line is simply not parsed until the rest arrives.
      for (const line of stdout.split('\n')) {
        const text = line.trim();
        if (text === '') continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(text) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (message['id'] !== 2) continue;
        const result = message['result'] as { tools?: Array<{ name?: unknown }> } | undefined;
        const tools = (result?.tools ?? [])
          .map((t) => (typeof t.name === 'string' ? t.name : ''))
          .filter((n) => n !== '');
        finish({
          ok: tools.includes('register_agent'),
          tools,
          error: tools.includes('register_agent')
            ? null
            : tools.length === 0
              ? 'the avise MCP server started but advertises no tools'
              : `the avise MCP server does not offer register_agent (it offers: ${tools.join(', ')})`,
        });
        return;
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        tools: [],
        error: `could not start the avise MCP server: ${err.message}`,
      });
    });

    child.once('close', (code) => {
      finish({
        ok: false,
        tools: [],
        error: `the avise MCP server exited ${code ?? 'without a code'} during the handshake`,
      });
    });

    const write = (payload: unknown): void => {
      try {
        child.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // The close handler above reports this properly.
      }
    };
    child.stdin?.on('error', () => {
      /* reported by the close handler */
    });

    write({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'avise-preflight', version: '1' },
      },
    });
    write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    write({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  });
}

/** One finding, in the shape `avise doctor` already prints. */
export interface WiringFinding {
  readonly level: 'ok' | 'warn' | 'error';
  readonly what: string;
  readonly fix?: string;
}

/**
 * Turn a probe into findings, including the one nothing could see before.
 *
 * `expectedDbPath` is the ledger avise itself is watching. When the server
 * opens a different one, both agents are behaving perfectly and coordinating
 * with nobody: each registers into its own file, each gets a `clear` verdict
 * for everything, and the referee is a no-op. It is the most expensive
 * failure in here and the least visible, so it is an error rather than a
 * warning even though every individual process is working.
 */
export function wiringFindings(
  configPath: string,
  entry: McpServerCommand | McpConfigError,
  probe: McpProbe | null,
  expectedDbPath: string,
): WiringFinding[] {
  if (isMcpConfigError(entry)) {
    return [{ level: 'error', what: entry.error, fix: entry.hint }];
  }
  if (probe === null) {
    return [
      {
        level: 'ok',
        what: `launched agents get the avise server from ${configPath}`,
      },
    ];
  }
  if (!probe.ok) {
    return [
      {
        level: 'error',
        what: `${probe.error ?? 'the avise MCP server could not be reached'} (${entry.command})`,
        fix:
          'A launched agent will have no avise tools, so it cannot register and nothing it writes is refereed. ' +
          (probe.stderr === ''
            ? 'Run the command in the config by hand to see why it fails.'
            : `The server said: ${firstLine(probe.stderr)}`),
      },
    ];
  }

  const findings: WiringFinding[] = [
    { level: 'ok', what: `launched agents reach avise: ${probe.tools.length} tools over stdio` },
  ];
  if (probe.ledgerPath !== null && !samePath(probe.ledgerPath, expectedDbPath)) {
    findings.push({
      level: 'error',
      what:
        `a launched agent would register into ${probe.ledgerPath}, but avise is watching ` +
        `${expectedDbPath}`,
      fix:
        'The agent registers successfully into a ledger nobody is reading, so it shows as "has not registered" ' +
        'and coordinates with no one. Pass --db to name one ledger, or delete .avise/mcp.json and re-run.',
    });
  }
  return findings;
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() ?? text;
}

/**
 * Whether two ledger paths are the same file, as far as strings can tell.
 *
 * Case-insensitive on Windows because the same ledger is routinely spelled
 * `C:\...` and `c:\...` by two processes in one session — `process.cwd()` and
 * `process.execPath` disagree about the drive letter's case — and reporting a
 * split ledger over that would be a false alarm on the one platform where the
 * real check matters most.
 */
function samePath(a: string, b: string, platform: string = process.platform): boolean {
  const norm = (p: string): string => {
    const abs = isAbsolute(p) ? p : resolve(p);
    const slashed = abs.replace(/[\\/]+/g, '/');
    return platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  return norm(a) === norm(b);
}

export const __testing = { samePath };
