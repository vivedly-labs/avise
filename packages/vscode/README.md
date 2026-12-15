# avise for VS Code

See which agent holds which file, and what is blocked, without leaving the
editor.

[avise](https://github.com/vivedly-labs/avise) is a referee for parallel AI
coding agents: they declare what they are about to change **before** they
change it, so colliding plans are stopped pre-write instead of discovered at
merge time. This extension is the editor's view of that ledger.

## What it gives you

- **A Fleet panel** in the activity bar: conflicts that need attention first,
  then every agent and its state, then every held scope with its lease
  counting down, then the activity log and the mission.
- **Badges in the Explorer** on files another agent currently holds. `MO` means
  somebody declared `MODIFY` on it; `!!` means it is blocked. Hover for who and
  under what intent. This is the thing the terminal cannot do: the claim is
  next to the file, at the moment you are about to open it.
- **A status-bar item** that turns amber on an overlap and red on a block, so a
  problem reaches you while you are looking at code.
- **Resolve a conflict** from the panel: click it, write what was decided, and
  both agents are shown that sentence verbatim.
- **Launch an agent** with `avise: Run an Agent Here…` — pick a trust level and
  it opens in a terminal, refereed and supervised.

## Requirements

The avise CLI, version **0.1.2 or newer**:

```
npm i -g @avise/cli
```

Then, in your repository:

```
avise init
```

If `avise` is not on your `PATH`, set `avise.path` to the executable.

## How it reads the ledger

The extension starts `avise dash --port 0 --json` as a child process and talks
to it over loopback HTTP. It does not open the SQLite file itself, for two
reasons: the ledger needs Node 22.5+ and the editor chooses its own Node, not
yours; and routing every surface through one projection is what stops the panel
and the terminal ever disagreeing about whether something is blocked.

Nothing leaves your machine. The server binds `127.0.0.1`, refuses any request
not addressed to a loopback host, and requires a token generated at startup.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `avise.path` | `avise` | The executable. An absolute path if it is not on your `PATH`. |
| `avise.db` | *(empty)* | Ledger to read, passed as `--db`. Set this when two git worktrees must share one ledger. |
| `avise.refreshSeconds` | `2` | How often to re-read the ledger. |
| `avise.decorateExplorer` | `true` | Badge held files in the Explorer. |
| `avise.autoStart` | `true` | Connect when a workspace with a ledger opens. |

## Commands

All are under `avise:` in the command palette.

`Refresh` · `Open Dashboard in Browser` · `Run an Agent Here…` ·
`Open the Live Board in a Terminal` · `Resolve a Conflict…` ·
`Show the Mission` · `Initialise This Repository`

## Building it from this repository

```
npm install
npm run build -w avise-vscode
npm run package -w avise-vscode     # writes avise-vscode.vsix
code --install-extension packages/vscode/avise-vscode.vsix
```

`media/icon.png` is generated, not committed by hand:
`node scripts/make-icon.mjs` reproduces it byte for byte.

## Licence

Apache-2.0.
