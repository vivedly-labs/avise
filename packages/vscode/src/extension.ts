import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { AviseClient, spawnShape, type DashSnapshot } from './client.js';
import { buildTree, fileHolds, human, statusBar, type FileHold, type ViewNode } from './view.js';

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

/**
 * What `avise agents --json` reports.
 *
 * Read from the CLI rather than reimplemented here. The alternative is this
 * file growing its own copy of the recipe table and its own parser for
 * `.avise/agents.json`, and a second parser for one file is a second answer
 * waiting to disagree with the first — on the one screen where disagreeing
 * means launching a process with authority the user did not pick.
 */
interface AgentCatalog {
  readonly installed: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly fidelity: string;
    readonly modelHints: readonly string[];
    readonly canUseSubscription: boolean;
  }>;
  readonly saved: ReadonlyArray<{
    readonly name: string;
    readonly detail: string;
    readonly note: string | null;
  }>;
  readonly trust: ReadonlyArray<{ readonly id: string; readonly describe: string }>;
  readonly auth: ReadonlyArray<{ readonly id: string; readonly describe: string }>;
}

async function readCatalog(cwd: string): Promise<AgentCatalog | string> {
  const cfg = settings();
  const args = ['agents', '--json'];
  if (cfg.db !== '') args.push('--db', cfg.db);
  const shape = spawnShape(cfg.command, args);

  return await new Promise<AgentCatalog | string>((resolve) => {
    execFile(
      shape.file,
      shape.args,
      // No shell: `command` comes from a settings file, and the arguments are
      // fixed flags. There is nothing here for a shell to reinterpret, so
      // there is no reason to invite one.
      { cwd, shell: false, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err !== null) {
          resolve(
            (err as NodeJS.ErrnoException).code === 'ENOENT'
              ? 'the avise command was not found. Install it with "npm i -g @avise/cli", or set avise.path.'
              : `avise agents failed: ${err.message}`,
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout) as AgentCatalog);
        } catch {
          resolve('avise agents --json did not return JSON. Is @avise/cli up to date?');
        }
      },
    );
  });
}

/**
 * Launch an agent, asking the same questions the terminal launcher asks.
 *
 * Which agent, which model, what it may do and which credential it pays
 * with — the four that decide what is about to start — plus the prompt. The
 * two that are easiest to get wrong without noticing are trust and
 * credential, so neither has a silent default here: an `ANTHROPIC_API_KEY`
 * left in the environment outranks a Claude subscription with no prompt and
 * no error until the bill or an "Invalid API key".
 *
 * A saved setup answers the first four in one pick, which is the whole
 * reason they exist.
 */
