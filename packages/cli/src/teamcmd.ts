import {
  createContext,
  establishJoinToken,
  createRequestHandler,
  exposureWarning,
  RemoteBackend,
  resolvePaths,
  withoutTrailingSlashes,
} from '@avise/server';
import { createServer as createHttpServer } from 'node:http';
import { join } from 'node:path';
import {
  decodeJoinCode,
  encodeJoinCode,
  forgetTeam,
  isCodeError,
  loadTeam,
  saveTeam,
  teamPath,
  type TeamMembership,
} from './team.js';

/**
 * The `avise team` commands.
 *
 * Split from `team.js` so that the code format and the membership file stay
 * testable without a socket. Everything here either listens, connects or
 * prints; everything there is a pure function over a string.
 */

export interface CommandOutput {
  readonly text: string;
  readonly code: number;
}

const ok = (text: string): CommandOutput => ({ text, code: 0 });
const no = (error: string, hint: string): CommandOutput => ({
  text: `ERROR  ${error}\n\n  ${hint}`,
  code: 1,
});

/** Where the host records the code it is serving, so it can print it again. */
function hostPath(aviseDir: string): string {
  return join(aviseDir, 'team-host.json');
}

export interface ServeOptions {
  readonly port?: number;
  readonly host?: string;
  readonly db?: string;
  readonly name?: string;
  readonly joinToken?: string;
  /**
   * The URL to put in the join code, when it is not the address being bound.
   *
   * This is what makes "from anywhere" true rather than aspirational. A relay
   * behind cloudflared or ngrok listens on loopback and is reached at a public
   * hostname; without this the code would carry 127.0.0.1 and work only for
   * the person who printed it.
   */
  readonly publicUrl?: string;
}

/**
 * Host a team: serve the relay, and print the one code that joins it.
 *
 * The join token is established before the socket opens. That ordering is not
 * incidental -- a server that listens first has a window, however short, in
 * which it is reachable and anyone can enrol.
 */
