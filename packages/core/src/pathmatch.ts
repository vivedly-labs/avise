/**
 * Glob matching for policy path exemptions.
 *
 * Pure and platform-independent on purpose. A path matcher that behaves one
 * way on Windows and another on Linux is not a quirk, it is a security bug:
 * the same `.avise/policy.toml` has to grant the same exemptions on every
 * machine that shares a ledger, or two agents disagree about what is
 * enforced.
 *
 * The syntax is the small subset people actually write in a policy file:
 *
 *   `*`   any run of characters except `/`
 *   `**`  any run of characters including `/`
 *   `?`   exactly one character except `/`
 *
 * Everything else is literal, including `.`, `[` and `{`: no character
 * classes and no brace alternation. The omission is deliberate. An exemption
 * list is read by humans deciding whether enforcement still means anything,
 * and a pattern language they have to think about is one they will get wrong
 * in the widening direction.
 */

/** Escapes every regex metacharacter, so only our own wildcards survive. */
function literal(segment: string): string {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, (m) => `\\${m}`);
}

/**
 * Compiles one glob to an anchored regex.
 *
 * `a/**` matches `a/b` and `a/b/c`, and also `a` itself: a pattern naming a
 * directory's contents is read as covering the directory. The alternative —
 * `dist/**` not matching `dist` — invites a second pattern per directory and
 * a reader who cannot tell why there are two.
 */
function compile(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] !== '*') {
        out += '[^/]*';
        continue;
      }
      i += 1;
      const atStart = out === '';
      const afterSlash = out.endsWith('/');
      const beforeSlash = pattern[i + 1] === '/';
      const atEnd = i + 1 === pattern.length;

      // A `**` standing for a whole path segment may match no segments at
      // all, so the slash on one side of it has to be optional: `**/*.lock`
      // matches `x.lock` as well as `a/b/x.lock`, and `dist/**` matches
      // `dist` as well as its contents. Without this, every pattern needs a
      // second pattern beside it and a reader who cannot tell why.
      if (afterSlash && (atEnd || beforeSlash)) {
        out = `${out.slice(0, -1)}(?:/.*)?`;
        if (beforeSlash) i += 1;
        continue;
      }
      if (atStart && beforeSlash) {
        out += '(?:.*/)?';
        i += 1;
        continue;
      }
      out += '.*';
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    out += literal(ch);
  }
  return new RegExp(`^${out}$`);
}

const cache = new Map<string, RegExp>();

/**
 * Whether `path` matches `pattern`. `path` must already be repo-relative and
 * POSIX-separated; normalizing here would hide a caller that forgot to.
 */
export function matchesGlob(path: string, pattern: string): boolean {
  const p = pattern.trim();
  if (p === '') return false;
  let re = cache.get(p);
  if (re === undefined) {
    re = compile(p);
    cache.set(p, re);
  }
  return re.test(path);
}

/**
 * The first pattern in `patterns` that matches, or null.
 *
 * Insertion order decides, not specificity. The caller's policy file is a
 * list a human wrote top to bottom, and "the first line that matches wins" is
 * the only rule that can be checked by reading it.
 */
export function firstMatch(path: string, patterns: readonly string[]): string | null {
  for (const pattern of patterns) {
    if (matchesGlob(path, pattern)) return pattern;
  }
  return null;
}