async function runAgent(): Promise<void> {
  const root = workspaceRoot();
  if (root === null) return;

  const catalog = await readCatalog(root);
  if (typeof catalog === 'string') {
    void vscode.window.showErrorMessage(`avise: ${catalog}`);
    return;
  }
  if (catalog.installed.length === 0) {
    void vscode.window.showErrorMessage(
      'avise: no agent CLI was found on PATH. Install claude or codex.',
    );
    return;
  }

  // ------------------------------------------------------- which agent
  interface Choice extends vscode.QuickPickItem {
    readonly setup?: string;
    readonly agentId?: string;
  }
  const choices: Choice[] = [];
  if (catalog.saved.length > 0) {
    choices.push({ label: 'Saved', kind: vscode.QuickPickItemKind.Separator });
    for (const setup of catalog.saved) {
      choices.push({
        label: setup.name,
        description: setup.detail,
        ...(setup.note === null ? {} : { detail: setup.note }),
        setup: setup.name,
      });
    }
    choices.push({ label: 'Or start fresh', kind: vscode.QuickPickItemKind.Separator });
  }
  for (const agent of catalog.installed) {
    choices.push({ label: agent.label, description: agent.fidelity, agentId: agent.id });
  }

  const picked = await vscode.window.showQuickPick(choices, {
    placeHolder:
      catalog.saved.length > 0 ? 'Which agent, or which of your setups?' : 'Which agent?',
    matchOnDescription: true,
  });
  if (picked === undefined) return;

  const ask = async (prompt: string): Promise<string | null> => {
    const text = await vscode.window.showInputBox({
      title: 'Run an agent here',
      prompt,
      placeHolder: 'add retry handling to the payment client',
      validateInput: (v) => (v.trim() === '' ? 'An agent needs something to do.' : null),
    });
    return text === undefined || text.trim() === '' ? null : text.trim();
  };

  // A saved setup already carries the agent, model, trust and credential.
  // Asking them again would make the setup slower than not having one.
  if (picked.setup !== undefined) {
    const prompt = await ask(`What should "${picked.setup}" do?`);
    if (prompt === null) return;
    openAviseTerminal(`avise: ${picked.setup}`, root, ['run', prompt, '--as', picked.setup]);
    return;
  }

  const agent = catalog.installed.find((a) => a.id === picked.agentId);
  if (agent === undefined) return;

  // ------------------------------------------------------------- model
  const modelItems: vscode.QuickPickItem[] = [
    { label: "The agent's default", description: 'whatever it picks for itself' },
    ...agent.modelHints.map((m) => ({ label: m })),
    { label: 'Another model…', description: 'type its name' },
  ];
  const modelPick = await vscode.window.showQuickPick(modelItems, {
    placeHolder: `Which model should ${agent.label} use?`,
  });
  if (modelPick === undefined) return;
  let model: string | null = null;
  if (modelPick.label === 'Another model…') {
    const typed = await vscode.window.showInputBox({
      title: 'Model',
      prompt: `The model name to pass ${agent.label}.`,
      validateInput: (v) => (v.trim() === '' ? 'Name a model, or press Escape.' : null),
    });
    if (typed === undefined || typed.trim() === '') return;
    model = typed.trim();
  } else if (modelPick.label !== "The agent's default") {
    model = modelPick.label;
  }

  // ------------------------------------------------------------- trust
  const trust = await vscode.window.showQuickPick(
    catalog.trust.map((t) => ({
      label: t.id,
      description: t.describe,
      ...(t.id === 'edits'
        ? { detail: 'The default. Recommended unless you know you need more.' }
        : t.id === 'all'
          ? { detail: 'It will not stop to ask you before running anything.' }
          : {}),
    })),
    { placeHolder: 'How much should it be trusted?' },
  );
  if (trust === undefined) return;

  // -------------------------------------------------------- credential
  let auth = 'inherit';
  if (agent.canUseSubscription) {
    const pickedAuth = await vscode.window.showQuickPick(
      catalog.auth.map((a) => ({
        label: a.id,
        description: a.describe,
        ...(a.id === 'subscription'
          ? { detail: `Use your ${agent.label} login even if an API key is set in the environment.` }
          : { detail: 'The default. An API key in your environment wins, and is billed.' }),
      })),
      { placeHolder: 'Which credential should it use?' },
    );
    if (pickedAuth === undefined) return;
    auth = pickedAuth.label;
  }

  const prompt = await ask('What should it do? avise launches it, refereed, and watches it.');
  if (prompt === null) return;

  // ----------------------------------------------------- remember it?
  const name = await vscode.window.showInputBox({
    title: 'Save this setup?',
    prompt:
      'Name it to reuse the agent, model, trust and credential next time. Leave empty not to.',
    placeHolder: 'backend refactorer',
  });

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
    prompt,
    '--with',
    agent.id,
    '--trust',
    trust.label,
    '--auth',
    auth,
    ...(model === null ? [] : ['--model', model]),
    ...(name === undefined || name.trim() === '' ? [] : ['--save-as', name.trim()]),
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
    // A stale mission is still opened on request -- the reader asked for it
    // by name -- but it opens saying it is not the current brief, so the
    // document cannot be mistaken for one when it is read later.
    ...(m.stale
      ? [
          `> **Not in force.** Set ${human(snapshot.now - m.setAt)} ago, which is long enough that avise no longer shows it as the current mission. It is kept on record; re-set the same text to confirm it still stands.`,
          '',
        ]
      : []),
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
