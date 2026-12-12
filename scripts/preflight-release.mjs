#!/usr/bin/env node
// Preflight for a release. One command, every machine-checkable fact about a
// publish, and a readable list of everything that is wrong rather than the
// first thing.
//
// Why this exists: npm versions are immutable. A 0.1.0 published with a broken
// manifest stays broken at 0.1.0 forever, and the facts that make a publish
// safe -- the bin field survived packing, no tests shipped, the shebang is
// executable on Linux -- are all checkable and were none of them checked.
//
// What it will not do: it does not publish, does not log in, does not read or
// write a registry credential, and creates no file outside a temp directory.
// The one thing it writes inside the repository is the project's own gitignored
// build output, because `npm test` builds -- and packing an unbuilt tree would
// check nothing.
//
// Exit 0 means every check passed. Exit 1 means at least one did not. Exit 2
// means the preflight itself could not run, which is not the same as a pass.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// The commands a published avise must register, and what each must point at.
// Stated here rather than derived from the manifests, because deriving the
// expectation from the thing under test makes the check vacuous: a package.json
// that lost its bin field entirely would agree with its own tarball and pass.
// This is the #121 regression written down.
// The published name of the CLI. Unscoped 'avise' is refused by npm as too
// similar to 'vite' (see #127), so the CLI ships scoped.
const CLI_PACKAGE = '@avise/cli';

// @avise/server is deliberately absent. It used to register 'avise-server',
// the MCP stdio entry point; removing the MCP server removed the only thing
// that command could launch, so the package now publishes a library and no
// executable. Listing it here would demand a bin that should not exist, which
// is the opposite of what this check is for.
const REQUIRED_BINS = {
  [CLI_PACKAGE]: { avise: 'bin/avise' },
};

const failures = [];
const passes = [];
const notes = [];