export async function teamServe(opts: ServeOptions): Promise<never> {
  const port = opts.port ?? 7391;
  const host = opts.host ?? '127.0.0.1';
  const paths = resolvePaths(opts.db !== undefined ? { db: opts.db } : {});
  const ctx = createContext(opts.db !== undefined ? { db: opts.db } : {});

  const token = await establishJoinToken(
    ctx,
    opts.joinToken !== undefined ? opts.joinToken : undefined,
  );

  const base =
    opts.publicUrl !== undefined && opts.publicUrl.trim() !== ''
      ? withoutTrailingSlashes(opts.publicUrl.trim())
      : `http://${host}:${port}`;
  const code = encodeJoinCode({
    url: base,
    token,
    ...(opts.name !== undefined && opts.name !== '' ? { name: opts.name } : {}),
  });

  // Recorded so `avise team code` can print it again. Only the hash of the
  // token reaches the ledger, so without this the host could not tell a
  // teammate the code twice without restarting and invalidating the first.
  saveTeam(hostPath(paths.aviseDir), {
    url: base,
    token,
    joinedAt: Date.now(),
    ...(opts.name !== undefined && opts.name !== '' ? { name: opts.name } : {}),
  });

  const warning = exposureWarning(host, port);
  if (warning !== null) process.stderr.write(`${warning}\n\n`);

  const http = createHttpServer(createRequestHandler(ctx));
  await new Promise<void>((resolve) => {
    http.listen(port, host, () => resolve());
  });

  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const reach = loopback
    ? '  Right now only this machine can reach it. To let others in:\n' +
      '    - same network: restart with --host 0.0.0.0\n' +
      '    - anywhere:     put a tunnel in front and pass its URL, e.g.\n' +
      `        cloudflared tunnel --url http://127.0.0.1:${port}\n` +
      '        avise team serve --public-url https://<the-tunnel-host>\n'
    : '  Reachable from other machines on this address. Anyone with the code\n' +
      '  can read and write this project\'s ledger.\n';

  process.stderr.write(
    `avise: hosting a team on http://${host}:${port} (ledger: ${paths.dbPath})\n` +
      '\n' +
      '  Join code, for anyone who should be in this project:\n' +
      '\n' +
      `    ${code}\n` +
      '\n' +
      '  They run:  avise team join <code>\n' +
      '\n' +
      '  The code carries the relay address and its join token. It is the\n' +
      "  credential: give it only to people you would give the repository to.\n" +
      '  Only the hash is stored, so restarting without --join-token prints a\n' +
      '  new code and invalidates this one.\n' +
      '\n' +
      reach +
      '\n',
  );

  const shutdown = (): void => {
    http.close(() => {
      void ctx.backend.close().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return new Promise<never>(() => {}) as Promise<never>;
}

/**
 * Join a team with a code.
 *
 * The relay is contacted before anything is written to disk. A membership file
 * for a relay that cannot be reached is worse than no membership: every later
 * command would try to coordinate through it and fail, and the person would
 * have no reason to suspect the code rather than the network.
 */
export async function teamJoin(
  rawCode: string,
  opts: { db?: string } = {},
): Promise<CommandOutput> {
  const invite = decodeJoinCode(rawCode);
  if (isCodeError(invite)) return no(invite.error, invite.hint);

  const paths = resolvePaths(opts.db !== undefined ? { db: opts.db } : {});
  const backend = new RemoteBackend({ url: invite.url, token: invite.token });

  // `now` is the cheapest call that proves all three things at once: the
  // address is an avise relay, it is reachable, and this token is one it
  // accepts. It is exposed to either credential precisely so this check can be
  // made while holding nothing but the join token.
  let skewMs: number;
  try {
    const there = await backend.now();
    skewMs = Math.abs(there - Date.now());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return no(
      `could not join: ${message}`,
      'The code decoded, so this is the relay or the network, not the code. ' +
        'Check the host is still running "avise team serve" and that its ' +
        'address is reachable from here.',
    );
  } finally {
    await backend.close();
  }

  const team: TeamMembership = {
    url: invite.url,
    token: invite.token,
    joinedAt: Date.now(),
    ...(invite.name !== undefined ? { name: invite.name } : {}),
  };
  saveTeam(teamPath(paths.aviseDir), team);

  const label = invite.name !== undefined ? ` "${invite.name}"` : '';
  const skew =
    skewMs > 5000
      ? `\n  Note: this machine's clock differs from the relay's by ${Math.round(skewMs / 1000)}s.\n` +
        '  Leases are measured by the relay, so this does not change a verdict.\n'
      : '';

  return ok(
    `JOINED  team${label} at ${invite.url}\n` +
      '\n' +
      `  Recorded in ${teamPath(paths.aviseDir)}\n` +
      '  Agents here now coordinate through the relay instead of a local file,\n' +
      '  so they collide with everyone else in the team rather than only with\n' +
      '  the agents on this machine.\n' +
      skew +
      '\n' +
      '  Next:  avise mcp          serve the referee to an agent, over the team\n' +
      '         avise team status  who is in it, and what they hold',
  );
}

/** Print the team this machine is in, hosted or joined. */
export async function teamStatus(opts: { db?: string } = {}): Promise<CommandOutput> {
  const paths = resolvePaths(opts.db !== undefined ? { db: opts.db } : {});
  const joined = loadTeam(teamPath(paths.aviseDir));
  const hosting = loadTeam(hostPath(paths.aviseDir));

  if (joined === null && hosting === null) {
    return ok(
      'TEAM  (none)\n' +
        '\n' +
        '  This repository coordinates through its own ledger file, so agents\n' +
        `  here see each other and nobody else: ${paths.dbPath}\n` +
        '\n' +
        '  To work with other people:\n' +
        '    avise team serve          host it, and print a code to share\n' +
        '    avise team join <code>    join one somebody else is hosting',
    );
  }

  const lines: string[] = [];
  if (hosting !== null) {
    lines.push(`HOSTING  ${hosting.url}${hosting.name !== undefined ? ` ("${hosting.name}")` : ''}`);
    lines.push(`  ledger: ${paths.dbPath}`);
    lines.push('  print the code again with: avise team code');
  }
  if (joined !== null) {
    if (lines.length > 0) lines.push('');
    lines.push(`JOINED  ${joined.url}${joined.name !== undefined ? ` ("${joined.name}")` : ''}`);
    lines.push(`  joined: ${new Date(joined.joinedAt).toISOString()}`);
  }

  // Who is actually in it. Read from whichever side this machine is on, so the
  // answer is the shared ledger's and not a local guess.
  const target = joined ?? hosting;
  if (target !== null) {
    const backend = new RemoteBackend({ url: target.url, token: target.token });
    try {
      await backend.now();
      lines.push('');
      lines.push('  relay: reachable');
    } catch (err) {
      lines.push('');
      lines.push(`  relay: UNREACHABLE (${err instanceof Error ? err.message : String(err)})`);
      lines.push('  Agents here cannot coordinate until it is back. They will be');
      lines.push('  refused rather than told their scopes are free.');
    } finally {
      await backend.close();
    }
  }

  return ok(lines.join('\n'));
}

/** Print the join code again, for the machine hosting the team. */
export function teamCode(opts: { db?: string } = {}): CommandOutput {
  const paths = resolvePaths(opts.db !== undefined ? { db: opts.db } : {});
  const hosting = loadTeam(hostPath(paths.aviseDir));
  if (hosting === null) {
    return no(
      'this machine is not hosting a team',
      'Only the host has the join token in a form it can print. Start one with ' +
        '"avise team serve", or ask whoever is hosting for their code.',
    );
  }
  const code = encodeJoinCode({
    url: hosting.url,
    token: hosting.token,
    ...(hosting.name !== undefined ? { name: hosting.name } : {}),
  });
  return ok(code);
}

/** Forget the team this machine joined. */
export function teamLeave(opts: { db?: string } = {}): CommandOutput {
  const paths = resolvePaths(opts.db !== undefined ? { db: opts.db } : {});
  const had = forgetTeam(teamPath(paths.aviseDir));
  if (!had) {
    return ok('TEAM  (none)\n\n  This machine had not joined one, so there was nothing to leave.');
  }
  return ok(
    'LEFT  the team\n' +
      '\n' +
      '  The stored relay address and token are gone from this machine.\n' +
      '  Agents here go back to this repository\'s own ledger, which means they\n' +
      '  no longer see anyone else\'s claims. Nothing was removed from the team\n' +
      '  itself: what you declared and announced stays in its ledger.',
  );
}
