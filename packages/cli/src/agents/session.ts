/**
 * One agent, as a conversation avise drives.
 *
 * The shape of this is the second big decision after "no terminal
 * emulation", and it is the one that makes process death survivable:
 *
 *   **A session is not a long-lived process you type into. It is a sequence
 *   of turns, each of which is a short-lived process.**
 *
 * Every modern coding agent can resume a conversation by id, so "send a
 * follow-up prompt" is a fresh invocation carrying the same session id rather
 * than a write to a pipe somebody is still holding open. The difference is
 * not stylistic:
 *
 *  - There is no stdin to own, so there is no half-written prompt to lose and
 *    no deadlock when the child stops reading.
 *  - A crash costs one turn. The conversation is on disk in the agent's own
 *    store, so the next prompt resumes it as if nothing happened — whereas a
 *    persistent child taking its context to the grave loses everything.
 *  - A hung turn is killable without killing the conversation.
 *  - "Is it working?" is answerable from the process table rather than
 *    inferred from silence.
 *
 * The cost is that a turn cannot be interrupted mid-sentence to add a
 * thought. In exchange, nothing in this file has to be clever about
 * backpressure, and that is a trade worth making for a supervisor whose job
 * is to still be running an hour from now.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { LineAssembler, Transcript, type LineKind } from './lines.js';
import type { AgentEvent } from './protocol.js';
import type { BuiltInAgentRole } from './catalog.js';
import { spawnShape, type Auth, type Recipe, type Trust } from './recipes.js';

/**
 * What a session is doing, as a supervisor would describe it.
 *
 * `starting` and `working` are separate because the gap between them is the
 * most confusing moment in the whole view: an agent that has been launched
 * but has not yet said anything looks identical to one that has hung, and
 * telling them apart is most of what a loading state is for.
 */
export type SessionState =
  | 'idle'
  | 'starting'
  | 'working'
  | 'waiting'
  | 'exited'
  | 'failed';

export interface SessionStats {
  readonly turns: number;
  readonly costUsd: number;
  readonly tools: number;
  readonly lastActivityAt: number;
  readonly startedAt: number;
  /** The tool the agent is inside right now, if any. */
  readonly currentTool: string | null;
  /** Exit code of the last turn, when one has ended. */
  readonly lastExit: number | null;
}

export interface SessionOptions {
  /** Short handle shown in the UI and typed by the user: `a1`, `a2`. */
  readonly handle: string;
  /** The name avise expects to see register in the ledger. */
  readonly name: string;
  readonly recipe: Recipe;
  /** The catalog role this session was hired for, when it was hired for one. */
  readonly role?: BuiltInAgentRole | null;
  readonly bin: string;
  readonly trust: Trust;
  /** Which credential the agent authenticates with. */
  readonly auth: Auth;
  readonly model: string | null;
  readonly cwd: string;
  readonly mcpConfig: string | null;
  /** The ledger avise is watching, for recipes described on the command line. */
  readonly ledgerDb?: string | null;
  /** Called whenever anything visible changed. */
  readonly onChange: () => void;
  /** Called once per turn end, so the fleet can reconcile the ledger. */
  readonly onTurnEnd?: (ok: boolean) => void;
  readonly transcriptSize?: number;
  /** Injectable for tests: a session's whole side effect is this call. */
  readonly spawnFn?: typeof spawn;
}

/**
 * Applies a launch plan's env overlay, where a null value removes a variable.
 *
 * `LaunchPlan.env` has documented "a null value unsets" since it was written,
 * and a plain `{ ...process.env, ...plan.env }` does not do that — it would
 * hand the child the *string* for the value, or an own property set to
 * undefined. `--auth subscription` depends on genuine removal: Claude Code
 * reads `ANTHROPIC_API_KEY` as present-and-empty and still prefers it over a
 * subscription login, so setting it to '' is not the same thing as unsetting
 * it and would leave the flag doing nothing.
 *
 * Exported for the test that proves the key is gone rather than blanked.
 */
export function mergeEnv(
  base: NodeJS.ProcessEnv,
  overlay: Readonly<Record<string, string | null>>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (value === null) delete out[key];
    else out[key] = value;
  }
  return out;
}

