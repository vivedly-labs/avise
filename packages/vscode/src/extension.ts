import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { AviseClient, type DashSnapshot } from './client.js';
import { buildTree, fileHolds, statusBar, type FileHold, type ViewNode } from './view.js';

/**
 * The only file here that imports `vscode`.
 *
 * Everything with a decision in it lives in `view.ts` (what to show) and
 * `client.ts` (how to talk to avise), both of which are plain Node and both of
 * which have tests. This file is the adapter: it holds the editor objects, and
 * it is the part that cannot be unit-tested, so it is kept as close to
 * mechanical as it can be.
 */

let client: AviseClient | null = null;
let snapshot: DashSnapshot | null = null;
let output: vscode.OutputChannel;
let status: vscode.StatusBarItem;
let tree: BoardProvider;
let decorations: HoldDecorations;

// --------------------------------------------------------------------- tree

class BoardProvider implements vscode.TreeDataProvider<ViewNode> {
  readonly #changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.#changed.event;

  refresh(): void {
    this.#changed.fire();
  }

  getChildren(node?: ViewNode): ViewNode[] {
    // A mutable array: vscode's TreeDataProvider asks for one, and the pure
    // builder returns readonly, which is the right shape for the part with
    // the logic in it.
    if (node === undefined) return [...buildTree(snapshot, client?.state ?? 'stopped')];
    return [...(node.children ?? [])];
  }

  getTreeItem(node: ViewNode): vscode.TreeItem {
    const collapsible =
      node.children === undefined || node.children.length === 0
        ? vscode.TreeItemCollapsibleState.None
        : node.expanded === true
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed;

    const item = new vscode.TreeItem(node.label, collapsible);
    item.id = node.id;
    if (node.description !== undefined) item.description = node.description;
    if (node.tooltip !== undefined) item.tooltip = node.tooltip;
    if (node.icon !== undefined) item.iconPath = new vscode.ThemeIcon(node.icon);
    item.contextValue = node.kind;

    // Clicking a conflict offers to resolve it; clicking anything that names a
    // file opens the file. Both are the obvious gesture for the row, which is
    // why neither is hidden behind a context menu.
    if (node.conflictId !== undefined) {
      item.command = {
        command: 'avise.resolveConflict',
        title: 'Resolve',
        arguments: [node.conflictId],
      };
    } else if (node.filePath !== undefined) {
      const root = workspaceRoot();
      if (root !== null) {
        const abs = vscode.Uri.file(join(root, node.filePath));
        if (existsSync(abs.fsPath)) {
          item.resourceUri = abs;
          item.command = { command: 'vscode.open', title: 'Open', arguments: [abs] };
        }
      }
    }
    return item;
  }
}

// -------------------------------------------------------------- decorations

/**
 * Badges held files in the Explorer.
 *
 * This is the one thing the editor can do that neither the terminal nor the
 * browser can: put the claim next to the file, where somebody is about to open
 * it. A two-character badge and a tooltip, nothing more — a decoration that
 * coloured half the tree would be turned off within a day.
 */
class HoldDecorations implements vscode.FileDecorationProvider {
  readonly #changed = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.#changed.event;
  #holds = new Map<string, FileHold>();

