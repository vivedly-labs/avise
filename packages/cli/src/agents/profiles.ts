/**
 * Saved agent setups: the ones you already built, ready to launch again.
 *
 * A setup is the four answers the launcher asks for — which agent, which
 * model, what it may do, and which credential it authenticates with — under a
 * name a human chose. It is not a session, not a running process and not a
 * prompt: launching the same setup twice is two agents, and the second one
 * does not inherit the first one's work. That line matters, because the file
 * this module writes looks a lot like a session store and is deliberately
 * not one. avise's sessions live in the ledger; this is a keyboard shortcut.
 *
 * Why it exists: "which provider, which model, which credential" is a
 * four-field answer that is identical every time for a given kind of task
 * and expensive to get wrong — picking `inherit` when a stale
 * `ANTHROPIC_API_KEY` is set silently bills an API account for work a
 * subscription already covers, and picking `all` hands a process your shell.
 * Answering it once and naming the answer is the difference between a view
 * people launch agents from and one they launch agents from twice.
 *
 * Everything here is pure except `load` and `save`, so the awkward parts —
 * what a half-written file does, what an unknown trust level does, what
 * happens when two setups share a name — are unit tests rather than
 * folklore.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { isAuth, isTrust, type Auth, type Trust } from './recipes.js';

/** The file format version. Bumped only on a breaking change. */
const VERSION = 1;

/**
 * How many setups are kept.
 *
 * A cap rather than unbounded growth, because this file is read on every
 * launch and a list nobody can scan is the same as no list. Eviction is by
 * least-recently-used, which is the only ordering that matches what the list
 * is for.
 */
export const MAX_PROFILES = 40;

/** Caps on the strings that come back off disk, so one bad row cannot own the screen. */
const MAX_NAME = 48;
const MAX_NOTE = 120;
const MAX_COMMAND = 500;
const MAX_MODEL = 80;

export interface AgentProfile {
  /** Stable across renames; what `forget` and `touch` address. */
  readonly id: string;
  /** What the human called it. Unique, case-insensitively. */
  readonly name: string;
  /** A known recipe id (`claude`, `codex`), or null for a custom command. */
  readonly recipeId: string | null;
  /** The custom command line, when `recipeId` is null. */
  readonly command: string | null;
  /** Null means the agent's own default model. */
  readonly model: string | null;
  readonly trust: Trust;
  readonly auth: Auth;
  /**
   * What this setup was for, in the user's words.
   *
   * Seeded from the first prompt it was launched with, because that is the
   * only description available at the moment of saving and it is a good one:
   * "add retry handling to the payment client" says what "claude · opus ·
   * edits" cannot. It is a label, never a prompt that gets re-sent — re-running
   * an old instruction against a repository that has moved on is a way to
   * lose work, so the launcher always asks for a fresh prompt.
   */
  readonly note: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly uses: number;
}

/** The fields a caller supplies; the bookkeeping is filled in here. */
export interface ProfileDraft {
  readonly name: string;
  readonly recipeId: string | null;
  readonly command: string | null;
  readonly model: string | null;
  readonly trust: Trust;
  readonly auth: Auth;
  readonly note?: string | null;
}

export function profilesPath(aviseDir: string): string {
  return join(aviseDir, 'agents.json');
}

function clamp(value: string, max: number): string {
  const t = value.trim();
  return t.length > max ? t.slice(0, max) : t;
}

/** A name reduced to its comparable form, so "Backend" and "backend " are one setup. */
export function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * One row off disk, or null.
 *
 * Validating rather than casting, and dropping the row rather than throwing.
 * This file is edited by hand — it is JSON in the repository, that is the
 * point — so a typo in it is a normal event, and a typo that makes the whole
 * launcher refuse to open would be a worse bug than the typo. A dropped row
 * costs one saved setup; a thrown error costs the feature.
 *
 * `trust` and `auth` are checked against the live predicates rather than
 * trusted, because they are authority, not decoration: a file saying
 * `"trust": "root"` must not become an agent with more authority than any
 * level avise defines.
 */
