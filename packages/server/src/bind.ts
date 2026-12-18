/**
 * What binding beyond loopback means, said at the moment it happens.
 *
 * The default `--host` is `127.0.0.1`: loopback only, nothing to think about.
 * Changing it is the single step that turns a local tool into a network
 * service, and it is one word on a command line. What that exposes is not
 * obvious from the flag, and neither `--help` nor `SECURITY.md` is being read
 * at the moment it is typed. The startup banner is — it is already where the
 * join token is printed.
 *
 * Refusing a non-loopback bind would be wrong: team mode is the point of the
 * flag. Requiring a confirmation flag would also be wrong: it is noise for
 * everyone running this correctly behind a reverse proxy. So: a warning,
 * once, naming what is now reachable.
 */

/** Hosts that cannot be reached from another machine. */
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

/**
 * True when this bind address is reachable from another machine.
 *
 * Anything in the `127.0.0.0/8` block is loopback, not just `127.0.0.1`.
 * Everything else — including `0.0.0.0` and `::`, which bind every interface —
 * is treated as exposed. An address this cannot classify is treated as exposed
 * too: over-warning costs a line of output, and under-warning costs the thing
 * the warning is for.
 */
export function isExposedHost(host: string): boolean {
  const value = (host ?? '').trim().toLowerCase();
  if (value === '') return false;
  if (LOOPBACK.has(value)) return false;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) return false;
  return true;
}

/**
 * The warning for a non-loopback bind, or null for loopback.
 *
 * Returned rather than printed so the shape of it is testable without
 * capturing a process's stderr.
 */
export function exposureWarning(host: string, port: number): string | null {
  if (!isExposedHost(host)) return null;

  const everyInterface = host === '0.0.0.0' || host === '::' || host === '[::]';
  const where = everyInterface
    ? `every network interface on this host, port ${port}`
    : `${host}:${port}`;

  return [
    `WARNING  avise is listening on ${where}, not just loopback.`,
    '',
    '  Anyone who can reach that address can reach, with a valid token:',
    '    - every scope name, intent summary, decision and the mission',
    '    - the whole event log: who declared, claimed, collided and finished',
    '  File contents, diffs and source code are never sent to a relay.',
    '',
    '  Two things to be deliberate about:',
    '    - The join token is now the only thing between a stranger who can',
    '      reach this port and a registered identity. Treat it as a secret;',
    '      restarting without --join-token rotates it.',
    '    - There is no TLS. Tokens cross the wire in a header, in clear. On a',
    '      trusted network that may be fine; put a TLS-terminating proxy in',
    '      front of it if it is not.',
    '',
    '  Bind 127.0.0.1 (the default) for a single machine.',
    '  docs/cross-machine.md covers running this for a team.',
  ].join('\n');
}
