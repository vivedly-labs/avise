import type { DashSnapshot } from '@avise/dash' with { 'resolution-mode': 'import' };

/**
 * The tree, as plain data.
 *
 * `vscode` is not imported here. The provider in `tree.ts` turns these into
 * `TreeItem`s and does nothing else, so the part with the decisions in it —
 * what is shown, in what order, with which badge, and what the tooltip says —
 * is asserted by an ordinary unit test. The alternative is a provider that can
 * only be checked by launching an editor and looking at it, which in practice
 * means it is not checked.
 */

export type NodeKind =
  | 'section'
  | 'conflict'
  | 'agent'
  | 'claim'
  | 'event'
  | 'mission'
  | 'note';

/** Maps to a VS Code product icon, so the tree uses the user's icon theme. */
export type Icon =
  | 'error'
  | 'warning'
  | 'pass'
  | 'circle-outline'
  | 'clock'
  | 'person'
  | 'file'
  | 'history'
  | 'target'
  | 'info';

export interface ViewNode {
  readonly id: string;
  readonly kind: NodeKind;
  readonly label: string;
  /** Dimmed text after the label. */
  readonly description?: string;
  readonly tooltip?: string;
  readonly icon?: Icon;
  /** A conflict id, for the resolve command. */
  readonly conflictId?: string;
  /** A workspace-relative path, when this node is about one file. */
  readonly filePath?: string;
  readonly children?: readonly ViewNode[];
  readonly expanded?: boolean;
}