export function parseProfile(raw: unknown, now: number = Date.now()): AgentProfile | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;

  const name = typeof r['name'] === 'string' ? clamp(r['name'], MAX_NAME) : '';
  if (name === '') return null;

  const trust = r['trust'];
  if (typeof trust !== 'string' || !isTrust(trust)) return null;
  const auth = r['auth'];
  if (typeof auth !== 'string' || !isAuth(auth)) return null;

  const recipeId = typeof r['recipeId'] === 'string' && r['recipeId'] !== '' ? r['recipeId'] : null;
  const command =
    typeof r['command'] === 'string' && r['command'].trim() !== ''
      ? clamp(r['command'], MAX_COMMAND)
      : null;
  // One or the other, never neither: a setup that names no agent cannot be
  // launched, and keeping it would put a dead row in a list of things to pick.
  if (recipeId === null && command === null) return null;

  const model =
    typeof r['model'] === 'string' && r['model'].trim() !== '' ? clamp(r['model'], MAX_MODEL) : null;
  const note =
    typeof r['note'] === 'string' && r['note'].trim() !== '' ? clamp(r['note'], MAX_NOTE) : null;

  const num = (key: string, fallback: number): number => {
    const v = r[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  };

  return {
    id: typeof r['id'] === 'string' && r['id'] !== '' ? r['id'] : newId(name, now),
    name,
    recipeId: command !== null ? null : recipeId,
    command,
    model,
    trust,
    auth,
    note,
    createdAt: num('createdAt', now),
    lastUsedAt: num('lastUsedAt', num('createdAt', now)),
    uses: Math.max(0, Math.round(num('uses', 0))),
  };
}

/**
 * The whole file, as a list, newest use first.
 *
 * Takes text rather than a path so the parsing is testable without a
 * filesystem, and returns an empty list for every flavour of "nothing
 * usable here" — absent, empty, not JSON, JSON of the wrong shape. None of
 * those is an error worth stopping a launch for.
 */
export function parseProfiles(text: string | null, now: number = Date.now()): AgentProfile[] {
  if (text === null || text.trim() === '') return [];
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return [];
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return [];
  const rows = (doc as Record<string, unknown>)['profiles'];
  if (!Array.isArray(rows)) return [];

  const out: AgentProfile[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const p = parseProfile(row, now);
    if (p === null) continue;
    // First wins on a duplicate name, so a hand-edited file cannot produce
    // two rows that Enter would pick between arbitrarily.
    const key = normalizeName(p.name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return sortProfiles(out);
}

/** Most recently used first: the order the list is actually read in. */
export function sortProfiles(list: readonly AgentProfile[]): AgentProfile[] {
  return [...list].sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name));
}

export function serializeProfiles(list: readonly AgentProfile[]): string {
  return `${JSON.stringify({ version: VERSION, profiles: sortProfiles(list) }, null, 2)}\n`;
}

