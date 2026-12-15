/*
 * The dashboard client. No framework, no build step, no dependencies.
 *
 * Two rules shape all of it.
 *
 * 1. **Nothing from the ledger is ever HTML.** Every string here -- agent
 *    names, intent summaries, scope keys, conflict reasons, resolutions -- was
 *    written by an autonomous agent, which is to say by a language model acting
 *    on a repository it was pointed at. Treating any of it as markup would make
 *    `declare_intent({ summary: "<img onerror=...>" })` a way to run script in
 *    the operator's browser, next to a token that can close conflicts. So this
 *    file builds DOM nodes and assigns `textContent`. There is no `innerHTML`
 *    anywhere below, and that is not a style preference.
 *
 * 2. **The token never enters a URL.** `EventSource` cannot set a header,
 *    which is exactly why the live stream is read with `fetch` and a manual
 *    SSE parser instead: a token in a query string ends up in history, in
 *    `document.referrer` and in anything that logs a request line. Twenty
 *    lines of parser is a fair price for a credential that stays in a header.
 */

const boot = JSON.parse(document.getElementById('boot').textContent);
const TOKEN = boot.token;

// The server put the token in the page body, so the copy in the address bar is
// redundant the moment this runs. Drop it, so a shared screenshot or a browser
// history entry does not carry it.
if (location.search !== '') {
  history.replaceState(null, '', location.pathname);
}

const $ = (id) => document.getElementById(id);

/** Builds an element. `text` is always set as text, never parsed. */
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

async function api(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.headers || {}), 'x-avise-token': TOKEN },
    // Same-origin by construction; saying so stops a redirect carrying the
    // token anywhere else.
    redirect: 'error',
    credentials: 'omit',
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = await res.json();
      if (body && body.error) detail = body.error;
    } catch {
      /* a non-JSON error body is still an error; the status carries it */
    }
    throw new Error(detail);
  }
  return res;
}

/* ------------------------------------------------------------------ durations */

/** "4m", "12s", "2h 10m" -- the same vocabulary the CLI prints. */
function dur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function ago(at, now) {
  return at <= 0 ? '--' : `${dur(now - at)} ago`;
}

function clock(at) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* -------------------------------------------------------------------- rendering */

function renderBar(s) {
  const repo = $('repo');
  repo.textContent = s.repoRoot;
  repo.title = s.repoRoot;

  const counts = $('counts');
  clear(counts);
  const pairs = [
    ['agents', s.counts.live],
    ['claims', s.counts.claims],
    ['conflicts', s.counts.conflicts],
  ];
  for (const [label, n] of pairs) {
    const wrap = el('span');
    wrap.append(el('b', null, n), document.createTextNode(` ${label}`));
    counts.append(wrap);
  }

  const health = $('health');
  health.className = `pill ${s.health}`;
  health.textContent =
    s.health === 'blocked'
      ? `${s.counts.blocks} blocked`
      : s.health === 'warn'
        ? `${s.counts.conflicts} warn`
        : 'clear';
}

function renderConflicts(s) {
  const section = $('attention-section');
  const host = $('conflicts');
  clear(host);
  if (s.conflicts.length === 0) {
    section.hidden = true;
    return;
  }
  section.hidden = false;

  // Blocks before warns: a block is somebody unable to write right now.
  const ordered = [...s.conflicts].sort((a, b) => {
    if (a.verdict !== b.verdict) return a.verdict === 'block' ? -1 : 1;
    return a.detectedAt - b.detectedAt;
  });

  for (const c of ordered) {
    const card = el('div', `conflict ${c.verdict === 'block' ? '' : 'warn'}`.trim());

    const head = el('div', 'conflict-head');
    head.append(
      el('span', `verdict ${c.verdict === 'block' ? '' : 'warn'}`.trim(), c.verdict.toUpperCase()),
      el('span', 'scope', c.normKey),
      el('span', 'rule', c.rule),
    );
    card.append(head, el('p', 'conflict-why', c.reason));

    const parties = el('div', 'parties');
    parties.append(
      el('span', 'party', `${c.incomingName} wants ${c.incomingRaw}`),
      el('span', 'arrow', 'blocked by'),
      el('span', 'party', `${c.holderName} holds ${c.holderRaw}`),
      el('span', null, ago(c.detectedAt, s.now)),
    );
    card.append(parties);

    const btn = el('button', 'btn primary', 'Resolve');
    btn.addEventListener('click', () => openArb(c));
    card.append(btn);
    host.append(card);
  }
}

function renderAgents(s) {
  $('agent-count').textContent = `${s.counts.live}/${s.counts.agents}`;
  const host = $('agents');
  clear(host);
  if (s.agents.length === 0) {
    host.append(
      el(
        'div',
        'empty',
        'No agent has registered. Start one with `avise run "<prompt>"`, or point an existing agent at the avise MCP server.',
      ),
    );
    return;
  }
  for (const a of s.agents) {
    const row = el('div', `agent ${a.state}`);
    row.append(el('i', 'state'));

    const main = el('div', 'agent-main');
    const nameRow = el('div', 'agent-name');
    nameRow.append(el('strong', null, a.name), el('span', 'sid', a.short));
    main.append(nameRow);

    const bits = [];
    if (a.model) bits.push(a.model);
    bits.push(a.held === 1 ? '1 scope' : `${a.held} scopes`);
    if (a.openIntents > 0) bits.push(a.openIntents === 1 ? '1 intent' : `${a.openIntents} intents`);
    const sub = el('div', 'agent-sub', bits.join('  ·  '));
    if (a.worktree) sub.title = a.worktree;
    main.append(sub);
    row.append(main);

    const right = el('div', 'agent-right');
    right.append(el('div', 'statename', a.state), el('div', null, ago(a.lastSeenAt, s.now)));
    row.append(right);

    host.append(row);
  }
}

