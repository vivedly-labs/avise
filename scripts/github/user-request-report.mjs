const DAY_MS = 86_400_000;
const BOT_LOGINS = new Set(['github-actions', 'dependabot', 'github-advanced-security', 'claude']);

const isBot = (login) => login.endsWith('[bot]') || BOT_LOGINS.has(login);
const days = (iso, now) => Math.floor((now - Date.parse(iso)) / DAY_MS);

function lastReply(issue) {
  const author = issue.author?.login;
  const replies = (issue.comments ?? []).filter(
    (comment) => comment.author?.login && comment.author.login !== author && !isBot(comment.author.login),
  );
  if (replies.length === 0) return null;
  return replies.map((comment) => comment.createdAt).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

export function buildReport(issues, { now = Date.now(), maxDays = 5, label = 'from-user', repo = 'vivedly-labs/avise' } = {}) {
  const rows = issues.map((issue) => {
    const replied = lastReply(issue);
    return {
      number: issue.number,
      title: issue.title,
      author: issue.author?.login ?? '(unknown)',
      assignee: issue.assignees?.[0]?.login ?? null,
      url: issue.url,
      created_at: issue.createdAt,
      age_days: days(issue.createdAt, now),
      answered: replied !== null,
      last_reply_at: replied,
      waiting_days: replied === null ? days(issue.createdAt, now) : days(replied, now),
    };
  });

  rows.sort((a, b) => {
    if (a.answered !== b.answered) return a.answered ? 1 : -1;
    return b.waiting_days - a.waiting_days;
  });

  const overdue = rows.filter((row) => row.waiting_days > maxDays);
  const unanswered = rows.filter((row) => !row.answered);
  return {
    state: unanswered.length > 0 ? 'unanswered' : overdue.length > 0 ? 'overdue' : rows.length > 0 ? 'ok' : 'none',
    open: rows.length,
    unanswered: unanswered.length,
    overdue: overdue.length,
    oldest_waiting_days: rows.length > 0 ? Math.max(...rows.map((row) => row.waiting_days)) : null,
    threshold_days: maxDays,
    label,
    repo,
    requests: rows,
  };
}

export function formatReport(result) {
  const rows = result.requests;
  if (rows.length === 0) {
    return `Nothing waiting: no open \`${result.label}\` issues in ${result.repo}.\n` +
      '  Either nobody has asked for anything, or nobody has been given a way to.';
  }

  const lines = [
    `${rows.length} open user ${rows.length === 1 ? 'request' : 'requests'} in ${result.repo}.  Threshold: ${result.threshold_days} days waiting.`,
    '',
    `  ${'waiting'.padEnd(9)}${'age'.padEnd(6)}${'issue'.padEnd(7)}${'from'.padEnd(18)}title`,
  ];
  const cell = (value, width) => String(value).padEnd(width).slice(0, width);
  for (const row of rows) {
    const mark = !row.answered ? '*' : row.waiting_days > result.threshold_days ? '!' : ' ';
    lines.push(
      `${mark} ${cell(`${row.waiting_days}d`, 9)}${cell(`${row.age_days}d`, 6)}${cell(`#${row.number}`, 7)}` +
        `${cell(`@${row.author}`, 18)}${row.title}`,
    );
  }
  lines.push('');
  if (result.unanswered > 0) lines.push(`  * ${result.unanswered} have had no reply from anyone but their author.`);
  const slow = rows.filter((row) => row.answered && row.waiting_days > result.threshold_days).length;
  if (slow > 0) lines.push(`  ! ${slow} answered once, then nothing for over ${result.threshold_days} days.`);
  if (result.unanswered === 0 && result.overdue === 0) lines.push(`  All answered inside ${result.threshold_days} days.`);
  lines.push('', '  Oldest first. Answer the top line.');
  return lines.join('\n');
}
