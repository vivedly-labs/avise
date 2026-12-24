/**
 * The fleet: the sessions avise is running, and what avise does about them.
 *
 * This file is why `avise run` is not a worse tmux.
 *
 * A multiplexer can show you several agents in several panes, and that is
 * genuinely useful, but it knows nothing about them: to it they are
 * rectangles of bytes. avise knows something no multiplexer can know — which
 * scopes each agent has claimed — and it knows it about a process whose exit
 * it is watching. Putting those two facts in one place buys the feature this
 * whole design exists for:
 *
 *   **When an agent dies holding a lease, avise releases the lease.**
 *
 * Without that, an agent killed at minute two of a thirty-minute lease leaves
 * every other agent blocked on its scopes for twenty-eight minutes, waiting
 * on a process that no longer exists. The lease timeout is a backstop for the
 * case where nobody is watching; here somebody is watching, and the watcher
 * is the parent process. Reaping in seconds instead of half an hour is not a
 * refinement of the lease model, it is the thing that makes a supervised
 * fleet behave differently from an unsupervised one.
 *
 * The same knowledge closes the stale conflicts the corpse was causing, so
 * the agent that was blocked finds the scope free the next time it asks.
 */

import { randomBytes } from 'node:crypto';
import type { Ledger, WorkItem } from '@avise/ledger';

import type { BuiltInAgentRole } from './catalog.js';
import { Session, type SessionOptions, type SessionState } from './session.js';
import { availableRecipes, type Auth, type Recipe, type Trust } from './recipes.js';

/** Handles the user types. Nine is as many as single keystrokes allow. */
export const MAX_SESSIONS = 9;

/**
 * How long a burst of work-ledger writes is gathered before it becomes one
 * turn. A planner posting twelve steps writes twelve rows in about a second,
 * and twelve turns to read one board costs twelve times what one costs.
 */
export const NUDGE_DEBOUNCE_MS = 20_000;

/**
 * How often a coordinator is asked to look at a fleet that has gone quiet.
 *
 * Long on purpose. This is not how progress is reported -- progress arrives
 * as movement, within `NUDGE_DEBOUNCE_MS`. This is the backstop for an agent
 * that claimed a step and then died, hung, or stopped writing, which produces
 * no event at all and is therefore invisible to everything else here.
 */
export const CHECK_IN_MS = 10 * 60_000;

/**
 * How many consecutive check-ins may change nothing before avise stops.
 *
 * The bound that keeps "check up on the fleet regularly" from becoming a
 * machine that burns tokens describing a board nobody has touched. After
 * this, the developer is told once and the asking stops: a fleet that has not
 * moved in half an hour needs a human, not another turn.
 */
export const MAX_QUIET_NUDGES = 3;

export interface FleetOptions {
  readonly cwd: string;
  readonly mcpConfig: string | null;
  /** The ledger avise is watching, for recipes described on a command line. */
  readonly ledgerDb?: string | null;
  /**
   * What the launch-time probe found wrong with the avise wiring, if
   * anything. Quoted to the developer when an agent fails to register, so
   * the notice names the cause instead of only the symptom.
   */
  readonly wiringError?: string | null;
  /** How many agent CLIs were found on PATH. For the empty state. */
  readonly installed?: number;
  readonly onChange: () => void;
  /** Surfaced in the view: reaps and launches are not silent. */
  readonly onNotice?: (text: string, level: 'ok' | 'warn' | 'error') => void;
  readonly spawnFn?: SessionOptions['spawnFn'];
}

export interface SpawnRequest {
  readonly recipe: Recipe;
  /** The catalog role this agent is being hired for, if any. */
  readonly role?: BuiltInAgentRole | null;
  readonly bin: string;
  readonly trust: Trust;
  /** Which credential the agent authenticates with. Defaults to inherit. */
  readonly auth?: Auth;
  readonly model: string | null;
  /** The first prompt, sent as soon as the session exists. */
  readonly prompt: string;
  /** Overrides the generated name. For resuming a known agent. */
  readonly name?: string;
}

