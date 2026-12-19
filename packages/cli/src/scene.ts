/**
 * The project scene file: a whole working session, on disk, openable later.
 *
 * The problem it solves is mundane and it is the one that loses the most
 * work. You spend an evening getting a fleet into a useful state — the right
 * agents, a mission everyone agreed on, four hours of transcript explaining
 * why the schema looks like that — and then you close the terminal, and
 * tomorrow `avise watch` opens an empty board. Nothing crashed. Nothing was
 * corrupted. The state simply only ever existed in a process.
 *
 * A `.psf` is that state written down. It is JSON, deliberately:
 *
 *  - It is readable. Somebody debugging a restore that went wrong can open
 *    the file and see what is in it, which is not true of anything packed or
 *    compressed, and this is a file people will put in a repository and mail
 *    to each other.
 *  - It diffs. A scene committed next to the code shows what changed about
 *    the team, not just about the source.
 *  - It needs no dependency to read, so a future tool — or a human with
 *    `jq` — is not locked out by a format only avise understands.
 *
 * **What it does and does not promise.** A scene restores the shape of the
 * work: the agents, their roles, settings and boundaries, the mission, the
 * message history, and every transcript. It reattaches each agent to the
 * conversation it was having, by the provider's own conversation id, so a
 * follow-up prompt continues where it left off rather than starting over.
 *
 * It does not freeze a running process. A turn that was mid-flight when the
 * scene was written is not resumed, and the restored session starts idle.
 * Claiming otherwise would be the dishonest version of this feature: there
 * is no way to re-enter somebody else's half-finished HTTP request, and a
 * file that implied there was would be trusted in exactly the moment it
 * could not deliver.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { Ledger } from '@avise/ledger';

import type { AgentRoleId } from './agents/catalog.js';
import type { Fleet } from './agents/fleet.js';
import type { Auth, Trust } from './agents/recipes.js';

/**
 * The format version.
 *
 * Bumped when a scene written by this version could be misread by an older
 * one. `load` refuses a version it does not know rather than guessing, and
 * says which avise would read it — a half-restored project is worse than a
 * refused one, because the half that is missing is not labelled.
 */
export const SCENE_VERSION = 1;

/** The extension, and what it is called when a human has to be told. */
export const SCENE_EXT = '.psf';
export const SCENE_KIND = 'avise project scene';

export interface SceneLine {
  readonly kind: string;
  readonly text: string;
  readonly at: number;
  readonly label?: string;
}

export interface SceneAgent {
  readonly handle: string;
  readonly name: string;
  readonly roleId: AgentRoleId | null;
  readonly recipeId: string;
  /** For a `--cmd` agent: the command, which no recipe id can reconstruct. */
  readonly command: string | null;
  readonly model: string | null;
  readonly trust: Trust;
  readonly auth: Auth;
  /** The provider's own conversation id, which is what makes a resume real. */
  readonly conversationId: string;
  readonly ledgerAgentId: string | null;
  readonly state: string;
  readonly turns: number;
  readonly costUsd: number;
  readonly startedAt: number;
  readonly boundary: {
    readonly summary: string;
    readonly allow: readonly string[];
    readonly deny: readonly string[];
    readonly actions: readonly string[];
  } | null;
  readonly transcript: readonly SceneLine[];
}

export interface SceneMessage {
  readonly from: string;
  readonly to: string | null;
  readonly kind: string;
  readonly subject: string;
  readonly body: string;
  readonly at: number;
}

export interface Scene {
  readonly kind: typeof SCENE_KIND;
  readonly version: number;
  readonly savedAt: number;
  readonly avise: string;
  readonly project: {
    readonly name: string;
    /** Where the agents were working. A scene opened elsewhere says so. */
    readonly cwd: string;
    readonly dbPath: string;
  };
  readonly mission: {
    readonly goal: string;
    readonly constraints: readonly string[];
    readonly nonGoals: readonly string[];
    readonly setBy: string;
    readonly setAt: number;
  } | null;
  readonly agents: readonly SceneAgent[];
  readonly messages: readonly SceneMessage[];
  /** The ledger's audit log, so the restored board can show what happened. */
  readonly events: ReadonlyArray<{
    readonly at: number;
    readonly actor: string;
    readonly type: string;
  }>;
}

/**
 * How much of each transcript a scene keeps.
 *
 * Capped, because a scene is a file a person will open and mail, and three
 * agents' unbounded histories make that file tens of megabytes. The tail is
 * the part that matters: the last thousand lines of an agent's day contain
 * what it is doing now, which is what you reopen a project to find out.
 */
const TRANSCRIPT_LINES = 1000;

