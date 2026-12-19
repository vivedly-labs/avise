/**
 * `avise setups`: the saved agent setups, outside the live view.
 *
 * A setup is written by the launcher (or by `avise run --save-as`) to
 * `.avise/agents.json`: which agent, which model, which trust level, which
 * credential. Creating one was already possible from three places; every
 * other operation on one lived in the live view's keyboard handler, which is
 * the wrong home for a file that dotfiles, scripts and CI all want to touch.
 *
 * Every function here is pure. An operation that changes the list returns the
 * new list in `next` and writes nothing: the caller owns the disk, so the same
 * logic is driven by a test without a temporary directory, and a failed write
 * is reported once, by the one place that knows the path.
 */
import { join } from 'node:path';
import type { CommandOutput } from './commands.js';
import {
  describeProfile,
  findProfile,
  forgetProfile,
  loadProfiles,
  profilesPath,
  renameProfile,
  sortProfiles,
  type AgentProfile,
} from './agents/profiles.js';
import { recipeById } from './agents/recipes.js';
import { formatDuration } from '@avise/core';
import { plainUi, type Ui } from './ui/index.js';

export interface SetupsResult extends CommandOutput {
  /**
   * The list to write back, when the operation changed it.
   *
   * Absent means "nothing to save" rather than "save an empty list", which is
   * the distinction that keeps a failed lookup from truncating the file.
   */
  readonly next?: readonly AgentProfile[];
}

/** The label a recipe id stands for, falling back to the id itself. */
function labelFor(id: string): string | null {
  return recipeById(id)?.label ?? null;
}

/** How a setup would be launched, as the command to copy. */
export function launchLine(profile: AgentProfile): string {
  return `avise run "<prompt>" --as "${profile.name}"`;
}

/**
 * The JSON form: the validated file, not the file.
 *
 * What a consumer wants is the setups avise would actually use, which is not
 * the same as the bytes on disk -- a row the loader drops is not a setup, and
 * a consumer that re-read the file would see one. So this is serialised from
 * the parsed list.
 */
export function setupsJson(list: readonly AgentProfile[], path: string): string {
  return JSON.stringify(
    {
      path,
      setups: sortProfiles(list).map((p) => ({
        id: p.id,
        name: p.name,
        recipeId: p.recipeId,
        command: p.command,
        model: p.model,
        trust: p.trust,
        auth: p.auth,
        note: p.note,
        createdAt: p.createdAt,
        lastUsedAt: p.lastUsedAt,
        uses: p.uses,
        detail: describeProfile(p, labelFor),
      })),
    },
    null,
    2,
  );
}

/** Every setup, newest use first. */
export function setupsList(
  list: readonly AgentProfile[],
  path: string,
  u: Ui = plainUi(),
  now: number = Date.now(),
): SetupsResult {
  const sorted = sortProfiles(list);
  if (sorted.length === 0) {
    return {
      code: 0,
      text: [
        u.heading('setups', 'none saved'),
        `  ${u.muted(`Nothing has been saved to ${path} yet.`)}`,
        '',
        `  ${u.muted('Save one when you launch:')}  avise run "<prompt>" --with claude --save-as "backend refactorer"`,
        `  ${u.muted('Or name one in the launcher:')}  avise watch, then n`,
      ].join('\n'),
    };
  }

  const lines = [u.heading('setups', sorted.length)];
  lines.push(
    ...u.table(
      ['NAME', 'AGENT', 'MODEL', 'TRUST', 'CREDENTIAL', 'USES', 'LAST USED'],
      sorted.map((p) => [
        u.accent(p.name),
        p.command ?? (p.recipeId !== null ? (labelFor(p.recipeId) ?? p.recipeId) : '-'),
        p.model ?? u.muted('default'),
        // Trust and credential are the two fields whose wrong value costs
        // money or writes to a repository, so they are coloured rather than
        // left to read as data.
        p.trust === 'all' ? u.danger(p.trust) : p.trust,
        p.auth === 'subscription' ? u.ok(p.auth) : u.muted(p.auth),
        String(p.uses),
        u.muted(`${formatDuration(now - p.lastUsedAt)} ago`),
      ]),
      {
        align: ['left', 'left', 'left', 'left', 'left', 'right', 'right'],
        truncateFrom: ['end', 'start', 'end', 'end', 'end', 'end', 'end'],
      },
    ),
  );
  lines.push('');
  lines.push(`  ${u.muted(launchLine(sorted[0] as AgentProfile))}`);
  return { code: 0, text: lines.join('\n') };
}

/** One name per line and nothing else. What a completion script reads. */
export function setupsNames(list: readonly AgentProfile[]): SetupsResult {
  return { code: 0, text: sortProfiles(list).map((p) => p.name).join('\n') };
}

/**
 * The message for a name that is not there.
 *
 * It lists the names that are, because a typo is the overwhelmingly common
 * way to reach this branch and "no setup called X" alone sends the reader
 * back to run a second command for the answer.
 */
function unknown(list: readonly AgentProfile[], name: string, path: string): SetupsResult {
  const have = sortProfiles(list).map((p) => p.name);
  return {
    code: 1,
    text:
      have.length === 0
        ? `ERROR  no setups are saved in ${path}\n\n` +
          '  Save one: avise run "<prompt>" --with claude --save-as "<name>"'
        : `ERROR  no setup called "${name}"\n\n  Saved here: ${have.join(', ')}`,
  };
}