function fail(check, detail) {
  failures.push({ check, detail });
}
function pass(check, detail) {
  passes.push({ check, detail });
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// ---------------------------------------------------------------------------
// 1. npm test passes.
//
// Run first, because it builds: packing a stale or absent dist/ would make
// every tarball check below meaningless.
// ---------------------------------------------------------------------------
function checkTests() {
  const res = run('npm', ['test']);
  if (res.status === 0) {
    pass('npm test', 'passed');
    return;
  }
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const tail = out.trimEnd().split('\n').slice(-25).join('\n');
  fail('npm test', `exited ${res.status}. Last lines:\n${indent(tail)}`);
}

function indent(text) {
  return text
    .split('\n')
    .map((l) => `      ${l}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// 2. Every package version equals the root version.
//
// The release workflow refuses a tag that disagrees with the packages, so a
// drift here is not a cosmetic problem: it is an unpublishable tree.
// ---------------------------------------------------------------------------
function checkVersions() {
  const rootPkg = readJson(join(root, 'package.json'));
  const rootVersion = rootPkg.version;
  if (!rootVersion) {
    fail('versions', 'the workspace root package.json has no version');
    return [];
  }
  const dir = join(root, 'packages');
  const names = readdirSync(dir).filter((n) => existsSync(join(dir, n, 'package.json')));
  const pkgs = [];
  const wrong = [];
  for (const name of names) {
    const pkg = readJson(join(dir, name, 'package.json'));
    pkgs.push({ dir: name, ...pkg });
    if (pkg.version !== rootVersion) {
      wrong.push(`packages/${name} (${pkg.name}) is ${pkg.version}, root is ${rootVersion}`);
    }
  }
  if (wrong.length) {
    fail('versions', `not every package matches the root version:\n${indent(wrong.join('\n'))}`);
  } else {
    pass('versions', `all ${pkgs.length} packages are ${rootVersion}`);
  }
  return pkgs;
}

// ---------------------------------------------------------------------------
// Pack every workspace into a temp directory.
// ---------------------------------------------------------------------------
function packAll(tmp) {
  const res = run('npm', ['pack', '--workspaces', '--pack-destination', tmp]);
  if (res.status !== 0) {
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    fail('npm pack', `exited ${res.status}:\n${indent(out.trimEnd().split('\n').slice(-20).join('\n'))}`);
    return null;
  }
  const tarballs = readdirSync(tmp).filter((f) => f.endsWith('.tgz'));
  if (tarballs.length === 0) {
    fail('npm pack', 'produced no tarballs');
    return null;
  }
  pass('npm pack', `${tarballs.length} tarballs`);
  return tarballs.map((f) => join(tmp, f));
}

// tar is invoked from inside the tarball's own directory with a bare filename,
// so GNU tar cannot misread a Windows drive prefix as host:path.
function tarList(tgz) {
  const res = spawnSync('tar', ['-tzf', base(tgz)], {
    cwd: dirname(tgz),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`tar -tzf failed for ${base(tgz)}: ${(res.stderr || '').toString().trim()}`);
  }
  return res.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

function tarRead(tgz, member) {
  const res = spawnSync('tar', ['-xzOf', base(tgz), member], {
    cwd: dirname(tgz),
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const err = res.stderr ? res.stderr.toString() : '';
    throw new Error(`tar -xzOf failed for ${member} in ${base(tgz)}: ${err.trim()}`);
  }
  return res.stdout;
}

// ---------------------------------------------------------------------------
// 3. Packed manifests retain their bin fields.
//
// Read package/package.json out of the tarball, not the source manifest: the
// packed file is the one npm installs from, and the gap between the two is
// exactly where a bin field goes missing without anyone noticing.
// ---------------------------------------------------------------------------
function checkPackedBins(tarballs, pkgs) {
  const byName = new Map(pkgs.map((p) => [p.name, p]));
  const packedBins = new Map();
  const problemsPre = [];
  for (const [name, bins] of Object.entries(REQUIRED_BINS)) {
    const source = byName.get(name);
    if (!source) {
      problemsPre.push(name + ' is required to ship a command but is not a package in packages/');
      continue;
    }
    for (const [cmd, target] of Object.entries(bins)) {
      if (!source.bin || source.bin[cmd] === undefined) {
        problemsPre.push(name + ': package.json declares no "' + cmd + '" command (required: ' + target + ')');
      } else if (norm(source.bin[cmd]) !== norm(target)) {
        problemsPre.push(name + ': "' + cmd + '" points at ' + JSON.stringify(source.bin[cmd]) + ', required ' + JSON.stringify(target));
      }
    }
  }
  const expected = pkgs.filter((p) => p.bin && Object.keys(p.bin).length > 0);
  const problems = [];
  const seen = new Set();
  for (const tgz of tarballs) {
    let manifest;
    try {
      manifest = JSON.parse(tarRead(tgz, 'package/package.json').toString('utf8'));
    } catch (err) {
      problems.push(`${base(tgz)}: could not read package/package.json (${err.message})`);
      continue;
    }
    const source = byName.get(manifest.name);
    if (!source) {
      problems.push(`${base(tgz)}: packed name ${manifest.name} matches no package in packages/`);
      continue;
    }
    seen.add(manifest.name);
    packedBins.set(manifest.name, manifest.bin || {});
    const want = source.bin;
    if (!want || Object.keys(want).length === 0) continue;
    const got = manifest.bin;
    if (!got || Object.keys(got).length === 0) {
      problems.push(`${manifest.name}: source declares bin ${JSON.stringify(want)}, packed manifest has none`);
      continue;
    }
    for (const [cmd, target] of Object.entries(want)) {
      if (!(cmd in got)) {
        problems.push(`${manifest.name}: packed manifest lost the "${cmd}" command`);
      } else if (got[cmd] !== target) {
        problems.push(`${manifest.name}: "${cmd}" is ${JSON.stringify(target)} in source but ${JSON.stringify(got[cmd])} packed`);
      }
    }
    // The bin target must actually be in the tarball, or the command is a
    // dangling shim: npm links it and running it fails.
    const entries = new Set(tarList(tgz));
    for (const target of Object.values(got)) {
      const member = `package/${String(target).replace(/^\.\//, '')}`;
      if (!entries.has(member)) {
        problems.push(`${manifest.name}: bin target ${target} is not in the tarball (looked for ${member})`);
      }
    }
  }
  for (const p of expected) {
    if (!seen.has(p.name)) {
      problems.push(p.name + ' declares a bin but no tarball was packed for it');
    }
  }
  for (const [name, bins] of Object.entries(REQUIRED_BINS)) {
    if (!seen.has(name)) {
      problems.push(name + ' is required to ship a command but no tarball was packed for it');
      continue;
    }
    const packed = packedBins.get(name) || {};
    for (const [cmd, target] of Object.entries(bins)) {
      if (packed[cmd] === undefined) {
        problems.push(name + ': the packed manifest registers no "' + cmd + '" command, so an install gives you no ' + cmd);
      } else if (norm(packed[cmd]) !== norm(target)) {
        problems.push(name + ': packed "' + cmd + '" is ' + JSON.stringify(packed[cmd]) + ', required ' + JSON.stringify(target));
      }
    }
  }
  problems.unshift(...problemsPre);
  if (problems.length) {
    fail('packed bin fields', `${problems.length} problem(s):\n${indent(problems.join('\n'))}`);
  } else {
    const names = expected.map((p) => `${p.name} -> ${Object.keys(p.bin).join(', ')}`);
    pass('packed bin fields', names.join('; '));
  }
}

// npm accepts "./bin/avise" and "bin/avise" as the same target, so the
// comparison is on the normalized form. The spelling is a lint matter; a
// different file is a broken command.
function norm(target) {
  const t = String(target);
  return t.startsWith('./') ? t.slice(2) : t;
}

function base(p) {
  return p.split(/[\\/]/).pop();
}

// ---------------------------------------------------------------------------
// 4. No test files in any tarball.
// ---------------------------------------------------------------------------
function checkNoTests(tarballs) {
  const offenders = [];
  for (const tgz of tarballs) {
    const bad = tarList(tgz).filter((e) => /\.test\./.test(base(e)) || /(^|\/)__tests__\//.test(e));
    for (const e of bad) offenders.push(`${base(tgz)}: ${e}`);
  }
  if (offenders.length) {
    fail('no test files packed', `${offenders.length} file(s):\n${indent(offenders.slice(0, 40).join('\n'))}`);
  } else {
    pass('no test files packed', `checked ${tarballs.length} tarballs`);
  }
}

// ---------------------------------------------------------------------------
// 5. The CLI tarball contains bin/avise and dist/.
// ---------------------------------------------------------------------------
function cliTarball(tarballs) {
  for (const tgz of tarballs) {
    try {
      const m = JSON.parse(tarRead(tgz, 'package/package.json').toString('utf8'));
      if (m.name === CLI_PACKAGE) return tgz;
    } catch {
      /* reported elsewhere */
    }
  }
  return null;
}

function checkCliContents(tgz) {
  if (!tgz) {
    fail('cli tarball contents', 'no tarball packed for the ' + CLI_PACKAGE + ' package');
    return;
  }
  const entries = tarList(tgz);
  const missing = [];
  if (!entries.includes('package/bin/avise')) missing.push('package/bin/avise');
  const dist = entries.filter((e) => e.startsWith('package/dist/') && e !== 'package/dist/');
  if (dist.length === 0) missing.push('package/dist/ (no files)');
  if (missing.length) {
    fail('cli tarball contents', `missing: ${missing.join(', ')}`);
  } else {
    pass('cli tarball contents', `bin/avise present, dist/ has ${dist.length} files`);
  }
}

// ---------------------------------------------------------------------------
// 6. bin/avise has LF line endings and a valid shebang.
//
// Checked in the packed tarball rather than the working tree, because the
// tarball is what ships. A CRLF shebang is not a style problem: the kernel
// takes the carriage return as part of the interpreter path and the command
// dies with `env: 'node\r': No such file or directory` -- on Linux only, so a
// Windows checkout will never show it to you.
// ---------------------------------------------------------------------------
function checkShebang(tgz) {
  if (!tgz) {
    fail('bin/avise shebang and line endings', 'no cli tarball to read');
    return;
  }
  let buf;
  try {
    buf = tarRead(tgz, 'package/bin/avise');
  } catch (err) {
    fail('bin/avise shebang and line endings', `could not read it from the tarball: ${err.message}`);
    return;
  }
  const problems = [];
  const crlf = buf.indexOf(Buffer.from('\r\n'));
  if (crlf !== -1) {
    const line = buf.subarray(0, crlf).toString('utf8').split('\n').length;
    problems.push(`CRLF line endings, first at line ${line}`);
  }
  const text = buf.toString('utf8');
  const firstLine = text.split('\n', 1)[0];
  if (!firstLine.startsWith('#!')) {
    problems.push(`first line is not a shebang: ${JSON.stringify(firstLine.slice(0, 40))}`);
  } else if (firstLine.endsWith('\r')) {
    problems.push('the shebang line itself ends in CR, which breaks exec on Linux');
  } else if (!/^#!\S*\/(env\s+node|node)\b/.test(firstLine)) {
    problems.push(`shebang does not invoke node: ${JSON.stringify(firstLine)}`);
  }
  if (problems.length) {
    fail('bin/avise shebang and line endings', problems.join('; '));
  } else {
    pass('bin/avise shebang and line endings', `${JSON.stringify(firstLine)}, LF throughout`);
  }
}

// ---------------------------------------------------------------------------
// 7. The README's install command names the real package name.
// ---------------------------------------------------------------------------
function checkReadmeInstall(pkgs) {
  const readmePath = join(root, 'README.md');
  const readme = readFileSync(readmePath, 'utf8');
  const cli = pkgs.find((p) => p.bin && Object.keys(p.bin).includes('avise'));
  const expected = cli ? cli.name : 'avise';
  // Every `npm install -g <pkg>` / `npm i -g <pkg>` in the README.
  const re = /npm\s+(?:install|i)\s+(-g|--global)\s+([^\n`]*)/g;
  const found = [];
  let m;
  while ((m = re.exec(readme)) !== null) {
    const args = m[2]
      .trim()
      .split(/\s+/)
      .filter((a) => a && !a.startsWith('-'));
    found.push({ line: lineOf(readme, m.index), pkgs: args });
  }
  if (found.length === 0) {
    fail('README install command', 'the README has no global install command, so a reader cannot install it');
    return;
  }
  const wrong = found.filter((f) => !f.pkgs.includes(expected));
  if (wrong.length) {
    const detail = wrong
      .map((f) => `README.md:${f.line} installs ${f.pkgs.join(' ') || '(nothing)'}, expected ${expected}`)
      .join('\n');
    fail('README install command', `does not name the published package:\n${indent(detail)}`);
  } else {
    pass('README install command', `${found.length} install command(s), all naming ${expected}`);
  }
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

// ---------------------------------------------------------------------------
// 8. No unresolved TODO or placeholder text in README.md.
//
// Scanned on the *rendered* text: HTML comments are stripped first. A
// <!-- TODO --> is a note to a maintainer that no reader ever sees, and the
// README deliberately carries one against the demo image. A TODO in visible
// prose is a different thing -- it is shipped, on the front page.
// ---------------------------------------------------------------------------
const PLACEHOLDERS = [
  /\bTODO\b/,
  /\bFIXME\b/,
  /\bTBD\b/,
  /\bXXX\b/,
  /\bWIP\b/,
  /lorem ipsum/i,
  /\bFILL ?ME\b/i,
  /\bCHANGEME\b/i,
  /<your[- ][^>]*>/i,
  /\bplaceholder\b/i,
  /\bcoming soon\b/i,
];

function checkReadmePlaceholders() {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  // Blank out HTML comments, preserving line numbers.
  const visible = readme.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));
  const hits = [];
  visible.split('\n').forEach((line, i) => {
    for (const re of PLACEHOLDERS) {
      if (re.test(line)) {
        hits.push(`README.md:${i + 1}: ${line.trim().slice(0, 100)}`);
        break;
      }
    }
  });
  if (hits.length) {
    fail('README placeholder text', `${hits.length} line(s) of visible placeholder text:\n${indent(hits.join('\n'))}`);
  } else {
    pass('README placeholder text', 'none in rendered text (HTML comments exempt)');
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function main() {
  process.stdout.write('avise preflight\n\n');

  let tmp;
  try {
    tmp = mkdtempSync(join(tmpdir(), 'avise-preflight-'));
  } catch (err) {
    process.stderr.write(`preflight: could not create a temp directory: ${err.message}\n`);
    process.exit(2);
  }
  notes.push(`temp dir: ${tmp}`);

  try {
    checkTests();
    const pkgs = checkVersions();
    checkReadmeInstall(pkgs);
    checkReadmePlaceholders();

    const tarballs = packAll(tmp);
    if (tarballs) {
      checkPackedBins(tarballs, pkgs);
      checkNoTests(tarballs);
      const cli = cliTarball(tarballs);
      checkCliContents(cli);
      checkShebang(cli);
    } else {
      notes.push('tarball checks were skipped because packing failed');
    }
  } catch (err) {
    process.stderr.write(`preflight: could not complete: ${err && err.stack ? err.stack : err}\n`);
    process.exit(2);
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* a leftover temp dir is not a release problem */
    }
  }

  for (const p of passes) {
    process.stdout.write(`  ok    ${p.check}: ${p.detail}\n`);
  }
  if (failures.length) {
    process.stdout.write('\n');
    for (const f of failures) {
      process.stdout.write(`  FAIL  ${f.check}\n`);
      process.stdout.write(`${f.detail.split('\n').map((l) => (l.startsWith('      ') ? l : `         ${l}`)).join('\n')}\n`);
    }
  }

  process.stdout.write('\n');
  const total = passes.length + failures.length;
  if (failures.length) {
    process.stdout.write(`  ${failures.length} of ${total} checks failed. This tree is not safe to publish.\n`);
    process.stdout.write('  npm versions are immutable: a bad 0.1.0 stays bad at 0.1.0.\n');
    process.exit(1);
  }
  process.stdout.write(`  ${total} checks passed. Nothing was published and nothing was written outside a temp dir.\n`);
  process.exit(0);
}

main();