const LINE_KIND: Record<AgentEvent['kind'], LineKind> = {
  ready: 'notice',
  text: 'text',
  thinking: 'thinking',
  tool: 'tool',
  'tool-result': 'error',
  notice: 'notice',
  'turn-end': 'result',
  raw: 'raw',
};

export class Session {
  readonly handle: string;
  readonly name: string;
  readonly recipe: Recipe;
  readonly role: BuiltInAgentRole | null;
  readonly trust: Trust;
  readonly auth: Auth;
  readonly model: string | null;
  readonly cwd: string;
  readonly transcript: Transcript;
  /** The id the agent's own store knows this conversation by. */
  /** The provider's conversation/thread id once the first turn reports it. */
  #conversationId: string;

  #state: SessionState = 'idle';
  #bin: string;
  #mcpConfig: string | null;
  #ledgerDb: string | null;
  #child: ChildProcess | null = null;
  #queue: string[] = [];
  #turnStarted = 0;
  #sawTurnEnd = false;
  #everRan = false;
  #stats: SessionStats;
  #ledgerAgentId: string | null = null;
  #error: string | null = null;
  #onChange: () => void;
  #onTurnEnd: ((ok: boolean) => void) | undefined;
  #spawn: typeof spawn;
  #killTimer: NodeJS.Timeout | undefined;
  #disposed = false;