export class Fleet {
  readonly cwd: string;
  readonly installed: number;
  #sessions: Session[] = [];
  #mcpConfig: string | null;
  #ledgerDb: string | null;
  #wiringError: string | null;
  #onChange: () => void;
  #onNotice: ((text: string, level: 'ok' | 'warn' | 'error') => void) | undefined;
  #spawnFn: SessionOptions['spawnFn'];
  #nextHandle = 1;
  /** Sessions already reaped, so a reap is reported once and not every poll. */
  #reaped = new Set<string>();
  /**
   * Sessions already asked a second time to register, and sessions already
   * given up on. Two sets rather than a counter because the two states need
   * telling apart on every poll and there are exactly two: asked once, and
   * reported to the developer. Nothing re-enters either, which is what bounds
   * the chase at one extra turn per agent for the life of the session.
   */
  #reRegisterAsked = new Set<string>();
  #reRegisterGaveUp = new Set<string>();
  /**
   * Per session: the highest `events.seq` it has been told about, when it was
   * last nudged, and how many of those nudges in a row changed nothing.
   *
   * Keyed by handle rather than by ledger agent id so the state survives a
   * session that has not bound yet, and dies with the session rather than
   * outliving it in a map keyed on something the ledger also holds.
   */
  #workWatermark = new Map<string, number>();
  #lastNudge = new Map<string, { at: number; quiet: number }>();
  /** Sessions already reported as stalled, so that is said once. */
  #stalled = new Set<string>();

  constructor(opts: FleetOptions) {
    this.cwd = opts.cwd;
    this.installed = opts.installed ?? 0;
    this.#mcpConfig = opts.mcpConfig;
    this.#ledgerDb = opts.ledgerDb ?? null;
    this.#wiringError = opts.wiringError ?? null;
    this.#onChange = opts.onChange;
    this.#onNotice = opts.onNotice;
    this.#spawnFn = opts.spawnFn;
  }

  sessions(): readonly Session[] {
    return this.#sessions;
  }

  get size(): number {
    return this.#sessions.length;
  }

  byHandle(handle: string): Session | null {
    return this.#sessions.find((s) => s.handle === handle) ?? null;
  }

  at(index: number): Session | null {
    return this.#sessions[index] ?? null;
  }

  /** How many are mid-turn. Drives the fleet-wide loader in the header. */
  busyCount(): number {
    return this.#sessions.filter((s) => s.busy).length;
  }