function newId(name: string, now: number): string {
  // Readable and unique enough for a per-repository file of at most 40 rows.
  // Not a security boundary: nothing authenticates with this.
  const slug = normalizeName(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';
  return `${slug}-${now.toString(36)}`;
}

/**
 * Add or update a setup by name, and return the new list.
 *
 * By name, not by id, because that is what a human means by "save as
 * backend-refactorer" when one already exists: overwrite it. The id,
 * `createdAt` and the use count survive the overwrite, so renaming the model
 * on a setup you have launched thirty times does not reset its history.
 */
export function rememberProfile(
  list: readonly AgentProfile[],
  draft: ProfileDraft,
  now: number = Date.now(),
): AgentProfile[] {
  const name = clamp(draft.name, MAX_NAME);
  if (name === '') return [...list];
  const key = normalizeName(name);
  const prior = list.find((p) => normalizeName(p.name) === key) ?? null;

  const next: AgentProfile = {
    id: prior?.id ?? newId(name, now),
    name,
    recipeId: draft.command !== null && draft.command !== '' ? null : draft.recipeId,
    command: draft.command !== null && draft.command.trim() !== '' ? clamp(draft.command, MAX_COMMAND) : null,
    model: draft.model !== null && draft.model.trim() !== '' ? clamp(draft.model, MAX_MODEL) : null,
    trust: draft.trust,
    auth: draft.auth,
    note:
      draft.note !== undefined && draft.note !== null && draft.note.trim() !== ''
        ? clamp(draft.note, MAX_NOTE)
        : (prior?.note ?? null),
    createdAt: prior?.createdAt ?? now,
    lastUsedAt: now,
    uses: (prior?.uses ?? 0) + 1,
  };

  const rest = list.filter((p) => normalizeName(p.name) !== key);
  return sortProfiles([next, ...rest]).slice(0, MAX_PROFILES);
}

export function forgetProfile(list: readonly AgentProfile[], id: string): AgentProfile[] {
  return list.filter((p) => p.id !== id);
}

/**
 * Renames one setup, keeping its id, its note and its history.
 *
 * Returns null rather than a list when the rename cannot be done, because
 * both ways it fails need different words from the caller: an empty name is a
 * typo, and a name another setup already holds is a collision that would
 * otherwise silently merge two setups into one and destroy the older one's
 * settings. `rememberProfile` upserts by name on purpose -- that is what
 * saving over a name means -- so a rename must not reuse it.
 */
export function renameProfile(
  list: readonly AgentProfile[],
  id: string,
  name: string,
): AgentProfile[] | null {
  const clean = clamp(name, MAX_NAME);
  if (clean === '') return null;
  if (!list.some((p) => p.id === id)) return null;
  const key = normalizeName(clean);
  if (list.some((p) => p.id !== id && normalizeName(p.name) === key)) return null;
  return sortProfiles(list.map((p) => (p.id === id ? { ...p, name: clean } : p)));
}

/** Records a launch from an existing setup, without changing its settings. */
export function touchProfile(
  list: readonly AgentProfile[],
  id: string,
  now: number = Date.now(),
): AgentProfile[] {
  return sortProfiles(
    list.map((p) => (p.id === id ? { ...p, lastUsedAt: now, uses: p.uses + 1 } : p)),
  );
}

export function findProfile(list: readonly AgentProfile[], nameOrId: string): AgentProfile | null {
  const key = normalizeName(nameOrId);
  if (key === '') return null;
  return (
    list.find((p) => p.id === nameOrId) ??
    list.find((p) => normalizeName(p.name) === key) ??
    null
  );
}

/**
 * One line of settings, for a list row or a confirmation.
 *
 * `auth` is always shown, including the default. It is the field whose
 * wrong value is invisible until a bill arrives, so it does not get to be
 * the one that is only drawn when interesting.
 */
export function describeProfile(
  profile: AgentProfile,
  labelFor: (recipeId: string) => string | null = () => null,
): string {
  const agent =
    profile.command !== null
      ? profile.command
      : ((profile.recipeId !== null ? labelFor(profile.recipeId) : null) ??
        profile.recipeId ??
        'unknown agent');
  const bits = [agent, profile.model ?? 'default model', profile.trust, profile.auth];
  return bits.join(' · ');
}

/** A note seeded from the prompt a setup was first launched with. */
export function noteFromPrompt(prompt: string): string | null {
  const flat = prompt.replace(/\s+/g, ' ').trim();
  if (flat === '') return null;
  return flat.length > MAX_NOTE ? `${flat.slice(0, MAX_NOTE - 1)}…` : flat;
}

/**
 * Reads the setups, returning an empty list rather than failing.
 *
 * A launcher that will not open because a config file is unreadable is a
 * worse outcome than a launcher that has forgotten your setups, so every
 * failure here is the same failure: no setups.
 */
export function loadProfiles(path: string, now: number = Date.now()): AgentProfile[] {
  let text: string | null = null;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return parseProfiles(text, now);
}

/**
 * Writes the setups, reporting failure rather than throwing.
 *
 * Through a temporary file and a rename, so an interrupted write cannot
 * leave a half-written list where a readable one was. Returns an error
 * string instead of throwing because the caller is a keystroke handler in a
 * full-screen view: it has somewhere good to put the message, and nowhere at
 * all to put an exception.
 */
export function saveProfiles(path: string, list: readonly AgentProfile[]): string | null {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, serializeProfiles(list), 'utf8');
    renameSync(tmp, path);
    return null;
  } catch (err) {
    return `could not save agents to ${path}: ${(err as Error).message}`;
  }
}
