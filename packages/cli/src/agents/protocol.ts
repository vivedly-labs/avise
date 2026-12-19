/**
 * What an agent is saying, as avise understands it.
 *
 * The decision this file embodies is worth stating plainly, because every
 * other design choice in the fleet follows from it:
 *
 *   **avise does not emulate a terminal.**
 *
 * The obvious way to "talk to an agent from avise" is to run the agent's
 * interactive UI as a child, own its pty, and paint its bytes into a pane.
 * That is a terminal multiplexer, and writing a bad one is easy: the child is
 * itself a full-screen application that moves the cursor, switches to the
 * alternate buffer, repaints regions and expects to own the window. Hosting
 * that means implementing a VT100 emulator — a grid, scroll regions, SGR
 * state, wrapping modes — and every gap in it shows up as corrupted output in
 * the one view the user is trusting to tell them the truth.
 *
 * Worse, the result is strictly less useful than it looks. A pane of painted
 * bytes is opaque: avise cannot tell "thinking" from "editing a file" from
 * "waiting for permission", so it cannot colour them, cannot drive a pet's
 * mood from them, and cannot tell you *why* an agent has been quiet for two
 * minutes.
 *
 * So agents are run headless, in the streaming structured mode they all
 * provide for exactly this purpose, and their output is parsed into the small
 * vocabulary below. The pane then shows meaning rather than pixels: a tool
 * name, a file path, a cost, a turn boundary. That is both easier to build
 * correctly and better to look at, which is a rare combination and the reason
 * this is the design.
 *
 * Everything here is pure. An adapter is `(line: string) => AgentEvent[]`,
 * which is a function you can test with a string literal.
 */

/** One thing that happened inside an agent's turn. */
export type AgentEvent =
  /** The agent is up and has told us what it is. */
  | { readonly kind: 'ready'; readonly model: string | null; readonly tools: number; readonly sessionId: string | null }
  /** Prose the agent addressed to the user. */
  | { readonly kind: 'text'; readonly text: string }
  /** Reasoning, shown dimmed: useful to watch, not to read closely. */
  | { readonly kind: 'thinking'; readonly text: string }
  /** The agent is doing something to the world. */
  | { readonly kind: 'tool'; readonly name: string; readonly detail: string; readonly avise: boolean }
  | { readonly kind: 'tool-result'; readonly ok: boolean; readonly detail: string }
  /** Something about the run itself, not the conversation. */
  | { readonly kind: 'notice'; readonly text: string }
  /** The turn is over. `ok` false means the agent failed, not that it refused. */
  | {
      readonly kind: 'turn-end';
      readonly ok: boolean;
      readonly summary: string;
      readonly costUsd: number | null;
      readonly turns: number | null;
      readonly durationMs: number | null;
    }
  /** Unstructured output: shown verbatim, which is all we can honestly do. */
  | { readonly kind: 'raw'; readonly text: string };

export type Adapter = (line: string) => AgentEvent[];

/** Trims and caps, for a value that is already a single line. */
function clip(text: string, limit = 400): string {
  const t = text.trim();
  return t.length > limit ? `${t.slice(0, limit - 1)}…` : t;
}

/**
 * Collapses whitespace and trims, so one event is always one row.
 *
 * Separate from `clip` because collapsing is only right for prose. A value
 * that is already flat and uses runs of spaces as structure — a list of
 * scopes, say — comes out of here with its columns squeezed away, and that
 * is the one place the two have to be told apart.
 */
function oneLine(text: string, limit = 400): string {
  return clip(text.replace(/\s+/g, ' '), limit);
}

/**
 * The most text one agent message may contribute to a transcript.
 *
 * Generous rather than tight. The point of these constants is to stop a
 * runaway — an agent that pastes a minified bundle into its reply — and not
 * to decide how much of an answer a person is allowed to read. The old
 * behaviour cut every message at 400 characters, which is about four lines,
 * and four lines is shorter than almost any useful answer: a plan, a
 * handover, a list of findings were all delivered with their endings
 * removed, and the reader could not tell the difference between "the agent
 * stopped there" and "avise stopped showing it there".
 */
const MAX_MESSAGE_CHARS = 24_000;
const MAX_MESSAGE_LINES = 400;

/**
 * A whole message, as transcript lines.
 *
 * One event per line, because `Transcript.push` sanitises control characters
 * on the way in — newlines included — so a multi-line string stored as one
 * line comes back as its paragraphs run together. Splitting here keeps the
 * agent's own structure: its headings, its numbered steps, its blank lines
 * between paragraphs.
 *
 * Blank lines are kept, except at the very start and the very end. A blank
 * line inside a message is the author separating two thoughts, and dropping
 * it is the difference between a readable plan and a wall.
 *
 * Truncation still exists, and when it happens it says so on its own line.
 * Silently ending a message with an ellipsis is the failure this function
 * replaces: the reader has to be able to tell a cut from a conclusion.
 */