  /**
   * Launch an agent and give it its first prompt.
   *
   * The name is generated rather than asked for, and it carries a random
   * suffix. Two sessions of the same agent in one repo would otherwise
   * register under one name, and every conflict message would then name a
   * holder the reader cannot identify — which is the one job the name has.
   */
  /**
   * Tagged rather than `Session | { error }`.
   *
   * `'error' in result` reads naturally and does not narrow: `Session`
   * exposes an `error` getter of its own, so the check is true for both
   * arms and the success branch types as `never`. A tag is the only
   * discriminant a class can take part in.
   */
  spawn(req: SpawnRequest): { ok: true; session: Session } | { ok: false; error: string } {
    if (this.#sessions.length >= MAX_SESSIONS) {
      return {
        ok: false,
        error: `${MAX_SESSIONS} agents is the limit of this view. Stop one with x before starting another.`,
      };
    }
    const handle = `a${this.#nextHandle++}`;
    const name = req.name ?? `${req.recipe.id}-${randomBytes(2).toString('hex')}`;

    const session = new Session({
      handle,
      name,
      recipe: req.recipe,
      role: req.role ?? null,
      bin: req.bin,
      trust: req.trust,
      auth: req.auth ?? 'inherit',
      model: req.model,
      cwd: this.cwd,
      mcpConfig: this.#mcpConfig,
      ledgerDb: this.#ledgerDb,
      onChange: this.#onChange,
      ...(this.#spawnFn !== undefined ? { spawnFn: this.#spawnFn } : {}),
    });
    this.#sessions.push(session);
    session.note(
      `${req.recipe.label} as ${name} — trust: ${req.trust}; ${req.recipe.fidelity}`,
    );
    if (req.prompt.trim() !== '') session.send(req.prompt);
    this.#onChange();
    return { ok: true, session };
  }

  remove(session: Session): void {
    session.dispose();
    this.#sessions = this.#sessions.filter((s) => s !== session);
    // The per-session bookkeeping goes with it. `#nextHandle` only counts
    // up, so nothing would inherit these entries -- they would simply
    // accumulate for the life of a long `avise run`, which is the kind of
    // leak that is easier to not write than to find later.
    this.#workWatermark.delete(session.handle);
    this.#lastNudge.delete(session.handle);
    this.#stalled.delete(session.handle);
    this.#onChange();
  }

  /**
   * Reconcile the fleet against the ledger. Called on every poll.
   *
   * Two jobs, both cheap and both idempotent, which is deliberate: a
   * reconciler you can call at 2 Hz without thinking about it is one that
   * cannot drift, and drift between "what the ledger says" and "what is
   * actually running" is precisely the failure this view is here to catch.
   *
   * `now` is injectable for the same reason `spawnFn` is. Two of the
   * properties that stop `#pumpWork` looping are about elapsed time -- a
   * debounce and a ten-minute check-in -- and a test that proves them by
   * waiting is a test nobody runs. Production never passes it.
   */
  reconcile(ledger: Ledger, now: number = Date.now()): void {
    this.#bind(ledger);
    this.#chaseRegistration(ledger);
    this.#reap(ledger);
    this.#pumpMessages(ledger);
    this.#pumpWork(ledger, now);
  }

  /**
   * Match sessions to the ledger rows they registered as.
   *
   * By name, not by anything stronger, and that is an honest limitation worth
   * stating: avise launches the process and sets `AVISE_AGENT_NAME` in its
   * environment, but it cannot make the agent call `register_agent`. An agent
   * that never registers simply stays unbound — and showing that plainly is
   * useful rather than embarrassing, because "launched but never checked in
   * with the referee" is a real and important state. It is the answer to "why
   * is this agent not in `avise status`", and it is exactly the agent whose
   * writes nobody is refereeing.
   */
  #bind(ledger: Ledger): void {
    const unbound = this.#sessions.filter((s) => s.ledgerAgentId === null);
    if (unbound.length === 0) return;
    const taken = new Set(
      this.#sessions.map((s) => s.ledgerAgentId).filter((id): id is string => id !== null),
    );
    const rows = ledger.agents();
    for (const session of unbound) {
      const match = rows.find((a) => a.name === session.name && !taken.has(a.id));
      if (match !== undefined) {
        session.bindLedgerAgent(match.id);
        taken.add(match.id);
        this.#seedBoundary(ledger, session, match.id);
        // An agent becomes accountable for movement from the moment avise
        // knows which row it is, and not before.
        //
        // Set here rather than lazily in `#pumpWork`, which is where it was
        // first written and where it was wrong: an unset watermark that
        // falls back to the current head re-reads the head on every poll, so
        // a change that lands *between* two polls is swallowed by the very
        // mechanism meant to deliver it. A plan posted a second after the
        // orchestrator registered reached nobody, which is the original bug
        // reproduced inside its own fix.
        //
        // Not from zero either: a reopened project would replay its whole
        // history as one enormous turn.
        if (!this.#workWatermark.has(session.handle)) {
          try {
            this.#workWatermark.set(session.handle, ledger.latestSeq());
          } catch {
            // A ledger that cannot be read now will be read on the next poll.
          }
        }
      }
    }
  }

