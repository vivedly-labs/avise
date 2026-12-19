/**
 * Every label a workflow applies or exempts by name must be one that
 * scripts/github/bootstrap.mjs creates.
 *
 * `gh issue create --label X` fails outright when X does not exist, so a
 * workflow naming a label nobody created fails at the moment it has something
 * to report. governance-drift.yml did exactly that: it filed its issue with
 * `priority/important-soon` and `lifecycle/frozen`, which bootstrap never made.
 *
 * bootstrap.mjs talks to GitHub when imported, so its label list is read from
 * the source rather than by importing it.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// dist/ -> integration -> test -> repository root.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const workflows = join(root, '.github', 'workflows');

/** GitHub creates these in every new repository; bootstrap need not. */
const GITHUB_DEFAULTS = new Set([
  'bug', 'documentation', 'duplicate', 'enhancement', 'good first issue',
  'help wanted', 'invalid', 'question', 'wontfix',
]);

function bootstrapLabels(): Set<string> {
  const src = readFileSync(join(root, 'scripts', 'github', 'bootstrap.mjs'), 'utf8');
  const start = src.indexOf('const LABELS = [');
  assert.ok(start >= 0, 'bootstrap.mjs no longer declares `const LABELS = [`; update this test');
  const block = src.slice(start, src.indexOf('];', start));
  const names = [...block.matchAll(/\[\s*'([^']+)',\s*'[0-9a-fA-F]{6}'/g)].map((m) => m[1] as string);
  return new Set(names);
}

/**
 * Label names a workflow spells out, in shell, in action inputs and in inline
 * github-script. Variables such as "$LABEL" are skipped.
 */
function workflowLabels(yaml: string): string[] {
  const found: string[] = [];
  // gh issue create/edit/list --label "x" (or --label x)
  for (const m of yaml.matchAll(/--label\s+(?:"([^"$]+)"|'([^'$]+)'|([A-Za-z][\w./-]*))/g)) {
    found.push((m[1] ?? m[2] ?? m[3]) as string);
  }
  // actions/stale: stale-issue-label: x, exempt-issue-labels: 'a,b'
  for (const m of yaml.matchAll(/^\s*[\w-]+-labels?:\s*['"]?([^'"\n#]+)['"]?/gm)) {
    for (const name of (m[1] as string).split(',')) if (name.trim()) found.push(name.trim());
  }
  // contains(github.event.pull_request.labels.*.name, 'x')
  for (const m of yaml.matchAll(/contains\([^)]*labels\.\*\.name,\s*'([^']+)'\)/g)) found.push(m[1] as string);
  // github-script: addLabels({ ..., labels: ['x'] }), removeLabel({ ..., name: 'x' })
  for (const m of yaml.matchAll(/\blabels:\s*\[([^\]]*)\]/g)) {
    for (const q of (m[1] as string).matchAll(/'([^']+)'/g)) found.push(q[1] as string);
  }
  for (const m of yaml.matchAll(/removeLabel\(\{[^}]*\bname:\s*'([^']+)'/g)) found.push(m[1] as string);
  // ...and the label held in a constant first: const name = 'x';
  for (const m of yaml.matchAll(/\bconst name = '([^']+)';/g)) found.push(m[1] as string);
  return found;
}

test('the bootstrap label list is readable from the source', () => {
  const labels = bootstrapLabels();
  assert.ok(labels.has('area/ci') && labels.has('do-not-merge/hold'), [...labels].join(', '));
});

test('every label a workflow names is one bootstrap creates', () => {
  const created = bootstrapLabels();
  const missing: string[] = [];
  let seen = 0;
  for (const file of readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f))) {
    for (const label of workflowLabels(readFileSync(join(workflows, file), 'utf8'))) {
      seen += 1;
      if (!created.has(label) && !GITHUB_DEFAULTS.has(label)) missing.push(`${file}: ${label}`);
    }
  }
  assert.ok(seen > 5, `found only ${seen} label references; the patterns above have stopped matching`);
  assert.deepEqual(missing, [], 'add these to LABELS in scripts/github/bootstrap.mjs');
});