export function proseLines(text: string): string[] {
  let body = text.replace(/\r\n?/g, '\n');
  let cut = false;
  if (body.length > MAX_MESSAGE_CHARS) {
    body = body.slice(0, MAX_MESSAGE_CHARS);
    cut = true;
  }
  const lines = body.split('\n').map((l) => l.replace(/\t/g, '  ').trimEnd());
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length > MAX_MESSAGE_LINES) {
    lines.length = MAX_MESSAGE_LINES;
    cut = true;
  }
  if (cut) lines.push(`[avise: message cut here — it was longer than ${MAX_MESSAGE_LINES} lines]`);
  return lines;
}

/** `proseLines`, as the events a message turns into. */
function proseEvents(kind: 'text' | 'thinking', text: string): AgentEvent[] {
  return proseLines(text).map((line) => ({ kind, text: line }) as AgentEvent);
}

/**
 * The one-line summary of a tool call.
 *
 * A tool call rendered as its JSON arguments is unreadable at terminal width
 * and tells you nothing at a glance. What a supervisor wants is the shape of
 * the action — which file, which command — because that is what collides with
 * another agent. So each well-known tool names its own most identifying
 * argument, and anything unknown falls back to the first string argument it
 * has, which is nearly always the interesting one.
 */
export function toolDetail(name: string, input: unknown): string {
  const args = (input ?? {}) as Record<string, unknown>;
  const str = (k: string): string | null => (typeof args[k] === 'string' ? (args[k] as string) : null);

  const byName: Record<string, () => string | null> = {
    Read: () => str('file_path'),
    Write: () => str('file_path'),
    Edit: () => str('file_path'),
    NotebookEdit: () => str('notebook_path'),
    Glob: () => str('pattern'),
    Grep: () => str('pattern'),
    Bash: () => str('description') ?? str('command'),
    PowerShell: () => str('description') ?? str('command'),
    Task: () => str('description'),
    WebFetch: () => str('url'),
    WebSearch: () => str('query'),
    Skill: () => str('skill'),
    TodoWrite: () => 'updating the plan',
  };

  const picked = byName[name]?.();
  if (picked !== null && picked !== undefined) return oneLine(picked);

  // avise's own tools: the scopes are the whole point of the line.
  const scopes = args['scopes'];
  // Clipped, not collapsed: the double space between scopes is the column
  // separator, and `oneLine` would squeeze it out.
  if (Array.isArray(scopes)) {
    return clip(scopes.map((v) => String(v).trim()).join('  '));
  }
  const summary = str('summary') ?? str('name') ?? str('agent_id');
  if (summary !== null) return oneLine(summary);

  for (const v of Object.values(args)) {
    if (typeof v === 'string' && v.trim() !== '') return oneLine(v);
  }
  return '';
}

/** An MCP tool belonging to avise, under any of the names clients give them. */
export function isAviseTool(name: string): boolean {
  return /(^|__)avise(__|$)/.test(name) || /^(register_agent|declare_intent|claim_scope|announce_done|get_mission|query_scope|record_decision)$/.test(name);
}

/** A tool's bare name, without the `mcp__server__` prefix clients add. */
export function shortToolName(name: string): string {
  const parts = name.split('__');
  return parts.length > 1 ? (parts[parts.length - 1] as string) : name;
}

/**
 * Claude Code's `--output-format stream-json`.
 *
 * Unknown event types and subtypes are dropped rather than shown. That is a
 * deliberate choice about forward compatibility: this is somebody else's
 * protocol and it will grow fields and subtypes we have never heard of. A
 * parser that renders the unrecognised as raw JSON turns every upstream
 * release into a screenful of noise; one that drops it keeps working and
 * shows slightly less. The turn boundary and the tool calls are what matter,
 * and those are the stable parts.
 */
