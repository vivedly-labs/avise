import { openLedger } from '@avise/ledger';
import { AviseTools, DEFAULT_POLICY, LocalBackend, type Policy } from '@avise/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandOutput } from './commands.js';

/**
 * `avise demo`: the first thing a stranger runs.
 *
 * Two agents race for one symbol and the destructive plan is stopped
 * pre-write. One command, no setup, no agent, no network, no model call — this
 * is the claim the README makes, made executable, so nobody has to install an
 * agent and contrive a collision to find out whether it is true.
 *
 * Three properties are deliberate.
 *
 * **It drives the real tools.** `AviseTools.declareIntent` and `claimScope`,
 * over a real SQLite ledger, through the same backend seam the MCP server
 * uses. A demo that printed a hand-written block would be a screenshot: it
 * would keep passing after the product stopped producing that output. This one
 * fails when the referee changes, which is the point of having it.
 *
 * **It needs nothing.** A temp directory, removed on the way out. It must run
 * outside a git repository and before `avise init`, because that is where the
 * person who has just cloned the repo is standing.
 *
 * **Its output is stable.** The end-to-end check asserts on it, so the lease
 * is a round number and the two agents have fixed names.
 */

/** Scope the two agents fight over. */
const SCOPE = 'symbol:PaymentService';

/** A round number, so "claimed 0s ago, lease expires in 30m" stays stable. */
const LEASE_SECONDS = 1800;

export interface DemoOptions {
  /** Leave the ledger behind and print its path, for poking at afterwards. */
  keep?: boolean;
}

function policy(): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [] };
}

function section(title: string, body: string): string {
  return `${title}\n\n${body
    .split('\n')
    .map((line) => (line === '' ? '' : `  ${line}`))
    .join('\n')}`;
}

export async function demo(opts: DemoOptions = {}): Promise<CommandOutput> {
  const dir = mkdtempSync(join(tmpdir(), 'avise-demo-'));
  const dbPath = join(dir, 'ledger.db');
  const ledger = openLedger(dbPath);
  const backend = new LocalBackend(ledger);
  const tools = new AviseTools(backend, policy());

  const out: string[] = [];
  out.push('avise demo — two agents, one symbol, no model call');
  out.push('');
  out.push(`  A throwaway ledger: ${dbPath}`);
  out.push('  Nothing here touches your repo, and both agents are simulated.');
  out.push('');
  out.push('─'.repeat(72));
  out.push('');

  try {
    // A mission, because every declare_intent reply carries one and a demo
    // printing "(none set)" twice would be showing the product unconfigured.
    await tools.setMission({
      goal: 'Cut the payment failure rate below 1% this quarter.',
      constraints: ['must stay backward compatible with the v1 API'],
      non_goals: ['rewriting PaymentService'],
      author: 'human',
    });

    const agentA = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const agentB = (await tools.registerAgent({ name: 'agent_b' })).data.agent_id;

    // --- agent_a declares a mutation and takes the lease.
    out.push('1. agent_a is about to add a retry wrapper. It declares first.');
    out.push('');
    const declareA = await tools.declareIntent({
      agent_id: agentA,
      summary: 'add retry wrapper to payment failures',
      scopes: [`${SCOPE}=EXTEND`],
    });
    out.push(
      section(
        `   > declare_intent({ summary: "add retry wrapper to payment failures",\n   >                  scopes: ["${SCOPE}=EXTEND"] })`,
        declareA.text,
      ),
    );
    out.push('');

    out.push('2. Clear, so agent_a takes the lease and starts writing.');
    out.push('');
    const claimA = await tools.claimScope({
      agent_id: agentA,
      intent_id: declareA.data.intent_id,
      scopes: [`${SCOPE}=EXTEND`],
      lease_seconds: LEASE_SECONDS,
    });
    out.push(section('   > claim_scope({ ... })', claimA.text));
    out.push('');

    // --- agent_b declares a destructive plan over the same symbol.
    out.push('3. agent_b, working in parallel, plans to rewrite the same class.');
    out.push('   This is the moment that would otherwise be discovered at merge.');
    out.push('');
    const declareB = await tools.declareIntent({
      agent_id: agentB,
      summary: 'rewrite PaymentService from scratch',
      scopes: [`${SCOPE}=REPLACE`],
    });
    out.push(
      section(
        `   > declare_intent({ summary: "rewrite PaymentService from scratch",\n   >                  scopes: ["${SCOPE}=REPLACE"] })`,
        declareB.text,
      ),
    );
    out.push('');
    out.push('─'.repeat(72));
    out.push('');

    // The demo is also an assertion. If the referee ever stops blocking this,
    // saying so is far better than printing a cheerful transcript of a product
    // that no longer works.
    if (declareB.data.verdict !== 'blocked') {
      out.push(
        `FAILED  agent_b's REPLACE returned "${declareB.data.verdict}", not "blocked".`,
      );
      out.push('');
      out.push('  This is a bug in avise, not in your setup. A destructive plan over a');
      out.push('  scope another agent holds must be blocked. Please report it:');
      out.push('  https://github.com/vivedly-labs/avise/issues');
      return { text: out.join('\n'), code: 1 };
    }

    const conflict = declareB.data.conflicts[0];
    out.push(`agent_b was stopped before writing a line, by rule "${conflict?.rule}".`);
    out.push('');
    out.push('  No model was called. The verdict is a lookup in a 6x6 table — EXTEND');
    out.push('  against REPLACE — so it is fast, free, auditable and benchmarkable.');
    out.push('  agent_b was told who holds the symbol, in that agent\'s own words, and');
    out.push('  what it can do about it.');
    out.push('');
    out.push('Next:');
    out.push('  avise init       wire this into your repo and your agents');
    out.push('  avise doctor     check an install and say how to fix what is wrong');
    if (opts.keep === true) {
      out.push('');
      out.push(`Ledger kept: ${dbPath}`);
      out.push(`  avise status --db "${dbPath}"`);
    } else {
      out.push('  avise demo --keep');
      out.push('                   keep the ledger, to inspect it with `avise status --db`');
    }

    return { text: out.join('\n'), code: 0 };
  } finally {
    // The return value is already built by the time this runs, so nothing here
    // may add to it: this block only releases the ledger and clears up.
    await backend.close();
    if (opts.keep !== true) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows can hold a handle on a just-closed SQLite file for a moment.
        // A temp directory the OS will reap is not worth failing the demo over.
      }
    }
  }
}
