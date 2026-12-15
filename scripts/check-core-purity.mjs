#!/usr/bin/env node
// Guard for non-negotiable constraint 1: packages/core/src stays pure.
// Its determinism is what makes the published benchmark claim defensible, so
// a filesystem, network or database import there is a build failure.
//
// Tests are exempt only in that they may exist; they are checked too, because
// a test that reaches for the disk means a design has leaked into core.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const coreSrc = join(root, 'packages', 'core', 'src');

const FORBIDDEN = [
  'node:fs',
  'node:fs/promises',
  'node:path',
  'node:http',
  'node:https',
  'node:net',
  'node:dgram',
  'node:tls',
  'node:child_process',
  'node:worker_threads',
  'node:os',
  'node:process',
  'node:crypto',
  'better-sqlite3',
  'node:sqlite',
  'sqlite',
  '@modelcontextprotocol/sdk',
  'fs',
  'path',
  'http',
  'https',
  'net',
  'child_process',
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

const importRe = /(?:^|\n)\s*(?:import|export)[\s\S]*?from\s*['"]([^'"]+)['"]/g;
const requireRe = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
const dynamicRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

const violations = [];
for (const file of walk(coreSrc)) {
  const text = readFileSync(file, 'utf8');
  for (const re of [importRe, requireRe, dynamicRe]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const spec = m[1];
      // node:test and node:assert are test-only harness imports, not I/O.
      if (spec === 'node:test' || spec.startsWith('node:assert')) continue;
      if (FORBIDDEN.includes(spec)) {
        violations.push(`${relative(root, file)}: imports ${spec}`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error('packages/core must stay pure. Found I/O imports:\n');
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log('packages/core is pure: no filesystem, network or database imports.');
