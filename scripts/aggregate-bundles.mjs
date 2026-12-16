#!/usr/bin/env node
/**
 * Aggregates coordination leaderboard bundles into the published table.
 *
 * Usage:
 *   node scripts/aggregate-bundles.mjs <dir> [--min-writes 50] [--json] [--strict]
 *
 *   <dir>           a directory of *.json bundles, each from `avise metrics --export`
 *   --min-writes N  minimum observed writes for a model to be ranked. Default 50.
 *   --json          emit the aggregate as JSON instead of a table
 *   --strict        exit non-zero if any bundle was rejected
 *
 * Three rules it follows, each for a reason:
 *
 *  1. **Validate, then aggregate.** Every bundle is checked against
 *     docs/leaderboard-bundle.schema.json, which sets additionalProperties:
 *     false everywhere. A bundle with an unexpected field is rejected whole.
 *     That is what makes the privacy promise mechanical rather than trusting:
 *     a patched avise cannot smuggle a field into the published data.
 *
 *  2. **A rejected bundle is never echoed.** Only its filename and the reason
 *     are printed. It is rejected precisely because it may hold something
 *     that must not end up in a CI log.
 *
 *  3. **Weight by denominator, never average percentages.** A repo with 4
 *     writes and a repo with 4000 do not get an equal vote. Means over time
 *     are re-weighted by the number of resolved blocks behind each. Medians
 *     cannot be combined from summaries, so they are not reported in the
 *     aggregate at all rather than approximated.
 *
 * No dependencies: the validator here covers exactly the subset of JSON
 * Schema the bundle schema uses, and fails closed on anything it meets that
 * it does not implement.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SCHEMA_PATH = join(root, 'docs', 'leaderboard-bundle.schema.json');

// ------------------------------------------------------------------ validator

/**
 * Validates `value` against `schema`, returning a list of problems.
 * Supports: type, const, enum, required, properties, additionalProperties,
 * items, minimum, maximum, pattern, $ref (local only). Anything else is a
 * failure, not a pass — a validator that quietly ignores a keyword is worse
 * than none, because it reports success it did not check.
 */
const SUPPORTED = new Set([
  '$schema',
  '$id',
  '$defs',
  'title',
  'description',
  'type',
  'const',
  'enum',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minimum',
  'maximum',
  'pattern',
  '$ref',
]);

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value === 'number' ? 'number' : typeof value;
}

function matchesType(value, type) {
  const actual = typeOf(value);
  const wanted = Array.isArray(type) ? type : [type];
  return wanted.some((t) => (t === 'number' ? actual === 'number' || actual === 'integer' : t === actual));
}

