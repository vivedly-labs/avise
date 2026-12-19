import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withoutTrailingSlashes } from '@avise/server';

/**
 * Joining a team, as one string.
 *
 * A team in avise is not a new concept layered over the ledger: it is the
 * ledger, reached over the relay that `packages/server` already serves. What
 * was missing was the handshake. Before this, a second person needed the
 * relay's URL, its port, its join token and the knowledge that
 * `--relay <url> --token <tok>` is how those two go together -- four facts, one
 * of them a secret, passed by hand and usually pasted into a chat window with
 * the token still in it.
 *
 * So this file is deliberately small. It does one thing: pack those facts into
 * a single code that can be read out loud or pasted once, and unpack it on the
 * other side with enough validation that a mistyped code says so instead of
 * failing later as a connection error.
 *
 * What it is NOT:
 *
 *  - It is not authentication. The token inside the code is the relay's join
 *    token, checked by `auth.ts` exactly as before. This adds no new
 *    credential and no new trust decision.
 *  - It is not an account system. There is no identity beyond the agent name
 *    `register_agent` already takes.
 *  - It is not confidentiality between teammates. Every enrolled agent reads
 *    the whole activity log, message bodies included. A join code is the
 *    repository, so give it only to people you would give the repository to.
 */

/**
 * The code's prefix, which is also its version.
 *
 * It is here so a wrong string fails with "this is not an avise join code"
 * rather than with a base64 error from the middle of a decoder, and so a future
 * format can be told apart from this one by looking at the first eight
 * characters instead of guessing from the payload.
 */
export const JOIN_CODE_PREFIX = 'avise1_';

/** What a join code carries. */
export interface TeamInvite {
  /** The relay's base URL, e.g. https://avise.example.com */
  readonly url: string;
  /** The relay's join token. A secret. */
  readonly token: string;
  /** Optional label for the team, shown when joining. */
  readonly name?: string;
}

/** A joined team, as recorded on this machine. */
export interface TeamMembership extends TeamInvite {
  /** When this machine joined, epoch ms. */
  readonly joinedAt: number;
}

/**
 * Pack an invite into one code.
 *
 * base64url rather than base64: a join code gets pasted into URLs, YAML, shell
 * arguments and chat clients that helpfully linkify, and `+`, `/` and `=`
 * survive none of those reliably. It is NOT encryption and is not meant to
 * look like it -- anyone holding the code can read the token out of it, which
 * is the same as saying the code is the credential.
 */
export function encodeJoinCode(invite: TeamInvite): string {
  const url = withoutTrailingSlashes(invite.url.trim());
  const token = invite.token.trim();
  if (url === '') throw new Error('a join code needs the relay URL');
  if (token === '') throw new Error('a join code needs the join token');
  const name = invite.name?.trim();
  const payload = { v: 1, url, token, ...(name !== undefined && name !== '' ? { name } : {}) };
  const json = JSON.stringify(payload);
  return JOIN_CODE_PREFIX + Buffer.from(json, 'utf8').toString('base64url');
}

/** A refusal, worded for the person holding the code. */
export interface CodeError {
  readonly error: string;
  readonly hint: string;
}

/** True when this is a refusal rather than an invite. */
export function isCodeError(value: TeamInvite | CodeError): value is CodeError {
  return 'error' in value;
}

/**
 * Unpack a join code, or say precisely what is wrong with it.
 *
 * Every branch returns a different message on purpose. "That code is not
 * valid" is the least useful thing this could say: the three things that
 * actually go wrong -- the wrong string entirely, a truncated paste, and a
 * code from a relay that has since rotated its token -- need three different
 * actions, and only the first two are visible from here.
 */