export function human(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

const AGENT_ICON: Readonly<Record<string, Icon>> = Object.freeze({
  blocked: 'error',
  expiring: 'warning',
  working: 'pass',
  idle: 'circle-outline',
  stale: 'clock',
});

/** A `file:` scope's key is a path; other kinds are not and must not pretend. */
export function scopePath(kind: string, key: string): string | undefined {
  return kind === 'file' ? key : undefined;
}

/**
 * The top-level sections.
 *
 * Order is fixed and deliberate: conflicts first, because a block is somebody
 * unable to work right now, and the panel is narrow enough that anything in
 * fourth place is scrolled away. The mission is last despite being the most
 * *important* text, because it is also the least *urgent* and the one thing
 * here that does not change minute to minute.
 */
export function buildTree(snap: DashSnapshot | null, state: string): readonly ViewNode[] {
  if (snap === null) {
    return [
      {
        id: 'note:disconnected',
        kind: 'note',
        label: state === 'failed' ? 'Not connected to avise' : 'Connecting to avise…',
        icon: state === 'failed' ? 'error' : 'info',
        tooltip:
          state === 'failed'
            ? 'Run "avise: Restart the Connection", or check the avise output channel.'
            : undefined,
      },
    ];
  }

  const out: ViewNode[] = [];

  // ------------------------------------------------------------- conflicts
  if (snap.conflicts.length > 0) {
    const ordered = [...snap.conflicts].sort((a, b) => {
      if (a.verdict !== b.verdict) return a.verdict === 'block' ? -1 : 1;
      return a.detectedAt - b.detectedAt;
    });
    out.push({
      id: 'section:conflicts',
      kind: 'section',
      label: 'Needs attention',
      description: `${snap.counts.blocks} blocked, ${snap.conflicts.length - snap.counts.blocks} warn`,
      icon: snap.counts.blocks > 0 ? 'error' : 'warning',
      expanded: true,
      children: ordered.map((c) => ({
        id: `conflict:${c.id}`,
        kind: 'conflict' as const,
        label: c.normKey,
        description: `${c.incomingName} ← ${c.holderName}`,
        icon: (c.verdict === 'block' ? 'error' : 'warning') as Icon,
        conflictId: c.id,
        ...(scopePath(c.normKey.split(':')[0] ?? '', c.normKey.split(':').slice(1).join(':')) !==
        undefined
          ? { filePath: c.normKey.split(':').slice(1).join(':') }
          : {}),
        tooltip: [
          `${c.verdict.toUpperCase()}  ${c.rule}`,
          '',
          c.reason,
          '',
          `${c.incomingName} wants ${c.incomingRaw}`,
          `${c.holderName} holds ${c.holderRaw}`,
          '',
          `seen ${human(snap.now - c.detectedAt)} ago`,
        ].join('\n'),
      })),
    });
  }

  // ---------------------------------------------------------------- agents
  out.push({
    id: 'section:agents',
    kind: 'section',
    label: 'Agents',
    description: snap.agents.length === 0 ? 'none' : `${snap.counts.live} live`,
    icon: 'person',
    expanded: true,
    children:
      snap.agents.length === 0
        ? [
            {
              id: 'note:no-agents',
              kind: 'note',
              label: 'No agent has registered',
              description: 'avise: Run an Agent Here…',
              icon: 'info',
            },
          ]
        : snap.agents.map((a) => ({
            id: `agent:${a.id}`,
            kind: 'agent' as const,
            label: a.name,
            description: `${a.state}${a.held > 0 ? ` · ${a.held}` : ''}`,
            icon: AGENT_ICON[a.state] ?? 'circle-outline',
            tooltip: [
              `${a.name}  (${a.short})`,
              a.model === null ? null : `model: ${a.model}`,
              a.worktree === null ? null : `worktree: ${a.worktree}`,
              `state: ${a.state}`,
              `holding: ${a.held} scope${a.held === 1 ? '' : 's'}`,
              `open intents: ${a.openIntents}`,
              `last seen: ${human(a.idleMs)} ago`,
            ]
              .filter((l): l is string => l !== null)
              .join('\n'),
          })),
  });

  // ---------------------------------------------------------------- claims
  if (snap.claims.length > 0) {
    const ordered = [...snap.claims].sort((a, b) => a.remainingMs - b.remainingMs);
    out.push({
      id: 'section:claims',
      kind: 'section',
      label: 'Held scopes',
      description: String(snap.counts.claims),
      icon: 'file',
      expanded: snap.conflicts.length === 0,
      children: ordered.map((c) => ({
        id: `claim:${c.agentId}:${c.normKey}`,
        kind: 'claim' as const,
        label: c.key,
        description: `${c.operation} · ${c.agentName} · ${human(c.remainingMs)}`,
        icon: (c.expiring ? 'warning' : 'file') as Icon,
        ...(scopePath(c.kind, c.key) !== undefined ? { filePath: c.key } : {}),
        tooltip: [
          c.raw,
          '',
          `held by ${c.agentName}`,
          c.intentSummary === null ? null : `intent: ${c.intentSummary}`,
          c.remainingMs < 0
            ? `lease lapsed ${human(-c.remainingMs)} ago`
            : `lease has ${human(c.remainingMs)} left`,
        ]
          .filter((l): l is string => l !== null)
          .join('\n'),
      })),
    });
  }

  // -------------------------------------------------------------- activity
  if (snap.events.length > 0) {
    out.push({
      id: 'section:activity',
      kind: 'section',
      label: 'Activity',
      icon: 'history',
      expanded: false,
      children: snap.events.slice(0, 40).map((e) => ({
        id: `event:${e.seq}`,
        kind: 'event' as const,
        label: `${e.actorName ?? e.actor.slice(0, 8)} ${e.summary}`,
        description: `${human(snap.now - e.at)} ago`,
        icon: 'history' as Icon,
        tooltip: `${e.type}\n${new Date(e.at).toLocaleString()}`,
      })),
    });
  }

  // --------------------------------------------------------------- mission
  // The section is built whether or not a mission is in force. It used to be
  // omitted entirely when `mission` was null, which is the one rendering of
  // "no mission" that cannot be told apart from "the view is broken": the
  // reader sees no row and learns nothing.
  if (snap.mission === null || snap.mission.stale) {
    const stale = snap.mission;
    out.push({
      id: 'section:mission',
      kind: 'section',
      label: 'Mission',
      description: 'none set',
      icon: 'target',
      expanded: true,
      children: [
        {
          id: 'mission:none',
          kind: 'mission',
          label:
            stale === null
              ? 'No mission is set'
              : `No mission in force — the last one is ${human(snap.now - stale.setAt)} old`,
          description: 'avise mission set "<goal>"',
          icon: 'warning',
          tooltip:
            stale === null
              ? 'Nothing tells the agents why this work exists or what is out of scope.\n\nSet one with: avise mission set "<goal>" --non-goal "<out of scope>"'
              : `The last mission was set by ${stale.setBy}, ${human(snap.now - stale.setAt)} ago, so it is no longer shown as current:\n\n${stale.goal}\n\nIt is kept on record. Re-set the same text to confirm it still stands.`,
        },
      ],
    });
  } else {
    const m = snap.mission;
    const children: ViewNode[] = [
      { id: 'mission:goal', kind: 'mission', label: m.goal, icon: 'target', tooltip: m.goal },
    ];
    m.constraints.forEach((c, i) => {
      children.push({
        id: `mission:c${i}`,
        kind: 'mission',
        label: c,
        description: 'must hold',
        icon: 'info',
        tooltip: c,
      });
    });
    // Non-goals carry a warning icon on purpose. They are the field that stops
    // an agent forming a colliding plan, and the one a reader skips.
    m.nonGoals.forEach((g, i) => {
      children.push({
        id: `mission:n${i}`,
        kind: 'mission',
        label: g,
        description: 'not in scope',
        icon: 'warning',
        tooltip: g,
      });
    });
    out.push({
      id: 'section:mission',
      kind: 'section',
      label: 'Mission',
      description: `set by ${m.setBy}`,
      icon: 'target',
      expanded: false,
      children,
    });
  }

  return out;
}

/** The status-bar text. Short: it sits next to everything else in there. */
export function statusBar(
  snap: DashSnapshot | null,
  state: string,
): { text: string; tooltip: string; severity: 'none' | 'warning' | 'error' } {
  if (snap === null) {
    return state === 'failed'
      ? {
          text: '$(error) avise',
          tooltip: 'avise is not connected. Run "avise: Restart the Connection".',
          severity: 'error',
        }
      : { text: '$(sync~spin) avise', tooltip: 'avise is starting…', severity: 'none' };
  }
  if (snap.counts.blocks > 0) {
    return {
      text: `$(error) avise ${snap.counts.blocks} blocked`,
      tooltip: `${snap.counts.blocks} agent-blocking conflict${snap.counts.blocks === 1 ? '' : 's'}. Click to open the fleet.`,
      severity: 'error',
    };
  }
  if (snap.conflicts.length > 0) {
    return {
      text: `$(warning) avise ${snap.conflicts.length} warn`,
      tooltip: `${snap.conflicts.length} overlapping claim${snap.conflicts.length === 1 ? '' : 's'}. Click to open the fleet.`,
      severity: 'warning',
    };
  }
  return {
    text: `$(check) avise ${snap.counts.live}`,
    tooltip:
      snap.counts.live === 0
        ? 'avise is watching. No agent has registered.'
        : `${snap.counts.live} agent${snap.counts.live === 1 ? '' : 's'}, ${snap.counts.claims} held scope${snap.counts.claims === 1 ? '' : 's'}, nothing blocked.`,
    severity: 'none',
  };
}

export interface FileHold {
  readonly agentName: string;
  readonly operation: string;
  readonly blocked: boolean;
  readonly expiring: boolean;
}

/**
 * Which workspace files are claimed, keyed by the scope's path.
 *
 * Only `file:` scopes. A `symbol:` or `schema:` claim is real but does not
 * name a path, and badging a file because a symbol inside it was claimed
 * would be a guess — one that would be wrong for every symbol declared in
 * more than one file.
 */
export function fileHolds(snap: DashSnapshot | null): Map<string, FileHold> {
  const out = new Map<string, FileHold>();
  if (snap === null) return out;
  const blockedKeys = new Set(
    snap.conflicts.filter((c) => c.verdict === 'block').map((c) => c.normKey),
  );
  for (const c of snap.claims) {
    if (c.kind !== 'file') continue;
    const prior = out.get(c.key);
    const hold: FileHold = {
      agentName: c.agentName,
      operation: c.operation,
      blocked: blockedKeys.has(c.normKey),
      expiring: c.expiring,
    };
    // Two agents can legitimately hold one file (two READs, say). Show the
    // worse of the two, so a badge never understates the situation.
    if (prior === undefined || (hold.blocked && !prior.blocked)) out.set(c.key, hold);
  }
  return out;
}