function renderClaims(s) {
  $('claim-count').textContent = String(s.counts.claims);
  const host = $('claims');
  clear(host);
  if (s.claims.length === 0) {
    host.append(el('div', 'empty', 'Nothing is claimed. Every scope in the repository is free.'));
    return;
  }

  const table = el('table');
  const thead = el('thead');
  const hr = el('tr');
  for (const [label, cls] of [
    ['scope', 'm'],
    ['op', ''],
    ['agent', 'm'],
    ['intent', ''],
    ['lease', ''],
  ]) {
    hr.append(el('th', cls, label));
  }
  thead.append(hr);
  table.append(thead);

  const tbody = el('tbody');
  // Soonest to lapse first: that is the row an operator acts on.
  for (const c of [...s.claims].sort((a, b) => a.remainingMs - b.remainingMs)) {
    const tr = el('tr');
    tr.append(el('td', 'm', c.key), (() => {
      const td = el('td');
      td.append(el('span', `op ${c.operation}`, c.operation));
      return td;
    })());
    tr.append(el('td', 'm', c.agentName));
    tr.append(el('td', null, c.intentSummary || '—'));

    const total = Math.max(1, c.expiresAt - c.grantedAt);
    const frac = Math.max(0, Math.min(1, c.remainingMs / total));
    const td = el('td');
    const lease = el('div', `lease ${c.expiring ? 'soon' : ''}`.trim());
    const bar = el('div', 'leasebar');
    const fill = el('i');
    fill.style.width = `${(frac * 100).toFixed(1)}%`;
    bar.append(fill);
    lease.append(bar, el('span', 'leasenum', dur(c.remainingMs)));
    td.append(lease);
    tr.append(td);

    tbody.append(tr);
  }
  table.append(tbody);
  host.append(table);
}

function renderFeed(s) {
  const host = $('feed');
  clear(host);
  if (s.events.length === 0) {
    host.append(el('li', 'empty', 'Nothing has happened yet.'));
    return;
  }
  for (const e of s.events) {
    const li = el('li');
    const when = el('span', 'when', clock(e.at));
    when.title = new Date(e.at).toLocaleString();
    const line = el('span');
    line.append(
      el('span', 'who', e.actorName || e.actor.slice(0, 8)),
      document.createTextNode(' '),
      el('span', 'what', e.summary),
    );
    li.append(when, line);
    host.append(li);
  }
}

function renderMission(s) {
  const section = $('mission-section');
  const host = $('mission');
  clear(host);
  if (s.mission === null) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  const m = s.mission;
  host.append(el('p', null, m.goal));

  if (m.constraints.length > 0) {
    host.append(el('div', 'mission-h', 'constraints'));
    const ul = el('ul', 'mission-list');
    for (const c of m.constraints) ul.append(el('li', null, c));
    host.append(ul);
  }
  if (m.nonGoals.length > 0) {
    host.append(el('div', 'mission-h', 'not in scope'));
    const ul = el('ul', 'mission-list');
    for (const g of m.nonGoals) ul.append(el('li', 'nongoal', g));
    host.append(ul);
  }
  host.append(el('div', 'mission-h', `set by ${m.setBy} · ${ago(m.setAt, s.now)}`));
}

let latest = null;

function render(s) {
  latest = s;
  renderBar(s);
  renderConflicts(s);
  renderAgents(s);
  renderClaims(s);
  renderFeed(s);
  renderMission(s);
}

/* ------------------------------------------------------------------ arbitrate */

let arbTarget = null;

function openArb(c) {
  arbTarget = c;
  $('arb-what').textContent = `${c.normKey} — ${c.incomingName} vs ${c.holderName}`;
  $('arb-why').value = '';
  $('arb-error').hidden = true;
  $('arb').showModal();
  $('arb-why').focus();
}

$('arb-go').addEventListener('click', async () => {
  const resolution = $('arb-why').value.trim();
  const err = $('arb-error');
  if (resolution === '') {
    err.textContent = 'Say what was decided. The agents are shown this, so an empty note helps nobody.';
    err.hidden = false;
    return;
  }
  try {
    await api('/api/arbitrate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conflictId: arbTarget.id, resolution }),
    });
    $('arb').close();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
});

/* --------------------------------------------------------------------- stream */

function setLink(state, label) {
  const link = $('link');
  link.className = `link ${state}`;
  link.lastElementChild.textContent = label;
}

/**
 * Reads the SSE stream with `fetch` so the token travels as a header.
 *
 * Reconnects with a bounded backoff. The cap matters: a dashboard that retries
 * every 100ms against a server the user has stopped is a busy loop in a
 * background tab.
 */
async function stream() {
  let backoff = 500;
  for (;;) {
    try {
      const res = await api('/api/stream');
      setLink('live', 'live');
      backoff = 500;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        // Frames are separated by a blank line. Anything after the last one is
        // a partial frame and must stay in the buffer.
        let cut;
        while ((cut = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                render(JSON.parse(line.slice(6)));
              } catch {
                /* a malformed frame is dropped; the next one is a full state */
              }
            }
          }
        }
      }
      setLink('down', 'reconnecting');
    } catch {
      setLink('down', 'offline');
    }
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 10000);
  }
}

// Durations are relative, so the page would go stale between pushes even
// though the data had not changed. Re-render from the last snapshot on a timer
// and let the stream supply new facts.
setInterval(() => {
  if (latest !== null) {
    render({ ...latest, now: latest.now + 1000 });
  }
}, 1000);

api('/api/snapshot')
  .then((r) => r.json())
  .then(render)
  .catch(() => setLink('down', 'offline'));

stream();