  /**
   * Chase an agent that ran a whole turn without checking in.
   *
   * `#bind` reports this state honestly and then does nothing about it, and
   * doing nothing about it is what made the failure expensive. An agent that
   * never registers is not a cosmetic gap in a roster: it holds no claims, so
   * the referee grants its scopes to somebody else; it has no row, so its
   * boundary is unenforced; and it works perfectly throughout, reporting
   * success to the developer the whole time. The one thing nobody gets is a
   * referee.
   *
   * So: exactly one more prompt, then the truth to the developer.
   *
   *   1. The agent finishes a turn still unbound. It is asked once, in two
   *      sentences, naming the exact name avise is waiting to see.
   *   2. If the turn after that is still unbound, avise stops asking, says so
   *      in the pane and in the log, and names the cause the launch probe
   *      found if it found one.
   *
   * **It cannot loop, and the bound is structural rather than a limit.** A
   * session enters `#reRegisterAsked` before the prompt is sent and never
   * leaves it, so the second branch can fire at most once and the first at
   * most once, per session, for the life of the process. There is no timer,
   * no backoff and no counter to get wrong: an agent that ignores both turns
   * is left alone, because a supervisor that keeps asking is just the
   * acknowledgement loop again with a different subject line.
   *
   * Waiting for a finished turn matters. An agent mid-first-turn has not
   * declined to register, it has not got there yet — avise asks for three
   * initialisation calls before the task, and chasing during the turn that is
   * making them would interrupt the thing it is waiting for.
   */
  #chaseRegistration(ledger: Ledger): void {
    for (const session of this.#sessions) {
      if (session.ledgerAgentId !== null || session.disposed) continue;
      // Mid-turn, or no turn has finished yet: nothing has been declined.
      // `ranATurn` rather than `stats.turns`, which counts turn-end events
      // and is permanently zero for a `--cmd` agent -- gating on it would
      // skip the chase for precisely the recipes avise understands least.
      if (session.busy || !session.ranATurn) continue;
      // A failed turn is a different problem with its own message, and the
      // agent never got far enough to register. Chasing it would blame the
      // agent for the environment.
      if (session.state === 'failed' || session.state === 'exited') continue;

      if (!this.#reRegisterAsked.has(session.handle)) {
        this.#reRegisterAsked.add(session.handle);
        session.askToRegister();
        this.#onNotice?.(
          `${session.name} finished a turn without registering with avise. Asked it once more.`,
          'warn',
        );
        continue;
      }