export const claudeAdapter: Adapter = (line) => {
  const text = line.trim();
  if (text === '') return [];
  if (!text.startsWith('{')) {
    // Not JSON at all. Node warnings and npm notices arrive this way and are
    // worth seeing: "ExperimentalWarning" is why someone's agent is slow.
    return [{ kind: 'raw', text: oneLine(text) }];
  }

  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A line that begins with `{` and does not parse means the stream was cut
    // — a killed process mid-write. Saying so beats showing the fragment.
    return [{ kind: 'notice', text: 'truncated event from the agent' }];
  }

  const type = typeof msg['type'] === 'string' ? (msg['type'] as string) : '';

  if (type === 'system') {
    if (msg['subtype'] !== 'init') return [];
    const tools = Array.isArray(msg['tools']) ? (msg['tools'] as unknown[]).length : 0;
    return [
      {
        kind: 'ready',
        model: typeof msg['model'] === 'string' ? (msg['model'] as string) : null,
        tools,
        sessionId: typeof msg['session_id'] === 'string' ? (msg['session_id'] as string) : null,
      },
    ];
  }

  if (type === 'assistant' || type === 'user') {
    const message = (msg['message'] ?? {}) as Record<string, unknown>;
    const content = message['content'];
    if (!Array.isArray(content)) return [];
    const out: AgentEvent[] = [];
    for (const raw of content) {
      const block = (raw ?? {}) as Record<string, unknown>;
      const bt = block['type'];
      if (bt === 'text' && typeof block['text'] === 'string') {
        out.push(...proseEvents('text', block['text'] as string));
      } else if (bt === 'thinking' && typeof block['thinking'] === 'string') {
        out.push(...proseEvents('thinking', block['thinking'] as string));
      } else if (bt === 'tool_use' && typeof block['name'] === 'string') {
        const name = block['name'] as string;
        out.push({
          kind: 'tool',
          name: shortToolName(name),
          detail: toolDetail(shortToolName(name), block['input']),
          avise: isAviseTool(name),
        });
      } else if (bt === 'tool_result') {
        const err = block['is_error'] === true;
        const body = block['content'];
        let detail = '';
        if (typeof body === 'string') detail = oneLine(body, 2000);
        else if (Array.isArray(body)) {
          const first = body.find(
            (b) => (b as Record<string, unknown>)?.['type'] === 'text',
          ) as Record<string, unknown> | undefined;
          if (typeof first?.['text'] === 'string') detail = oneLine(first['text'] as string, 2000);
        }
        // Only failures are surfaced. A successful tool result is the file
        // the agent just read, and echoing it would bury the agent's own
        // words under its inputs.
        if (err) out.push({ kind: 'tool-result', ok: false, detail: detail === '' ? 'the tool failed' : detail });
      }
    }
    return out;
  }

  if (type === 'result') {
    const isError = msg['is_error'] === true;
    const result = typeof msg['result'] === 'string' ? oneLine(msg['result'], 2000) : '';
    const subtype = typeof msg['subtype'] === 'string' ? (msg['subtype'] as string) : '';
    const num = (k: string): number | null =>
      typeof msg[k] === 'number' && Number.isFinite(msg[k]) ? (msg[k] as number) : null;
    return [
      {
        kind: 'turn-end',
        ok: !isError,
        summary: result !== '' ? result : subtype === 'success' ? 'done' : subtype,
        costUsd: num('total_cost_usd'),
        turns: num('num_turns'),
        durationMs: num('duration_ms'),
      },
    ];
  }

  return [];
};

/**
 * Codex's `exec --json`, which is close enough in spirit to share a shape.
 *
 * Kept separate from `claudeAdapter` rather than generalised: the two
 * protocols are owned by different projects and will diverge, and a single
 * adapter trying to satisfy both is how you get a parser that silently
 * mis-reads one of them after an upstream release.
 */