function validate(value, schema, rootSchema, path = '$') {
  const problems = [];
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED.has(key)) {
      problems.push(`${path}: schema uses unsupported keyword "${key}"`);
      return problems;
    }
  }

  if (schema.$ref !== undefined) {
    const target = resolveRef(schema.$ref, rootSchema);
    if (target === null) return [`${path}: cannot resolve ${schema.$ref}`];
    return validate(value, target, rootSchema, path);
  }

  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    return [`${path}: expected ${JSON.stringify(schema.type)}, got ${typeOf(value)}`];
  }
  if (schema.const !== undefined && value !== schema.const) {
    problems.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    problems.push(`${path}: not one of the allowed values`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      problems.push(`${path}: ${value} is below the minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      problems.push(`${path}: ${value} is above the maximum ${schema.maximum}`);
    }
  }
  if (typeof value === 'string' && schema.pattern !== undefined) {
    if (!new RegExp(schema.pattern).test(value)) {
      // Deliberately does not print the value: it is the one field that
      // could carry something a log should not keep.
      problems.push(`${path}: does not match the required pattern`);
    }
  }
  if (typeOf(value) === 'array' && schema.items !== undefined) {
    value.forEach((item, i) => {
      problems.push(...validate(item, schema.items, rootSchema, `${path}[${i}]`));
    });
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) {
      if (!(key in value)) problems.push(`${path}: missing required field "${key}"`);
    }
    const properties = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) {
          problems.push(`${path}: unexpected field "${key}" — rejected, not aggregated`);
        }
      }
    }
    for (const [key, sub] of Object.entries(properties)) {
      if (key in value) problems.push(...validate(value[key], sub, rootSchema, `${path}.${key}`));
    }
  }
  return problems;
}

function resolveRef(ref, rootSchema) {
  if (!ref.startsWith('#/')) return null;
  let node = rootSchema;
  for (const part of ref.slice(2).split('/')) {
    node = node?.[part];
    if (node === undefined) return null;
  }
  return node;
}

// ----------------------------------------------------------------- aggregate

function emptyRate() {
  return { numerator: 0, denominator: 0 };
}

function addRate(acc, rate) {
  acc.numerator += rate.numerator;
  acc.denominator += rate.denominator;
}

function finishRate(acc) {
  return {
    numerator: acc.numerator,
    denominator: acc.denominator,
    rate: acc.denominator === 0 ? null : round(acc.numerator / acc.denominator),
  };
}

function round(value) {
  return value === null ? null : Math.round(value * 10_000) / 10_000;
}

const RESOLUTIONS = [
  'queried_holder',
  'redeclared_narrower',
  'redeclared_same',
  'moved_on',
  'overrode',
  'waited_and_claimed',
  'none',
];

function aggregate(bundles, minWrites) {
  const models = new Map();
  for (const bundle of bundles) {
    for (const m of bundle.models) {
      let row = models.get(m.model);
      if (!row) {
        row = {
          model: m.model,
          bundles: 0,
          agents: 0,
          writes: { observed: 0, allowed: 0, blocked: 0, declared: 0, covered: 0 },
          claims: { granted: 0, denied: 0, with_writes: 0, honored: 0 },
          declaration: emptyRate(),
          honor: emptyRate(),
          drift: emptyRate(),
          blocks: { total: 0, resolved: 0, by_resolution: Object.fromEntries(RESOLUTIONS.map((r) => [r, 0])) },
          resolveMsTotal: 0,
        };
        models.set(m.model, row);
      }
      row.bundles++;
      row.agents += m.agents;
      for (const k of Object.keys(row.writes)) row.writes[k] += m.writes[k];
      for (const k of Object.keys(row.claims)) row.claims[k] += m.claims[k];
      addRate(row.declaration, m.declaration_rate);
      addRate(row.honor, m.honor_rate);
      addRate(row.drift, m.drift_rate);
      row.blocks.total += m.blocks.total;
      row.blocks.resolved += m.blocks.resolved;
      for (const r of RESOLUTIONS) {
        row.blocks.by_resolution[r] += m.blocks.by_resolution[r] ?? 0;
      }
      // Weighted by the resolved blocks behind this bundle's own mean.
      if (m.blocks.mean_time_to_resolution_ms !== null) {
        row.resolveMsTotal += m.blocks.mean_time_to_resolution_ms * m.blocks.resolved;
      }
    }
  }

  const ranked = [];
  const belowFloor = [];
  for (const row of models.values()) {
    const out = {
      model: row.model,
      bundles: row.bundles,
      agents: row.agents,
      writes: row.writes,
      claims: row.claims,
      declaration_rate: finishRate(row.declaration),
      honor_rate: finishRate(row.honor),
      drift_rate: finishRate(row.drift),
      blocks: {
        total: row.blocks.total,
        resolved: row.blocks.resolved,
        by_resolution: row.blocks.by_resolution,
        mean_time_to_resolution_ms:
          row.blocks.resolved === 0 ? null : Math.round(row.resolveMsTotal / row.blocks.resolved),
      },
    };
    if (row.writes.observed < minWrites) belowFloor.push(out);
    else ranked.push(out);
  }

  // Ranked by honour, then by declaration, then by least drift. A model with
  // no measured honour rate cannot be ranked above one that has earned one.
  const key = (m) => [
    m.honor_rate.rate ?? -1,
    m.declaration_rate.rate ?? -1,
    -(m.drift_rate.rate ?? 1),
  ];
  ranked.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return kb[i] - ka[i];
    return a.model.localeCompare(b.model);
  });
  belowFloor.sort((a, b) => a.model.localeCompare(b.model));
  return { ranked, belowFloor };
}

// -------------------------------------------------------------------- render

function pct(rate) {
  return rate.rate === null ? 'n/a' : `${(rate.rate * 100).toFixed(1)}%`;
}

function ms(value) {
  if (value === null) return 'n/a';
  if (value < 1000) return `${value}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${(value / 60_000).toFixed(1)}m`;
}

function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const line = (cells) => cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ').trimEnd();
  return [line(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}

// ---------------------------------------------------------------------- main

function parseArgv(argv) {
  const opts = { dir: null, minWrites: 50, json: false, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--min-writes') opts.minWrites = Number.parseInt(argv[++i] ?? '', 10);
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (opts.dir === null) opts.dir = arg;
    else throw new Error('expected exactly one directory');
  }
  if (opts.dir === null) throw new Error('usage: aggregate-bundles.mjs <dir> [--min-writes N] [--json] [--strict]');
  if (!Number.isInteger(opts.minWrites) || opts.minWrites < 0) {
    throw new Error('--min-writes takes a non-negative integer');
  }
  return opts;
}

function main(argv) {
  const opts = parseArgv(argv);
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  const dir = resolve(opts.dir);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();

  const accepted = [];
  const rejected = [];
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (err) {
      rejected.push({ file, reasons: [`not valid JSON: ${err.message}`] });
      continue;
    }
    const problems = validate(parsed, schema, schema);
    if (problems.length > 0) rejected.push({ file, reasons: problems.slice(0, 5) });
    else accepted.push(parsed);
  }

  const { ranked, belowFloor } = aggregate(accepted, opts.minWrites);

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          generated_on: new Date().toISOString().slice(0, 10),
          bundles_accepted: accepted.length,
          bundles_rejected: rejected.map((r) => ({ file: r.file, reasons: r.reasons })),
          min_writes: opts.minWrites,
          ranked,
          below_sample_floor: belowFloor,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const out = [];
    out.push(`AVISE COORDINATION LEADERBOARD   ${accepted.length} bundles accepted`);
    out.push('');
    if (ranked.length === 0) {
      out.push(`  No model reached the floor of ${opts.minWrites} observed writes.`);
    } else {
      out.push(
        table(
          ['MODEL', 'BUNDLES', 'WRITES', 'DECLARED', 'HONORED', 'DRIFT', 'BLOCKS', 'QUERIED', 'OVERRODE', 'MEAN RESOLVE'],
          ranked.map((m) => [
            m.model,
            m.bundles,
            m.writes.observed,
            pct(m.declaration_rate),
            pct(m.honor_rate),
            pct(m.drift_rate),
            m.blocks.total,
            m.blocks.by_resolution.queried_holder,
            m.blocks.by_resolution.overrode,
            ms(m.blocks.mean_time_to_resolution_ms),
          ]),
        ),
      );
    }
    if (belowFloor.length > 0) {
      out.push('');
      out.push(`UNRANKED  below the ${opts.minWrites}-write floor, shown for completeness`);
      out.push(
        table(
          ['MODEL', 'BUNDLES', 'WRITES'],
          belowFloor.map((m) => [m.model, m.bundles, m.writes.observed]),
        ),
      );
    }
    if (rejected.length > 0) {
      out.push('');
      out.push(`REJECTED  ${rejected.length} bundle(s). Contents are never printed.`);
      for (const r of rejected) {
        out.push(`  ${r.file}`);
        for (const reason of r.reasons) out.push(`    ${reason}`);
      }
    }
    process.stdout.write(`${out.join('\n')}\n`);
  }

  if (opts.strict && rejected.length > 0) process.exitCode = 1;
}

try {
  main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`aggregate-bundles: ${err.message}\n`);
  process.exitCode = 2;
}