      if (this.#reRegisterGaveUp.has(session.handle)) continue;
      this.#reRegisterGaveUp.add(session.handle);

      const cause =
        this.#wiringError !== null
          ? ` The launch check already found why: ${this.#wiringError}`
          : this.#mcpConfig === null
            ? ' No avise MCP server was configured for it, so it has no register_agent to call.'
            : ' Run `avise doctor` to see whether the server it was given actually starts.';
      session.note(
        'avise is no longer waiting for this agent to register. Nothing it writes ' +
          'is being refereed: it holds no claims, and its scopes are free for ' +
          'another agent to take.',
      );
      this.#onNotice?.(
        `${session.name} is running unrefereed: it never registered with avise.${cause}`,
        'error',
      );
      try {
        // Against the name, because there is no agent id -- that is the whole
        // problem. `process.started` is logged the same way for the same
        // reason, so the two line up in the log and the gap between them is
        // finally something a reader can see rather than infer.
        ledger.appendEvent(session.name, 'process.unregistered', {
          handle: session.handle,
          role: session.role?.id ?? null,
          trust: session.trust,
          recipe: session.recipe.id,
          turns: session.stats.turns,
          asked: true,
          wiringError: this.#wiringError,
        });
      } catch {
        // A failed audit write must not stop the fleet it is describing.
      }
      this.#onChange();
    }
  }

  /**
   * Write this agent's boundary the moment it registers.
   *
   * Seeded by avise rather than waited for from the agent, and the timing is
   * the whole argument. An agent that is asked to declare its own boundary is
   * unbounded until it gets round to it — and the window between registering
   * and the first write is exactly where the overreach happens, because an
   * eager agent's first instinct is to start. Seeding closes the window: the
   * referee is already refusing out-of-role claims before the agent has
   * finished reading its brief.
   *
   * The agent can still narrow this, and that is what its initialisation step
   * does. It can never widen it, so seeding cannot be gamed by registering
   * first and arguing later.
   *
   * Never fatal. A boundary that could not be written is worth a note in the
   * pane; it is not worth refusing to run the agent over.
   */
  #seedBoundary(ledger: Ledger, session: Session, agentId: string): void {
    const role = session.role;
    if (role === null) return;
    if (ledger.getBoundary(agentId) !== null) return;
    try {
      ledger.setBoundary({
        agentId,
        role: role.id,
        summary: role.boundary.summary,
        allow: role.boundary.allow,
        deny: role.boundary.deny,
        actions: role.boundary.actions,
        source: 'seeded',
      });
      session.note(`boundary set: ${role.boundary.summary}`);
    } catch (err) {
      session.note(`could not set a boundary: ${(err as Error).message}`);
    }
  }

  /**
   * Carry the fleet's messages to the agents they are addressed to.
   *
   * This is the delivery half of the network, and it lives here because this
   * is the only object that knows both halves: the ledger says a message
   * exists, and the fleet owns the process that can be told about it.
   *
   * Only to an agent that is not mid-turn. Queuing a message behind a running
   * turn would be harmless, but delivering it *into* one is not possible
   * anyway — a turn is a closed process — and holding messages until the
   * recipient is between turns means they arrive as their own prompt rather
   * than at the tail of somebody else's.
   *
   * Everything is handed over in one prompt rather than one each, because
   * three messages that arrive as three turns cost three times as much and
   * the agent answers the first one without knowing the other two exist.
   */
  #pumpMessages(ledger: Ledger): void {
    for (const session of this.#sessions) {
      const agentId = session.ledgerAgentId;
      if (agentId === null || session.busy || session.disposed) continue;
      let waiting;
      try {
        waiting = ledger.undeliveredFor(agentId);
      } catch {
        continue;
      }
      if (waiting.length === 0) continue;

      const named = waiting.map((m) => {
        const from = ledger.getAgent(m.fromAgentId);
        return {
          from: from?.name ?? m.fromAgentId.slice(0, 8),
          subject: m.subject,
          body: m.body,
          broadcast: m.toAgentId === null,
          // Carried through so the session can tell an ask from a tell, and
          // therefore whether to say a reply is wanted. Dropping it here is
          // what made every message look like it needed answering.
          kind: m.kind,
        };
      });
      session.deliver(named);
      for (const m of waiting) {
        try {
          ledger.markDelivered(m.id, agentId);
        } catch {
          // Delivered but unmarked would repeat forever, so this failing is
          // worth noticing; it is not worth stopping the other sessions.
        }
      }
      this.#onNotice?.(
        `${session.name} received ${named.length} message${named.length === 1 ? '' : 's'} from the fleet.`,
        'ok',
      );
    }
  }

  /**
   * Wake an idle coordinator when the work ledger has moved.
   *
   * This is the other half of the change that moved status out of messages
   * and into `work_items`, and it was missing. That change was right about
   * the loop — two agents acknowledging each other forever is not fixable
   * with better manners — but it left the fleet with no way to *start* a
   * turn. An agent in this design is a sequence of short-lived processes, and
   * a process only exists when something gives it a prompt. Messages were the
   * only thing that did, so the moment status stopped travelling as messages,
   * the orchestrator requested a planner, finished its turn, and was never
   * heard from again.
   *
   * The symptom is exactly what was reported: the orchestrator spins up an
   * agent and goes quiet. The planner posts a plan nobody reads, the coding
   * agents finish steps nobody acts on, and every one of those agents is
   * behaving correctly — `get_work` really is the right place to read status,
   * and they really were told not to message about it. Nothing was wrong
   * except that nobody was ever asked to look.
   *
   * So avise asks. A step moving is a fact the ledger already holds, and this
   * turns it into a prompt for the one agent whose job is to act on it.
   *
   * **Why this cannot become the loop it replaces.** Four properties, and
   * each of them removes a different way a nudge could feed itself:
   *
   *  1. **The watermark advances before the prompt is sent.** One change
   *     therefore wakes an agent exactly once, whatever happens next. There
   *     is no "has it dealt with it yet" question to get wrong, because the
   *     answer never changes the decision.
   *  2. **An agent is never woken by its own writes.** `workMovementSince`
   *     excludes them. An orchestrator that resolves a blocker appends
   *     `work.updated`; without this it would wake itself, find nothing, and
   *     wake itself again, out of nothing but correct behaviour.
   *  3. **A nudge appends no event.** It is not a ledger write, so it cannot
   *     appear in anybody's movement query, including its own. The prompt is
   *     the only thing that happens.
   *  4. **Silence is capped.** The periodic check below stops after
   *     `MAX_QUIET_NUDGES` consecutive turns that moved nothing, and tells
   *     the developer instead. A supervisor that keeps asking an agent to
   *     look at a board that has not changed is the acknowledgement loop
   *     again, wearing a different subject line.
   *
   * Real work can still cycle through here — orchestrator reads, hands a step
   * over, coder finishes it, orchestrator reads again — and that cycle
   * terminates because a plan has finitely many steps and no step may
   * transition to the state it is already in.
   */
  #pumpWork(ledger: Ledger, now = Date.now()): void {
    for (const session of this.#sessions) {
      const agentId = session.ledgerAgentId;
      if (agentId === null || session.busy || session.disposed) continue;
      // Only an agent whose role is to act on other people's progress. A
      // coding agent reads `get_work` when it needs its next step and does
      // not benefit from being interrupted to look at somebody else's.
      if (!coordinates(session)) continue;

      let movement;
      let items;
      try {
        // Always set by `#bind` before an agent can get here, since getting
        // here requires being bound. The fallback is for a watermark lost to
        // a ledger read that failed at bind time, and it deliberately skips
        // history rather than replaying it.
        const from = this.#workWatermark.get(session.handle) ?? ledger.latestSeq();
        movement = ledger.workMovementSince(from, agentId);
        items = ledger.workItems();
      } catch {
        continue;
      }

      const last = this.#lastNudge.get(session.handle);
      if (movement.events.length > 0) {
        // Debounced, not dropped. A planner posting twelve steps writes
        // twelve rows in a second, and twelve turns to read one board is
        // twelve times the cost of one. The watermark is only advanced when
        // the digest is actually sent, so nothing is lost by waiting.
        if (last !== undefined && now - last.at < NUDGE_DEBOUNCE_MS) continue;
        this.#workWatermark.set(session.handle, movement.seq);
        this.#lastNudge.set(session.handle, { at: now, quiet: 0 });
        session.deliverWork(describeMovement(ledger, movement.events, items), false);
        this.#onNotice?.(
          `${session.name} was handed ${movement.events.length} change${movement.events.length === 1 ? '' : 's'} from the work ledger.`,
          'ok',
        );
        continue;
      }

      // Nothing moved. The periodic check exists for the failure a movement
      // feed cannot see: an agent that claimed a step and then died, hung, or
      // quietly stopped writing. Nothing arrives to report that, so the only
      // way to notice is to look.
      if (!anythingInFlight(items, this.#sessions)) continue;
      const quiet = last?.quiet ?? 0;
      if (last !== undefined && now - last.at < CHECK_IN_MS) continue;
      if (quiet >= MAX_QUIET_NUDGES) {
        if (!this.#stalled.has(session.handle)) {
          this.#stalled.add(session.handle);
          this.#onNotice?.(
            `The work ledger has not moved in ${Math.round((CHECK_IN_MS * MAX_QUIET_NUDGES) / 60_000)} minutes and ${session.name} has nothing left to try. Look at the fleet yourself.`,
            'warn',
          );
        }
        continue;
      }
      this.#lastNudge.set(session.handle, { at: now, quiet: quiet + 1 });
      session.deliverWork(describeStall(items), true);
    }
  }

  /**
   * Free what the dead are still holding.
   *
   * Only `failed` and `exited` qualify. `idle` deliberately does not: an agent
   * between turns is alive and its claims are real, and releasing them because
   * no process happens to be running at this instant would hand its files to
   * somebody else mid-task. The distinction is the whole correctness argument
   * for reaping at all, so it is one condition in one place.
   */
  #reap(ledger: Ledger): void {
    const dead: SessionState[] = ['failed', 'exited'];
    for (const session of this.#sessions) {
      const agentId = session.ledgerAgentId;
      if (agentId === null) continue;
      if (!dead.includes(session.state)) {
        // Alive again — a follow-up prompt restarted it — so it may be
        // reaped again if it dies again.
        this.#reaped.delete(session.handle);
        continue;
      }
      if (this.#reaped.has(session.handle)) continue;
      this.#reaped.add(session.handle);
      this.reapAgent(ledger, agentId, session.name, session.state === 'exited' ? 'stopped' : 'died');
    }
  }

  /**
   * Release one agent's claims and close what it was blocking.
   *
   * Public and ledger-only: it takes an agent id rather than a session, so
   * `avise run` can reap on shutdown and a future `avise reap` can clean up
   * after a crash from a previous run.
   */
  reapAgent(ledger: Ledger, agentId: string, label: string, why: string): number {
    const intents = ledger.openIntents().filter((i) => i.agentId === agentId);
    let freed = 0;
    const scopes: string[] = [];
    for (const intent of intents) {
      const released = ledger.releaseClaims(intent.id);
      scopes.push(...released);
      freed += released.length;
      // Abandoned, not done. `done` would record that the work finished, and
      // a later reader reconstructing why a file looks half-changed would be
      // reading a lie in the audit log.
      ledger.setIntentStatus(intent.id, 'abandoned');
    }

    // The conflicts this agent was causing are now about a holder that no
    // longer exists. Leaving them open is how a board ends up offering you an
    // arbitration decision over a corpse.
    let closed = 0;
    for (const conflict of ledger.openConflicts()) {
      if (conflict.holderAgentId !== agentId) continue;
      try {
        ledger.resolveConflict(
          conflict.id,
          `released: the holder ${label} ${why} and avise freed its claims`,
          'avise',
        );
        closed++;
      } catch {
        // Already resolved by somebody else between the read and the write.
      }
    }

    if (freed > 0 || closed > 0 || intents.length > 0) {
      ledger.appendEvent(agentId, 'process.reaped', {
        name: label,
        why,
        scopes,
        intents: intents.length,
        conflictsClosed: closed,
      });
    }

    if (freed > 0) {
      this.#onNotice?.(
        `${label} ${why}: freed ${freed} scope${freed === 1 ? '' : 's'}${closed > 0 ? `, closed ${closed} conflict${closed === 1 ? '' : 's'}` : ''}.`,
        'warn',
      );
    } else if (intents.length > 0) {
      this.#onNotice?.(`${label} ${why} with ${intents.length} open intent${intents.length === 1 ? '' : 's'}.`, 'warn');
    }
    this.#onChange();
    return freed;
  }

  /**
   * Stop everything and reap it, in that order.
   *
   * The order matters and the await matters. Disposing without waiting leaves
   * the exit handlers unrun, so the reap below sees sessions that have not
   * been marked dead yet and frees nothing — and the leases the user just
   * stopped sit held until they expire, which is the exact bug this module
   * exists to prevent, reintroduced on the shutdown path.
   */
  async shutdown(ledger: Ledger | null, graceMs = 3000): Promise<void> {
    // Bound first, unconditionally, so this does not depend on a caller
    // having reconciled. A session that was never bound has no agent id, so
    // the reap below finds nothing to release and the claims outlive the run
    // — and that is a bug any new caller of this class can reintroduce by
    // simply not knowing about `reconcile`. One `avise run` in a pipe did
    // exactly that and leaked a thirty-minute lease. Making the invariant
    // hold here instead of asking callers to remember it is the difference
    // between a fixed bug and a fixed class of bug.
    if (ledger !== null) this.#bind(ledger);

    const live = this.#sessions.filter((s) => s.busy);
    for (const session of this.#sessions) session.dispose();

    if (live.length > 0) {
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && live.some((s) => s.busy)) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    if (ledger !== null) {
      for (const session of this.#sessions) {
        const agentId = session.ledgerAgentId;
        if (agentId === null || this.#reaped.has(session.handle)) continue;
        this.#reaped.add(session.handle);
        this.reapAgent(ledger, agentId, session.name, 'stopped');
      }
    }
    this.#sessions = [];
  }
}

/**
 * Whether this session's job is to act on other agents' progress.
 *
 * Read off the role's declared capabilities rather than matched against the
 * id `orchestrator`, because the capability is the actual question and a
 * second role that routes work should not have to be remembered here. An
 * agent that cannot hire and cannot set the mission has no use for a report
 * on somebody else's step; it has its own step to finish.
 */
function coordinates(session: Session): boolean {
  const actions = session.role?.boundary.actions ?? [];
  return actions.includes('spawn-agents');
}

/**
 * Whether anything is actually in flight, for the periodic check-in.
 *
 * A check-in against a finished plan, or against a fleet of one, is a turn
 * spent confirming that nothing is happening -- which nobody asked for and
 * which the view already shows. So the quiet check only runs when there is
 * something that could be stuck: a step somebody has taken or reported
 * blocked, or a session still mid-turn.
 */
function anythingInFlight(items: readonly WorkItem[], sessions: readonly Session[]): boolean {
  if (items.some((i) => i.state === 'claimed' || i.state === 'assigned' || i.state === 'blocked')) {
    return true;
  }
  return sessions.some((s) => s.busy);
}

/**
 * The work-ledger movement, as the few lines an agent needs to act on it.
 *
 * Rows, not prose, and the step numbers are the point: the recipient reads
 * the detail with `get_work`, so this has to say which steps moved and who
 * moved them, not re-explain the plan. It is deliberately not a summary of
 * what the change *means* -- avise does not know, and guessing would put
 * words in an agent's mouth that the next reader would take for its own.
 */
function describeMovement(
  ledger: Ledger,
  events: readonly { actor: string; type: string; payload: unknown }[],
  items: readonly WorkItem[],
): string[] {
  const lines: string[] = [];
  const byStep = new Map(items.map((i) => [i.step, i]));
  const seen = new Set<string>();
  for (const event of events) {
    const who = safeName(ledger, event.actor);
    if (event.type === 'plan.posted') {
      const steps = (event.payload as { steps?: number } | null)?.steps ?? items.length;
      lines.push(`${who} posted a plan of ${steps} step${steps === 1 ? '' : 's'}.`);
      continue;
    }
    const payload = event.payload as { step?: number; from?: string; to?: string } | null;
    const step = payload?.step;
    if (step === undefined) continue;
    // One line per step, carrying its latest state. Three transitions of one
    // step inside a debounce window are one fact about that step, and the
    // reader only ever acts on where it ended up.
    const key = `step-${step}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = byStep.get(step);
    const state = item?.state ?? payload?.to ?? 'changed';
    const title = item?.title ?? '';
    const tail =
      state === 'blocked' && item?.blocker
        ? ` — blocked: ${item.blocker}`
        : state === 'done' && item?.result
          ? ` — ${item.result}`
          : '';
    lines.push(`step ${step} is now "${state}"${title === '' ? '' : `: ${title}`}${tail}`);
  }
  return lines;
}

/** What the plan looks like right now, for a check-in that has no news. */
function describeStall(items: readonly WorkItem[]): string[] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.state, (counts.get(item.state) ?? 0) + 1);
  const tally = [...counts.entries()].map(([state, n]) => `${n} ${state}`).join(', ');
  const lines = [tally === '' ? 'The plan is empty.' : `The plan stands at: ${tally}.`];
  for (const item of items) {
    if (item.state === 'claimed' || item.state === 'assigned') {
      lines.push(
        `step ${item.step} has been "${item.state}" since ${new Date(item.updatedAt).toISOString()}` +
          `${item.assignee === null ? '' : ` (${item.assignee})`}: ${item.title}`,
      );
    } else if (item.state === 'blocked') {
      lines.push(`step ${item.step} is blocked: ${item.blocker ?? item.title}`);
    }
  }
  return lines;
}

function safeName(ledger: Ledger, agentId: string): string {
  try {
    return ledger.getAgent(agentId)?.name ?? agentId.slice(0, 8);
  } catch {
    return agentId.slice(0, 8);
  }
}

/**
 * The agents installed on this machine, with a reason when there are none.
 *
 * The empty case gets a real message rather than an empty list, because "no
 * agents found" is the first thing a new user sees and a bare blank pane
 * teaches them nothing about what to install.
 */
export function describeAvailable(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): { available: ReturnType<typeof availableRecipes>; hint: string | null } {
  const available = availableRecipes(env, platform);
  if (available.length > 0) return { available, hint: null };
  return {
    available,
    hint:
      'No agent CLI was found on PATH. avise can launch Claude Code ("claude") or ' +
      'Codex ("codex"); install one, or point avise at any other command with ' +
      '`avise run --cmd "<command>"`.',
  };
}
