import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The launcher `.avise/hooks/guard-cli.mjs` that the PreToolUse shim shells
 * out to, so the hook does not depend on `avise` being on PATH inside
 * whatever shell the agent spawns.
 *
 * Two things here are load-bearing.
 *
 * **The CLI's location is resolved at install time, not guessed at run time.**
 * The previous launcher reached for a relative `node_modules/@avise/cli` path
 * that only exists when avise is a dependency of the repository it is
 * guarding — which is the uncommon case, since most people install it
 * globally or run it through npx. So in most repositories the launcher could
 * never find the guard.
 *
 * **It exits 3 when it cannot load, never 0.** That is what made the first
 * bug fatal rather than merely annoying: the old launcher answered a load
 * failure with `process.exit(0) // fail open`, the shim read 0 as permission,
 * and strict mode became a no-op that reported success. Every write in the
 * repository was approved by a referee that had not been consulted, and
 * nothing anywhere said so.
 *
 * 3 means "the referee could not be reached". The write hook refuses on it;
 * the commit hook allows on it. That asymmetry is the design, and it only
 * works if this layer reports the truth about itself.
 */
export function guardLauncher(): string {
  const candidates: string[] = [];
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, 'bin.js'),
    resolve(here, '..', '..', 'cli', 'dist', 'bin.js'),
  ]) {
    if (existsSync(candidate) && !candidates.includes(candidate)) candidates.push(candidate);
  }
  try {
    const require = createRequire(import.meta.url);
    const resolved = require.resolve('@avise/cli/dist/bin.js');
    if (!candidates.includes(resolved)) candidates.unshift(resolved);
  } catch {
    // Not resolvable from here; the path candidates above still apply.
  }

  const list = JSON.stringify(candidates.map((c) => c.split('\\').join('/')), null, 2);

  return [
    '#!/usr/bin/env node',
    '// Installed by `avise init --strict`. Runs the avise guard in-process.',
    '//',
    '// EXITS 3, NOT 0, when the guard cannot be loaded. 3 means "the referee',
    '// could not be reached": the write hook refuses on it, the commit hook',
    '// allows on it. Exiting 0 here would quietly approve every write in this',
    '// repository without checking any of them, while reporting success.',
    "import { existsSync } from 'node:fs';",
    "import { pathToFileURL } from 'node:url';",
    '',
    '// Resolved when `avise init --strict` ran. Re-run it after reinstalling.',
    `const candidates = ${list};`,
    '',
    'let loaded = false;',
    'let lastError = null;',
    'for (const candidate of candidates) {',
    '  if (!existsSync(candidate)) continue;',
    '  try {',
    '    await import(pathToFileURL(candidate).href);',
    '    loaded = true;',
    '    break;',
    '  } catch (err) {',
    '    lastError = err;',
    '  }',
    '}',
    '',
    '// A last resort for an install that has moved since: the package name,',
    '// if the resolver can find it from wherever this file now lives.',
    'if (!loaded) {',
    '  try {',
    "    await import('@avise/cli/dist/bin.js');",
    '    loaded = true;',
    '  } catch (err) {',
    '    lastError = err;',
    '  }',
    '}',
    '',
    'if (!loaded) {',
    '  process.stderr.write(',
    "    'avise: the guard could not be loaded (' + String(lastError) + ').\\n' +",
    "      '       Looked in:\\n' +",
    "      candidates.map((c) => '         ' + c + '\\n').join('') +",
    "      '       Exiting 3: the referee could not be reached, so it has approved\\n' +",
    "      '       nothing. Re-run `avise init --strict` after reinstalling avise.\\n',",
    '  );',
    '  process.exit(3);',
    '}',
    '',
  ].join('\n');
}