export const codexAdapter: Adapter = (line) => {
  const text = line.trim();
  if (text === '') return [];
  if (!text.startsWith('{')) return [{ kind: 'raw', text: oneLine(text) }];

  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return [{ kind: 'notice', text: 'truncated event from the agent' }];
  }

  // Codex nests the interesting part under `msg` and names the kind `type`.
  const inner = (msg['msg'] ?? msg) as Record<string, unknown>;
  const kind = typeof inner['type'] === 'string' ? (inner['type'] as string) : '';

  // Current Codex JSON events use the Responses-style envelope. Keep the
  // legacy mappings below because installed Codex versions can emit either
  // format while a user upgrades.
  if (kind === 'thread.started') {
    return [{
      kind: 'ready',
      model: null,
      tools: 0,
      sessionId: typeof inner['thread_id'] === 'string' ? (inner['thread_id'] as string) : null,
    }];
  }
  if (kind === 'item.completed' || kind === 'item.started') {
    const item = (inner['item'] ?? {}) as Record<string, unknown>;
    const itemType = typeof item['type'] === 'string' ? (item['type'] as string) : '';
    if (itemType === 'agent_message' && typeof item['text'] === 'string') {
      return proseEvents('text', item['text'] as string);
    }
    if (itemType === 'reasoning' && typeof item['text'] === 'string') {
      return proseEvents('thinking', item['text'] as string);
    }
    if (itemType === 'command_execution') {
      const command = typeof item['command'] === 'string' ? item['command'] as string : '';
      return [{ kind: 'tool', name: 'shell', detail: oneLine(command), avise: false }];
    }
    if (itemType === 'file_change' || itemType === 'patch_apply') {
      const changes = item['changes'];
      const files = changes !== null && typeof changes === 'object' ? Object.keys(changes as object) : [];
      return [{ kind: 'tool', name: 'patch', detail: oneLine(files.join('  ')), avise: false }];
    }
    if (itemType === 'mcp_tool_call') {
      const name = typeof item['name'] === 'string' ? item['name'] as string : 'mcp';
      const server = typeof item['server'] === 'string' ? item['server'] as string : '';
      return [{
        kind: 'tool',
        name: shortToolName(name),
        detail: toolDetail(shortToolName(name), item['arguments']),
        avise: isAviseTool(name) || server === 'avise',
      }];
    }
    return [];
  }
  if (kind === 'turn.completed') {
    return [{ kind: 'turn-end', ok: true, summary: 'done', costUsd: null, turns: null, durationMs: null }];
  }
  if (kind === 'turn.failed') {
    const error = (inner['error'] ?? {}) as Record<string, unknown>;
    const message = typeof error['message'] === 'string' ? error['message'] as string : 'the agent turn failed';
    return [{ kind: 'turn-end', ok: false, summary: oneLine(message, 2000), costUsd: null, turns: null, durationMs: null }];
  }

  if (kind === 'session_configured' || kind === 'task_started') {
    return [
      {
        kind: 'ready',
        model: typeof inner['model'] === 'string' ? (inner['model'] as string) : null,
        tools: 0,
        sessionId: typeof inner['session_id'] === 'string' ? (inner['session_id'] as string) : null,
      },
    ];
  }
  if (kind === 'agent_reasoning' && typeof inner['text'] === 'string') {
    return proseEvents('thinking', inner['text'] as string);
  }
  if (kind === 'agent_message' && typeof inner['message'] === 'string') {
    return proseEvents('text', inner['message'] as string);
  }
  if (kind === 'exec_command_begin') {
    const cmd = Array.isArray(inner['command'])
      ? (inner['command'] as unknown[]).map(String).join(' ')
      : typeof inner['command'] === 'string'
        ? (inner['command'] as string)
        : '';
    return [{ kind: 'tool', name: 'shell', detail: oneLine(cmd), avise: false }];
  }
  if (kind === 'patch_apply_begin') {
    const changes = inner['changes'];
    const files = changes !== null && typeof changes === 'object' ? Object.keys(changes as object) : [];
    return [{ kind: 'tool', name: 'patch', detail: oneLine(files.join('  ')), avise: false }];
  }
  if (kind === 'mcp_tool_call_begin') {
    const invocation = (inner['invocation'] ?? {}) as Record<string, unknown>;
    const name = typeof invocation['tool'] === 'string' ? (invocation['tool'] as string) : 'mcp';
    const server = typeof invocation['server'] === 'string' ? (invocation['server'] as string) : '';
    return [
      {
        kind: 'tool',
        name: shortToolName(name),
        detail: toolDetail(shortToolName(name), invocation['arguments']),
        avise: isAviseTool(name) || server === 'avise',
      },
    ];
  }
  if (kind === 'task_complete' || kind === 'turn_complete') {
    return [
      {
        kind: 'turn-end',
        ok: true,
        summary: typeof inner['last_agent_message'] === 'string' ? oneLine(inner['last_agent_message'] as string, 2000) : 'done',
        costUsd: null,
        turns: null,
        durationMs: null,
      },
    ];
  }
  if (kind === 'error' || kind === 'stream_error') {
    const message = typeof inner['message'] === 'string' ? (inner['message'] as string) : 'the agent reported an error';
    return [{ kind: 'turn-end', ok: false, summary: oneLine(message, 2000), costUsd: null, turns: null, durationMs: null }];
  }
  return [];
};

/**
 * Anything else: every line verbatim.
 *
 * This is the escape hatch that makes `--cmd` worth having. avise cannot know
 * the turn boundaries or the tool calls of a CLI it has never seen, and it
 * does not pretend to: the pane shows the output, the state machine falls
 * back to "running until the process exits", and nothing is invented. A
 * degraded view of an unknown agent beats supporting only two.
 */
export const plainAdapter: Adapter = (line) => {
  const text = line.trim();
  return text === '' ? [] : [{ kind: 'raw', text: clip(text, MAX_MESSAGE_CHARS) }];
};