export function decodeJoinCode(raw: string): TeamInvite | CodeError {
  const code = (raw ?? '').trim();
  if (code === '') {
    return {
      error: 'no join code given',
      hint: 'Paste the code the host printed, which starts with "avise1_".',
    };
  }
  if (!code.startsWith(JOIN_CODE_PREFIX)) {
    return {
      error: 'that is not an avise join code',
      hint:
        'A join code starts with "avise1_". If you were given a URL and a token ' +
        'separately, the host can print a code with "avise team code".',
    };
  }

  const body = code.slice(JOIN_CODE_PREFIX.length);
  if (body === '') {
    return {
      error: 'that join code is empty after its prefix',
      hint: 'The paste was probably cut short. Ask the host for the code again.',
    };
  }

  let json: string;
  try {
    json = Buffer.from(body, 'base64url').toString('utf8');
  } catch {
    return {
      error: 'that join code is not readable',
      hint: 'It looks truncated or has had characters changed. Ask the host for it again.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {
      error: 'that join code is damaged',
      hint:
        'It decoded, but not into anything avise wrote. A code pasted across two ' +
        'lines usually loses a character in the middle. Ask the host for it again.',
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      error: 'that join code does not describe a team',
      hint: 'Ask the host to print a fresh one with "avise team code".',
    };
  }

  const record = parsed as Record<string, unknown>;
  const url = typeof record['url'] === 'string' ? record['url'].trim() : '';
  const token = typeof record['token'] === 'string' ? record['token'].trim() : '';
  const name = typeof record['name'] === 'string' ? record['name'].trim() : '';

  if (url === '' || token === '') {
    return {
      error: 'that join code is missing the relay address or its token',
      hint: 'Ask the host to print a fresh one with "avise team code".',
    };
  }

  let origin: URL;
  try {
    origin = new URL(url);
  } catch {
    return {
      error: `that join code carries "${url}", which is not a URL`,
      hint: 'Ask the host to print a fresh one with "avise team code".',
    };
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
    return {
      error: `a relay is reached over http or https, not ${origin.protocol.replace(':', '')}`,
      hint: 'Ask the host for the code their relay printed, unedited.',
    };
  }

  return { url: withoutTrailingSlashes(url), token, ...(name !== '' ? { name } : {}) };
}

/**
 * The code with its token blanked, for anywhere a code might be shown.
 *
 * Printing a join code is giving away access, so every surface that mentions
 * one by default -- a log line, `avise team status`, an error -- shows this
 * instead. The full code is printed only where the whole point is to hand it
 * over: `team serve` and `team code`.
 */
export function redactJoinCode(code: string): string {
  const invite = decodeJoinCode(code);
  if (isCodeError(invite)) return '(not a join code)';
  const tail = invite.token.slice(-4);
  return `${invite.url} (token ...${tail})`;
}

/** Where this repository records the team it joined. */
export function teamPath(aviseDir: string): string {
  return join(aviseDir, 'team.json');
}

/**
 * Read the joined team, or null.
 *
 * Unreadable and malformed both return null rather than throwing. A machine
 * that cannot read this file is a machine with no team, which is a state avise
 * already handles on every command; turning it into a crash would take out
 * `avise status` for a reason that has nothing to do with status.
 */
export function loadTeam(path: string): TeamMembership | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const url = typeof record['url'] === 'string' ? record['url'].trim() : '';
  const token = typeof record['token'] === 'string' ? record['token'].trim() : '';
  if (url === '' || token === '') return null;
  const name = typeof record['name'] === 'string' ? record['name'].trim() : '';
  const joinedAt = typeof record['joinedAt'] === 'number' ? record['joinedAt'] : 0;
  return { url, token, joinedAt, ...(name !== '' ? { name } : {}) };
}

/**
 * Record the joined team.
 *
 * Written through a temporary file and renamed, like `profiles.ts`: this holds
 * a credential, and a half-written credential file is indistinguishable from a
 * wrong one at the point it is read.
 */
export function saveTeam(path: string, team: TeamMembership): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const body = {
    url: team.url,
    token: team.token,
    joinedAt: team.joinedAt,
    ...(team.name !== undefined && team.name !== '' ? { name: team.name } : {}),
  };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

/** Forget the joined team. True when there was one to forget. */
export function forgetTeam(path: string): boolean {
  try {
    readFileSync(path, 'utf8');
  } catch {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}