/** Build a scene from everything currently live. */
export function captureScene(input: {
  projectName: string;
  cwd: string;
  fleet: Fleet;
  ledger: Ledger;
  version: string;
}): Scene {
  const { ledger } = input;

  const agents: SceneAgent[] = input.fleet.sessions().map((s) => {
    const boundary = s.ledgerAgentId === null ? null : safely(() => ledger.getBoundary(s.ledgerAgentId as string));
    return {
      handle: s.handle,
      name: s.name,
      roleId: s.role?.id ?? null,
      recipeId: s.recipe.id,
      command: s.recipe.id === 'custom' ? s.recipe.label : null,
      model: s.model,
      trust: s.trust,
      auth: s.auth,
      conversationId: s.conversationId,
      ledgerAgentId: s.ledgerAgentId,
      state: s.state,
      turns: s.stats.turns,
      costUsd: s.stats.costUsd,
      startedAt: s.stats.startedAt,
      boundary:
        boundary == null
          ? null
          : {
              summary: boundary.summary,
              allow: boundary.allow,
              deny: boundary.deny,
              actions: boundary.actions,
            },
      transcript: s.transcript.tail(TRANSCRIPT_LINES).map((l) => ({
        kind: l.kind,
        text: l.text,
        at: l.at,
        ...(l.label !== undefined ? { label: l.label } : {}),
      })),
    };
  });

  const mission = safely(() => ledger.getMission()) ?? null;
  const nameOf = (id: string | null): string | null =>
    id === null ? null : (safely(() => ledger.getAgent(id))?.name ?? id.slice(0, 8));

  const messages: SceneMessage[] = (safely(() => ledger.messages(0, 1000)) ?? []).map((m) => ({
    from: nameOf(m.fromAgentId) ?? '?',
    to: nameOf(m.toAgentId),
    kind: m.kind,
    subject: m.subject,
    body: m.body,
    at: m.sentAt,
  }));

  const events = (safely(() => ledger.events(0)) ?? []).slice(-500).map((e) => ({
    at: e.at,
    actor: e.actor,
    type: e.type,
  }));

  return {
    kind: SCENE_KIND,
    version: SCENE_VERSION,
    savedAt: Date.now(),
    avise: input.version,
    project: { name: input.projectName, cwd: input.cwd, dbPath: ledger.path },
    mission:
      mission === null
        ? null
        : {
            goal: mission.goal,
            constraints: mission.constraints,
            nonGoals: mission.nonGoals,
            setBy: mission.setBy,
            setAt: mission.setAt,
          },
    agents,
    messages,
    events,
  };
}

/**
 * A ledger read that must not take the save down with it.
 *
 * Saving is the last thing that happens before a terminal closes, and it is
 * the one operation where a thrown error costs the user the thing they were
 * trying to keep. Every read here is best-effort: a scene missing its
 * message history is worth far more than no scene at all.
 */
function safely<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/**
 * Write a scene, atomically.
 *
 * Through a temporary file and a rename, because the most likely moment for
 * this to be interrupted is the autosave that fires as the machine shuts
 * down — and a half-written scene is a file that looks like a saved project
 * and is not. A rename either happened or did not.
 */
export function saveScene(path: string, scene: Scene): void {
  const full = resolve(path);
  mkdirSync(dirname(full), { recursive: true });
  const tmp = `${full}.writing`;
  writeFileSync(tmp, `${JSON.stringify(scene, null, 2)}\n`, 'utf8');
  renameSync(tmp, full);
}

export type SceneLoad =
  | { ok: true; scene: Scene }
  | { ok: false; error: string };

/** Read a scene back, refusing anything it would only half understand. */
export function loadScene(path: string): SceneLoad {
  const full = resolve(path);
  if (!existsSync(full)) return { ok: false, error: `No scene file at ${full}.` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(full, 'utf8'));
  } catch (err) {
    return { ok: false, error: `${full} is not readable as a scene: ${(err as Error).message}` };
  }
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, error: `${full} does not contain a project scene.` };
  }
  const scene = raw as Partial<Scene>;
  if (scene.kind !== SCENE_KIND) {
    return {
      ok: false,
      error: `${full} is not an ${SCENE_KIND}. A scene file is written by avise with ctrl+s.`,
    };
  }
  if (typeof scene.version !== 'number' || scene.version > SCENE_VERSION) {
    return {
      ok: false,
      error:
        `${full} was written by a newer avise (scene version ${String(scene.version)}; ` +
        `this one reads up to ${SCENE_VERSION}). Upgrade avise rather than opening it half-read.`,
    };
  }
  if (!Array.isArray(scene.agents)) {
    return { ok: false, error: `${full} is missing its agents.` };
  }
  return { ok: true, scene: scene as Scene };
}

/** Where a project's rolling autosave lives. One per ledger, beside it. */
export function autosavePath(dbPath: string): string {
  return `${dbPath}.autosave${SCENE_EXT}`;
}

/** Where ctrl+s offers to put a scene the user actually named. */
export function defaultScenePath(cwd: string, projectName: string): string {
  const slug =
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'project';
  return join(cwd, '.avise', 'scenes', `${slug}${SCENE_EXT}`);
}

/**
 * A one-line description of what reopening this scene would give you.
 *
 * Shown before a restore, because "open a saved project" is a destructive
 * -feeling action and the file name alone does not say whether this is the
 * one from last night or the one from last month.
 */
export function describeScene(scene: Scene): string {
  const when = new Date(scene.savedAt).toLocaleString();
  const agents = scene.agents.length;
  const mission = scene.mission?.goal ?? 'no mission set';
  return `${scene.project.name} — ${agents} agent${agents === 1 ? '' : 's'}, saved ${when}. ${mission}`;
}
