import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Agent detection. Probes for the marks an installed agent leaves in a repo,
 * and names the config file avise should merge itself into.
 *
 * Two things are detected separately and must not be conflated: whether the
 * agent is **installed**, and where the config it **reads** lives. Claude Code
 * and Cursor read a project-level config, so a global install still gets wired
 * up inside the repo. Codex reads only `~/.codex/config.toml`, so writing a
 * `.codex/config.toml` into the repo produces a file Codex never loads — a
 * silent no-op dressed up as a successful install. `configBase` records which
 * it is, and `init` refuses to write outside the repo without being asked.
 */

export type ConfigFormat = 'json' | 'toml';

/** Which directory `configPath` is relative to. */
export type ConfigBase = 'repo' | 'home';

export interface DetectedAgent {
  id: string;
  /** How it is named to the user. */
  label: string;
  /** What gave it away. */
  evidence: string[];
  /** The MCP config file to merge into, relative to `configBase`. */
  configPath: string;
  /**
   * Whether `configPath` hangs off the repo root or the home directory. An
   * agent that only reads a global config is `home`, and configuring it means
   * editing a file outside the repository — which `init` does only on request.
   */
  configBase: ConfigBase;
  configFormat: ConfigFormat;
  /** The key under which MCP servers live, for JSON configs. */
  serversKey: string;
  /** An instruction file to append the AVISE.md include to, if it exists. */
  instructionFile?: string;
}

export interface AgentProbe {
  agent: Omit<DetectedAgent, 'evidence'>;
  /** Repo-relative paths; any one of them is enough. */
  repoProbes: string[];
  /** Paths under $HOME; any one of them is enough. */
  homeProbes?: string[];
}

export const AGENT_PROBES: readonly AgentProbe[] = Object.freeze([
  {
    agent: {
      id: 'claude-code',
      label: 'Claude Code',
      // Project-level, and read whether Claude Code was installed globally or
      // not. Nothing outside the repo needs touching.
      configPath: '.mcp.json',
      configBase: 'repo',
      configFormat: 'json',
      serversKey: 'mcpServers',
      instructionFile: 'CLAUDE.md',
    },
    repoProbes: ['.claude', 'CLAUDE.md', '.mcp.json'],
    homeProbes: ['.claude.json', '.claude'],
  },
  {
    agent: {
      id: 'cursor',
      label: 'Cursor',
      // Also project-level. Cursor merges `.cursor/mcp.json` with its global
      // config, so the repo-local file is enough for a global install.
      configPath: '.cursor/mcp.json',
      configBase: 'repo',
      configFormat: 'json',
      serversKey: 'mcpServers',
      instructionFile: 'AGENTS.md',
    },
    // Cursor is usually installed for the whole machine, so the repo-local
    // directory alone missed the common case.
    repoProbes: ['.cursor'],
    homeProbes: ['.cursor'],
  },
  {
    agent: {
      id: 'codex',
      label: 'Codex',
      // Codex reads one config, in the home directory. A `.codex/config.toml`
      // in the repo is not loaded, so pointing at the repo here would be a
      // confident write to a file with no effect.
      configPath: '.codex/config.toml',
      configBase: 'home',
      configFormat: 'toml',
      serversKey: 'mcp_servers',
      instructionFile: 'AGENTS.md',
    },
    repoProbes: ['.codex', 'AGENTS.md'],
    homeProbes: ['.codex', '.codex/config.toml'],
  },
]);

/**
 * Which agents are installed here. A home-directory hit counts, since an agent
 * configured globally still works in this repo — but it is reported as such, so
 * the user can see why avise decided to write a file.
 */
export function detectAgents(
  repoRoot: string,
  home: string = homedir(),
): DetectedAgent[] {
  const found: DetectedAgent[] = [];

  for (const probe of AGENT_PROBES) {
    const evidence: string[] = [];
    for (const rel of probe.repoProbes) {
      if (existsSync(join(repoRoot, rel))) evidence.push(rel);
    }
    for (const rel of probe.homeProbes ?? []) {
      if (existsSync(join(home, rel))) evidence.push(`~/${rel}`);
    }
    if (evidence.length > 0) found.push({ ...probe.agent, evidence });
  }

  return found;
}

/** The absolute config file for a detected agent. */
export function configFileFor(
  agent: DetectedAgent,
  repoRoot: string,
  home: string = homedir(),
): string {
  return join(agent.configBase === 'home' ? home : repoRoot, agent.configPath);
}