  update(next: Map<string, FileHold>): void {
    const root = workspaceRoot();
    // Fire for the union of old and new keys, so a released claim clears its
    // badge. Firing only for the new set leaves stale decorations behind.
    const touched = new Set([...this.#holds.keys(), ...next.keys()]);
    this.#holds = next;
    if (root === null || touched.size === 0) {
      this.#changed.fire(undefined);
      return;
    }
    this.#changed.fire([...touched].map((p) => vscode.Uri.file(join(root, p))));
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (vscode.workspace.getConfiguration('avise').get<boolean>('decorateExplorer') !== true) {
      return undefined;
    }
    const root = workspaceRoot();
    if (root === null) return undefined;
    // The ledger stores scope keys as the agent wrote them, which is POSIX
    // style even on Windows. Normalise before comparing, or no badge ever
    // appears on Windows and the feature looks simply broken.
    const rel = relative(root, uri.fsPath).split(sep).join('/');
    const hold = this.#holds.get(rel);
    if (hold === undefined) return undefined;
    return {
      badge: hold.blocked ? '!!' : hold.operation.slice(0, 2),
      tooltip: hold.blocked
        ? `avise: BLOCKED — ${hold.agentName} holds this (${hold.operation})`
        : `avise: ${hold.agentName} holds this (${hold.operation})${hold.expiring ? ', lease lapsing' : ''}`,
      color: new vscode.ThemeColor(
        hold.blocked
          ? 'gitDecoration.deletedResourceForeground'
          : hold.expiring
            ? 'gitDecoration.modifiedResourceForeground'
            : 'gitDecoration.untrackedResourceForeground',
      ),
      propagate: false,
    };
  }
}

// ------------------------------------------------------------------ helpers

function workspaceRoot(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  return folders === undefined || folders.length === 0 ? null : (folders[0]?.uri.fsPath ?? null);
}

function settings(): { command: string; db: string; refreshMs: number; autoStart: boolean } {
  const c = vscode.workspace.getConfiguration('avise');
  const secs = c.get<number>('refreshSeconds') ?? 2;
  return {
    command: (c.get<string>('path') ?? 'avise').trim() || 'avise',
    db: (c.get<string>('db') ?? '').trim(),
    // Clamp here as well as in the schema: a settings file edited by hand is
    // not validated, and a 0 would be a busy loop against the ledger.
    refreshMs: Math.max(1000, Math.min(60_000, Math.round(secs * 1000))),
    autoStart: c.get<boolean>('autoStart') !== false,
  };
}

function render(): void {
  const s = statusBar(snapshot, client?.state ?? 'stopped');
  status.text = s.text;
  status.tooltip = s.tooltip;
  status.backgroundColor =
    s.severity === 'error'
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : s.severity === 'warning'
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
  tree.refresh();
  decorations.update(fileHolds(snapshot));
}

async function connect(): Promise<void> {
  const root = workspaceRoot();
  if (root === null) {
    output.appendLine('no workspace folder is open; nothing to watch');
    return;
  }
  client?.dispose();
  snapshot = null;
  const cfg = settings();
  client = new AviseClient({
    command: cfg.command,
    cwd: root,
    ...(cfg.db === '' ? {} : { db: cfg.db }),
    refreshMs: cfg.refreshMs,
    onSnapshot: (snap) => {
      snapshot = snap;
      render();
    },
    onError: (message, detail) => {
      output.appendLine(`${message}${detail === undefined ? '' : `: ${detail}`}`);
      render();
      void vscode.window
        .showErrorMessage(`avise: ${message}`, 'Show Log', 'Retry')
        .then((choice) => {
          if (choice === 'Show Log') output.show(true);
          if (choice === 'Retry') void connect();
        });
    },
    onLog: (line) => output.appendLine(line),
  });
  render();
  await client.start();
  render();
}

// ----------------------------------------------------------------- commands

async function resolveConflict(conflictId?: string): Promise<void> {
  if (client === null || snapshot === null) {
    void vscode.window.showWarningMessage('avise is not connected yet.');
    return;
  }
  if (snapshot.conflicts.length === 0) {
    void vscode.window.showInformationMessage('avise: nothing is in conflict.');
    return;
  }

  let id = conflictId;
  if (id === undefined) {
    const pick = await vscode.window.showQuickPick(
      snapshot.conflicts.map((c) => ({
        label: `${c.verdict === 'block' ? '$(error)' : '$(warning)'} ${c.normKey}`,
        description: `${c.incomingName} blocked by ${c.holderName}`,
        detail: c.reason,
        id: c.id,
      })),
      { placeHolder: 'Which conflict?', matchOnDetail: true },
    );
    if (pick === undefined) return;
    id = pick.id;
  }

  const conflict = snapshot.conflicts.find((c) => c.id === id);
  const resolution = await vscode.window.showInputBox({
    title: 'Resolve conflict',
    prompt:
      'What was decided? Both agents are shown this verbatim, so write the decision itself.',
    placeHolder: 'agent_b takes the file; agent_a rebases afterwards',
    ...(conflict === undefined ? {} : { value: '' }),
    validateInput: (v) =>
      v.trim() === ''
        ? 'Say what was decided. An empty note releases the block and tells the agents nothing.'
        : null,
  });
  if (resolution === undefined || resolution.trim() === '') return;

  try {
    await client.arbitrate(id, resolution.trim());
    render();
    void vscode.window.showInformationMessage('avise: conflict resolved.');
  } catch (err) {
    void vscode.window.showErrorMessage(`avise: ${(err as Error).message}`);
  }
}

async function runAgent(): Promise<void> {
  const root = workspaceRoot();
  if (root === null) return;

  const prompt = await vscode.window.showInputBox({
    title: 'Run an agent here',
    prompt: 'What should it do? avise launches it, refereed, and watches it.',
    placeHolder: 'add retry handling to the payment client',
    validateInput: (v) => (v.trim() === '' ? 'An agent needs something to do.' : null),
  });
  if (prompt === undefined || prompt.trim() === '') return;

  const trust = await vscode.window.showQuickPick(
    [
      {
        label: 'edits',
        description: 'may edit files; refuses to run shell commands',
        detail: 'The default. Recommended unless you know you need more.',
      },
      { label: 'read', description: 'reads and plans only; refuses to write or run anything' },
      {
        label: 'all',
        description: 'may edit files AND run shell commands without asking',
        detail: 'It will not stop to ask you before running anything.',
      },
    ],
    { placeHolder: 'How much should it be trusted?' },
  );
  if (trust === undefined) return;

  // A terminal rather than a child process, and that is on purpose: `avise
  // run` is a full-screen view with a keyboard, and reproducing its keys in a
  // webview would be a worse copy of something the user already has.
  //
  // But the prompt is free text, and it must never be concatenated into a
  // command line. The first version of this did, escaping `"` and nothing
  // else, which CodeQL caught: a prompt containing a backslash before a quote
  // closes the string early and everything after it reaches the shell. Even
  // without malice, a Windows path ending in `\` broke it. `shellPath` plus
  // `shellArgs` hands argv straight to the process, so there is no shell to
  // quote for and nothing to get wrong.
  openAviseTerminal(`avise: ${trust.label}`, root, [
    'run',
    prompt.trim(),
    '--trust',
    trust.label,
  ]);
}

/**
 * Runs an avise subcommand in a terminal, with no shell between.
 *
 * Every terminal this extension opens goes through here. `shellArgs` is an
 * array, so nothing is ever parsed as a command line: no quoting, no
 * escaping, and no way for a prompt, a repository path or a settings value to
 * become a second command.
 */
function openAviseTerminal(name: string, cwd: string, args: readonly string[]): void {
  const cfg = settings();
  const full = [...args];
  if (cfg.db !== '') full.push('--db', cfg.db);
  const term = vscode.window.createTerminal({
    name,
    cwd,
    shellPath: cfg.command,
    shellArgs: full,
  });
  term.show();
}

function openDashboard(): void {
  const hello = client?.hello;
  if (hello === undefined || hello === null) {
    void vscode.window.showWarningMessage(
      'avise is not connected yet, so there is no dashboard to open.',
    );
    return;
  }
  // `hello.url` carries the token, which is what makes the page work without
  // a second prompt. `openExternal` hands it to the browser and nothing else.
  void vscode.env.openExternal(vscode.Uri.parse(hello.url));
}

function showMission(): void {
  if (snapshot?.mission == null) {
    void vscode.window.showInformationMessage(
      'avise: no mission is set. `avise mission set "<goal>"` records why this work exists.',
    );
    return;
  }
  const m = snapshot.mission;
  const lines = [
    `# Mission`,
    '',
    m.goal,
    '',
    ...(m.constraints.length === 0 ? [] : ['## Constraints', '', ...m.constraints.map((c) => `- ${c}`), '']),
    ...(m.nonGoals.length === 0 ? [] : ['## Not in scope', '', ...m.nonGoals.map((g) => `- ${g}`), '']),
    `_set by ${m.setBy}_`,
  ];
  void vscode.workspace
    .openTextDocument({ content: lines.join('\n'), language: 'markdown' })
    .then((doc) => vscode.window.showTextDocument(doc, { preview: true }));
}

function initRepo(): void {
  const root = workspaceRoot();
  if (root === null) return;
  openAviseTerminal('avise init', root, ['init']);
}

// ----------------------------------------------------------------- lifecycle

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('avise');
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'avise.focus';
  tree = new BoardProvider();
  decorations = new HoldDecorations();

  const view = vscode.window.createTreeView('avise.board', { treeDataProvider: tree });

  context.subscriptions.push(
    output,
    status,
    view,
    vscode.window.registerFileDecorationProvider(decorations),
    vscode.commands.registerCommand('avise.refresh', () => void client?.refresh()),
    vscode.commands.registerCommand('avise.restart', () => void connect()),
    vscode.commands.registerCommand('avise.openDashboard', openDashboard),
    vscode.commands.registerCommand('avise.resolveConflict', (id?: string) =>
      void resolveConflict(id),
    ),
    vscode.commands.registerCommand('avise.runAgent', () => void runAgent()),
    vscode.commands.registerCommand('avise.showMission', showMission),
    vscode.commands.registerCommand('avise.init', initRepo),
    vscode.commands.registerCommand('avise.watch', () => {
      const root = workspaceRoot();
      if (root === null) return;
      openAviseTerminal('avise watch', root, ['watch']);
    }),
    vscode.commands.registerCommand('avise.focus', () => {
      void vscode.commands.executeCommand('avise.board.focus');
    }),
    // A changed `avise.path` or `--db` means the old server is reading the
    // wrong ledger, so reconnect rather than keep showing its answers.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('avise.path') || e.affectsConfiguration('avise.db')) {
        void connect();
      } else if (e.affectsConfiguration('avise')) {
        render();
      }
    }),
    { dispose: () => client?.dispose() },
  );

  status.show();
  render();

  if (settings().autoStart) void connect();
}

export function deactivate(): void {
  // The server is a child process. Without this it survives the extension
  // host's shutdown on some platforms and keeps the port and the ledger open.
  client?.dispose();
  client = null;
}