/** One setup in full, with the line that launches it. */
export function setupsShow(
  list: readonly AgentProfile[],
  name: string,
  path: string,
  u: Ui = plainUi(),
  now: number = Date.now(),
): SetupsResult {
  const profile = findProfile(list, name);
  if (profile === null) return unknown(list, name, path);

  const pairs: Array<readonly [string, string]> = [
    ['agent', profile.command ?? (profile.recipeId !== null ? (labelFor(profile.recipeId) ?? profile.recipeId) : 'unknown')],
    ['model', profile.model ?? 'the agent’s own default'],
    ['trust', profile.trust],
    ['credential', profile.auth],
    ['note', profile.note ?? '-'],
    ['uses', String(profile.uses)],
    ['last used', `${formatDuration(now - profile.lastUsedAt)} ago`],
    ['created', `${formatDuration(now - profile.createdAt)} ago`],
    ['id', profile.id],
  ];

  const lines = [u.heading('setup', profile.name), ...u.kv(pairs), ''];
  // A custom command is shown as the command, not as a recipe id, because
  // that is the only thing that identifies it -- and seeing it is how you
  // catch a setup pointing at a script you have since moved.
  if (profile.command !== null) {
    lines.push(`  ${u.muted('launched with --cmd, so --auth subscription does not apply to it')}`);
    lines.push('');
  }
  lines.push(`  ${u.muted(launchLine(profile))}`);
  return { code: 0, text: lines.join('\n') };
}

/** Forgets one setup, and says what it forgot. */
export function setupsRemove(
  list: readonly AgentProfile[],
  name: string,
  path: string,
): SetupsResult {
  const profile = findProfile(list, name);
  if (profile === null) return unknown(list, name, path);
  return {
    code: 0,
    next: forgetProfile(list, profile.id),
    // Named back, with its settings, because the name was matched
    // case-insensitively and by id as well: "removed backend refactorer" is
    // the confirmation that the thing removed was the thing meant.
    text:
      `REMOVED  ${profile.name}\n` +
      `  ${describeProfile(profile, labelFor)}\n` +
      `  ${path}`,
  };
}

/** Renames one setup, keeping its id, note and use count. */
export function setupsRename(
  list: readonly AgentProfile[],
  from: string,
  to: string,
  path: string,
): SetupsResult {
  const profile = findProfile(list, from);
  if (profile === null) return unknown(list, from, path);
  if (to.trim() === '') {
    return {
      code: 1,
      text: 'ERROR  rename needs a new name\n\n  avise setups rename "<old>" "<new>"',
    };
  }
  const next = renameProfile(list, profile.id, to);
  if (next === null) {
    const clash = findProfile(list, to);
    return {
      code: 1,
      text:
        clash !== null
          ? `ERROR  a setup called "${clash.name}" already exists\n\n` +
            `  ${describeProfile(clash, labelFor)}\n` +
            '  Names are matched without regard to case. Remove it first, or pick another name.'
          : `ERROR  "${to}" is not a usable name`,
    };
  }
  return {
    code: 0,
    next,
    text: `RENAMED  ${profile.name} -> ${to.trim()}\n  ${describeProfile(profile, labelFor)}`,
  };
}

export interface SetupsOptions {
  /** The repository root; `.avise/agents.json` is found under it. */
  readonly repoRoot: string;
  readonly json?: boolean;
  readonly now?: number;
  /** Injected by tests; defaults to reading the file. */
  readonly read?: (path: string) => AgentProfile[];
}

/**
 * The whole `avise setups` family, dispatched from its positionals.
 *
 * One entry point so the argument shapes are checked in one place and the
 * caller in bin.ts stays a case label. An unknown subcommand names the ones
 * that exist, rather than falling through to the list -- a mistyped verb that
 * quietly does something else is the kind of helpfulness that deletes things.
 */
export function setups(
  positionals: readonly string[],
  opts: SetupsOptions,
  u: Ui = plainUi(),
): SetupsResult {
  const path = profilesPath(join(opts.repoRoot, '.avise'));
  const list = (opts.read ?? ((p: string) => loadProfiles(p)))(path);
  const now = opts.now ?? Date.now();
  const sub = positionals[0] ?? 'list';

  if (opts.json === true) return { code: 0, text: setupsJson(list, path) };

  switch (sub) {
    case 'list':
      return setupsList(list, path, u, now);
    case 'names':
      return setupsNames(list);
    case 'show': {
      const name = positionals.slice(1).join(' ').trim();
      if (name === '') {
        return { code: 1, text: 'ERROR  show needs a name\n\n  avise setups show "<name>"' };
      }
      return setupsShow(list, name, path, u, now);
    }
    case 'rm':
    case 'remove': {
      const name = positionals.slice(1).join(' ').trim();
      if (name === '') {
        return { code: 1, text: 'ERROR  rm needs a name\n\n  avise setups rm "<name>"' };
      }
      return setupsRemove(list, name, path);
    }
    case 'rename': {
      // Two names, and both are quoted strings that may contain spaces, so
      // they cannot be recovered from a joined tail. Exactly two positionals
      // is the only unambiguous reading.
      const rest = positionals.slice(1);
      if (rest.length !== 2) {
        return {
          code: 1,
          text:
            'ERROR  rename needs exactly two names, the old one and the new one\n\n' +
            '  avise setups rename "backend refactorer" "backend"',
        };
      }
      return setupsRename(list, rest[0] as string, rest[1] as string, path);
    }
    default:
      return {
        code: 1,
        text:
          `ERROR  unknown setups subcommand "${sub}"\n\n` +
          '  avise setups [list] | show <name> | rm <name> | rename <old> <new> | names',
      };
  }
}