  constructor(opts: SessionOptions) {
    this.handle = opts.handle;
    this.name = opts.name;
    this.recipe = opts.recipe;
    this.role = opts.role ?? null;
    this.trust = opts.trust;
    this.auth = opts.auth;
    this.model = opts.model;
    this.cwd = opts.cwd;
    this.#conversationId = randomUUID();
    this.transcript = new Transcript(opts.transcriptSize ?? 6000);
    this.#bin = opts.bin;
    this.#mcpConfig = opts.mcpConfig;
    this.#ledgerDb = opts.ledgerDb ?? null;
    this.#onChange = opts.onChange;
    this.#onTurnEnd = opts.onTurnEnd;
    this.#spawn = opts.spawnFn ?? spawn;
    const now = Date.now();
    this.#stats = {
      turns: 0,
      costUsd: 0,
      tools: 0,
      lastActivityAt: now,
      startedAt: now,
      currentTool: null,
      lastExit: null,
    };
  }

  get state(): SessionState {
    return this.#state;
  }

  get stats(): SessionStats {
    return this.#stats;
  }

  get queued(): number {
    return this.#queue.length;
  }

  get conversationId(): string {
    return this.#conversationId;
  }

  get error(): string | null {
    return this.#error;
  }

  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  /**
   * Whether a turn has run to completion in this session.
   *
   * Distinct from `stats.turns`, and the difference is load-bearing for
   * anything supervising a session rather than reporting on it.
   * `stats.turns` counts turn-end events, which only a recipe with
   * `reportsTurns` ever emits — so for a `--cmd` agent it is permanently
   * zero however many times the command has run. A watchdog gated on that
   * number silently never fires for exactly the agents avise understands
   * least, which is the wrong way round.
   *
   * This is the honest question: has this session had a process start,
   * finish, and hand control back? It is also what decides whether a
   * follow-up turn may pass `--resume`, so the two cannot drift.
   */
  get ranATurn(): boolean {
    return this.#everRan;
  }

  get busy(): boolean {
    return this.#state === 'starting' || this.#state === 'working' || this.#state === 'waiting';
  }

  /** The ledger row avise believes is this process, once it has registered. */
  get ledgerAgentId(): string | null {
    return this.#ledgerAgentId;
  }

  bindLedgerAgent(agentId: string): void {
    if (this.#ledgerAgentId === agentId) return;
    this.#ledgerAgentId = agentId;
    this.note(`registered with avise as ${agentId.slice(0, 8)}`);
  }

  note(text: string): void {
    this.transcript.push('notice', text, Date.now());
    this.#onChange();
  }

  /**
   * Queue a prompt.
   *
   * Queued rather than refused while busy: the natural thing to do while
   * watching an agent work is to think of the next instruction, and making
   * the user hold it in their head until a turn ends is the kind of friction
   * that sends them back to a second terminal window.
   */
  send(prompt: string): void {
    const text = prompt.trim();
    if (text === '' || this.#disposed) return;
    // Echoed one line per line. `Transcript.push` strips control characters
    // on the way in, newlines included, so a multi-line prompt stored as a
    // single line comes back with its paragraphs run together — which is
    // exactly what a delivered fleet message looks like, and those are the
    // longest prompts anything sends.
    const at = Date.now();
    for (const line of text.split('\n')) this.transcript.push('echo', line, at);
    this.#queue.push(text);
    this.#onChange();
    if (!this.busy) this.#startNextTurn();
  }

  /** Drop everything not yet sent. The running turn is unaffected. */
  clearQueue(): number {
    const n = this.#queue.length;
    this.#queue = [];
    if (n > 0) {
      this.note(`dropped ${n} queued prompt${n === 1 ? '' : 's'}`);
    }
    return n;
  }

  #setState(next: SessionState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.#onChange();
  }

  #touch(patch: Partial<SessionStats> = {}): void {
    this.#stats = { ...this.#stats, ...patch, lastActivityAt: Date.now() };
  }

  #startNextTurn(): void {
    const prompt = this.#queue.shift();
    if (prompt === undefined) {
      this.#setState(this.#error !== null ? 'failed' : 'idle');
      return;
    }

    const plan = this.recipe.plan(this.#bin, {
      prompt,
      sessionId: this.conversationId,
      // Resume only once a turn has actually run. Resuming a conversation the
      // agent has never heard of is an error in every CLI that supports it,
      // and it would turn a failed first turn into a session that can never
      // start.
      resume: this.recipe.resumable && this.#everRan,
      trust: this.trust,
      auth: this.auth,
      model: this.model,
      cwd: this.cwd,
      agentName: this.name,
      mcpConfig: this.#mcpConfig,
      ledgerDb: this.#ledgerDb,
    });

    const shape = spawnShape(plan.bin, plan.argv);
    this.#turnStarted = Date.now();
    this.#sawTurnEnd = false;
    this.#setState('starting');

    let child: ChildProcess;
    try {
      child = this.#spawn(shape.command, shape.args, {
        cwd: this.cwd,
        env: mergeEnv(process.env, plan.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        // Its own process group on POSIX, so a hung turn can be killed along
        // with whatever it spawned. An agent's child compiler outliving the
        // agent is how a "stopped" fleet keeps eating the CPU.
        ...(process.platform === 'win32' ? {} : { detached: true }),
        windowsHide: true,
      });
    } catch (err) {
      this.#fail(`could not start ${this.recipe.label}: ${(err as Error).message}`);
      return;
    }
    this.#child = child;

    const out = new LineAssembler();
    const errLines = new LineAssembler();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      for (const line of out.push(chunk)) this.#ingest(plan.adapter, line);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      // stderr is diagnostics, never protocol. It is kept because it is where
      // the useful failure lives: "not logged in", "model not found", "rate
      // limited". Those lines are the answer to "why did nothing happen".
      for (const line of errLines.push(chunk)) {
        const text = line.trim();
        if (text !== '') {
          this.transcript.push('notice', text, Date.now());
          this.#touch();
          this.#onChange();
        }
      }
    });

    child.on('error', (err) => {
      // Recorded, but the state is left to the close handler below: on
      // Windows a missing binary emits both an 'error' and a 'close', and
      // two independent paths setting the state race to decide whether the
      // session is `failed` or mid-turn. One writer, one message.
      const why = `${this.recipe.label} failed to run: ${err.message}`;
      this.#error = why;
      this.transcript.push('error', why, Date.now());
      this.#onChange();
    });

    child.once('close', (code, signal) => {
      for (const line of out.flush()) this.#ingest(plan.adapter, line);
      for (const line of errLines.flush()) {
        if (line.trim() !== '') this.transcript.push('notice', line.trim(), Date.now());
      }
      this.#endTurn(code, signal);
    });

    // Write the prompt and close, which is what tells the agent the input is
    // complete. An EPIPE here means the process died before reading, and the
    // close handler above is about to report that properly — so it is noted
    // and swallowed rather than thrown into the event loop.
    const stdin = child.stdin;
    if (stdin) {
      stdin.on('error', () => {
        /* reported by the close handler */
      });
      // The orientation goes on the first turn only. Repeating it every turn
      // would re-teach the protocol to an agent that has already registered,
      // and spend tokens doing it.
      const preamble = this.#everRan ? '' : this.#preamble();
      if (preamble !== '') {
        this.transcript.push('notice', `told it to register as ${this.name}`, Date.now());
      }
      stdin.end(preamble + plan.stdin);
    }
  }

  #ingest(adapter: (line: string) => AgentEvent[], line: string): void {
    let events: AgentEvent[];
    try {
      events = adapter(line);
    } catch (err) {
      // An adapter that throws would otherwise take the whole view down on
      // one malformed line from somebody else's protocol.
      events = [{ kind: 'notice', text: `could not read an event: ${(err as Error).message}` }];
    }
    if (events.length === 0) return;

    for (const e of events) {
      switch (e.kind) {
        case 'ready':
          // Codex allocates the thread id on the first turn. The UUID avise
          // creates before launch is only a local placeholder; resuming with
          // it causes `thread/resume: no rollout found`. Providers that report
          // a real id replace the placeholder here before any follow-up.
          if (e.sessionId !== null) this.#conversationId = e.sessionId;
          this.#setState('working');
          this.transcript.push(
            'notice',
            `ready${e.model !== null ? ` on ${e.model}` : ''}${e.tools > 0 ? `, ${e.tools} tools` : ''}`,
            Date.now(),
          );
          break;
        case 'tool':
          this.#setState('working');
          this.#touch({ tools: this.#stats.tools + 1, currentTool: e.name });
          this.transcript.push('tool', e.detail, Date.now(), e.name);
          break;
        case 'tool-result':
          this.transcript.push('error', e.detail, Date.now());
          break;
        case 'turn-end': {
          this.#sawTurnEnd = true;
          this.#touch({
            turns: this.#stats.turns + 1,
            costUsd: this.#stats.costUsd + (e.costUsd ?? 0),
            currentTool: null,
          });
          const cost = e.costUsd !== null && e.costUsd > 0 ? `  $${e.costUsd.toFixed(4)}` : '';
          this.transcript.push(
            e.ok ? 'result' : 'error',
            `${e.ok ? 'turn complete' : `turn failed: ${e.summary}`}${cost}`,
            Date.now(),
          );
          if (!e.ok) this.#error = e.summary;
          break;
        }
        default:
          this.#setState('working');
          this.transcript.push(LINE_KIND[e.kind], e.text, Date.now());
          break;
      }
    }
    this.#touch();
    this.#onChange();
  }

  #endTurn(code: number | null, signal: NodeJS.Signals | null): void {
    this.#child = null;
    if (this.#killTimer) {
      clearTimeout(this.#killTimer);
      this.#killTimer = undefined;
    }
    this.#everRan = true;
    const ms = Date.now() - this.#turnStarted;

    // The honest classification, and the whole reason this method exists.
    //
    // For an agent that announces its turns, a process that exits without
    // having announced one did not finish, whatever its exit code says: it
    // was killed, or printed its usage text, or died on a config error. For
    // one that announces nothing, the exit *is* the boundary -- demanding an
    // event it never sends would report every successful run as a failure,
    // which is what `--cmd` looked like before this distinction existed.
    const ok = this.recipe.reportsTurns ? this.#sawTurnEnd && code === 0 : code === 0;

    // A spawn failure already recorded the useful message. The exit code that
    // follows it is the OS's restatement of the same fact in numbers
    // (`exited -4058` for a missing binary), and overwriting a sentence with
    // a number is a straight downgrade for whoever is reading the pane.
    if (!ok && this.#error === null) {
      const why =
        signal !== null
          ? `stopped by ${signal}`
          : code !== 0 && code !== null
            ? `exited ${code}`
            : 'exited without finishing its turn';
      this.#error = why;
      this.transcript.push('error', `${why} after ${Math.round(ms / 1000)}s`, Date.now());
    } else if (ok) {
      this.#error = null;
    }

    this.#touch({ lastExit: code, currentTool: null });
    this.#onTurnEnd?.(ok);

    if (this.#disposed) {
      this.#setState('exited');
      return;
    }
    if (this.#queue.length > 0 && ok) {
      this.#startNextTurn();
      return;
    }
    // A failed turn stops the queue rather than running it. Sending prompt
    // three into a conversation that never received prompt two produces
    // confident work on a false premise, which is worse than a stall.
    if (this.#queue.length > 0 && !ok) {
      const dropped = this.clearQueue();
      if (dropped > 0) {
        this.transcript.push(
          'error',
          'the queue was cleared: the turn before them failed, so they would have run on a broken conversation',
          Date.now(),
        );
      }
    }
    this.#setState(ok ? 'idle' : 'failed');
  }

  #fail(message: string): void {
    this.#error = message;
    this.transcript.push('error', message, Date.now());
    this.#child = null;
    this.#setState('failed');
  }

  /**
   * Stop the running turn.
   *
   * Polite first, then not. A SIGTERM an agent ignores while it finishes a
   * network call is normal; one it ignores for five seconds means it is not
   * coming back, and a supervisor that cannot actually stop something is not
   * a supervisor. On Windows there are no signals to be polite with, so
   * `taskkill /T` takes the tree in one step -- without `/T` the agent's own
   * children survive it and keep holding the files they had open.
   */
  interrupt(graceMs = 5000): void {
    const child = this.#child;
    if (child === null || child.pid === undefined) return;
    const pid = child.pid;
    this.transcript.push('notice', 'stopping the turn', Date.now());

    if (process.platform === 'win32') {
      try {
        this.#spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        }).on('error', () => child.kill('SIGKILL'));
      } catch {
        child.kill();
      }
      return;
    }

    // Negative pid: the process group, which is why `detached` was set.
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    this.#killTimer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, graceMs);
    this.#killTimer.unref?.();
  }

  /**
   * What avise tells an agent about itself, once, on its first turn.
   *
   * `AVISE_AGENT_NAME` is set in the child's environment, and that is not
   * enough: reading an environment variable needs a shell command, and
   * `--trust read` refuses shell commands. So a read-trust agent was asked to
   * register under a name it had no way to see — it said so, politely, and
   * did nothing. The name has to be *told*, not left to be discovered.
   *
   * Prepended rather than merged into the prompt, kept to a few lines, and
   * recorded in the transcript as a notice — because silently editing
   * somebody's prompt is not something a supervisor should do invisibly.
   *
   * Only when avise's own tools are actually reachable. Telling an agent to
   * call `register_agent` when no avise MCP server is configured is an
   * instruction it can only fail.
   */
  #preamble(): string {
    if (this.#mcpConfig === null) return '';
    const lines = [
      '[avise] This repository is coordinated by avise, the referee for',
      'parallel agents. Before your first write, call register_agent with',
      'exactly this name, then declare_intent with the scopes you are about',
      'to change:',
      '',
      `    name: ${this.name}`,
      '',
      'The avise tools are available to you whatever else you are permitted',
      'to do, because they only write to the coordination ledger. Read',
      'AVISE.md for the full protocol.',
    ];

    const role = this.role;
    if (role !== null) {
      // The initialisation step the user sees a loader for. It is one tool
      // call inside the first turn rather than a turn of its own, which is
      // the difference between a boundary that costs a second and one that
      // costs the price of a whole extra round trip before any work starts.
      //
      // avise has already written a boundary for this role, so the agent is
      // bounded whether or not it does this — and the call below is how it
      // reads its own brief and *narrows* that seed to what it actually
      // intends to do. It can only narrow; the referee refuses the rest.
      lines.push(
        '',
        '[avise] Initialise yourself before anything else:',
        '',
        `  1. Read your role description above. You were hired as: ${role.label}.`,
        '  2. Call declare_boundary with what that role does and does not do.',
        `     avise has already seeded one for you — "${role.boundary.summary}" —`,
        '     so call get_boundary first and narrow it if your brief is tighter.',
        '     You cannot widen it, and being refused is the system working.',
        '  3. Call read_messages. Other agents may already have left you work.',
        '',
        'Do all three before your first substantive action, then get on with',
        'the task. They take one tool call each.',
      );
    }

    lines.push('', '--- your task ---', '');
    return lines.join('\n');
  }

  /**
   * Ask, once, for the registration that never arrived.
   *
   * Short on purpose. The first turn already carried the full protocol — the
   * name, the three initialisation calls, a pointer at AVISE.md — and an
   * agent that did not register after reading all that will not be persuaded
   * by reading it again; what it needs is the one call, named, with no other
   * work attached. So this says what to call, with what, and that nothing
   * else is being asked for.
   *
   * It also tells the agent what to do when the tool genuinely is not there,
   * which is the case that produced this whole class of silent failure. An
   * agent with no `register_agent` to call cannot register however many times
   * it is asked, and the useful thing it can do instead is say so in plain
   * language — that sentence is what reaches the developer through the pane.
   *
   * The caller guarantees this is sent at most once per session.
   */
  askToRegister(): void {
    this.send(
      [
        '[avise] You finished a turn without registering, so avise has no row for',
        'you: you hold no claims, your boundary is not being enforced, and the',
        'scopes you are working on are free for another agent to take.',
        '',
        'Call register_agent now, with exactly this name, and do nothing else this',
        'turn:',
        '',
        `    name: ${this.name}`,
        '',
        'If there is no register_agent tool available to you, do not try to work',
        'around it and do not retry: say so in one plain sentence, naming what you',
        'can see, and stop. That sentence is how the developer finds out their',
        'avise wiring is broken, and it is more useful than anything else you',
        'could do this turn.',
      ].join('\n'),
    );
  }

  /**
   * Hand this agent messages the fleet has sent it.
   *
   * Delivered as an ordinary prompt, because a turn-based session has no
   * other way in — there is no socket to push to, and inventing one would
   * mean owning a long-lived child process, which is the design this file
   * exists to avoid. A message therefore arrives the way a human instruction
   * does, clearly labelled as coming from another agent rather than from the
   * developer, so the recipient does not mistake a colleague's suggestion
   * for the user's instruction.
   *
   * What it must NOT do is ask for a reply unconditionally. It used to, and
   * two agents obeying that instruction produced an acknowledgement loop
   * that ran until somebody killed the session: every reply was a new
   * message, and every new message asked for a reply. The prompt now states
   * whether anything here is actually a question, and when nothing is, that
   * no answer is wanted.
   */
  deliver(
    messages: ReadonlyArray<{
      from: string;
      subject: string;
      body: string;
      broadcast: boolean;
      kind?: string;
    }>,
  ): void {
    if (messages.length === 0 || this.#disposed) return;
    const blocks = messages.map((m) =>
      [
        `From: ${m.from}${m.broadcast ? '  (sent to the whole fleet)' : ''}`,
        `Subject: ${m.subject}`,
        '',
        m.body,
      ].join('\n'),
    );
    // Only an "ask" wants an answer. The difference has to be stated here
    // rather than left to the recipient's manners: two polite agents will
    // satisfy "reply either way" forever.
    const asks = messages.filter((m) => m.kind === 'ask').length;

    this.send(
      [
        `[avise] ${messages.length} message${messages.length === 1 ? '' : 's'} from the fleet.`,
        'This is another agent talking to you, not the developer.',
        '',
        ...(asks === 0
          ? [
              'None of it is a question, so NO REPLY IS EXPECTED and you should not',
              'send one. Do not acknowledge it, do not confirm receipt, and do not',
              'reply to say that no reply is needed — avise refuses all three. Take',
              'whatever action is yours to take, record it with update_work, and get',
              'back to what you were doing.',
            ]
          : [
              `${asks === 1 ? 'One of these is a question' : `${asks} of these are questions`} addressed to you. Answer`,
              `${asks === 1 ? 'it' : 'them'} with send_message using kind "answer", once — that closes the`,
              'thread. If it asks for something outside your boundary, say so plainly',
              'in that answer. Everything else here expects no reply at all.',
            ]),
        '',
        blocks.join('\n\n---\n\n'),
      ].join('\n'),
    );
  }

  /**
   * Hand this agent the work ledger's movement, as a turn.
   *
   * The counterpart to `deliver`, and written against the same hard-won
   * rule: a prompt that asks for an answer unconditionally is a
   * non-terminating protocol, not a politeness. So this one asks for nothing.
   * It states what moved and it ends — the recipient acts, or decides there
   * is nothing to do and stops, and either is a complete turn.
   *
   * The instruction it does carry is the one the fleet cannot function
   * without: act through the ledger. An orchestrator that reads a finished
   * step and replies "noted, good work" has spent a turn, obliged another,
   * and moved nothing — which is precisely the exchange `work_items` exists
   * to make unnecessary. Handing work on is a `handoff` naming the step; it
   * is not a conversation.
   *
   * `stalled` splits the two reasons a turn can arrive here, because they ask
   * for opposite things. Movement means something happened: read it and
   * decide what is next. A stall means nothing happened: find out why, and if
   * the answer is "nothing is wrong, it is just slow", say so and stop rather
   * than inventing work to prove the turn was worth taking.
   */
  deliverWork(lines: readonly string[], stalled: boolean): void {
    if (lines.length === 0 || this.#disposed) return;
    this.send(
      [
        stalled
          ? '[avise] The work ledger has not moved for a while, and something is still open.'
          : '[avise] The work ledger moved. This is avise reporting it, not an agent asking you anything.',
        '',
        ...lines,
        '',
        ...(stalled
          ? [
              'Find out whether that is progress or a stall. Read the plan with get_work,',
              'look at what the agent holding the step last did, and act: unblock it, hand',
              'it to somebody else, or hire the agent it needs. If nothing is actually',
              'wrong, say so in one sentence to the developer and stop — a slow step is not',
              'a problem to solve.',
            ]
          : [
              'Read the plan with get_work, then do whatever this changes: hand the next',
              'step to the agent that should take it, unblock what is blocked, or hire the',
              'agent the plan now needs. Work out the order from the plan the planner',
              'posted, not from the order these lines happen to be in.',
            ]),
        '',
        'NO REPLY IS EXPECTED and none should be sent. Do not acknowledge this, do',
        'not confirm you have read it, and do not report back that you have looked —',
        'avise refuses all three, and the next agent reads your progress from the',
        'work ledger rather than from anything you say. When you hand a step over,',
        'send it as a "handoff" naming the step, and nothing else.',
        '',
        'If there is genuinely nothing to do, stop. Ending a turn having changed',
        'nothing is a correct outcome and costs the developer nothing further.',
      ].join('\n'),
    );
  }

  /**
   * Reattach this session to a conversation it was having before.
   *
   * The conversation itself was never avise's to keep: it lives in the
   * provider's own store, keyed by an id. So restoring a project does not
   * replay anything into a model — it hands back the id, and the next
   * prompt resumes the real conversation with its full context intact.
   *
   * `everRan` is set with it, and has to be: `#startNextTurn` only passes
   * `--resume` once a turn has actually run, which is the guard that stops
   * avise resuming a conversation the provider has never heard of. A
   * restored session has run a turn — just not in this process — and
   * without this it would start a brand new conversation under an old name,
   * which is the quietest possible way to lose four hours of context.
   *
   * The transcript is replayed for the reader, not the model. It is what
   * makes a reopened project look like the one you closed instead of a row
   * of blank panes.
   */
  restore(input: {
    conversationId: string;
    transcript?: ReadonlyArray<{ kind: LineKind; text: string; at: number; label?: string }>;
    stats?: { turns?: number; costUsd?: number; startedAt?: number };
  }): void {
    this.#conversationId = input.conversationId;
    this.#everRan = true;
    for (const line of input.transcript ?? []) {
      this.transcript.push(line.kind, line.text, line.at, line.label);
    }
    this.#stats = {
      ...this.#stats,
      turns: input.stats?.turns ?? this.#stats.turns,
      costUsd: input.stats?.costUsd ?? this.#stats.costUsd,
      startedAt: input.stats?.startedAt ?? this.#stats.startedAt,
    };
    this.transcript.push(
      'notice',
      'restored from a saved scene — send a prompt and it picks up where it left off',
      Date.now(),
    );
    this.#setState('idle');
    this.#onChange();
  }

  /** Stop for good: no more turns, queue dropped, process killed. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#queue = [];
    if (this.#child !== null) this.interrupt(2000);
    else this.#setState('exited');
  }

  get disposed(): boolean {
    return this.#disposed;
  }
}
